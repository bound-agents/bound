/**
 * Read-only sandbox filesystem over MCP resources (#229).
 *
 * Mounted at `/mcp` on the ClusterFs. Every resource of every MCP server in
 * the cluster appears as a file under `/mcp/<server>/<scheme>/<authority>/...`
 * (see `mcp-resource-paths.ts`), so `bms_read`, `bms_search`, and the bash
 * `ls` / `cat` / `grep` / `find` builtins work on them unchanged.
 *
 * Inventory merges two sources:
 * - local connected `MCPClient`s, listed live and refreshed on
 *   `notifications/resources/list_changed`;
 * - remote hosts' synced `hosts.mcp_capabilities`, re-read on every listing
 *   call so a peer's inventory change shows up as soon as its row syncs.
 *
 * Contents are fetched on read: from the local client when this host owns the
 * server, otherwise relayed (`resource_read` with `server_name`) to the owning
 * host. A short per-URI cache keeps one `grep -r` / `bms_search` pass from
 * re-fetching the same resource; it is dropped on `notifications/resources/updated`
 * and on `list_changed`.
 *
 * Every mutating method throws `EROFS`. The mount is never part of the
 * workspace snapshot: ClusterFs snapshots only its in-memory base and
 * `/home/user` filesystems, so nothing under `/mcp` reaches the `files` table.
 */

import type { Database } from "bun:sqlite";
import { posix } from "node:path";
import { listHostMcpInfo } from "@bound/core";
import type {
	BufferEncoding,
	ByteString,
	CpOptions,
	FileContent,
	FsStat,
	IFileSystem,
	MkdirOptions,
	RmOptions,
} from "@bound/sandbox";
import {
	formatError,
	parseJsonSafe,
	RESOURCE_READ_ENVELOPE_MARKER,
	resourceReadResultSchema,
	resultPayloadSchema,
} from "@bound/shared";
import { UriTemplate } from "@modelcontextprotocol/client";
import type { MCPClient, Resource, ResourceContent, ResourceTemplate } from "./mcp-client";
import {
	buildResourcePathIndex,
	encodeResourcePathSegment,
	MCP_RESOURCE_MOUNT,
	type ResourcePathEntry,
	type ResourcePathIndex,
	resourceIndexKey,
	resourceUriToRelativePath,
} from "./mcp-resource-paths";
import { readDurableResponseEntry } from "./relay-await-helpers";
import { findEligibleHosts, routeRelayRequest, type TopologyRole } from "./relay-router";

/** Reads one resource from the remote host that owns `serverName`. */
export type RemoteResourceReader = (
	serverName: string,
	uri: string,
	ownerSiteId?: string,
) => Promise<ResourceContent>;

export interface McpResourceFsOptions {
	/** Live local client map (hot-reload swaps entries in place). */
	clients: Map<string, MCPClient>;
	/** Database for remote inventories (`hosts.mcp_capabilities`). */
	db?: Database;
	/** This host's site id; its own hosts row is a fallback for local servers. */
	siteId?: string;
	/** Relay reader for servers owned by another host. */
	remoteReader?: RemoteResourceReader;
	/**
	 * Called after a local server's inventory changed at runtime
	 * (`list_changed`), so the caller can republish `hosts.mcp_capabilities`.
	 */
	onLocalInventoryChanged?: (serverName: string) => void | Promise<void>;
	/** Content cache lifetime. Default 2000ms; 0 disables caching. */
	contentCacheTtlMs?: number;
	/** Mount point used in error messages. Default `/mcp`. */
	mountPoint?: string;
	logger?: { warn: (msg: string, ctx?: Record<string, unknown>) => void };
}

interface InventoryResource {
	uri: string;
	name?: string;
	mimeType?: string;
	size?: number;
}

/** One `resources/templates/list` entry, reduced to what template reads need. */
interface InventoryTemplate {
	uriTemplate: string;
	mimeType?: string;
}

interface CachedContent {
	at: number;
	content: ResourceContent;
}

type ReadFileOptions = Exclude<Parameters<IFileSystem["readFile"]>[1], BufferEncoding | undefined>;
type WriteFileOptions = Exclude<
	Parameters<IFileSystem["writeFile"]>[2],
	BufferEncoding | undefined
>;
type DirentEntry = Awaited<ReturnType<NonNullable<IFileSystem["readdirWithFileTypes"]>>>[number];

function fsError(code: string, message: string): Error {
	const err = new Error(`${code}: ${message}`) as Error & { code: string };
	err.code = code;
	return err;
}

function toInventory(resources: Resource[]): InventoryResource[] {
	return resources.map((r) => ({
		uri: r.uri,
		...(r.name ? { name: r.name } : {}),
		...(r.mimeType ? { mimeType: r.mimeType } : {}),
		...(typeof r.size === "number" ? { size: r.size } : {}),
	}));
}

function toTemplateInventory(templates: ResourceTemplate[]): InventoryTemplate[] {
	return templates
		.filter((t) => typeof t.uriTemplate === "string" && t.uriTemplate.length > 0)
		.map((t) => ({
			uriTemplate: t.uriTemplate,
			...(typeof t.mimeType === "string" ? { mimeType: t.mimeType } : {}),
		}));
}

interface ParsedCapabilities {
	resources: Map<string, InventoryResource[]>;
	templates: Map<string, InventoryTemplate[]>;
}

/** Parse one host row's `mcp_capabilities` into per-server resource and template inventories. */
function parseCapabilityResources(raw: string | null): ParsedCapabilities {
	const out: ParsedCapabilities = { resources: new Map(), templates: new Map() };
	if (!raw) return out;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return out;
	}
	if (!parsed || typeof parsed !== "object") return out;
	for (const [server, capability] of Object.entries(parsed as Record<string, unknown>)) {
		const cap = capability as { resources?: unknown; resourceTemplates?: unknown } | null;
		const templates = cap?.resourceTemplates;
		if (Array.isArray(templates)) {
			const list: InventoryTemplate[] = [];
			for (const t of templates) {
				const entry = (t ?? {}) as Record<string, unknown>;
				if (typeof entry.uriTemplate !== "string" || entry.uriTemplate.length === 0) continue;
				list.push({
					uriTemplate: entry.uriTemplate,
					...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType } : {}),
				});
			}
			out.templates.set(server, list);
		}
		const resources = cap?.resources;
		if (!Array.isArray(resources)) continue;
		const list: InventoryResource[] = [];
		for (const r of resources) {
			if (!r || typeof r !== "object") continue;
			const entry = r as Record<string, unknown>;
			if (typeof entry.uri !== "string" || entry.uri.length === 0) continue;
			list.push({
				uri: entry.uri,
				...(typeof entry.name === "string" ? { name: entry.name } : {}),
				...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType } : {}),
				...(typeof entry.size === "number" ? { size: entry.size } : {}),
			});
		}
		out.resources.set(server, list);
	}
	return out;
}

function safeDecodeSegment(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

/** Decode one VFS path segment back into URI path text, keeping URI delimiters escaped. */
function segmentToUriText(segment: string): string {
	return safeDecodeSegment(segment).replace(/[/?#%]/g, (ch) =>
		ch === "%" ? "%25" : `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

/**
 * Candidate resource URIs whose `/mcp` path could be `segments`
 * (`[scheme, authority-or-_, ...path]`). The path encoding is not injective
 * (an empty authority and an opaque URI both use `_`; a query rides inside the
 * leaf before its extension), so this returns every plausible inverse; the
 * caller keeps only candidates that round-trip to the same path.
 */
export function candidateUrisForSegments(segments: string[]): string[] {
	const [schemeSeg, authSeg, ...pathSegs] = segments;
	if (!schemeSeg || authSeg === undefined || pathSegs.length === 0) return [];
	const scheme = safeDecodeSegment(schemeSeg);
	const head = pathSegs.slice(0, -1).map(segmentToUriText);
	const leaf = pathSegs[pathSegs.length - 1] as string;

	// Leaf variants: plain, empty (`_` is the empty-leaf marker), and with an
	// encoded `?query`/`#fragment` suffix moved back after the extension.
	const leaves = new Set<string>([segmentToUriText(leaf)]);
	if (leaf === "_") leaves.add("");
	const suffixAt = leaf.search(/%3F|%23/);
	if (suffixAt >= 0) {
		const stem = leaf.slice(0, suffixAt);
		const rest = leaf.slice(suffixAt);
		const ext = /\.[A-Za-z0-9]{1,10}$/.exec(rest)?.[0] ?? "";
		const suffix = ext ? rest.slice(0, -ext.length) : rest;
		const stemText = stem === "_" ? "" : segmentToUriText(stem);
		const decodedSuffix = suffix.replace(/%3F|%23/g, (m) => (m === "%3F" ? "\u0000?" : "\u0000#"));
		const parts = decodedSuffix
			.split("\u0000")
			.filter(Boolean)
			.map((p) => `${p[0]}${safeDecodeSegment(p.slice(1))}`)
			.join("");
		leaves.add(`${stemText}${ext}${parts}`);
	}

	const out = new Set<string>();
	for (const leafText of leaves) {
		const path = [...head, leafText].join("/");
		if (authSeg === "_") {
			out.add(`${scheme}:///${path}`);
			out.add(`${scheme}:${path}`);
			out.add(`${scheme}:/${path}`);
			out.add(`${scheme}://_/${path}`);
		} else {
			const authority = safeDecodeSegment(authSeg);
			out.add(`${scheme}://${authority}/${path}`);
			if (path === "") out.add(`${scheme}://${authority}`);
		}
	}
	return [...out];
}

/**
 * A client's connect count; an in-place reconnect (OAuth grant resolved) bumps
 * it, which re-lists the server. Clients without the counter read as 0.
 */
function connectionGeneration(client: MCPClient): number {
	return client.getConnectionGeneration?.() ?? 0;
}

function contentBytes(content: ResourceContent): Buffer {
	return content.isBinary
		? Buffer.from(content.content, "base64")
		: Buffer.from(content.content, "utf8");
}

export class McpResourceFs implements IFileSystem {
	/** Marks this filesystem as read-only for the VFS write-path guard. */
	readonly readOnly = true;

	private readonly clients: Map<string, MCPClient>;
	private readonly db?: Database;
	private readonly siteId?: string;
	private readonly remoteReader?: RemoteResourceReader;
	private readonly onLocalInventoryChanged?: McpResourceFsOptions["onLocalInventoryChanged"];
	private readonly cacheTtlMs: number;
	private readonly mountPoint: string;
	private readonly logger?: McpResourceFsOptions["logger"];

	/** Live local inventories, keyed by server, with the client they came from. */
	private readonly localInventory = new Map<
		string,
		{
			client: MCPClient;
			generation: number;
			resources: InventoryResource[];
			templates: InventoryTemplate[];
		}
	>();
	private readonly pendingRefresh = new Map<string, Promise<void>>();
	private readonly attached = new WeakSet<MCPClient>();
	/** URIs subscribed per client, scoped to the session generation they were made on. */
	private readonly subscribed = new WeakMap<MCPClient, { generation: number; uris: Set<string> }>();
	private readonly compiledTemplates = new Map<string, UriTemplate | null>();
	private readonly contentCache = new Map<string, CachedContent>();
	private readonly inflight = new Map<string, Promise<ResourceContent>>();

	private localVersion = 0;
	private remoteSignature = "";
	private remoteCache = new Map<string, InventoryResource[]>();
	private remoteTemplates = new Map<string, InventoryTemplate[]>();
	private remoteOwners = new Map<string, string>();
	private ownRowCache = new Map<string, InventoryResource[]>();
	private ownRowTemplates = new Map<string, InventoryTemplate[]>();
	/** Resource templates per served server, rebuilt with the index. */
	private templates = new Map<string, InventoryTemplate[]>();
	private indexSignature = "";
	private index: ResourcePathIndex = buildResourcePathIndex([]);
	private resourceMeta = new Map<string, InventoryResource>();
	private builtAt = new Date();

	constructor(options: McpResourceFsOptions) {
		this.clients = options.clients;
		this.db = options.db;
		this.siteId = options.siteId;
		this.remoteReader = options.remoteReader;
		this.onLocalInventoryChanged = options.onLocalInventoryChanged;
		this.cacheTtlMs = options.contentCacheTtlMs ?? 2000;
		this.mountPoint = options.mountPoint ?? MCP_RESOURCE_MOUNT;
		this.logger = options.logger;
	}

	// ─── Inventory ───────────────────────────────────────────────────

	/**
	 * Attach notification listeners to every connected client and (re)list the
	 * inventory of any server not yet listed or whose client instance changed
	 * (hot reload). Resolves once every triggered refresh settles.
	 */
	async syncClients(): Promise<void> {
		await Promise.all(this.kickClientSync());
	}

	/** Synchronous half of {@link syncClients}: attach listeners, start refreshes. */
	private kickClientSync(): Promise<void>[] {
		const pending: Promise<void>[] = [];
		for (const [serverName, client] of this.clients) {
			if (!client.isConnected()) continue;
			this.attach(serverName, client);
			const known = this.localInventory.get(serverName);
			const stale =
				!known || known.client !== client || known.generation !== connectionGeneration(client);
			if (stale) pending.push(this.refreshServer(serverName));
		}
		for (const serverName of [...this.localInventory.keys()]) {
			const client = this.clients.get(serverName);
			if (!client?.isConnected()) {
				this.localInventory.delete(serverName);
				this.localVersion++;
			}
		}
		return pending;
	}

	private attach(serverName: string, client: MCPClient): void {
		if (this.attached.has(client)) return;
		this.attached.add(client);
		const republish = (reason: string): void => {
			void Promise.resolve()
				.then(() => this.onLocalInventoryChanged?.(serverName))
				.catch((error) => {
					this.logger?.warn("[mcp-resources] inventory republish failed", {
						server: serverName,
						reason,
						error: formatError(error),
					});
				});
		};
		client.onResourcesListChanged?.(() => {
			if (this.clients.get(serverName) !== client) return;
			this.invalidateServer(serverName);
			void this.refreshServer(serverName).then(() => republish("resources/list_changed"));
		});
		client.onResourceUpdated?.((uri) => {
			this.contentCache.delete(resourceIndexKey(serverName, uri));
		});
		// Prompt inventories live in the same replicated capability row; a
		// `prompts/list_changed` republishes it without a restart (#522).
		client.onPromptsListChanged?.(() => {
			if (this.clients.get(serverName) !== client) return;
			republish("prompts/list_changed");
		});
	}

	/** Re-list one local server's resources and update the index immediately. */
	refreshServer(serverName: string): Promise<void> {
		const existing = this.pendingRefresh.get(serverName);
		if (existing) return existing;
		const run = (async () => {
			const client = this.clients.get(serverName);
			if (!client?.isConnected()) return;
			const caps = client.getServerCapabilities?.();
			let resources: InventoryResource[] = [];
			let templates: InventoryTemplate[] = [];
			if (!caps || caps.resources) {
				const [listed, listedTemplates] = await Promise.all([
					client.listResources().then(toInventory, (error) => {
						this.logger?.warn("[mcp-resources] listResources failed", {
							server: serverName,
							error: formatError(error),
						});
						return [] as InventoryResource[];
					}),
					caps && typeof client.listResourceTemplates === "function"
						? client.listResourceTemplates().then(toTemplateInventory, (error) => {
								this.logger?.warn("[mcp-resources] listResourceTemplates failed", {
									server: serverName,
									error: formatError(error),
								});
								return [] as InventoryTemplate[];
							})
						: Promise.resolve([] as InventoryTemplate[]),
				]);
				resources = listed;
				templates = listedTemplates;
			}
			this.localInventory.set(serverName, {
				client,
				generation: connectionGeneration(client),
				resources,
				templates,
			});
			this.localVersion++;
			if ((caps?.resources as { subscribe?: boolean } | undefined)?.subscribe) {
				await this.syncSubscriptions(client, resources);
			}
		})().finally(() => this.pendingRefresh.delete(serverName));
		this.pendingRefresh.set(serverName, run);
		return run;
	}

	/**
	 * Subscribe to every listed resource not yet subscribed on this session, and
	 * `resources/unsubscribe` every previously subscribed URI the new listing no
	 * longer contains. A reconnect starts a new session, so subscriptions made
	 * on an older generation are forgotten (the server dropped them) and redone.
	 */
	private async syncSubscriptions(
		client: MCPClient,
		resources: InventoryResource[],
	): Promise<void> {
		const generation = connectionGeneration(client);
		let state = this.subscribed.get(client);
		if (!state || state.generation !== generation) {
			state = { generation, uris: new Set() };
			this.subscribed.set(client, state);
		}
		const listed = new Set(resources.map((r) => r.uri));
		for (const uri of [...state.uris]) {
			if (listed.has(uri)) continue;
			state.uris.delete(uri);
			try {
				await client.unsubscribeResource?.(uri);
			} catch {
				// Best-effort: a stale subscription only costs a spurious `updated` notification.
			}
		}
		for (const uri of listed) {
			if (state.uris.has(uri)) continue;
			state.uris.add(uri);
			try {
				await client.subscribeResource(uri);
			} catch {
				// Best-effort: an unsubscribed resource still reads live after the cache TTL.
			}
		}
	}

	private invalidateServer(serverName: string): void {
		const prefix = `${serverName}\0`;
		for (const key of [...this.contentCache.keys()]) {
			if (key.startsWith(prefix)) this.contentCache.delete(key);
		}
	}

	/** Re-read remote (and own-row fallback) inventories from the synced hosts table. */
	private readHostInventories(): string {
		if (!this.db) return "";
		let rows: ReturnType<typeof listHostMcpInfo>;
		try {
			rows = listHostMcpInfo(this.db);
		} catch {
			return this.remoteSignature;
		}
		const signature = rows
			.map((r) => `${r.site_id}\u0001${r.mcp_capabilities ?? ""}`)
			.join("\u0002");
		if (signature === this.remoteSignature) return signature;
		this.remoteSignature = signature;
		const remote = new Map<string, InventoryResource[]>();
		const remoteTemplates = new Map<string, InventoryTemplate[]>();
		const owners = new Map<string, string>();
		const own = new Map<string, InventoryResource[]>();
		const ownTemplates = new Map<string, InventoryTemplate[]>();
		for (const row of rows) {
			const parsed = parseCapabilityResources(row.mcp_capabilities);
			if (row.site_id === this.siteId) {
				for (const [server, list] of parsed.resources) own.set(server, list);
				for (const [server, list] of parsed.templates) ownTemplates.set(server, list);
				continue;
			}
			const servers = new Set([...parsed.resources.keys(), ...parsed.templates.keys()]);
			for (const server of servers) {
				if (owners.has(server)) continue;
				remote.set(server, parsed.resources.get(server) ?? []);
				remoteTemplates.set(server, parsed.templates.get(server) ?? []);
				owners.set(server, row.site_id);
			}
		}
		this.remoteCache = remote;
		this.remoteTemplates = remoteTemplates;
		this.remoteOwners = owners;
		this.ownRowCache = own;
		this.ownRowTemplates = ownTemplates;
		return signature;
	}

	/** Local server names this host serves (connected clients). */
	private localServerNames(): string[] {
		return [...this.clients].filter(([, c]) => c.isConnected()).map(([name]) => name);
	}

	private getIndex(): ResourcePathIndex {
		this.kickClientSync();
		const hostSig = this.readHostInventories();
		const localNames = this.localServerNames();
		const signature = `${this.localVersion}\u0003${localNames.join(",")}\u0003${hostSig}`;
		if (signature === this.indexSignature) return this.index;

		const entries: ResourcePathEntry[] = [];
		const meta = new Map<string, InventoryResource>();
		const servers = new Set<string>();
		const templates = new Map<string, InventoryTemplate[]>();
		const add = (
			serverName: string,
			list: InventoryResource[],
			templateList: InventoryTemplate[],
		): void => {
			servers.add(serverName);
			if (templateList.length > 0) templates.set(serverName, templateList);
			for (const r of list) {
				entries.push({ serverName, uri: r.uri });
				meta.set(resourceIndexKey(serverName, r.uri), r);
			}
		};
		const local = new Set(localNames);
		for (const serverName of localNames) {
			// Not yet listed live (fresh client): fall back to this host's own synced row.
			const live = this.localInventory.get(serverName);
			add(
				serverName,
				live?.resources ?? this.ownRowCache.get(serverName) ?? [],
				live?.templates ?? this.ownRowTemplates.get(serverName) ?? [],
			);
		}
		for (const [serverName, list] of this.remoteCache) {
			if (local.has(serverName)) continue;
			add(serverName, list, this.remoteTemplates.get(serverName) ?? []);
		}

		this.index = buildResourcePathIndex(entries, servers);
		this.resourceMeta = meta;
		this.templates = templates;
		this.indexSignature = signature;
		this.builtAt = new Date();
		return this.index;
	}

	private compileTemplate(uriTemplate: string): UriTemplate | null {
		if (this.compiledTemplates.has(uriTemplate)) {
			return this.compiledTemplates.get(uriTemplate) ?? null;
		}
		let compiled: UriTemplate | null = null;
		try {
			compiled = new UriTemplate(uriTemplate);
		} catch {
			// A malformed template never matches.
		}
		this.compiledTemplates.set(uriTemplate, compiled);
		return compiled;
	}

	/**
	 * Resolve a path absent from the static index against the owning server's
	 * resource templates: the path is inverted into candidate URIs, and the
	 * first candidate that both round-trips to the same path and matches an
	 * advertised RFC 6570 template is read on demand (#519).
	 */
	private resolveTemplatePath(p: string): ResourcePathEntry | undefined {
		const parts = p.split("/").filter(Boolean);
		if (parts.length < 4) return undefined;
		const serverSeg = parts[0] as string;
		for (const [serverName, templates] of this.templates) {
			if (encodeResourcePathSegment(serverName) !== serverSeg) continue;
			for (const uri of candidateUrisForSegments(parts.slice(1))) {
				if (resourceUriToRelativePath(serverName, uri) !== p) continue;
				for (const template of templates) {
					if (this.compileTemplate(template.uriTemplate)?.match(uri)) {
						return { serverName, uri };
					}
				}
			}
		}
		return undefined;
	}

	// ─── Path helpers ────────────────────────────────────────────────

	private normalize(path: string): string {
		const normalized = posix.normalize(path.startsWith("/") ? path : `/${path}`);
		return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
	}

	private display(path: string): string {
		return path === "/" ? this.mountPoint : `${this.mountPoint}${path}`;
	}

	private lookup(path: string): ResourcePathEntry {
		const p = this.normalize(path);
		const index = this.getIndex();
		const entry = index.byPath.get(p);
		if (entry) return entry;
		if (index.dirs.has(p)) {
			throw fsError("EISDIR", `illegal operation on a directory, read '${this.display(p)}'`);
		}
		const templated = this.resolveTemplatePath(p);
		if (templated) return templated;
		throw fsError("ENOENT", `no such file or directory, open '${this.display(p)}'`);
	}

	// ─── Content ─────────────────────────────────────────────────────

	/** Fetch one resource's content, locally or via relay, through the short cache. */
	private fetchContent(entry: ResourcePathEntry): Promise<ResourceContent> {
		const key = resourceIndexKey(entry.serverName, entry.uri);
		const cached = this.contentCache.get(key);
		if (cached && Date.now() - cached.at < this.cacheTtlMs) return Promise.resolve(cached.content);
		const pending = this.inflight.get(key);
		if (pending) return pending;
		const run = (async () => {
			const client = this.clients.get(entry.serverName);
			let content: ResourceContent;
			if (client?.isConnected()) {
				this.attach(entry.serverName, client);
				content = await client.readResource(entry.uri);
			} else if (this.remoteReader) {
				content = await this.remoteReader(
					entry.serverName,
					entry.uri,
					this.remoteOwners.get(entry.serverName),
				);
			} else {
				throw fsError("EIO", `MCP server "${entry.serverName}" is not reachable from this host`);
			}
			if (this.cacheTtlMs > 0) this.contentCache.set(key, { at: Date.now(), content });
			return content;
		})().finally(() => this.inflight.delete(key));
		this.inflight.set(key, run);
		return run;
	}

	private async readEntry(path: string): Promise<ResourceContent> {
		const entry = this.lookup(path);
		try {
			return await this.fetchContent(entry);
		} catch (error) {
			if ((error as { code?: string }).code) throw error;
			throw fsError("EIO", `failed to read MCP resource ${entry.uri}: ${formatError(error)}`);
		}
	}

	async readFile(path: string, options?: ReadFileOptions | BufferEncoding): Promise<string> {
		const content = await this.readEntry(path);
		const encoding = typeof options === "string" ? options : (options?.encoding ?? "utf8");
		if (!content.isBinary && (encoding === "utf8" || encoding === "utf-8")) return content.content;
		const bytes = contentBytes(content);
		// Binary resources read as a latin1 "binary string" (1 char = 1 byte),
		// the same representation the VFS holds for hydrated binary files.
		if (content.isBinary && (encoding === "utf8" || encoding === "utf-8")) {
			return bytes.toString("latin1");
		}
		return bytes.toString(encoding === "binary" ? "latin1" : (encoding as BufferEncoding));
	}

	async readFileBytes(path: string): Promise<ByteString> {
		const content = await this.readEntry(path);
		return contentBytes(content).toString("latin1") as unknown as ByteString;
	}

	async readFileBuffer(path: string): Promise<Uint8Array> {
		const content = await this.readEntry(path);
		return new Uint8Array(contentBytes(content));
	}

	// ─── Metadata ────────────────────────────────────────────────────

	async exists(path: string): Promise<boolean> {
		const p = this.normalize(path);
		const index = this.getIndex();
		return index.byPath.has(p) || index.dirs.has(p) || this.resolveTemplatePath(p) !== undefined;
	}

	async stat(path: string): Promise<FsStat> {
		const p = this.normalize(path);
		const index = this.getIndex();
		const entry =
			index.byPath.get(p) ?? (index.dirs.has(p) ? undefined : this.resolveTemplatePath(p));
		if (entry) {
			const meta = this.resourceMeta.get(resourceIndexKey(entry.serverName, entry.uri));
			return {
				isFile: true,
				isDirectory: false,
				isSymbolicLink: false,
				mode: 0o444,
				size: meta?.size ?? 0,
				mtime: this.builtAt,
			};
		}
		if (index.dirs.has(p)) {
			return {
				isFile: false,
				isDirectory: true,
				isSymbolicLink: false,
				mode: 0o555,
				size: 0,
				mtime: this.builtAt,
			};
		}
		throw fsError("ENOENT", `no such file or directory, stat '${this.display(p)}'`);
	}

	lstat(path: string): Promise<FsStat> {
		return this.stat(path);
	}

	async readdir(path: string): Promise<string[]> {
		const p = this.normalize(path);
		const index = this.getIndex();
		const children = index.dirs.get(p);
		if (children) return [...children];
		if (index.byPath.has(p)) {
			throw fsError("ENOTDIR", `not a directory, scandir '${this.display(p)}'`);
		}
		throw fsError("ENOENT", `no such file or directory, scandir '${this.display(p)}'`);
	}

	async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
		const p = this.normalize(path);
		const names = await this.readdir(p);
		const index = this.getIndex();
		return names.map((name) => {
			const child = p === "/" ? `/${name}` : `${p}/${name}`;
			const isDirectory = index.dirs.has(child);
			return { name, isFile: !isDirectory, isDirectory, isSymbolicLink: false };
		});
	}

	getAllPaths(): string[] {
		const index = this.getIndex();
		return [...index.dirs.keys(), ...index.byPath.keys()];
	}

	resolvePath(base: string, path: string): string {
		return posix.resolve(base, path);
	}

	async realpath(path: string): Promise<string> {
		const p = this.normalize(path);
		if (!(await this.exists(p))) {
			throw fsError("ENOENT", `no such file or directory, realpath '${this.display(p)}'`);
		}
		return p;
	}

	/** This filesystem has no links. */
	async resolveLinks(path: string): Promise<string> {
		return this.normalize(path);
	}

	async readlink(path: string): Promise<string> {
		throw fsError("EINVAL", `invalid argument, readlink '${this.display(this.normalize(path))}'`);
	}

	// ─── Mutators: all EROFS ─────────────────────────────────────────

	private readOnlyError(op: string, path: string): Error {
		return fsError("EROFS", `read-only file system, ${op} '${this.display(this.normalize(path))}'`);
	}

	async writeFile(
		path: string,
		_content: FileContent,
		_options?: WriteFileOptions | BufferEncoding,
	): Promise<void> {
		throw this.readOnlyError("write", path);
	}

	async appendFile(
		path: string,
		_content: FileContent,
		_options?: WriteFileOptions | BufferEncoding,
	): Promise<void> {
		throw this.readOnlyError("append", path);
	}

	async mkdir(path: string, _options?: MkdirOptions): Promise<void> {
		throw this.readOnlyError("mkdir", path);
	}

	async rm(path: string, _options?: RmOptions): Promise<void> {
		throw this.readOnlyError("rm", path);
	}

	async cp(_src: string, dest: string, _options?: CpOptions): Promise<void> {
		throw this.readOnlyError("cp", dest);
	}

	async mv(src: string, _dest: string): Promise<void> {
		throw this.readOnlyError("rename", src);
	}

	async chmod(path: string, _mode: number): Promise<void> {
		throw this.readOnlyError("chmod", path);
	}

	async symlink(_target: string, linkPath: string): Promise<void> {
		throw this.readOnlyError("symlink", linkPath);
	}

	async link(_existingPath: string, newPath: string): Promise<void> {
		throw this.readOnlyError("link", newPath);
	}

	async utimes(path: string, _atime: Date, _mtime: Date): Promise<void> {
		throw this.readOnlyError("utime", path);
	}
}

// ─── Relay-backed remote reads ──────────────────────────────────────

export interface RelayResourceReaderDeps {
	db: Database;
	siteId: string;
	topologyRole?: TopologyRole;
	/** Per-read deadline. Default 30s. */
	timeoutMs?: number;
	pollIntervalMs?: number;
}

/**
 * Build a {@link RemoteResourceReader} that relays `resource_read` (with
 * `server_name`) to the host owning the server and awaits its durable
 * response, mirroring how remote MCP proxy commands relay `tool_call`.
 */
export function createRelayResourceReader(deps: RelayResourceReaderDeps): RemoteResourceReader {
	const timeoutMs = deps.timeoutMs ?? 30_000;
	const pollIntervalMs = deps.pollIntervalMs ?? 100;
	return async (serverName, uri, ownerSiteId) => {
		const routing = findEligibleHosts(deps.db, serverName, deps.siteId);
		if (!routing.ok) {
			throw fsError("EIO", `no remote host serves MCP server "${serverName}": ${routing.error}`);
		}
		const target =
			routing.hosts.find((h) => h.site_id === ownerSiteId) ??
			(routing.hosts[0] as (typeof routing.hosts)[0]);
		const routed = routeRelayRequest(deps.db, {
			targetSiteId: target.site_id,
			sourceSiteId: deps.siteId,
			kind: "resource_read",
			payload: JSON.stringify({
				resource_uri: uri,
				server_name: serverName,
				timeout_ms: timeoutMs,
			}),
			timeoutMs,
			topologyRole: deps.topologyRole,
		});
		if (routed.path === "error") {
			throw fsError(
				"EIO",
				`failed to relay resource read to ${target.host_name}: ${routed.reason}`,
			);
		}
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const entry = readDurableResponseEntry(deps.db, routed.id, deps.siteId);
			if (entry) {
				entry.settle();
				if (entry.kind === "error") {
					let message = entry.payload;
					try {
						message = (JSON.parse(entry.payload) as { error?: string }).error ?? entry.payload;
					} catch {
						// keep raw payload
					}
					throw fsError("EIO", `remote resource read failed on ${target.host_name}: ${message}`);
				}
				const result = parseJsonSafe(resultPayloadSchema, entry.payload, "resource_read result");
				if (!result.ok) throw fsError("EIO", `invalid resource_read response: ${result.error}`);
				if (result.value.exit_code !== 0) {
					throw fsError("EIO", `remote resource read failed: ${result.value.stderr}`);
				}
				return decodeResourceReadStdout(uri, result.value.stdout);
			}
			await new Promise((r) => setTimeout(r, pollIntervalMs));
		}
		throw fsError("ETIMEDOUT", `timed out reading ${uri} from ${target.host_name}`);
	};
}

/**
 * Decode the `stdout` of a `resource_read` result. A host that understands
 * `server_name` answers with a {@link resourceReadResultSchema} envelope,
 * recognised by its versioned sentinel field. A host that predates named reads
 * strips `server_name`, scans its clients, and answers with the raw resource
 * text — which can itself be JSON. Anything that is not a valid sentinel-marked
 * envelope is therefore that raw text, returned as-is.
 */
export function decodeResourceReadStdout(uri: string, stdout: string): ResourceContent {
	const envelope = parseEnvelope(stdout);
	if (!envelope) return { uri, content: stdout, isBinary: false };
	return {
		uri: envelope.uri,
		content: envelope.content,
		isBinary: envelope.isBinary,
		...(envelope.mimeType ? { mimeType: envelope.mimeType } : {}),
	};
}

function parseEnvelope(stdout: string) {
	let raw: unknown;
	try {
		raw = JSON.parse(stdout);
	} catch {
		return null;
	}
	if (
		typeof raw !== "object" ||
		raw === null ||
		(raw as Record<string, unknown>)[RESOURCE_READ_ENVELOPE_MARKER] !== 1
	) {
		return null;
	}
	const parsed = resourceReadResultSchema.safeParse(raw);
	return parsed.success ? parsed.data : null;
}

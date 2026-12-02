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
import {
	formatError,
	parseJsonSafe,
	RESOURCE_READ_ENVELOPE_MARKER,
	resourceReadResultSchema,
	resultPayloadSchema,
} from "@bound/shared";
import type {
	BufferEncoding,
	ByteString,
	CpOptions,
	FileContent,
	FsStat,
	IFileSystem,
	MkdirOptions,
	RmOptions,
} from "just-bash";
import type { MCPClient, Resource, ResourceContent } from "./mcp-client";
import {
	buildResourcePathIndex,
	MCP_RESOURCE_MOUNT,
	type ResourcePathEntry,
	type ResourcePathIndex,
	resourceIndexKey,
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

/** Parse one host row's `mcp_capabilities` into per-server resource inventories. */
function parseCapabilityResources(raw: string | null): Map<string, InventoryResource[]> {
	const out = new Map<string, InventoryResource[]>();
	if (!raw) return out;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return out;
	}
	if (!parsed || typeof parsed !== "object") return out;
	for (const [server, capability] of Object.entries(parsed as Record<string, unknown>)) {
		const resources = (capability as { resources?: unknown } | null)?.resources;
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
		out.set(server, list);
	}
	return out;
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
		{ client: MCPClient; generation: number; resources: InventoryResource[] }
	>();
	private readonly pendingRefresh = new Map<string, Promise<void>>();
	private readonly attached = new WeakSet<MCPClient>();
	private readonly subscribed = new WeakMap<MCPClient, Set<string>>();
	private readonly contentCache = new Map<string, CachedContent>();
	private readonly inflight = new Map<string, Promise<ResourceContent>>();

	private localVersion = 0;
	private remoteSignature = "";
	private remoteCache = new Map<string, InventoryResource[]>();
	private remoteOwners = new Map<string, string>();
	private ownRowCache = new Map<string, InventoryResource[]>();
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
		client.onResourcesListChanged?.(() => {
			if (this.clients.get(serverName) !== client) return;
			this.invalidateServer(serverName);
			void this.refreshServer(serverName).then(async () => {
				try {
					await this.onLocalInventoryChanged?.(serverName);
				} catch (error) {
					this.logger?.warn("[mcp-resources] inventory republish failed", {
						server: serverName,
						error: formatError(error),
					});
				}
			});
		});
		client.onResourceUpdated?.((uri) => {
			this.contentCache.delete(resourceIndexKey(serverName, uri));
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
			if (!caps || caps.resources) {
				try {
					resources = toInventory(await client.listResources());
				} catch (error) {
					this.logger?.warn("[mcp-resources] listResources failed", {
						server: serverName,
						error: formatError(error),
					});
				}
			}
			this.localInventory.set(serverName, {
				client,
				generation: connectionGeneration(client),
				resources,
			});
			this.localVersion++;
			if ((caps?.resources as { subscribe?: boolean } | undefined)?.subscribe) {
				await this.subscribeAll(client, resources);
			}
		})().finally(() => this.pendingRefresh.delete(serverName));
		this.pendingRefresh.set(serverName, run);
		return run;
	}

	private async subscribeAll(client: MCPClient, resources: InventoryResource[]): Promise<void> {
		let set = this.subscribed.get(client);
		if (!set) {
			set = new Set();
			this.subscribed.set(client, set);
		}
		for (const r of resources) {
			if (set.has(r.uri)) continue;
			set.add(r.uri);
			try {
				await client.subscribeResource(r.uri);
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
		const owners = new Map<string, string>();
		const own = new Map<string, InventoryResource[]>();
		for (const row of rows) {
			const parsed = parseCapabilityResources(row.mcp_capabilities);
			if (row.site_id === this.siteId) {
				for (const [server, list] of parsed) own.set(server, list);
				continue;
			}
			for (const [server, list] of parsed) {
				if (remote.has(server)) continue;
				remote.set(server, list);
				owners.set(server, row.site_id);
			}
		}
		this.remoteCache = remote;
		this.remoteOwners = owners;
		this.ownRowCache = own;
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
		const add = (serverName: string, list: InventoryResource[]): void => {
			servers.add(serverName);
			for (const r of list) {
				entries.push({ serverName, uri: r.uri });
				meta.set(resourceIndexKey(serverName, r.uri), r);
			}
		};
		const local = new Set(localNames);
		for (const serverName of localNames) {
			// Not yet listed live (fresh client): fall back to this host's own synced row.
			const live = this.localInventory.get(serverName);
			add(serverName, live?.resources ?? this.ownRowCache.get(serverName) ?? []);
		}
		for (const [serverName, list] of this.remoteCache) {
			if (local.has(serverName)) continue;
			add(serverName, list);
		}

		this.index = buildResourcePathIndex(entries, servers);
		this.resourceMeta = meta;
		this.indexSignature = signature;
		this.builtAt = new Date();
		return this.index;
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
		return index.byPath.has(p) || index.dirs.has(p);
	}

	async stat(path: string): Promise<FsStat> {
		const p = this.normalize(path);
		const index = this.getIndex();
		const entry = index.byPath.get(p);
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

	async createExclusive(path: string): Promise<void> {
		throw this.readOnlyError("open", path);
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

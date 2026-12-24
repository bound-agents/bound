import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import {
	EVENTS_NOTIFICATION_METHODS,
	eventsClientExtension,
	serverAdvertisesEvents,
} from "@bound/platforms";
import { createLogger, type Logger, mcpSdkOptions } from "@bound/shared";
import type {
	LoggingLevel,
	OAuthClientProvider,
	Prompt,
	Resource,
	ResourceTemplateType,
	Root,
	ServerCapabilities,
	Tool,
} from "@modelcontextprotocol/client";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
	type Skill as McpSkill,
	type SkillFile as McpSkillFile,
	SKILLS_EXTENSION_ID,
	SkillsClient,
} from "@modelcontextprotocol/client/ext/skills";
/**
 * MCP Client for connecting to and managing external MCP servers.
 * Implements lifecycle management per spec §7.2.
 */
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { z } from "zod";
import { McpOAuthProvider } from "./mcp-auth/oauth-provider";
import { BmsClientTransport, type BmsSubprocessSpawner } from "./mcp-bms-transport";
import type { McpElicitationHandler } from "./mcp-elicitation";
import {
	createInMemoryMcpTaskRefStore,
	type McpTaskRef,
	type McpTaskRefStore,
	McpTaskRunner,
	type McpTaskStatusUpdate,
} from "./mcp-tasks";

/** One `notifications/progress` update for an in-flight MCP request. */
export interface McpProgressUpdate {
	progress: number;
	total?: number;
	message?: string;
}

/**
 * Per-request options for MCP calls. `signal` cancels the request: the SDK
 * rejects the pending call and sends `notifications/cancelled` upstream.
 * `onProgress` attaches a `_meta.progressToken` and receives the server's
 * `notifications/progress` updates; progress also resets the request timeout.
 */
export interface McpRequestOptions {
	signal?: AbortSignal;
	onProgress?: (update: McpProgressUpdate) => void;
	/** Receives MCP Tasks state transitions for a task-backed tool call (#516). */
	onTaskStatus?: (update: McpTaskStatusUpdate) => void;
	/**
	 * Thread the call runs for — recorded on persisted task references (#516)
	 * and used to attribute server-initiated `elicitation/create` requests (#525).
	 */
	threadId?: string;
}

function toSdkRequestOptions(options: McpRequestOptions): {
	signal?: AbortSignal;
	onprogress?: (progress: { progress: number; total?: number; message?: string }) => void;
	resetTimeoutOnProgress?: boolean;
} {
	const { signal, onProgress } = options;
	return {
		...(signal && { signal }),
		...(onProgress && {
			onprogress: (progress: { progress: number; total?: number; message?: string }) => {
				onProgress({
					progress: progress.progress,
					...(typeof progress.total === "number" && { total: progress.total }),
					...(typeof progress.message === "string" && { message: progress.message }),
				});
			},
			resetTimeoutOnProgress: true,
		}),
	};
}

export interface MCPServerConfig {
	name: string;
	command?: string;
	args?: string[];
	/**
	 * Extra environment variables for a stdio server. The SDK transport layers
	 * these over its safe inherited default set (PATH, HOME, USER, …), so a
	 * config entry adds or overrides variables without leaking the full host
	 * environment into the child process.
	 */
	env?: Record<string, string>;
	url?: string;
	transport: "stdio" | "http" | "bms" | "builtin";
	/** Guest working directory of a `bms` server (#467). */
	cwd?: string;
	/** Guest networking of a `bms` server's VM (#467); default `deny`. */
	network?: "deny" | "allow";
	/** Runtimes installed into a `bms` server's persistent guest root before it spawns (#817). */
	runtimes?: string[];
	headers?: Record<string, string>;
	allow_tools?: string[];
	confirm?: string[];
	/**
	 * OAuth 2.1 authorization-code + PKCE config for an http MCP server (MCP
	 * OAuth RFC docs/design/specs/2026-09-21-mcp-oauth.md, R-MO1). Its presence
	 * switches the server onto the provider-driven auth path; its absence leaves
	 * the server on the static-`headers` bearer path unchanged (R-MO2).
	 * `client_secret` is an owner-host secret and never syncs (R-MO4).
	 */
	auth?: {
		type: "oauth";
		scopes?: string[];
		client_id?: string;
		client_secret?: string;
	};
	/**
	 * The v2 SDK OAuth provider wired into the http transport when `auth` is
	 * present (R-MO2). Constructed by the connect site (which holds the db +
	 * token store) and injected here so `MCPClient` stays free of custody
	 * concerns. Servers without `auth` leave this unset and keep exact current
	 * transport behavior.
	 */
	authProvider?: OAuthClientProvider;
	/**
	 * Base fetch for the http transport; defaults to `globalThis.fetch`. Not a
	 * config-file field: injected programmatically (tests). When `authProvider`
	 * is a bound `McpOAuthProvider` it is wrapped by `observeFetch` (#318).
	 */
	fetch?: typeof fetch;
	/**
	 * Minimum severity to request from the server via `logging/setLevel` after
	 * every (re)connect. Sent only when the server advertises
	 * `capabilities.logging`; unset leaves the server's own default in place.
	 * Server log entries (`notifications/message`) are forwarded to Bound's
	 * structured logger regardless of this setting.
	 */
	log_level?: LoggingLevel;
	/**
	 * Host directories exposed to the server through MCP Roots. When set (even
	 * to an empty list) the client advertises `capabilities.roots.listChanged`,
	 * answers `roots/list` with these paths as `file://` URIs, and emits
	 * `notifications/roots/list_changed` when {@link MCPClient.setRoots} changes
	 * them. Unset leaves the roots capability unadvertised.
	 */
	roots?: string[];
	/**
	 * Answers server-initiated `elicitation/create` requests (#525). When set,
	 * the client advertises `capabilities.elicitation` (form and url modes).
	 * Not a config-file field: injected programmatically by the connect site.
	 */
	elicitationHandler?: McpElicitationHandler;
}

/**
 * Convert host directory paths into MCP `Root` entries: absolute `file://`
 * URIs (via `pathToFileURL`, so Windows drive paths and reserved characters
 * encode correctly) named after the directory. Duplicates collapse to the
 * first occurrence.
 */
export function toMcpRoots(paths: readonly string[]): Root[] {
	const seen = new Set<string>();
	const roots: Root[] = [];
	for (const path of paths) {
		const uri = pathToFileURL(path).href;
		if (seen.has(uri)) continue;
		seen.add(uri);
		const name = basename(path);
		roots.push(name ? { uri, name } : { uri });
	}
	return roots;
}

/** The guest directory every BMS-jailed server sees as its default MCP root (#467). */
const BMS_MCP_DEFAULT_ROOT = "/home/user";

/**
 * MCP `Root` entries for guest (POSIX) paths of a BMS-jailed server. Unlike
 * {@link toMcpRoots} these never pass through the host's path rules, so a
 * Windows host still advertises `file:///home/user`.
 */
export function toGuestMcpRoots(paths: readonly string[]): Root[] {
	const seen = new Set<string>();
	const roots: Root[] = [];
	for (const path of paths) {
		const absolute = path.startsWith("/") ? path : `/${path}`;
		const uri = `file://${absolute.split("/").map(encodeURIComponent).join("/")}`;
		if (seen.has(uri)) continue;
		seen.add(uri);
		const name = absolute.split("/").filter(Boolean).at(-1);
		roots.push(name ? { uri, name } : { uri });
	}
	return roots;
}

/** Default idle period after which a BMS-jailed server's session (and VM) is parked. */
const BMS_MCP_DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;

export type { Prompt, Resource, ResourceTemplateType as ResourceTemplate, Tool };

interface ToolResultImage {
	media_type: string;
	data: string;
}

/**
 * Inline binary resource extracted from an MCP tool result. The MCP `resource`
 * content type carries either text (handled inline) or a base64 blob (handled
 * here). Image-mime blobs are routed into `images` for visual rendering;
 * everything else lands here so the call site can persist the bytes (e.g.
 * write to the files table) and emit a file_ref document block.
 */
interface ToolResultDocument {
	media_type: string;
	data: string;
	uri?: string;
}

/**
 * MCP `resource_link` content type — a pointer to a resource without
 * inlining its bytes. Passed through as a structured text annotation that
 * names the resource's read-only `/mcp/<server>/...` VFS path.
 */
interface ToolResultResourceLink {
	uri: string;
	name?: string;
	mimeType?: string;
	description?: string;
}

export interface ToolResult {
	content: string;
	images?: ToolResultImage[];
	documents?: ToolResultDocument[];
	resourceLinks?: ToolResultResourceLink[];
	/** The raw `structuredContent` payload, when the server returned one. */
	structuredContent?: unknown;
	/**
	 * Why `structuredContent` failed the tool's advertised `outputSchema`. The
	 * payload is still delivered; the mismatch is annotated in `content`.
	 */
	outputSchemaError?: string;
	isError?: boolean;
}

const IMAGE_MIME_PREFIX = "image/";

const logger = createLogger("@bound/agent", "mcp-client");

/** Why a paginated `<x>/list` walk stopped before the server ran out of pages. */
type ListTruncationReason = "repeated_cursor" | "page_limit" | "item_limit";
/** Why a `resources/list` walk stopped before the server ran out of pages. */
type ResourceListTruncationReason = "repeated_cursor" | "page_limit" | "resource_limit";

/** A `resources/list` inventory plus whether pagination stopped early. */
export interface ResourceListing {
	resources: Resource[];
	truncated: boolean;
	reason?: ResourceListTruncationReason;
}

/** Any paginated `<x>/list` result: items plus whether pagination stopped early. */
export interface PaginatedListing<T> {
	items: T[];
	truncated: boolean;
	reason?: ListTruncationReason;
}

/** Ceiling on items collected across all pages of one `<x>/list` walk. */
export const MAX_LIST_ITEMS = 10_000;
/** Ceiling on pages walked for one `<x>/list` inventory. */
export const MAX_LIST_PAGES = 200;

/**
 * Walk every page of a cursor-paginated MCP `<x>/list` method. A repeated
 * cursor (a server looping), the page ceiling, or the item ceiling stops the
 * walk; each early stop is logged and reported through `truncated`/`reason`
 * so a partial inventory is never mistaken for the whole one.
 */
export async function walkPaginatedList<T>(
	method: string,
	server: string,
	fetchPage: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string }>,
	log: Pick<Logger, "warn"> = logger,
): Promise<PaginatedListing<T>> {
	const items: T[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; page < MAX_LIST_PAGES; page++) {
		const result = await fetchPage(cursor);
		items.push(...result.items);
		const next = result.nextCursor;
		if (items.length >= MAX_LIST_ITEMS) {
			const overflow = items.length > MAX_LIST_ITEMS || Boolean(next);
			if (!overflow) return { items, truncated: false };
			log.warn(`${method} stopped at the item ceiling with more pages remaining`, {
				server,
				limit: MAX_LIST_ITEMS,
				pages: page + 1,
			});
			return { items: items.slice(0, MAX_LIST_ITEMS), truncated: true, reason: "item_limit" };
		}
		if (!next) return { items, truncated: false };
		if (seenCursors.has(next)) {
			log.warn(`${method} returned a repeated nextCursor; stopping pagination`, {
				server,
				cursor: next,
				pages: page + 1,
			});
			return { items, truncated: true, reason: "repeated_cursor" };
		}
		seenCursors.add(next);
		cursor = next;
	}
	log.warn(`${method} stopped at the page ceiling with nextCursor still present`, {
		server,
		limit: MAX_LIST_PAGES,
		items: items.length,
	});
	return { items, truncated: true, reason: "page_limit" };
}

/**
 * Forward one MCP `notifications/message` log entry into a structured logger,
 * tagged with the producing server. MCP's eight syslog severities collapse
 * onto the logger's four levels.
 */
export function forwardMcpLogMessage(
	log: Pick<Logger, "debug" | "info" | "warn" | "error">,
	server: string,
	params: unknown,
): void {
	const p = (params ?? {}) as { level?: unknown; logger?: unknown; data?: unknown };
	const level = typeof p.level === "string" ? p.level : "info";
	const fields = {
		server,
		level,
		...(typeof p.logger === "string" && { logger: p.logger }),
		data: p.data,
	};
	const message = "[mcp] server log";
	switch (level) {
		case "debug":
			log.debug(message, fields);
			return;
		case "info":
		case "notice":
			log.info(message, fields);
			return;
		case "warning":
			log.warn(message, fields);
			return;
		default:
			log.error(message, fields);
	}
}

function isImageMime(mime: string | undefined): boolean {
	return typeof mime === "string" && mime.startsWith(IMAGE_MIME_PREFIX);
}

/**
 * Extract text, image, document, and resource-link content from MCP SDK
 * content blocks.
 *
 * Output channels:
 *   - text: joined into `content` (preserves the legacy text-only contract)
 *   - image content: base64 + mime → `images`
 *   - resource (text): inlined into `content`
 *   - resource (blob, image mime): treated as image → `images`
 *   - resource (blob, other mime): bytes → `documents` for file-table persist
 *   - resource_link: structured pointer → `resourceLinks` for passthrough
 *   - audio: base64 + mime → `documents` for file-table persist
 *
 * No silent drops — every recognized MCP content variant lands in some
 * output channel so the call site can decide how to surface it to the model.
 */
export function extractMCPToolResult(
	contentBlocks: Array<Record<string, unknown>>,
): Pick<ToolResult, "content" | "images" | "documents" | "resourceLinks"> {
	const parts: string[] = [];
	const images: ToolResultImage[] = [];
	const documents: ToolResultDocument[] = [];
	const resourceLinks: ToolResultResourceLink[] = [];

	for (const item of contentBlocks) {
		if (item.type === "text") {
			parts.push(item.text as string);
		} else if (item.type === "image") {
			images.push({
				media_type: item.mimeType as string,
				data: item.data as string,
			});
		} else if (item.type === "audio") {
			// Audio rides the binary-resource path: the call site persists the
			// bytes to the files table and emits a file_ref document block.
			if (typeof item.data === "string") {
				const mime = typeof item.mimeType === "string" ? item.mimeType : "audio/octet-stream";
				documents.push({ media_type: mime, data: item.data });
			}
		} else if (item.type === "resource") {
			const r = item.resource as Record<string, unknown>;
			if ("text" in r && typeof r.text === "string") {
				parts.push(r.text);
			} else if ("blob" in r && typeof r.blob === "string") {
				const mime = (r.mimeType as string | undefined) ?? "application/octet-stream";
				const uri = typeof r.uri === "string" ? r.uri : undefined;
				if (isImageMime(mime)) {
					images.push({ media_type: mime, data: r.blob });
				} else {
					documents.push({ media_type: mime, data: r.blob, uri });
				}
			}
		} else if (item.type === "resource_link") {
			// MCP `resource_link` carries a URI pointing at a resource, plus
			// optional name/mimeType/description metadata. We don't fetch it
			// here — the agent reads it on demand from the read-only `/mcp`
			// VFS mount. This keeps tool_result payloads small and lets the
			// model decide whether the link is worth dereferencing.
			const uri = typeof item.uri === "string" ? item.uri : undefined;
			if (uri) {
				resourceLinks.push({
					uri,
					name: typeof item.name === "string" ? item.name : undefined,
					mimeType: typeof item.mimeType === "string" ? item.mimeType : undefined,
					description: typeof item.description === "string" ? item.description : undefined,
				});
			}
		}
	}

	return {
		content: parts.join("\n"),
		images: images.length > 0 ? images : undefined,
		documents: documents.length > 0 ? documents : undefined,
		resourceLinks: resourceLinks.length > 0 ? resourceLinks : undefined,
	};
}

export interface ResourceContent {
	uri: string;
	mimeType?: string;
	/**
	 * The resource payload. For text resources this is the literal UTF-8
	 * text; for binary resources this is base64-encoded bytes (so callers
	 * can persist it directly into the `files` table without a re-encode).
	 * Use `isBinary` to distinguish — the field is collapsed because the
	 * MCP wire shape carries either `text` xor `blob` per content item, and
	 * callers usually only care about one branch at a time.
	 */
	content: string;
	isBinary: boolean;
}

export interface PromptResult {
	messages: Array<{ role: string; content: string }>;
	/** Image blocks across every prompt message, in message order. */
	images?: ToolResultImage[];
	/** Audio and binary resource blocks, persisted like tool-result documents. */
	documents?: ToolResultDocument[];
	resourceLinks?: ToolResultResourceLink[];
}

/** Target of a `completion/complete` request. */
export type CompletionReference =
	{ type: "ref/prompt"; name: string } | { type: "ref/resource"; uri: string };

export interface CompletionResult {
	values: string[];
	total?: number;
	hasMore?: boolean;
}

/** Bound on best-effort `resources/unsubscribe` calls during a graceful disconnect. */
const UNSUBSCRIBE_ON_DISCONNECT_TIMEOUT_MS = 2000;

const outputSchemaValidator = new AjvJsonSchemaValidator();
type OutputSchema = Parameters<AjvJsonSchemaValidator["getValidator"]>[0];

/**
 * Validate `structuredContent` against a tool's `outputSchema`. Returns the
 * mismatch (or compile failure) message, or `undefined` when it conforms.
 */
function validateStructuredContent(schema: unknown, value: unknown): string | undefined {
	try {
		const result = outputSchemaValidator.getValidator(schema as OutputSchema)(value);
		return result.valid ? undefined : result.errorMessage;
	} catch (error) {
		return `outputSchema could not be compiled: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/** JSON serialization with sorted object keys, for order-insensitive equality. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/** True when `text` is exactly a JSON serialization of `value`. */
function isSerializationOf(text: string, value: unknown): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return false;
	}
	return canonicalJson(parsed) === canonicalJson(value);
}

/** Listener for `notifications/resources/list_changed`. */
export type ResourceListChangedListener = () => void;
/** Listener for `notifications/resources/updated`; receives the updated URI. */
export type ResourceUpdatedListener = (uri: string) => void;
/**
 * Listener for `notifications/events/*` (SEP-3415) stream messages. `params`
 * is the raw notification payload; the consumer validates it.
 */
export type EventsNotificationListener = (method: string, params: unknown) => void;

/** Permissive params schema: the events consumer validates per method. */
const passthroughParams = z.object({}).passthrough();

type SdkCallToolResult = Awaited<ReturnType<Client["callTool"]>>;

/**
 * MCPClient manages connections to external MCP servers using the real MCP SDK.
 */
/** The slice of an SDK `McpServer`/`Server` the in-process transport drives. */
export interface InProcessMcpServer {
	connect(transport: InMemoryTransport): Promise<void>;
	close(): Promise<void>;
}

/** Builds a fresh in-process server per connection (#167). */
export type InProcessMcpServerFactory = () => InProcessMcpServer;

export class MCPClient {
	private serverConfig: MCPServerConfig;
	private client: Client;
	private connected = false;
	private connectionGeneration = 0;
	private readonly resourceListListeners = new Set<ResourceListChangedListener>();
	private readonly resourceUpdatedListeners = new Set<ResourceUpdatedListener>();
	private readonly toolListListeners = new Set<() => void>();
	private readonly promptListListeners = new Set<() => void>();
	private readonly eventsListeners = new Set<EventsNotificationListener>();
	/** URIs subscribed on the current session; released on graceful disconnect. */
	private readonly subscriptions = new Set<string>();
	/** Last `tools/list` inventory, for client-side `outputSchema` validation. */
	private toolsByName = new Map<string, Tool>();
	/** SEP-2640 skills client bound to {@link client}; rebuilt when reconnect swaps the SDK client. */
	private skillsClient: { sdk: Client; skills: SkillsClient } | null = null;
	/** MCP Tasks session for the live connection (#516); rebuilt on every connect. */
	private taskRunner: McpTaskRunner | undefined;
	private readonly taskRefStore: McpTaskRefStore;
	/** Threads of in-flight `callTool`s, newest last, for elicitation attribution. */
	private readonly activeCallThreads: string[] = [];
	/** Starts the guest program for a `bms` server (#467). */
	private readonly bmsSpawn: BmsSubprocessSpawner | undefined;
	/** Builds the in-process server for a `builtin` server (#167). */
	private readonly inProcessServer: InProcessMcpServerFactory | undefined;
	/** The live in-process server instance, closed on disconnect. */
	private inProcessInstance: InProcessMcpServer | null = null;
	/** Idle period before a `bms` session is parked; 0 disables parking. */
	private readonly idleTimeoutMs: number;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	/**
	 * A `bms` session closed while idle (or its program exited): the client
	 * still counts as connected and the next request respawns the server.
	 */
	private parked = false;
	private waking: Promise<void> | null = null;
	private inflight = 0;
	private closingIntentionally = false;

	private readonly log: Logger;

	constructor(
		serverConfig: MCPServerConfig,
		options: {
			logger?: Logger;
			taskRefStore?: McpTaskRefStore;
			/** Guest program spawner for `transport: "bms"` (#467). */
			bmsSpawn?: BmsSubprocessSpawner;
			/** In-process server factory for `transport: "builtin"` (#167). */
			inProcessServer?: InProcessMcpServerFactory;
			/** Idle period before a `bms` session is parked (default 10 min; 0 = never). */
			idleTimeoutMs?: number;
		} = {},
	) {
		this.serverConfig = serverConfig;
		this.log = options.logger ?? logger;
		this.taskRefStore = options.taskRefStore ?? createInMemoryMcpTaskRefStore();
		this.bmsSpawn = options.bmsSpawn;
		this.inProcessServer = options.inProcessServer;
		this.idleTimeoutMs = options.idleTimeoutMs ?? BMS_MCP_DEFAULT_IDLE_TIMEOUT_MS;
		this.client = this.createSdkClient();
	}

	/** True for a BMS-jailed server (#467). */
	isBms(): boolean {
		return this.serverConfig.transport === "bms";
	}

	/** True while a `bms` session is parked after idling; the next request respawns it. */
	isParked(): boolean {
		return this.parked && !this.connected;
	}

	private clearIdleTimer(): void {
		if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	private armIdleTimer(): void {
		if (!this.isBms() || this.idleTimeoutMs <= 0) return;
		this.clearIdleTimer();
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			void this.parkIdle();
		}, this.idleTimeoutMs);
		(this.idleTimer as { unref?: () => void }).unref?.();
	}

	/** Close an idle `bms` session so its VM can stop; busy sessions are re-armed. */
	private async parkIdle(): Promise<void> {
		if (!this.connected) return;
		if (this.inflight > 0 || this.subscriptions.size > 0 || this.waking) {
			this.armIdleTimer();
			return;
		}
		try {
			await this.disconnect();
		} catch (error) {
			this.log.warn("[mcp-bms] idle disconnect failed", {
				server: this.serverConfig.name,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		this.parked = true;
		this.log.info("[mcp-bms] parked idle server", { server: this.serverConfig.name });
	}

	/**
	 * Respawn a parked `bms` session before a request (on-demand lifecycle) and
	 * restart its idle timer. A no-op for every other transport.
	 */
	private async wake(): Promise<void> {
		if (!this.isBms()) return;
		if (this.parked && !this.connected) {
			this.waking ??= (async () => {
				try {
					this.client = this.createSdkClient();
					await this.connect();
				} finally {
					this.waking = null;
				}
			})();
			await this.waking;
		}
		this.armIdleTimer();
	}

	/** Run `fn` as an in-flight request: an idle `bms` session is never parked under it. */
	private async track<T>(fn: () => Promise<T>): Promise<T> {
		this.inflight++;
		try {
			return await fn();
		} finally {
			this.inflight--;
			if (this.connected) this.armIdleTimer();
		}
	}

	/**
	 * Build an SDK client with the resource and tool-list notification handlers
	 * installed. Listener sets live on this MCPClient, so they survive {@link reconnect}
	 * swapping the underlying SDK client.
	 */
	private createSdkClient(): Client {
		const advertiseRoots = this.advertisesRoots();
		const elicitationHandler = this.serverConfig.elicitationHandler;
		// Declare the Events extension (SEP-3415) so a server that offers
		// `events/list` / `events/stream` / `events/poll` knows this client
		// consumes them; `supportsEvents()` reads the server's side.
		const client = new Client(
			{ name: "bound", version: "0.0.1" },
			{
				// SDK diagnostics into the structured logger; SDK OTel spans,
				// duration metrics, and `_meta` trace context when telemetry is on.
				...mcpSdkOptions(this.log, { server: this.serverConfig.name }),
				capabilities: {
					...(advertiseRoots ? { roots: { listChanged: true } } : {}),
					...(elicitationHandler ? { elicitation: { form: {}, url: {} } } : {}),
				},
				// SDK 2.5 extensions own `capabilities.extensions[id]` for Events
				// and Skills (SEP-2640); `SkillsClient` drives the skills methods.
				extensions: [eventsClientExtension(), { id: SKILLS_EXTENSION_ID, setup() {} }],
			},
		);
		const serverRequestMethods: string[] = [];
		if (advertiseRoots) {
			serverRequestMethods.push("roots/list");
			client.setRequestHandler("roots/list", () => ({
				roots: this.isBms()
					? toGuestMcpRoots(this.serverConfig.roots ?? [BMS_MCP_DEFAULT_ROOT])
					: toMcpRoots(this.serverConfig.roots ?? []),
			}));
		}
		if (elicitationHandler) {
			serverRequestMethods.push("elicitation/create");
			client.setRequestHandler("elicitation/create", (request, ctx) =>
				elicitationHandler({
					serverName: this.serverConfig.name,
					threadId: this.activeCallThreads.at(-1),
					params: request.params,
					signal: ctx.mcpReq.signal,
				}),
			);
		}
		// SDK 2.5 `use()` middleware around every server-to-client request: the
		// request counts as in flight (an idle `bms` session is never parked while
		// it answers `roots/list` or waits on an elicitation), and a handler
		// failure is logged with its method before the SDK answers the error.
		for (const method of serverRequestMethods) {
			client.use(method, (request, ctx, next) =>
				this.track(async () => {
					try {
						return await next(request, ctx);
					} catch (error) {
						this.log.warn("[mcp] server-to-client request failed", {
							server: this.serverConfig.name,
							method,
							error: error instanceof Error ? error.message : String(error),
						});
						throw error;
					}
				}),
			);
		}
		for (const method of EVENTS_NOTIFICATION_METHODS) {
			client.setNotificationHandler(method, { params: passthroughParams }, (params) => {
				for (const listener of this.eventsListeners) {
					try {
						listener(method, params);
					} catch {
						// A listener failure must not break notification dispatch for others.
					}
				}
			});
		}
		client.setNotificationHandler("notifications/message", (notification) => {
			forwardMcpLogMessage(this.log, this.serverConfig.name, notification.params);
		});
		client.setNotificationHandler("notifications/resources/list_changed", () => {
			for (const listener of this.resourceListListeners) {
				try {
					listener();
				} catch {
					// A listener failure must not break notification dispatch for others.
				}
			}
		});
		client.setNotificationHandler("notifications/resources/updated", (notification) => {
			const uri = (notification.params as { uri?: unknown } | undefined)?.uri;
			if (typeof uri !== "string") return;
			for (const listener of this.resourceUpdatedListeners) {
				try {
					listener(uri);
				} catch {
					// See above.
				}
			}
		});
		client.setNotificationHandler("notifications/tools/list_changed", () => {
			for (const listener of this.toolListListeners) {
				try {
					listener();
				} catch {
					// See above.
				}
			}
		});
		client.setNotificationHandler("notifications/prompts/list_changed", () => {
			for (const listener of this.promptListListeners) {
				try {
					listener();
				} catch {
					// See above.
				}
			}
		});
		return client;
	}

	/** Register a `notifications/resources/list_changed` listener. Returns an unsubscribe. */
	onResourcesListChanged(listener: ResourceListChangedListener): () => void {
		this.resourceListListeners.add(listener);
		return () => this.resourceListListeners.delete(listener);
	}

	/** Register a `notifications/resources/updated` listener. Returns an unsubscribe. */
	onResourceUpdated(listener: ResourceUpdatedListener): () => void {
		this.resourceUpdatedListeners.add(listener);
		return () => this.resourceUpdatedListeners.delete(listener);
	}

	/** Register a `notifications/tools/list_changed` listener. Returns an unsubscribe. */
	onToolsListChanged(listener: () => void): () => void {
		this.toolListListeners.add(listener);
		return () => this.toolListListeners.delete(listener);
	}

	/** Register a `notifications/prompts/list_changed` listener. Returns an unsubscribe. */
	onPromptsListChanged(listener: () => void): () => void {
		this.promptListListeners.add(listener);
		return () => this.promptListListeners.delete(listener);
	}

	/**
	 * Register a listener for `notifications/events/*` stream messages. The
	 * listener set lives on this MCPClient, so it survives {@link reconnect}.
	 * Returns an unsubscribe.
	 */
	onEventsNotification(listener: EventsNotificationListener): () => void {
		this.eventsListeners.add(listener);
		return () => this.eventsListeners.delete(listener);
	}

	/**
	 * True when the connected server advertises `io.modelcontextprotocol/events`
	 * (from `server/discover` on 2026-07-28, else its InitializeResult).
	 */
	supportsEvents(): boolean {
		return this.connected && serverAdvertisesEvents(this.client);
	}

	/**
	 * The live SDK client, for protocol requests outside the typed surface
	 * (`events/list`, `events/stream`, `events/poll`). Read it per request:
	 * {@link reconnect} swaps the instance. `undefined` while disconnected.
	 */
	getSdkClient(): Client | undefined {
		return this.connected ? this.client : undefined;
	}

	private getSkillsClient(): SkillsClient {
		if (this.skillsClient?.sdk !== this.client) {
			this.skillsClient = {
				sdk: this.client,
				skills: new SkillsClient(this.client, { skipInvalid: true }),
			};
		}
		return this.skillsClient.skills;
	}

	/**
	 * True when the connected server declares `io.modelcontextprotocol/skills`
	 * (SEP-2640) in its capabilities.
	 */
	supportsSkills(): boolean {
		if (!this.connected) return false;
		const caps = this.client.getServerCapabilities() as
			(ServerCapabilities & { extensions?: Record<string, unknown> }) | undefined;
		return caps?.extensions?.[SKILLS_EXTENSION_ID] !== undefined;
	}

	/** Every valid `skills/list` entry (invalid entries are skipped, not thrown). */
	async listSkills(): Promise<McpSkill[]> {
		await this.wake();
		if (!this.supportsSkills()) return [];
		return (await this.getSkillsClient().list()).skills;
	}

	/** One skill entry by its `SKILL.md` URI (`skills/get`). */
	async getSkill(uri: string): Promise<McpSkill> {
		return (await this.getSkillsClient().get(uri)).skill;
	}

	/**
	 * Read and verify one file of `skill` (default: its `SKILL.md`). Throws
	 * `SkillVerificationError` when size, digest, or frontmatter checks fail;
	 * `"dynamic"` skills come back with `verified: false`.
	 */
	async readSkillFile(skill: McpSkill, ref?: string): Promise<McpSkillFile> {
		return this.getSkillsClient().read(skill, ref);
	}

	async connect(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		const sdk = this.client;
		const close = () => {
			void sdk.close().catch(() => {});
		};
		signal?.addEventListener("abort", close, { once: true });
		try {
			await this.connectSession(sdk, signal);
			signal?.throwIfAborted();
		} finally {
			signal?.removeEventListener("abort", close);
			if (signal?.aborted) void this.disconnect().catch(() => {});
		}
	}

	private async connectSession(sdk: Client, signal?: AbortSignal): Promise<void> {
		if (this.serverConfig.transport === "bms") {
			const spawn = this.bmsSpawn;
			if (!spawn) {
				throw new Error(
					`Server "${this.serverConfig.name}" uses the bms transport, but no BMS executor is available on this host`,
				);
			}
			if (!this.serverConfig.command) {
				throw new Error(`Server "${this.serverConfig.name}" requires a command for bms transport`);
			}
			const transport = new BmsClientTransport(spawn, {
				serverName: this.serverConfig.name,
				logger: this.log,
			});
			try {
				await sdk.connect(transport, { signal });
				signal?.throwIfAborted();
			} catch (error) {
				// A program that dies during initialize only closes stdout, so the SDK
				// says "Connection closed"; name the exit and the last stderr line.
				const message = transport.describeConnectFailure(error);
				if (error instanceof Error && message !== undefined && message !== error.message) {
					throw new Error(message, { cause: error });
				}
				throw error;
			}
			transport.recordConnected();
			// The guest program exiting on its own (crash, OOM, VM teardown) parks
			// the session; the next request respawns it.
			sdk.onclose = () => {
				if (this.closingIntentionally || this.client !== sdk) return;
				this.connected = false;
				this.taskRunner = undefined;
				this.subscriptions.clear();
				this.parked = true;
				this.clearIdleTimer();
				this.log.warn("[mcp-bms] server session closed; will respawn on next use", {
					server: this.serverConfig.name,
				});
			};
		} else if (this.serverConfig.transport === "builtin") {
			const factory = this.inProcessServer;
			if (!factory) {
				throw new Error(
					`Server "${this.serverConfig.name}" is built in, but no in-process server is registered for it`,
				);
			}
			const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
			const server = factory();
			await server.connect(serverTransport);
			this.inProcessInstance = server;
			signal?.throwIfAborted();
			await sdk.connect(clientTransport, { signal });
		} else if (this.serverConfig.transport === "stdio") {
			if (!this.serverConfig.command) {
				throw new Error(
					`Server "${this.serverConfig.name}" requires a command for stdio transport`,
				);
			}
			const transport = new StdioClientTransport({
				command: this.serverConfig.command,
				args: this.serverConfig.args,
				env: this.serverConfig.env,
			});
			await sdk.connect(transport, { signal });
		} else {
			if (!this.serverConfig.url) {
				throw new Error(`Server "${this.serverConfig.name}" requires a url for http transport`);
			}
			const transport = new StreamableHTTPClientTransport(new URL(this.serverConfig.url), {
				requestInit: this.serverConfig.headers ? { headers: this.serverConfig.headers } : undefined,
				// Wire the OAuth provider ONLY for servers whose config has
				// auth:{type:"oauth"} (R-MO2). Servers without an auth block leave
				// authProvider unset and keep exact current transport behavior. A
				// provider-held token outranks any configured Authorization header
				// per v2 header precedence, so a static header is a fallback until a
				// provider token exists.
				authProvider: this.serverConfig.authProvider,
				// The bound provider observes token-endpoint failures on the
				// transport fetch so invalidation logs can name the cause (#318).
				fetch:
					this.serverConfig.authProvider instanceof McpOAuthProvider
						? this.serverConfig.authProvider.observeFetch(this.serverConfig.fetch)
						: this.serverConfig.fetch,
			});
			await sdk.connect(transport, { signal });
		}
		signal?.throwIfAborted();
		this.connected = true;
		this.parked = false;
		this.connectionGeneration++;
		this.armIdleTimer();
		await this.applyLogLevel();
		signal?.throwIfAborted();
		const runner = await McpTaskRunner.open(sdk, {
			server: this.serverConfig.name,
			endpoint: {
				name: this.serverConfig.name,
				transport: this.serverConfig.transport,
				...(this.serverConfig.command !== undefined && { command: this.serverConfig.command }),
				...(this.serverConfig.args !== undefined && { args: this.serverConfig.args }),
				...(this.serverConfig.url !== undefined && { url: this.serverConfig.url }),
			},
			store: this.taskRefStore,
			logger: this.log,
		});
		if (signal?.aborted) {
			await runner?.close();
			signal.throwIfAborted();
		}
		this.taskRunner = runner;
	}

	/**
	 * Send `logging/setLevel` when a level is configured and the server
	 * advertises `capabilities.logging`. Runs after every connect, so
	 * {@link reconnect} and a reload that builds a fresh client re-apply it. A
	 * server rejecting the request is logged, never fatal to the connection.
	 */
	private async applyLogLevel(): Promise<void> {
		const level = this.serverConfig.log_level;
		if (!level) return;
		if (!this.client.getServerCapabilities()?.logging) {
			this.log.debug("[mcp] log_level configured but server does not advertise logging", {
				server: this.serverConfig.name,
				level,
			});
			return;
		}
		try {
			await this.client.setLoggingLevel(level);
		} catch (error) {
			this.log.warn("[mcp] logging/setLevel failed", {
				server: this.serverConfig.name,
				level,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * Count of successful connects. Rises on every (re)connect, so a consumer
	 * caching per-session state (e.g. the `/mcp` resource inventory) can tell an
	 * in-place {@link reconnect} apart from the session it last listed.
	 */
	getConnectionGeneration(): number {
		return this.connectionGeneration;
	}

	async disconnect(): Promise<void> {
		this.clearIdleTimer();
		this.parked = false;
		if (this.connected) {
			this.closingIntentionally = true;
			try {
				// Detach in-flight tasks first so their references survive for resume.
				const runner = this.taskRunner;
				this.taskRunner = undefined;
				await runner?.close();
				await this.releaseSubscriptions();
				await this.client.close();
			} finally {
				this.closingIntentionally = false;
				this.connected = false;
			}
		}
		const inProcess = this.inProcessInstance;
		this.inProcessInstance = null;
		await inProcess?.close().catch(() => {});
	}

	/** True when the live connection runs task-backed tool calls (MCP Tasks). */
	supportsTasks(): boolean {
		return this.taskRunner !== undefined;
	}

	/** Persisted MCP task references for this server (active and detached). */
	listTaskRefs(): McpTaskRef[] {
		return this.taskRefStore.list(this.serverConfig.name);
	}

	private requireTaskRunner(): McpTaskRunner {
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		if (!this.taskRunner) {
			throw new Error(`MCP server ${this.serverConfig.name} does not support tasks`);
		}
		return this.taskRunner;
	}

	/** Re-attach to a persisted task and wait for its tool result. */
	async resumeTask(taskId: string, options: McpRequestOptions = {}): Promise<ToolResult> {
		const runner = this.requireTaskRunner();
		const toolName = this.taskRefStore.get(this.serverConfig.name, taskId)?.tool ?? "";
		const result = await runner.resume(taskId, {
			...(options.signal && { signal: options.signal }),
			...(options.onTaskStatus && { onTaskStatus: options.onTaskStatus }),
		});
		return this.projectToolResult(toolName, result as SdkCallToolResult);
	}

	/** Send `tasks/cancel` for a persisted task and drop its reference. */
	async cancelTask(taskId: string): Promise<void> {
		await this.requireTaskRunner().cancel(taskId);
	}

	/**
	 * Send `resources/unsubscribe` for every URI this session subscribed to,
	 * bounded by {@link UNSUBSCRIBE_ON_DISCONNECT_TIMEOUT_MS} so a dead transport
	 * never stalls shutdown or reconnect. Failures are ignored: the server drops
	 * the session's subscriptions when the connection closes anyway.
	 */
	private async releaseSubscriptions(): Promise<void> {
		if (this.subscriptions.size === 0) return;
		const uris = [...this.subscriptions];
		this.subscriptions.clear();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, UNSUBSCRIBE_ON_DISCONNECT_TIMEOUT_MS);
		});
		try {
			await Promise.race([
				Promise.allSettled(uris.map((uri) => this.client.unsubscribeResource({ uri }))),
				timeout,
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Re-run connect/initialize for this one server (R-MO13b). Slice 3 calls
	 * this on challenge resolution so the next call rides an authenticated
	 * session rather than re-failing on a client that never established one
	 * (R-MO13). A fresh {@link Client} is built because the SDK client cannot
	 * be reused across a closed transport.
	 */
	async reconnect(): Promise<void> {
		await this.disconnect();
		this.client = this.createSdkClient();
		await this.connect();
	}

	async listTools(): Promise<Tool[]> {
		return (await this.listToolsWithStatus()).items;
	}

	/** Walk every `tools/list` page (see {@link walkPaginatedList}). */
	async listToolsWithStatus(): Promise<PaginatedListing<Tool>> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		const listing = await walkPaginatedList(
			"tools/list",
			this.serverConfig.name,
			async (cursor) => {
				const result = await this.client.listTools(cursor ? { cursor } : undefined);
				return { items: result.tools, nextCursor: result.nextCursor };
			},
		);
		this.toolsByName = new Map(listing.items.map((tool) => [tool.name, tool]));
		return listing;
	}

	async listResources(): Promise<Resource[]> {
		return (await this.listResourcesWithStatus()).resources;
	}

	/**
	 * Walk every `resources/list` page and report whether the inventory is
	 * complete. A server may split its inventory across cursors, and a
	 * first-page-only listing hides the rest of the /mcp mount. A repeated
	 * cursor (a server looping) or the page/resource ceilings stop the walk;
	 * either way the result says so and a warning is logged, so a partial
	 * inventory is never mistaken for the whole one.
	 */
	async listResourcesWithStatus(): Promise<ResourceListing> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		const listing = await walkPaginatedList(
			"resources/list",
			this.serverConfig.name,
			async (cursor) => {
				const result = await this.client.listResources(cursor ? { cursor } : undefined);
				return { items: result.resources, nextCursor: result.nextCursor };
			},
		);
		if (!listing.truncated) return { resources: listing.items, truncated: false };
		return {
			resources: listing.items,
			truncated: true,
			reason: listing.reason === "item_limit" ? "resource_limit" : listing.reason,
		};
	}

	/**
	 * Walk every `resources/templates/list` page (see {@link walkPaginatedList}).
	 * Templates describe parameterized resources whose RFC 6570-expanded URIs
	 * are readable without appearing in `resources/list`.
	 */
	async listResourceTemplatesWithStatus(): Promise<PaginatedListing<ResourceTemplateType>> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		return walkPaginatedList("resources/templates/list", this.serverConfig.name, async (cursor) => {
			const result = await this.client.listResourceTemplates(cursor ? { cursor } : undefined);
			return { items: result.resourceTemplates, nextCursor: result.nextCursor };
		});
	}

	async listResourceTemplates(): Promise<ResourceTemplateType[]> {
		return (await this.listResourceTemplatesWithStatus()).items;
	}

	async listPrompts(): Promise<Prompt[]> {
		return (await this.listPromptsWithStatus()).items;
	}

	/** Walk every `prompts/list` page (see {@link walkPaginatedList}). */
	async listPromptsWithStatus(): Promise<PaginatedListing<Prompt>> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		return walkPaginatedList("prompts/list", this.serverConfig.name, async (cursor) => {
			const result = await this.client.listPrompts(cursor ? { cursor } : undefined);
			return { items: result.prompts, nextCursor: result.nextCursor };
		});
	}

	/**
	 * Call a tool and return the SDK's raw `CallToolResult` (content blocks,
	 * `structuredContent`, `_meta`) unprojected. The MCP-Apps stdio bridge relays
	 * this verbatim to a browser-side app, which needs the wire shape rather than
	 * Bound's text projection.
	 */
	async callToolRaw(name: string, args: Record<string, unknown>): Promise<unknown> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		const tool = this.toolsByName.get(name);
		const toolDefinition: Tool = tool
			? (({ outputSchema: _omit, ...rest }) => rest)(tool)
			: { name, inputSchema: { type: "object" } };
		return this.track(() => this.client.callTool({ name, arguments: args }, { toolDefinition }));
	}

	/** Read a resource and return the SDK's raw `ReadResourceResult` (all contents). */
	async readResourceRaw(uri: string): Promise<unknown> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		return this.client.readResource({ uri });
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
		options: McpRequestOptions = {},
	): Promise<ToolResult> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}

		// Hand the SDK a tool definition WITHOUT `outputSchema`: the SDK's own
		// validation throws on a mismatch and drops the whole result. Bound
		// validates below instead and annotates the mismatch, keeping the data.
		const tool = this.toolsByName.get(name);
		const toolDefinition: Tool = tool
			? (({ outputSchema: _omit, ...rest }) => rest)(tool)
			: { name, inputSchema: { type: "object" } };
		const runner = this.taskRunner;
		if (options.threadId) this.activeCallThreads.push(options.threadId);
		let result: SdkCallToolResult;
		this.inflight++;
		try {
			result = runner?.handles(tool)
				? ((await runner.call(tool, args, {
						...(options.signal && { signal: options.signal }),
						...(options.onTaskStatus && { onTaskStatus: options.onTaskStatus }),
						...(options.threadId && { threadId: options.threadId }),
					})) as SdkCallToolResult)
				: await this.client.callTool(
						{ name, arguments: args },
						{ toolDefinition, ...toSdkRequestOptions(options) },
					);
		} finally {
			this.inflight--;
			if (this.connected) this.armIdleTimer();
			if (options.threadId) {
				const at = this.activeCallThreads.lastIndexOf(options.threadId);
				if (at !== -1) this.activeCallThreads.splice(at, 1);
			}
		}
		return this.projectToolResult(name, result);
	}

	/** Project a raw `CallToolResult` into Bound's text/media tool result. */
	private projectToolResult(name: string, result: SdkCallToolResult): ToolResult {
		const outputSchema = this.toolsByName.get(name)?.outputSchema;

		const blocks = Array.isArray(result.content)
			? (result.content as Array<Record<string, unknown>>)
			: undefined;
		const extracted = blocks
			? extractMCPToolResult(blocks)
			: { content: "", images: undefined, documents: undefined, resourceLinks: undefined };

		const structured = result.structuredContent;
		const hasStructured = structured !== undefined && structured !== null;

		let outputSchemaError: string | undefined;
		if (outputSchema && result.isError !== true) {
			outputSchemaError =
				structured === undefined
					? "tool declares an outputSchema but returned no structuredContent"
					: validateStructuredContent(outputSchema, structured);
			if (outputSchemaError) {
				this.log.warn("[mcp] tool structuredContent does not match its outputSchema", {
					server: this.serverConfig.name,
					tool: name,
					error: outputSchemaError,
				});
			}
		}

		// Surface `structuredContent` alongside `content`. A structured-only
		// result (#165) projects the payload as the whole text; otherwise it is
		// appended unless a text block already IS its JSON serialization (the
		// MCP backwards-compatibility convention), which would duplicate it.
		let content = extracted.content;
		if (hasStructured) {
			const serialized = JSON.stringify(structured);
			const hasReadable =
				content.length > 0 ||
				Boolean(extracted.images) ||
				Boolean(extracted.documents) ||
				Boolean(extracted.resourceLinks);
			const textBlocks = (blocks ?? [])
				.filter((b) => b.type === "text" && typeof b.text === "string")
				.map((b) => b.text as string);
			if (!hasReadable) {
				content = serialized;
			} else if (!textBlocks.some((text) => isSerializationOf(text, structured))) {
				content = `${content}${content ? "\n\n" : ""}Structured content:\n${serialized}`;
			}
		}
		if (outputSchemaError) {
			content = `${content}${content ? "\n\n" : ""}[structuredContent does not match the tool's outputSchema: ${outputSchemaError}]`;
		}

		return {
			...extracted,
			content,
			...(structured !== undefined && { structuredContent: structured }),
			...(outputSchemaError && { outputSchemaError }),
			isError: result.isError === true,
		};
	}

	async readResource(uri: string, options: McpRequestOptions = {}): Promise<ResourceContent> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}

		const result = await this.client.readResource({ uri }, toSdkRequestOptions(options));

		const first = result.contents[0];
		if (!first) {
			throw new Error(`No content returned for resource: ${uri}`);
		}

		return {
			uri: first.uri,
			mimeType: first.mimeType,
			content: "text" in first ? first.text : first.blob,
			isBinary: !("text" in first),
		};
	}

	/**
	 * Subscribe to `notifications/resources/updated` for one URI. Only valid on
	 * a server that advertises `capabilities.resources.subscribe`.
	 */
	async subscribeResource(uri: string): Promise<void> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		await this.client.subscribeResource({ uri });
		this.subscriptions.add(uri);
	}

	/** Send `resources/unsubscribe` for one URI previously passed to {@link subscribeResource}. */
	async unsubscribeResource(uri: string): Promise<void> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		this.subscriptions.delete(uri);
		await this.client.unsubscribeResource({ uri });
	}

	/**
	 * Ask the server for `completion/complete` suggestions for one prompt
	 * argument or resource-template variable. `context` carries the values of
	 * already-filled arguments. Requires `capabilities.completions`.
	 */
	async complete(
		ref: CompletionReference,
		argument: { name: string; value: string },
		context?: Record<string, string>,
	): Promise<CompletionResult> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		if (!this.client.getServerCapabilities()?.completions) {
			throw new Error(`MCP server "${this.serverConfig.name}" does not advertise completions`);
		}
		const result = await this.client.complete({
			ref,
			argument,
			...(context && Object.keys(context).length > 0 ? { context: { arguments: context } } : {}),
		});
		const completion = result.completion;
		return {
			values: completion.values,
			...(typeof completion.total === "number" && { total: completion.total }),
			...(typeof completion.hasMore === "boolean" && { hasMore: completion.hasMore }),
		};
	}

	/**
	 * Run `prompts/get`. Text and embedded text resources become message text;
	 * image, audio, binary-resource, and resource-link blocks route through the
	 * same extraction as tool results ({@link extractMCPToolResult}) so callers
	 * persist them as attachments, and the message text names what was attached.
	 */
	async invokePrompt(
		name: string,
		args: Record<string, string>,
		options: McpRequestOptions = {},
	): Promise<PromptResult> {
		await this.wake();
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}

		const result = await this.client.getPrompt(
			{ name, arguments: args },
			toSdkRequestOptions(options),
		);

		const images: ToolResultImage[] = [];
		const documents: ToolResultDocument[] = [];
		const resourceLinks: ToolResultResourceLink[] = [];
		const messages = result.messages.map((m) => {
			const block = m.content as unknown as Record<string, unknown>;
			const extracted = extractMCPToolResult([block]);
			// A media block without its base64 payload carries nothing to attach.
			const blockImages = (extracted.images ?? []).filter((i) => typeof i.data === "string");
			const blockDocuments = extracted.documents ?? [];
			const blockLinks = extracted.resourceLinks ?? [];
			images.push(...blockImages);
			documents.push(...blockDocuments);
			resourceLinks.push(...blockLinks);
			let content = extracted.content;
			if (!content) {
				const inner = (block.resource ?? block) as Record<string, unknown>;
				const mimeType = typeof inner.mimeType === "string" ? inner.mimeType : undefined;
				const attached = blockImages.length + blockDocuments.length + blockLinks.length > 0;
				if (attached) {
					content = `[${String(block.type)} attached${mimeType ? `: ${mimeType}` : ""}]`;
				} else if (block.type === "resource") {
					content = `[blob: ${mimeType ?? "unknown"}]`;
				} else {
					content = `[${String(block.type)}]`;
				}
			}
			return { role: m.role, content };
		});

		return {
			messages,
			...(images.length > 0 && { images }),
			...(documents.length > 0 && { documents }),
			...(resourceLinks.length > 0 && { resourceLinks }),
		};
	}

	getConfig(): MCPServerConfig {
		return this.serverConfig;
	}

	/** True when this client advertises the MCP Roots capability (config defines `roots`). */
	advertisesRoots(): boolean {
		return this.serverConfig.roots !== undefined || this.serverConfig.transport === "bms";
	}

	/**
	 * Replace the directories served on `roots/list`. When the set changes and
	 * the session is connected, emits `notifications/roots/list_changed` so the
	 * server re-lists. Only valid on a client that advertises roots; a client
	 * built without `roots` cannot gain the capability without a reconnect.
	 * Returns true when a notification was sent.
	 */
	async setRoots(roots: string[]): Promise<boolean> {
		if (!this.advertisesRoots()) {
			throw new Error(
				`MCP server "${this.serverConfig.name}" was connected without the roots capability`,
			);
		}
		const project = (paths: readonly string[]) =>
			this.isBms() ? toGuestMcpRoots(paths) : toMcpRoots(paths);
		const before = canonicalJson(project(this.serverConfig.roots ?? []));
		this.serverConfig = { ...this.serverConfig, roots: [...roots] };
		if (before === canonicalJson(project(roots)) || !this.connected) return false;
		try {
			await this.client.sendRootsListChanged();
			return true;
		} catch (error) {
			this.log.warn("[mcp] notifications/roots/list_changed failed", {
				server: this.serverConfig.name,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	isConnected(): boolean {
		return this.connected || this.isParked();
	}

	/**
	 * Get the server's description from its InitializeResult, if available.
	 * Only available after connect().
	 */
	getServerDescription(): string | undefined {
		return this.client.getServerVersion()?.description;
	}

	/**
	 * Get the server's instructions from its InitializeResult, if available.
	 * Only available after connect().
	 */
	getServerInstructions(): string | undefined {
		return this.client.getInstructions();
	}

	/**
	 * Get the server's implementation info (name/title/version) from its
	 * InitializeResult, if available. Only available after connect().
	 */
	getServerInfo(): { name?: string; title?: string; version?: string } | undefined {
		const info = this.client.getServerVersion();
		if (!info) return undefined;
		return {
			name: info.name,
			title: (info as { title?: string }).title,
			version: info.version,
		};
	}

	/**
	 * The server's self-reported capabilities from its InitializeResult, if
	 * available (only after connect()). Callers gate optional list* calls on this
	 * so they don't invoke listPrompts()/listResources() on a server that never
	 * advertised the capability — the SDK answers that with an empty list AND a
	 * `console.debug` warning per call, which floods operator output on every
	 * capability sweep.
	 */
	getServerCapabilities(): ServerCapabilities | undefined {
		return this.client.getServerCapabilities();
	}
}

import { createLogger } from "@bound/shared";
import type {
	OAuthClientProvider,
	Prompt,
	Resource,
	ServerCapabilities,
	Tool,
} from "@modelcontextprotocol/client";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
/**
 * MCP Client for connecting to and managing external MCP servers.
 * Implements lifecycle management per spec §7.2.
 */
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { McpOAuthProvider } from "./mcp-auth/oauth-provider";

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
	transport: "stdio" | "http";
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
}

export type { Prompt, Resource, Tool };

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
	isError?: boolean;
}

const IMAGE_MIME_PREFIX = "image/";

const logger = createLogger("@bound/agent", "mcp-client");

/** Why a `resources/list` walk stopped before the server ran out of pages. */
type ResourceListTruncationReason = "repeated_cursor" | "page_limit" | "resource_limit";

/** A `resources/list` inventory plus whether pagination stopped early. */
export interface ResourceListing {
	resources: Resource[];
	truncated: boolean;
	reason?: ResourceListTruncationReason;
}

/** Ceiling on resources collected across all `resources/list` pages. */
const MAX_RESOURCE_INVENTORY = 10_000;
/** Ceiling on `resources/list` pages walked for one inventory. */
const MAX_RESOURCE_PAGES = 200;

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
 *   - audio: stringified placeholder (out of scope; tracked separately)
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
			// TODO: route to documents/files once we support audio-capable
			// backends. For now, keep the legacy text placeholder so behavior
			// doesn't change for audio-only MCP servers.
			parts.push(`[audio: ${item.mimeType}]`);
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
}

/** Listener for `notifications/resources/list_changed`. */
export type ResourceListChangedListener = () => void;
/** Listener for `notifications/resources/updated`; receives the updated URI. */
export type ResourceUpdatedListener = (uri: string) => void;

/**
 * MCPClient manages connections to external MCP servers using the real MCP SDK.
 */
export class MCPClient {
	private serverConfig: MCPServerConfig;
	private client: Client;
	private connected = false;
	private connectionGeneration = 0;
	private readonly resourceListListeners = new Set<ResourceListChangedListener>();
	private readonly resourceUpdatedListeners = new Set<ResourceUpdatedListener>();
	private readonly toolListListeners = new Set<() => void>();

	constructor(serverConfig: MCPServerConfig) {
		this.serverConfig = serverConfig;
		this.client = this.createSdkClient();
	}

	/**
	 * Build an SDK client with the resource and tool-list notification handlers
	 * installed. Listener sets live on this MCPClient, so they survive {@link reconnect}
	 * swapping the underlying SDK client.
	 */
	private createSdkClient(): Client {
		const client = new Client({ name: "bound", version: "0.0.1" });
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

	async connect(): Promise<void> {
		if (this.serverConfig.transport === "stdio") {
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
			await this.client.connect(transport);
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
			await this.client.connect(transport);
		}
		this.connected = true;
		this.connectionGeneration++;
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
		if (this.connected) {
			await this.client.close();
			this.connected = false;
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
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		const result = await this.client.listTools();
		return result.tools;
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
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		const server = this.serverConfig.name;
		const resources: Resource[] = [];
		const seenCursors = new Set<string>();
		let cursor: string | undefined;
		for (let page = 0; page < MAX_RESOURCE_PAGES; page++) {
			const result = await this.client.listResources(cursor ? { cursor } : undefined);
			resources.push(...result.resources);
			const next = result.nextCursor;
			if (resources.length >= MAX_RESOURCE_INVENTORY) {
				const overflow = resources.length > MAX_RESOURCE_INVENTORY || Boolean(next);
				if (!overflow) return { resources, truncated: false };
				logger.warn("resources/list stopped at the resource ceiling with more pages remaining", {
					server,
					limit: MAX_RESOURCE_INVENTORY,
					pages: page + 1,
				});
				return {
					resources: resources.slice(0, MAX_RESOURCE_INVENTORY),
					truncated: true,
					reason: "resource_limit",
				};
			}
			if (!next) return { resources, truncated: false };
			if (seenCursors.has(next)) {
				logger.warn("resources/list returned a repeated nextCursor; stopping pagination", {
					server,
					cursor: next,
					pages: page + 1,
				});
				return { resources, truncated: true, reason: "repeated_cursor" };
			}
			seenCursors.add(next);
			cursor = next;
		}
		logger.warn("resources/list stopped at the page ceiling with nextCursor still present", {
			server,
			limit: MAX_RESOURCE_PAGES,
			resources: resources.length,
		});
		return { resources, truncated: true, reason: "page_limit" };
	}

	async listPrompts(): Promise<Prompt[]> {
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		const result = await this.client.listPrompts();
		return result.prompts;
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}

		const result = await this.client.callTool({ name, arguments: args });

		const extracted = Array.isArray(result.content)
			? extractMCPToolResult(result.content as Array<Record<string, unknown>>)
			: { content: "", images: undefined, documents: undefined, resourceLinks: undefined };

		// The MCP convention is that a server returning `structuredContent` SHOULD
		// also mirror a human/model-readable representation into `content`. A
		// server that returns structured-only (empty `content[]`, payload solely
		// in `structuredContent`) would otherwise hand the model an empty string
		// (bound-agents/bound#165). Project the structured payload as stringified
		// JSON when nothing else carried a readable block.
		if (
			!extracted.content &&
			!extracted.images &&
			!extracted.documents &&
			!extracted.resourceLinks &&
			result.structuredContent != null
		) {
			extracted.content = JSON.stringify(result.structuredContent);
		}

		return {
			...extracted,
			isError: result.isError === true,
		};
	}

	async readResource(uri: string): Promise<ResourceContent> {
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}

		const result = await this.client.readResource({ uri });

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
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}
		await this.client.subscribeResource({ uri });
	}

	async invokePrompt(name: string, args: Record<string, string>): Promise<PromptResult> {
		if (!this.connected) {
			throw new Error(`MCP client not connected to ${this.serverConfig.name}`);
		}

		const result = await this.client.getPrompt({ name, arguments: args });

		return {
			messages: result.messages.map((m) => {
				let content: string;
				if (m.content.type === "text") {
					content = m.content.text;
				} else if (m.content.type === "resource") {
					const r = m.content.resource;
					content = "text" in r ? r.text : `[blob: ${r.mimeType ?? "unknown"}]`;
				} else {
					content = `[${m.content.type}]`;
				}
				return { role: m.role, content };
			}),
		};
	}

	getConfig(): MCPServerConfig {
		return this.serverConfig;
	}

	isConnected(): boolean {
		return this.connected;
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

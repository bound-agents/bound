/**
 * OAuth 2.1 authorization for boundless's local http MCP servers.
 *
 * The MCP SDK runs the protocol itself — RFC 9728 protected-resource and
 * RFC 8414 authorization-server discovery, PKCE, RFC 8707 resource
 * indicators, CIMD or dynamic client registration, refresh, and
 * `insufficient_scope` step-up — through the {@link OAuthClientProvider} seam.
 * This module supplies that seam for a single-operator terminal client:
 *
 * - {@link McpAuthStore}: per-server credentials in `~/.bound/less/mcp-auth.json`
 *   (written atomically, mode 0600), keyed by server URL so renaming an entry
 *   keeps its grant.
 * - {@link LessOAuthProvider}: the provider. Its redirect URI is a loopback
 *   listener (RFC 8252 §7.3) started on first use; `redirectToAuthorization`
 *   hands the authorization URL to the session (TUI banner, ACP log) and
 *   {@link LessOAuthProvider.waitForAuthorization} resolves with the callback's
 *   query once the browser returns with a matching `state`.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
	OAuthClientInformationContext,
	OAuthClientMetadata,
	OAuthClientProvider,
	OAuthDiscoveryState,
	StoredOAuthClientInformation,
	StoredOAuthTokens,
} from "@modelcontextprotocol/client";

/** Path of the local MCP credential store inside the boundless config dir. */
export function defaultLessMcpAuthPath(configDir: string): string {
	return join(configDir, "mcp-auth.json");
}

/** Loopback path the authorization server redirects back to. */
export const OAUTH_CALLBACK_PATH = "/callback";

interface ServerAuthRecord {
	/** Registered client information, keyed by issuer ("" when unknown). */
	clients?: Record<string, StoredOAuthClientInformation>;
	tokens?: StoredOAuthTokens;
	codeVerifier?: string;
	discoveryState?: OAuthDiscoveryState;
	/** Loopback port last used, reused so a DCR-registered redirect URI stays valid. */
	callbackPort?: number;
}

interface AuthFile {
	version: 1;
	servers: Record<string, ServerAuthRecord>;
}

/** File-backed credential store shared by every local http MCP server. */
export class McpAuthStore {
	constructor(private readonly path: string) {}

	private load(): AuthFile {
		if (!existsSync(this.path)) return { version: 1, servers: {} };
		try {
			const parsed = JSON.parse(readFileSync(this.path, "utf-8")) as Partial<AuthFile>;
			const servers =
				parsed && typeof parsed.servers === "object" && parsed.servers !== null
					? parsed.servers
					: {};
			return { version: 1, servers };
		} catch {
			// A corrupt store must not wedge startup; the next save rewrites it.
			return { version: 1, servers: {} };
		}
	}

	private save(file: AuthFile): void {
		mkdirSync(dirname(this.path), { recursive: true });
		const tmp = `${this.path}.${randomBytes(4).toString("hex")}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
		renameSync(tmp, this.path);
		try {
			chmodSync(this.path, 0o600);
		} catch {
			// Best effort on filesystems without POSIX modes (Windows).
		}
	}

	get(key: string): ServerAuthRecord {
		return { ...(this.load().servers[key] ?? {}) };
	}

	update(key: string, mutate: (record: ServerAuthRecord) => void): void {
		const file = this.load();
		const record = { ...(file.servers[key] ?? {}) };
		mutate(record);
		if (Object.keys(record).length === 0) delete file.servers[key];
		else file.servers[key] = record;
		this.save(file);
	}
}

/** Query parameters the authorization server sent back to the loopback listener. */
type CallbackParams = URLSearchParams;

export interface LessOAuthProviderOptions {
	serverName: string;
	serverUrl: string;
	store: McpAuthStore;
	/** Initial scope request; step-up scopes come from the server's challenge. */
	scope?: string;
	/** HTTPS URL of a Client ID Metadata Document; skips dynamic registration. */
	clientMetadataUrl?: string;
	/** Fixed loopback port, for an authorization server that pins redirect URIs. */
	callbackPort?: number;
	/** Receives the URL the operator must open to authorize. */
	onAuthorizationUrl?: (serverName: string, url: URL) => void;
}

interface CallbackListener {
	port: number;
	stop(): void;
}

interface PendingWaiter {
	resolve(params: CallbackParams): void;
	reject(error: Error): void;
}

function startListener(port: number, onRequest: (url: URL) => Response): CallbackListener | null {
	try {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port,
			fetch: (request) => onRequest(new URL(request.url)),
		});
		return {
			port: server.port ?? port,
			stop: () => {
				server.stop(true);
			},
		};
	} catch {
		return null;
	}
}

function callbackPage(title: string, body: string, status: number): Response {
	const html = `<!doctype html><meta charset="utf-8"><title>${title}</title><p>${body}</p>`;
	return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

export class LessOAuthProvider implements OAuthClientProvider {
	private readonly key: string;
	private listener: CallbackListener | null = null;
	private expectedState: string | null = null;
	private waiter: PendingWaiter | null = null;
	private received: CallbackParams | null = null;
	private authorizationUrl: URL | null = null;
	readonly clientMetadataUrl?: string;

	constructor(private readonly options: LessOAuthProviderOptions) {
		this.key = options.serverUrl;
		if (options.clientMetadataUrl) this.clientMetadataUrl = options.clientMetadataUrl;
	}

	/** The pending authorization URL, or null when no interactive grant is waiting. */
	get pendingAuthorizationUrl(): string | null {
		return this.authorizationUrl?.href ?? null;
	}

	private handleCallback(url: URL): Response {
		if (url.pathname !== OAUTH_CALLBACK_PATH) {
			return callbackPage("Not found", "Unknown path.", 404);
		}
		const params = url.searchParams;
		if (!this.expectedState || params.get("state") !== this.expectedState) {
			return callbackPage(
				"Authorization rejected",
				"The authorization response did not match a pending boundless request.",
				400,
			);
		}
		this.expectedState = null;
		const error = params.get("error");
		if (error) {
			// error_description is attacker-influenced in a mix-up; surface only the code.
			this.settle(new Error(`Authorization server returned error: ${error}`));
			return callbackPage("Authorization failed", `Authorization failed (${error}).`, 400);
		}
		if (!params.get("code")) {
			this.settle(new Error("Authorization callback carried no code"));
			return callbackPage("Authorization failed", "No authorization code was returned.", 400);
		}
		this.settle(params);
		return callbackPage(
			"Authorization complete",
			"boundless is authorized. You can close this tab and return to the terminal.",
			200,
		);
	}

	private settle(outcome: CallbackParams | Error): void {
		this.authorizationUrl = null;
		const waiter = this.waiter;
		this.waiter = null;
		if (outcome instanceof Error) {
			waiter?.reject(outcome);
		} else if (waiter) {
			waiter.resolve(outcome);
		} else {
			this.received = outcome;
		}
		// Let the response flush before tearing the listener down, unless a newer
		// flow (a step-up re-authorization) has already reused it: that flow's
		// redirect URI names this same port, so closing it would refuse the callback.
		const listener = this.listener;
		setTimeout(() => {
			if (this.listener !== listener) return;
			if (this.expectedState !== null || this.authorizationUrl !== null) return;
			this.stopListener();
		}, 50);
	}

	private ensureListener(): CallbackListener {
		if (this.listener) return this.listener;
		const handler = (url: URL) => this.handleCallback(url);
		const preferred = this.options.callbackPort ?? this.options.store.get(this.key).callbackPort;
		const listener =
			(preferred ? startListener(preferred, handler) : null) ?? startListener(0, handler);
		if (!listener) throw new Error("Could not start the OAuth loopback callback listener");
		this.listener = listener;
		if (listener.port !== preferred) {
			this.options.store.update(this.key, (record) => {
				record.callbackPort = listener.port;
			});
		}
		return listener;
	}

	private stopListener(): void {
		this.listener?.stop();
		this.listener = null;
	}

	get redirectUrl(): string {
		return `http://127.0.0.1:${this.ensureListener().port}${OAUTH_CALLBACK_PATH}`;
	}

	get clientMetadata(): OAuthClientMetadata {
		return {
			client_name: "boundless",
			redirect_uris: [this.redirectUrl],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			...(this.options.scope && { scope: this.options.scope }),
		};
	}

	state(): string {
		this.expectedState = randomBytes(16).toString("base64url");
		return this.expectedState;
	}

	clientInformation(ctx?: OAuthClientInformationContext): StoredOAuthClientInformation | undefined {
		const clients = this.options.store.get(this.key).clients ?? {};
		return clients[ctx?.issuer ?? ""] ?? clients[""] ?? Object.values(clients)[0];
	}

	saveClientInformation(
		info: StoredOAuthClientInformation,
		ctx?: OAuthClientInformationContext,
	): void {
		this.options.store.update(this.key, (record) => {
			record.clients = { ...(record.clients ?? {}), [ctx?.issuer ?? ""]: info };
		});
	}

	tokens(): StoredOAuthTokens | undefined {
		return this.options.store.get(this.key).tokens;
	}

	saveTokens(tokens: StoredOAuthTokens): void {
		this.options.store.update(this.key, (record) => {
			record.tokens = tokens;
			delete record.codeVerifier;
		});
	}

	redirectToAuthorization(authorizationUrl: URL): void {
		this.authorizationUrl = authorizationUrl;
		this.received = null;
		this.options.onAuthorizationUrl?.(this.options.serverName, authorizationUrl);
	}

	saveCodeVerifier(codeVerifier: string): void {
		this.options.store.update(this.key, (record) => {
			record.codeVerifier = codeVerifier;
		});
	}

	codeVerifier(): string {
		const verifier = this.options.store.get(this.key).codeVerifier;
		if (!verifier) throw new Error("No PKCE code verifier saved for this authorization");
		return verifier;
	}

	saveDiscoveryState(state: OAuthDiscoveryState): void {
		this.options.store.update(this.key, (record) => {
			record.discoveryState = state;
		});
	}

	discoveryState(): OAuthDiscoveryState | undefined {
		return this.options.store.get(this.key).discoveryState;
	}

	invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
		this.options.store.update(this.key, (record) => {
			if (scope === "all" || scope === "client") delete record.clients;
			if (scope === "all" || scope === "tokens") delete record.tokens;
			if (scope === "all" || scope === "verifier") delete record.codeVerifier;
			if (scope === "all" || scope === "discovery") delete record.discoveryState;
		});
	}

	/**
	 * Resolve with the callback query once the operator completes the browser
	 * step, or reject on an authorization error, a timeout, or {@link dispose}.
	 */
	waitForAuthorization(timeoutMs: number): Promise<CallbackParams> {
		if (this.received) {
			const params = this.received;
			this.received = null;
			return Promise.resolve(params);
		}
		this.waiter?.reject(new Error("Superseded by a newer authorization wait"));
		return new Promise<CallbackParams>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.waiter?.resolve !== wrappedResolve) return;
				this.waiter = null;
				this.authorizationUrl = null;
				this.stopListener();
				reject(new Error(`Authorization timed out after ${Math.round(timeoutMs / 1000)}s`));
			}, timeoutMs);
			const wrappedResolve = (params: CallbackParams) => {
				clearTimeout(timer);
				resolve(params);
			};
			this.waiter = {
				resolve: wrappedResolve,
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			};
		});
	}

	/** Abort any pending wait and close the loopback listener. */
	dispose(): void {
		const waiter = this.waiter;
		this.waiter = null;
		this.authorizationUrl = null;
		this.expectedState = null;
		waiter?.reject(new Error("Authorization cancelled"));
		this.stopListener();
	}
}

/**
 * Settings › Models › OAuth providers (#329). Signs a DECLARED OAuth backend in
 * from the web UI, in place: the route writes the backend's resolved
 * `token_store_path` (the same file `bound login` writes and `bound start`
 * reads) and then asks the host to pick the new credentials up through the
 * backend's `refreshAuth()` hook.
 *
 * Two flows:
 *   - `github-copilot`: OAuth 2.0 device grant. `start` opens the grant and a
 *     background poller; the browser shows the verification URL + user code.
 *   - `chatgpt-oauth`: Authorization Code + PKCE. `start` mints the PKCE pair +
 *     state and a temporary callback listener on 127.0.0.1:1455 (the registered
 *     redirect_uri port) on the CAPTURE HOST: the machine the operator's browser
 *     runs on. That is this host when the web server is loopback-bound, or an
 *     online peer asked over the `oauth_callback_listen` relay kind when the
 *     operator browses a remote host. The peer relays the caught `code` +
 *     `state` back (`oauth_callback_deliver`) and THIS host, which alone holds
 *     the PKCE verifier, exchanges it. When no capture host is reachable or the
 *     port is taken, the operator pastes the redirect URL into `complete`.
 *
 * Sessions are in-memory and per host: a login runs against THIS host's token
 * store and backend. API-key backends are out of scope.
 */

import {
	type AuthCoreDeps,
	buildAuthorizeUrl,
	type ChatGptTokens,
	type CopilotAccountInfo,
	type CopilotTokens,
	type DeviceCodeGrant,
	type DevicePollResult,
	exchangeCodeForTokens,
	extractIdClaims,
	FileCopilotTokenStore,
	FileTokenStore,
	fetchAccountInfo,
	generatePkce,
	generateState,
	pollDeviceToken,
	startDeviceFlow,
} from "@bound/llm";
import type {
	OAuthCallbackDeliverPayload,
	OAuthCallbackListenResult,
	OAuthProviderRequestPayload,
	OAuthProviderRequestResult,
} from "@bound/shared";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
	type AntigravityOAuthDeps,
	createAntigravityOAuthRoutes,
	OAUTH_RELAYED_HEADER,
} from "./oauth-antigravity";

/** Antigravity is not a declared backend; it signs in through its own routes. */
export type OAuthProviderKind = "github-copilot" | "chatgpt-oauth" | "antigravity";

type PkcePair = ReturnType<typeof generatePkce>;

const OAUTH_PROVIDERS: ReadonlySet<string> = new Set<OAuthProviderKind>([
	"github-copilot",
	"chatgpt-oauth",
]);

/** A backend declared in this host's model_backends config. */
export interface DeclaredBackend {
	id: string;
	provider: string;
	/** Resolved token store path; set for OAuth providers. */
	tokenStorePath?: string;
}

/** The token store surface the routes need (load to report status, save on login). */
export interface TokenStoreLike<T> {
	load(): T | null;
	save(tokens: T): void;
}

/** The OAuth core functions the routes call. Injectable for tests. */
export interface OAuthProvidersCore {
	startDeviceFlow: (deps: AuthCoreDeps) => Promise<DeviceCodeGrant>;
	pollDeviceToken: (
		deps: AuthCoreDeps,
		params: { deviceCode: string; currentIntervalSeconds: number },
	) => Promise<DevicePollResult>;
	fetchAccountInfo: (deps: AuthCoreDeps, accessToken: string) => Promise<CopilotAccountInfo>;
	generatePkce: () => PkcePair;
	generateState: () => string;
	buildAuthorizeUrl: (params: { pkce: PkcePair; state: string }) => string;
	exchangeCodeForTokens: (
		deps: AuthCoreDeps,
		params: { code: string; codeVerifier: string },
	) => Promise<ChatGptTokens>;
	extractIdClaims: (idToken: string) => { email?: string };
	createCopilotStore: (path: string) => TokenStoreLike<CopilotTokens>;
	createChatGptStore: (path: string) => TokenStoreLike<ChatGptTokens>;
}

const defaultCore: OAuthProvidersCore = {
	startDeviceFlow,
	pollDeviceToken,
	fetchAccountInfo,
	generatePkce,
	generateState,
	buildAuthorizeUrl,
	exchangeCodeForTokens,
	extractIdClaims,
	createCopilotStore: (path) => new FileCopilotTokenStore(path),
	createChatGptStore: (path) => new FileTokenStore(path),
};

/** A running loopback callback listener. */
export interface CallbackListener {
	stop(): void;
}

/**
 * Bind the ChatGPT redirect listener and route each request to `handler`.
 * Throws when the port cannot be bound (EADDRINUSE: a CLI login or Codex is
 * already listening).
 */
export type StartCallbackListener = (
	handler: (url: URL) => Response | Promise<Response>,
) => CallbackListener;

/** The ChatGPT redirect_uri is http://localhost:1455/auth/callback. */
const CHATGPT_CALLBACK_PORT = 1455;
export const CHATGPT_CALLBACK_PATH = "/auth/callback";

/** `captureHost` value that skips the callback listener: paste the redirect URL. */
const CAPTURE_NONE = "none";

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** The small HTML page a callback listener serves to the browser tab. */
export function callbackPage(status: number, title: string, message: string): Response {
	const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
	return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

/**
 * Delay between a `stop()` call and closing the listener. The callback handler
 * finishes the session (and so calls `stop()`) before it returns its Response;
 * closing synchronously would force-close the socket carrying that response.
 */
const CALLBACK_STOP_DELAY_MS = 50;

/**
 * Bind a loopback callback listener on `port` (`0` picks an ephemeral port).
 * `stop()` is idempotent and deferred: it gracefully stops the server after
 * {@link CALLBACK_STOP_DELAY_MS}, so a stop issued from inside the handler
 * lets the in-flight response flush first.
 */
export function startLoopbackCallbackListener(
	handler: (url: URL) => Response | Promise<Response>,
	port: number = CHATGPT_CALLBACK_PORT,
): CallbackListener & { port: number } {
	const server = Bun.serve({
		port,
		hostname: "127.0.0.1",
		fetch: (req) => handler(new URL(req.url)),
	});
	let stopping = false;
	return {
		port: server.port ?? port,
		stop: () => {
			if (stopping) return;
			stopping = true;
			setTimeout(() => void server.stop(false), CALLBACK_STOP_DELAY_MS);
		},
	};
}

const defaultStartCallbackListener: StartCallbackListener = (handler) =>
	startLoopbackCallbackListener(handler);

/** A host that can bind the localhost:1455 callback listener for a login. */
export interface CaptureHostInfo {
	siteId: string;
	hostName: string;
}

/**
 * Relays ChatGPT callback capture to a peer (#329): the peer binds
 * 127.0.0.1:1455 where the operator's browser runs and relays the caught
 * callback back. Wired by the start path over the `oauth_callback_listen` /
 * `oauth_callback_deliver` durable-work kinds.
 */
export interface OAuthCallbackRelay {
	/** Online peers that can capture, best candidate first. Excludes this host. */
	listHosts(): CaptureHostInfo[];
	/** Ask `siteId` to listen for `session_id`. Throws on a routing error or timeout. */
	listen(
		siteId: string,
		payload: { session_id: string; state: string; ttl_ms: number },
	): Promise<OAuthCallbackListenResult>;
	/** Ask `siteId` to release its listener for `sessionId`. Best effort. */
	stop(siteId: string, sessionId: string): Promise<void>;
	/** Register the consumer of callbacks relayed back by a capture host. */
	onDeliver(
		handler: (payload: OAuthCallbackDeliverPayload, sourceSiteId: string) => Promise<void>,
	): void;
}

/**
 * Relays model provider OAuth login actions to the host that declares the
 * backend (#448). The owner runs each action against its own sessions, token
 * store, and backend, so verifiers, device codes, and tokens never leave it.
 * Wired by the start path over the `oauth_provider_request` durable-work kind.
 */
export interface OAuthProviderRelay {
	/** Online peers whose declared OAuth backends this host can sign in. Excludes this host. */
	listHosts(): CaptureHostInfo[];
	/** Run `payload` on `siteId`. Throws on a routing error or timeout. */
	request(
		siteId: string,
		payload: OAuthProviderRequestPayload,
	): Promise<OAuthProviderRequestResult>;
	/** Register the consumer of login actions relayed in by peers. */
	onRequest(
		handler: (payload: OAuthProviderRequestPayload) => Promise<OAuthProviderRequestResult>,
	): void;
}

export interface OAuthProvidersDeps {
	/** Every backend declared on this host (OAuth or not), read live per request. */
	listBackends: () => DeclaredBackend[];
	/**
	 * Called after a login saved fresh tokens to `backend.tokenStorePath`. The
	 * host runs the backend's `refreshAuth()` (or rebuilds the router when the
	 * backend was never constructed because it had no tokens at boot). A
	 * `false` result or a throw is reported on the session as a warning; the
	 * tokens stay saved.
	 */
	onTokensSaved: (backendId: string) => Promise<boolean>;
	/** True when the web server is loopback-bound, so a callback listener is reachable. */
	loopback: boolean;
	fetch?: typeof fetch;
	now?: () => number;
	core?: Partial<OAuthProvidersCore>;
	startCallbackListener?: StartCallbackListener;
	/** Abortable sleep between device-code polls. Injectable for tests. */
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	/** How long a ChatGPT PKCE session stays open (default 10 minutes). */
	pkceSessionTtlMs?: number;
	/** Peer callback capture. Absent: only this host's listener and paste. */
	callbackRelay?: OAuthCallbackRelay;
	/** This host's identity, shown as the local capture host. */
	localHost?: CaptureHostInfo;
	/** Cross-host login (#448). Absent: only this host's declared backends. */
	providerRelay?: OAuthProviderRelay;
	/**
	 * Antigravity sign-in under backend id `antigravity` (R-ET67–R-ET69).
	 * Absent: the routes offer no Antigravity sign-in.
	 */
	antigravity?: AntigravityOAuthDeps;
}

/** Where a ChatGPT login's localhost:1455 callback is being caught. */
interface OAuthCallbackHostView extends CaptureHostInfo {
	/** True when a peer catches it and relays it back to this host. */
	remote: boolean;
}

export type OAuthSessionStatus = "pending" | "completed" | "error" | "cancelled";

/** The session view the client renders. */
export interface OAuthSessionView {
	sessionId: string;
	backendId: string;
	flow: "device_code" | "pkce";
	status: OAuthSessionStatus;
	error?: string;
	/** Non-fatal: tokens saved but the backend did not pick them up. */
	warning?: string;
	accountLabel?: string;
	startedAt: string;
	finishedAt?: string;
	verificationUri?: string;
	userCode?: string;
	expiresAt?: string;
	authorizeUrl?: string;
	callbackListening?: boolean;
	/** The host catching the callback, while `callbackListening`. */
	callbackHost?: OAuthCallbackHostView;
	/** Why no callback listener runs (port busy, peer unreachable); paste instead. */
	callbackError?: string;
}

interface Session {
	view: OAuthSessionView;
	abort: AbortController;
	listener: CallbackListener | null;
	timer: ReturnType<typeof setTimeout> | null;
	/** PKCE only. */
	pkce?: { pkce: PkcePair; state: string; storePath: string; inFlight: boolean };
	/** The peer holding this session's callback listener, while it holds it. */
	remoteCapture: string | null;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const t = setTimeout(done, ms);
		function done() {
			clearTimeout(t);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done);
	});

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createOAuthProvidersRoutes(deps: OAuthProvidersDeps | null) {
	const core: OAuthProvidersCore = { ...defaultCore, ...deps?.core };
	const now = deps?.now ?? Date.now;
	const authDeps = (): AuthCoreDeps => ({ fetch: deps?.fetch ?? globalThis.fetch, now });
	const sleep = deps?.sleep ?? defaultSleep;
	const startListener = deps?.startCallbackListener ?? defaultStartCallbackListener;
	const pkceTtl = deps?.pkceSessionTtlMs ?? 10 * 60_000;
	const relay = deps?.callbackRelay;
	const localHost: CaptureHostInfo = deps?.localHost ?? { siteId: "local", hostName: "this host" };

	const sessions = new Map<string, Session>();
	/** The latest session per backend. */
	const latestByBackend = new Map<string, string>();

	const iso = (ms: number) => new Date(ms).toISOString();

	function release(session: Session) {
		session.abort.abort();
		session.listener?.stop();
		session.listener = null;
		if (session.timer) clearTimeout(session.timer);
		session.timer = null;
		const peer = session.remoteCapture;
		session.remoteCapture = null;
		if (peer && relay) void relay.stop(peer, session.view.sessionId).catch(() => {});
	}

	function finish(
		session: Session,
		status: Exclude<OAuthSessionStatus, "pending">,
		extra: Partial<OAuthSessionView> = {},
	) {
		if (session.view.status !== "pending") return;
		Object.assign(session.view, extra, { status, finishedAt: iso(now()) });
		release(session);
	}

	async function pickUp(session: Session) {
		try {
			const ok = await deps?.onTokensSaved(session.view.backendId);
			if (ok === false) {
				session.view.warning =
					"Tokens saved, but the backend did not reload them. Restart bound or send SIGHUP to apply.";
			}
		} catch (e) {
			session.view.warning = `Tokens saved, but reloading the backend failed: ${errorMessage(e)}`;
		}
	}

	function resolveBackend(id: string):
		| {
				ok: true;
				backend: DeclaredBackend & { provider: OAuthProviderKind; tokenStorePath: string };
		  }
		| { ok: false; status: 400 | 404 | 503; error: string } {
		if (!deps) return { ok: false, status: 503, error: "OAuth provider login is not available" };
		const backend = deps.listBackends().find((b) => b.id === id);
		if (!backend) return { ok: false, status: 404, error: `No backend "${id}" is declared` };
		if (!OAUTH_PROVIDERS.has(backend.provider) || !backend.tokenStorePath) {
			return {
				ok: false,
				status: 400,
				error: `Backend "${id}" uses provider "${backend.provider}", which does not sign in with OAuth`,
			};
		}
		return {
			ok: true,
			backend: backend as DeclaredBackend & {
				provider: OAuthProviderKind;
				tokenStorePath: string;
			},
		};
	}

	function newSession(backendId: string, flow: OAuthSessionView["flow"]): Session {
		// One login per backend: a new start supersedes the previous one.
		const prevId = latestByBackend.get(backendId);
		const prev = prevId ? sessions.get(prevId) : undefined;
		if (prev) finish(prev, "cancelled");
		const sessionId = crypto.randomUUID();
		const session: Session = {
			view: { sessionId, backendId, flow, status: "pending", startedAt: iso(now()) },
			abort: new AbortController(),
			listener: null,
			timer: null,
			remoteCapture: null,
		};
		sessions.set(sessionId, session);
		latestByBackend.set(backendId, sessionId);
		if (prevId) sessions.delete(prevId);
		return session;
	}

	async function runCopilotPoller(session: Session, grant: DeviceCodeGrant, storePath: string) {
		const ad = authDeps();
		let interval = grant.intervalSeconds;
		try {
			for (;;) {
				if (session.abort.signal.aborted) return;
				if (now() >= grant.expiresAt) {
					finish(session, "error", {
						error: "The device code expired before authorization. Sign in again.",
					});
					return;
				}
				await sleep(interval * 1000, session.abort.signal);
				if (session.abort.signal.aborted) return;
				const result = await core.pollDeviceToken(ad, {
					deviceCode: grant.deviceCode,
					currentIntervalSeconds: interval,
				});
				if (session.abort.signal.aborted) return;
				if (result.status === "slow_down") interval = result.intervalSeconds;
				if (result.status !== "complete") continue;
				core.createCopilotStore(storePath).save(result.tokens);
				let accountLabel: string | undefined;
				try {
					const account = await core.fetchAccountInfo(ad, result.tokens.accessToken);
					accountLabel = account.copilotPlan ? `Copilot ${account.copilotPlan}` : undefined;
				} catch (e) {
					finish(session, "error", {
						error: `Signed in, but the Copilot account check failed: ${errorMessage(e)}`,
					});
					return;
				}
				await pickUp(session);
				finish(session, "completed", accountLabel ? { accountLabel } : {});
				return;
			}
		} catch (e) {
			finish(session, "error", { error: errorMessage(e) });
		}
	}

	/** Exchange a ChatGPT code; shared by the loopback listener and the paste path. */
	async function completePkce(session: Session, code: string): Promise<void> {
		const p = session.pkce;
		if (!p || session.view.status !== "pending" || p.inFlight) return;
		p.inFlight = true;
		try {
			const tokens = await core.exchangeCodeForTokens(authDeps(), {
				code,
				codeVerifier: p.pkce.verifier,
			});
			if (session.view.status !== "pending") return;
			core.createChatGptStore(p.storePath).save(tokens);
			let accountLabel: string = tokens.accountId;
			try {
				accountLabel = core.extractIdClaims(tokens.idToken).email ?? tokens.accountId;
			} catch {
				/* opaque id_token — fall back to the account id */
			}
			await pickUp(session);
			finish(session, "completed", { accountLabel });
		} catch (e) {
			finish(session, "error", { error: errorMessage(e) });
		} finally {
			p.inFlight = false;
		}
	}

	function sessionFor(
		backendId: string,
		sessionId: string | undefined,
	): { ok: true; session: Session } | { ok: false; error: string } {
		const session = sessionId ? sessions.get(sessionId) : undefined;
		if (!session || session.view.backendId !== backendId) {
			return {
				ok: false,
				error: `No login session "${sessionId ?? ""}" for backend "${backendId}"`,
			};
		}
		return { ok: true, session };
	}

	/** The local listener's callback handler: validate, exchange, answer the tab. */
	function localCallbackHandler(session: Session, state: string) {
		return async (url: URL): Promise<Response> => {
			if (url.pathname !== CHATGPT_CALLBACK_PATH) {
				return new Response("not found", { status: 404 });
			}
			const errorParam = url.searchParams.get("error");
			if (errorParam) {
				finish(session, "error", { error: `Authorization failed: ${errorParam}` });
				return callbackPage(
					400,
					"Login failed",
					`Login failed: ${errorParam}. You can close this tab.`,
				);
			}
			const code = url.searchParams.get("code");
			if (!code || url.searchParams.get("state") !== state) {
				return callbackPage(
					400,
					"Invalid callback",
					"Invalid callback (missing code or state mismatch).",
				);
			}
			await completePkce(session, code);
			return session.view.status === "completed"
				? callbackPage(200, "Signed in", "Signed in to ChatGPT for bound. You can close this tab.")
				: callbackPage(
						400,
						"Login failed",
						`Login failed: ${session.view.error ?? "unknown error"}`,
					);
		};
	}

	/**
	 * Pick the capture host: an explicit `local` / peer site id, else this host
	 * when the web server is loopback-bound, else the best online peer.
	 */
	function resolveCaptureHost(
		requested: string | undefined,
	): { ok: true; host: CaptureHostInfo | null; remote: boolean } | { ok: false; error: string } {
		const peers = relay?.listHosts() ?? [];
		if (requested === CAPTURE_NONE) return { ok: true, host: null, remote: false };
		if (requested === "local" || requested === localHost.siteId) {
			return { ok: true, host: localHost, remote: false };
		}
		if (requested && requested !== "auto") {
			const peer = peers.find((p) => p.siteId === requested);
			if (!peer) {
				return { ok: false, error: `Host "${requested}" is not online for callback capture` };
			}
			return { ok: true, host: peer, remote: true };
		}
		if (deps?.loopback) return { ok: true, host: localHost, remote: false };
		const best = peers[0];
		return best ? { ok: true, host: best, remote: true } : { ok: true, host: null, remote: false };
	}

	// A capture host relays the caught callback back here. Match the session,
	// the capture host that holds it, and the state before exchanging the code;
	// anything else is dropped without detail (the payload carries a code).
	relay?.onDeliver(async (payload, sourceSiteId) => {
		const session = sessions.get(payload.session_id);
		if (
			!session?.pkce ||
			session.view.status !== "pending" ||
			session.remoteCapture !== sourceSiteId ||
			payload.state !== session.pkce.state
		) {
			return;
		}
		// The capture host already released its listener after delivering.
		session.remoteCapture = null;
		if (payload.error) {
			finish(session, "error", { error: `Authorization failed: ${payload.error}` });
			return;
		}
		if (payload.code) await completePkce(session, payload.code);
	});

	const agy = deps?.antigravity
		? createAntigravityOAuthRoutes(deps.antigravity, deps.providerRelay)
		: null;
	const base = new Hono();
	// Registered first, so `/antigravity/*` never reaches the declared-backend routes.
	if (agy) base.route("/", agy.app);

	const local = base
		.get("/", (c) => {
			const backends = deps?.listBackends() ?? [];
			const providers = backends
				.filter((b) => OAUTH_PROVIDERS.has(b.provider) && b.tokenStorePath)
				.map((b) => {
					const provider = b.provider as OAuthProviderKind;
					const path = b.tokenStorePath as string;
					let authenticated = false;
					let expiresAt: string | undefined;
					let accountLabel: string | undefined;
					if (provider === "chatgpt-oauth") {
						const tokens = core.createChatGptStore(path).load();
						if (tokens) {
							authenticated = true;
							expiresAt = iso(tokens.accessTokenExpiresAt);
							try {
								accountLabel = core.extractIdClaims(tokens.idToken).email ?? tokens.accountId;
							} catch {
								accountLabel = tokens.accountId;
							}
						}
					} else {
						const tokens = core.createCopilotStore(path).load();
						if (tokens) {
							authenticated = true;
							expiresAt = iso(tokens.accessTokenExpiresAt);
						}
					}
					const sid = latestByBackend.get(b.id);
					const session = sid ? (sessions.get(sid)?.view ?? null) : null;
					return {
						id: b.id,
						provider,
						authenticated,
						...(expiresAt && { expiresAt }),
						...((accountLabel ?? session?.accountLabel) && {
							accountLabel: accountLabel ?? session?.accountLabel,
						}),
						loopback: deps?.loopback ?? false,
						session,
					};
				});
			const agyListing = agy?.listing(deps?.loopback ?? false);
			const listed = agyListing ? [...providers, agyListing] : providers;
			if (!deps) return c.json({ available: false, providers: listed });
			const captureHosts = [
				{ ...localHost, remote: false },
				...(relay?.listHosts() ?? []).map((h) => ({ ...h, remote: true })),
			];
			return c.json({ available: true, providers: listed, captureHosts });
		})
		.post("/:backendId/start", async (c) => {
			const resolved = resolveBackend(c.req.param("backendId"));
			if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
			const { backend } = resolved;

			if (backend.provider === "github-copilot") {
				let grant: DeviceCodeGrant;
				try {
					grant = await core.startDeviceFlow(authDeps());
				} catch (e) {
					return c.json({ error: `Could not start the device flow: ${errorMessage(e)}` }, 502);
				}
				const session = newSession(backend.id, "device_code");
				Object.assign(session.view, {
					verificationUri: grant.verificationUri,
					userCode: grant.userCode,
					expiresAt: iso(grant.expiresAt),
				});
				void runCopilotPoller(session, grant, backend.tokenStorePath);
				return c.json({
					flow: "device_code" as const,
					sessionId: session.view.sessionId,
					verificationUri: grant.verificationUri,
					userCode: grant.userCode,
					expiresIn: Math.max(0, Math.round((grant.expiresAt - now()) / 1000)),
				});
			}

			const body = (await c.req.json().catch(() => null)) as { captureHost?: unknown } | null;
			const capture = resolveCaptureHost(
				typeof body?.captureHost === "string" ? body.captureHost : undefined,
			);
			if (!capture.ok) return c.json({ error: capture.error }, 400);

			const pkce = core.generatePkce();
			const state = core.generateState();
			const authorizeUrl = core.buildAuthorizeUrl({ pkce, state });
			const session = newSession(backend.id, "pkce");
			session.pkce = { pkce, state, storePath: backend.tokenStorePath, inFlight: false };
			session.timer = setTimeout(() => {
				finish(session, "error", { error: "The sign-in window expired. Sign in again." });
			}, pkceTtl);
			(session.timer as { unref?: () => void }).unref?.();

			let callbackListening = false;
			let callbackHost: OAuthCallbackHostView | undefined;
			let callbackError: string | undefined;
			const host = capture.host;
			if (host && !capture.remote) {
				try {
					session.listener = startListener(localCallbackHandler(session, state));
					callbackListening = true;
				} catch {
					// EADDRINUSE (CLI login or Codex holds 1455): fall back to paste.
					session.listener = null;
					callbackError = `localhost:1455 is busy on ${host.hostName}`;
				}
			} else if (host && relay) {
				try {
					const answer = await relay.listen(host.siteId, {
						session_id: session.view.sessionId,
						state,
						ttl_ms: pkceTtl,
					});
					if (answer.listening) {
						if (session.view.status === "pending") {
							session.remoteCapture = host.siteId;
							callbackListening = true;
						} else {
							// Cancelled or superseded while the peer was binding.
							void relay.stop(host.siteId, session.view.sessionId).catch(() => {});
						}
					} else {
						callbackError = `${host.hostName} could not listen on localhost:1455${answer.error ? `: ${answer.error}` : ""}`;
					}
				} catch (e) {
					callbackError = `${host.hostName} did not answer the callback capture request: ${errorMessage(e)}`;
				}
			}
			if (callbackListening && host) callbackHost = { ...host, remote: capture.remote };
			Object.assign(session.view, {
				authorizeUrl,
				callbackListening,
				...(callbackHost && { callbackHost }),
				...(callbackError && { callbackError }),
				expiresAt: iso(now() + pkceTtl),
			});
			return c.json({
				flow: "pkce" as const,
				sessionId: session.view.sessionId,
				authorizeUrl,
				callbackListening,
				...(callbackHost && { callbackHost }),
				...(callbackError && { callbackError }),
				supportsPasteFallback: true as const,
			});
		})
		.post("/:backendId/complete", async (c) => {
			const backendId = c.req.param("backendId");
			const resolved = resolveBackend(backendId);
			if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
			const body = (await c.req.json().catch(() => null)) as {
				sessionId?: unknown;
				redirectUrl?: unknown;
			} | null;
			const sessionId = typeof body?.sessionId === "string" ? body.sessionId : undefined;
			const redirectUrl = typeof body?.redirectUrl === "string" ? body.redirectUrl.trim() : "";
			const found = sessionFor(backendId, sessionId);
			if (!found.ok) return c.json({ error: found.error }, 404);
			const { session } = found;
			if (!session.pkce) {
				return c.json({ error: "This session does not accept a redirect URL" }, 400);
			}
			if (session.view.status !== "pending") {
				return c.json({ error: `The session is already ${session.view.status}` }, 409);
			}
			let url: URL;
			try {
				url = new URL(redirectUrl);
			} catch {
				return c.json({ error: "Paste the full redirect URL from the browser address bar" }, 400);
			}
			const errorParam = url.searchParams.get("error");
			if (errorParam) {
				finish(session, "error", { error: `Authorization failed: ${errorParam}` });
				return c.json({ error: `Authorization failed: ${errorParam}` }, 400);
			}
			const code = url.searchParams.get("code");
			if (!code) return c.json({ error: "The redirect URL has no code parameter" }, 400);
			if (url.searchParams.get("state") !== session.pkce.state) {
				return c.json(
					{ error: "State mismatch: this redirect URL belongs to a different sign-in attempt" },
					400,
				);
			}
			await completePkce(session, code);
			const outcome = session.view.status as OAuthSessionStatus;
			if (outcome !== "completed") {
				return c.json(
					{ error: session.view.error ?? "Sign-in failed", session: session.view },
					502,
				);
			}
			return c.json(session.view);
		})
		.get("/:backendId/status", (c) => {
			const backendId = c.req.param("backendId");
			const found = sessionFor(backendId, c.req.query("sessionId"));
			if (!found.ok) return c.json({ error: found.error }, 404);
			return c.json(found.session.view);
		})
		.post("/:backendId/cancel", async (c) => {
			const backendId = c.req.param("backendId");
			const body = (await c.req.json().catch(() => null)) as { sessionId?: unknown } | null;
			const sessionId =
				typeof body?.sessionId === "string" ? body.sessionId : latestByBackend.get(backendId);
			const found = sessionFor(backendId, sessionId);
			if (!found.ok) return c.json({ error: found.error }, 404);
			finish(found.session, "cancelled");
			return c.json(found.session.view);
		});

	const providerRelay = deps ? deps.providerRelay : undefined;
	if (!providerRelay) return local;

	// A peer relays one login action for a backend declared HERE. Run it
	// against the same routes (and so the same sessions) the local UI uses.
	providerRelay.onRequest(async (payload) => {
		const res = await local.request(...localRequestFor(payload));
		const body: unknown = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
		return { status: res.status, body };
	});

	const peerById = (siteId: string) => providerRelay.listHosts().find((h) => h.siteId === siteId);
	const isRemote = (host: string | undefined): host is string =>
		!!host && host !== "local" && host !== localHost.siteId;

	/** Rewrite a relayed session view's capture host into this host's perspective. */
	function localizeView(view: unknown): unknown {
		if (!view || typeof view !== "object") return view;
		const v = view as { callbackHost?: OAuthCallbackHostView; session?: unknown };
		const out: Record<string, unknown> = { ...(view as Record<string, unknown>) };
		if (v.callbackHost) {
			out.callbackHost = { ...v.callbackHost, remote: v.callbackHost.siteId !== localHost.siteId };
		}
		if (v.session) out.session = localizeView(v.session);
		return out;
	}

	/**
	 * Where a relayed ChatGPT login catches its callback, named as a site id the
	 * owner understands: this host (the operator's browser is here) or a peer,
	 * resolved with the same rule a local login uses; `none` means paste.
	 */
	function relayedCaptureHost(requested: string | undefined, ownerSiteId: string) {
		// The owner itself is always a valid choice: it binds its own listener.
		if (requested === ownerSiteId) return { ok: true as const, captureHost: ownerSiteId };
		const capture = resolveCaptureHost(requested);
		if (!capture.ok) return capture;
		return { ok: true as const, captureHost: capture.host?.siteId ?? CAPTURE_NONE };
	}

	async function proxy(
		c: Context,
		siteId: string,
		payload: OAuthProviderRequestPayload,
	): Promise<Response> {
		const peer = peerById(siteId);
		if (!peer) return c.json({ error: `Host "${siteId}" is not online` }, 404);
		let answer: OAuthProviderRequestResult;
		try {
			answer = (await providerRelay?.request(siteId, payload)) as OAuthProviderRequestResult;
		} catch (e) {
			return c.json({ error: `${peer.hostName} did not answer: ${errorMessage(e)}` }, 502);
		}
		return c.json(localizeView(answer.body) as object, answer.status as ContentfulStatusCode);
	}

	return new Hono()
		.get("/", async (c) => {
			const res = await local.request("/");
			const body = (await res.json()) as {
				available: boolean;
				providers: Array<Record<string, unknown>>;
				captureHosts?: unknown[];
			};
			const here: OAuthCallbackHostView = { ...localHost, remote: false };
			const providers = body.providers.map((p) => ({ ...p, host: here }));
			const unreachableHosts: Array<CaptureHostInfo & { error: string }> = [];
			const remote = await Promise.all(
				providerRelay.listHosts().map(async (peer) => {
					try {
						const answer = await providerRelay.request(peer.siteId, { action: "list" });
						// 503: the peer runs no OAuth login support (no web server). Not an error.
						if (answer.status === 503) return [];
						const list = answer.body as { providers?: Array<Record<string, unknown>> } | null;
						if (answer.status !== 200 || !Array.isArray(list?.providers)) {
							throw new Error(`HTTP ${answer.status}`);
						}
						const there: OAuthCallbackHostView = { ...peer, remote: true };
						return list.providers.map((p) => ({
							...(localizeView(p) as Record<string, unknown>),
							host: there,
							// Capture is decided here, where the operator's browser session is.
							loopback: deps?.loopback ?? false,
						}));
					} catch (e) {
						unreachableHosts.push({ ...peer, error: errorMessage(e) });
						return [];
					}
				}),
			);
			return c.json({
				...body,
				providers: [...providers, ...remote.flat()],
				...(unreachableHosts.length > 0 && { unreachableHosts }),
			});
		})
		.post("/:backendId/start", async (c, next) => {
			const host = c.req.query("host");
			if (!isRemote(host)) return next();
			const body = (await c.req.json().catch(() => null)) as { captureHost?: unknown } | null;
			const capture = relayedCaptureHost(
				typeof body?.captureHost === "string" ? body.captureHost : undefined,
				host,
			);
			if (!capture.ok) return c.json({ error: capture.error }, 400);
			return proxy(c, host, {
				action: "start",
				backend_id: c.req.param("backendId"),
				capture_host: capture.captureHost,
			});
		})
		.post("/:backendId/complete", async (c, next) => {
			const host = c.req.query("host");
			if (!isRemote(host)) return next();
			const body = (await c.req.json().catch(() => null)) as {
				sessionId?: unknown;
				redirectUrl?: unknown;
				code?: unknown;
			} | null;
			if (typeof body?.sessionId !== "string" || !body.sessionId) {
				return c.json({ error: "sessionId is required" }, 400);
			}
			return proxy(c, host, {
				action: "complete",
				backend_id: c.req.param("backendId"),
				session_id: body.sessionId,
				redirect_url: typeof body.redirectUrl === "string" ? body.redirectUrl : "",
				...(typeof body.code === "string" && body.code && { code: body.code }),
			});
		})
		.get("/:backendId/status", async (c, next) => {
			const host = c.req.query("host");
			if (!isRemote(host)) return next();
			const sessionId = c.req.query("sessionId");
			if (!sessionId) return c.json({ error: "sessionId is required" }, 400);
			return proxy(c, host, {
				action: "status",
				backend_id: c.req.param("backendId"),
				session_id: sessionId,
			});
		})
		.post("/:backendId/cancel", async (c, next) => {
			const host = c.req.query("host");
			if (!isRemote(host)) return next();
			const body = (await c.req.json().catch(() => null)) as { sessionId?: unknown } | null;
			return proxy(c, host, {
				action: "cancel",
				backend_id: c.req.param("backendId"),
				...(typeof body?.sessionId === "string" &&
					body.sessionId && { session_id: body.sessionId }),
			});
		})
		.route("/", local);
}

/**
 * The local route request that runs one relayed login action. It carries
 * {@link OAUTH_RELAYED_HEADER}, so an Antigravity action is never forwarded twice.
 */
function localRequestFor(payload: OAuthProviderRequestPayload): [string, RequestInit] {
	const relayed = { [OAUTH_RELAYED_HEADER]: "1" };
	const json = (body: unknown): RequestInit => ({
		method: "POST",
		headers: { "content-type": "application/json", ...relayed },
		body: JSON.stringify(body),
	});
	if (payload.action === "list") return ["/", { headers: relayed }];
	const base = `/${encodeURIComponent(payload.backend_id)}`;
	switch (payload.action) {
		case "start":
			return [
				`${base}/start`,
				json(payload.capture_host ? { captureHost: payload.capture_host } : {}),
			];
		case "complete":
			return [
				`${base}/complete`,
				json({
					sessionId: payload.session_id,
					redirectUrl: payload.redirect_url ?? "",
					...(payload.code !== undefined && { code: payload.code }),
				}),
			];
		case "confirm":
			return [`${base}/confirm`, json({ sessionId: payload.session_id, account: payload.account })];
		case "sign_out":
			return [`${base}/sign_out`, json({})];
		case "status":
			return [
				`${base}/status?sessionId=${encodeURIComponent(payload.session_id)}`,
				{ headers: relayed },
			];
		case "cancel":
			return [`${base}/cancel`, json(payload.session_id ? { sessionId: payload.session_id } : {})];
	}
}

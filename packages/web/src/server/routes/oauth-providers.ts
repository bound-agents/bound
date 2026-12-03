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
 *     state and, when the web server is loopback-bound, a temporary callback
 *     listener on 127.0.0.1:1455 (the registered redirect_uri port). When that
 *     port is taken or the bind is not loopback, the operator pastes the
 *     redirect URL into `complete` instead.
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
import { Hono } from "hono";

export type OAuthProviderKind = "github-copilot" | "chatgpt-oauth";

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
type StartCallbackListener = (
	handler: (url: URL) => Response | Promise<Response>,
) => CallbackListener;

/** The ChatGPT redirect_uri is http://localhost:1455/auth/callback. */
const CHATGPT_CALLBACK_PORT = 1455;
const CHATGPT_CALLBACK_PATH = "/auth/callback";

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
}

interface Session {
	view: OAuthSessionView;
	abort: AbortController;
	listener: CallbackListener | null;
	timer: ReturnType<typeof setTimeout> | null;
	/** PKCE only. */
	pkce?: { pkce: PkcePair; state: string; storePath: string; inFlight: boolean };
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

	return new Hono()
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
			return c.json({ available: deps !== null, providers });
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

			const pkce = core.generatePkce();
			const state = core.generateState();
			const authorizeUrl = core.buildAuthorizeUrl({ pkce, state });
			const session = newSession(backend.id, "pkce");
			session.pkce = { pkce, state, storePath: backend.tokenStorePath, inFlight: false };
			let callbackListening = false;
			if (deps?.loopback) {
				try {
					session.listener = startListener(async (url) => {
						if (url.pathname !== CHATGPT_CALLBACK_PATH) {
							return new Response("not found", { status: 404 });
						}
						const errorParam = url.searchParams.get("error");
						if (errorParam) {
							finish(session, "error", { error: `Authorization failed: ${errorParam}` });
							return new Response(`Login failed: ${errorParam}. You can close this tab.`, {
								status: 400,
							});
						}
						const code = url.searchParams.get("code");
						if (!code || url.searchParams.get("state") !== state) {
							return new Response("Invalid callback (missing code or state mismatch).", {
								status: 400,
							});
						}
						await completePkce(session, code);
						return session.view.status === "completed"
							? new Response("Signed in to ChatGPT for bound. You can close this tab.", {
									headers: { "content-type": "text/plain" },
								})
							: new Response(`Login failed: ${session.view.error ?? "unknown error"}`, {
									status: 400,
								});
					});
					callbackListening = true;
				} catch {
					// EADDRINUSE (CLI login or Codex holds 1455): fall back to paste.
					session.listener = null;
				}
			}
			session.timer = setTimeout(() => {
				finish(session, "error", { error: "The sign-in window expired. Sign in again." });
			}, pkceTtl);
			(session.timer as { unref?: () => void }).unref?.();
			Object.assign(session.view, {
				authorizeUrl,
				callbackListening,
				expiresAt: iso(now() + pkceTtl),
			});
			return c.json({
				flow: "pkce" as const,
				sessionId: session.view.sessionId,
				authorizeUrl,
				callbackListening,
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
}

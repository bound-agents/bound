import { describe, expect, it } from "bun:test";
import type { ChatGptTokens, CopilotTokens } from "@bound/llm";
import {
	type CallbackListener,
	type CaptureHostInfo,
	createOAuthProvidersRoutes,
	type DeclaredBackend,
	type OAuthCallbackRelay,
	type OAuthProviderRelay,
	type OAuthProvidersCore,
	type OAuthProvidersDeps,
	startLoopbackCallbackListener,
	type TokenStoreLike,
} from "../oauth-providers";

/**
 * Web-UI OAuth provider login routes (#329). The OAuth core, token stores, and
 * the loopback listener are faked: tests drive the Copilot device poller, the
 * ChatGPT PKCE listener and paste paths, and the error edges.
 */

const BACKENDS: DeclaredBackend[] = [
	{ id: "copilot", provider: "github-copilot", tokenStorePath: "/cfg/copilot-auth.json" },
	{ id: "codex", provider: "chatgpt-oauth", tokenStorePath: "/cfg/chatgpt-auth.json" },
	{ id: "opus", provider: "bedrock" },
];

const COPILOT_TOKENS: CopilotTokens = {
	accessToken: "ghu_new",
	refreshToken: "ghr_new",
	accessTokenExpiresAt: 9_000_000,
};
const CHATGPT_TOKENS: ChatGptTokens = {
	accessToken: "at",
	refreshToken: "rt",
	idToken: "id",
	accountId: "acct-1",
	accessTokenExpiresAt: 8_000_000,
};

class MemStore<T> implements TokenStoreLike<T> {
	constructor(public value: T | null = null) {}
	load() {
		return this.value;
	}
	save(tokens: T) {
		this.value = tokens;
	}
}

interface Harness {
	app: ReturnType<typeof createOAuthProvidersRoutes>;
	copilotStores: Map<string, MemStore<CopilotTokens>>;
	chatgptStores: Map<string, MemStore<ChatGptTokens>>;
	saved: string[];
	exchanged: Array<{ code: string; codeVerifier: string }>;
	polls: number;
	listener: {
		handler: ((url: URL) => Response | Promise<Response>) | null;
		stopped: number;
		port?: number;
	};
	release: () => void;
}

function setup(
	opts: {
		pollResults?: Array<"pending" | "complete" | "slow_down" | "throw">;
		loopback?: boolean;
		listenerThrows?: boolean;
		withDeps?: boolean;
		/** Bind the real Bun.serve callback listener on an ephemeral port. */
		realListener?: boolean;
		providerRelay?: OAuthProviderRelay;
		callbackRelay?: OAuthCallbackRelay;
		localHost?: CaptureHostInfo;
		backends?: DeclaredBackend[];
	} = {},
): Harness {
	const copilotStores = new Map<string, MemStore<CopilotTokens>>();
	const chatgptStores = new Map<string, MemStore<ChatGptTokens>>();
	const store = <T>(m: Map<string, MemStore<T>>, path: string) => {
		let s = m.get(path);
		if (!s) {
			s = new MemStore<T>();
			m.set(path, s);
		}
		return s;
	};
	const pollResults = [...(opts.pollResults ?? ["complete"])];
	// Manually-released sleep so tests control each poll step.
	let wake: (() => void) | null = null;
	const h: Harness = {
		app: null as unknown as Harness["app"],
		copilotStores,
		chatgptStores,
		saved: [],
		exchanged: [],
		polls: 0,
		listener: { handler: null, stopped: 0 },
		release: () => {
			const w = wake;
			wake = null;
			w?.();
		},
	};
	const core: Partial<OAuthProvidersCore> = {
		startDeviceFlow: async () => ({
			deviceCode: "dev-code",
			userCode: "ABCD-1234",
			verificationUri: "https://github.com/login/device",
			intervalSeconds: 5,
			expiresAt: 1_000_000 + 900_000,
		}),
		pollDeviceToken: async () => {
			h.polls++;
			const next = pollResults.shift() ?? "pending";
			if (next === "throw") throw new Error("device authorization failed: access_denied");
			if (next === "complete") return { status: "complete", tokens: COPILOT_TOKENS };
			if (next === "slow_down") return { status: "slow_down", intervalSeconds: 10 };
			return { status: "pending" };
		},
		fetchAccountInfo: async () => ({
			chatEnabled: true,
			copilotPlan: "individual",
			apiEndpoint: "https://api.individual.githubcopilot.com",
		}),
		generatePkce: () => ({ verifier: "verifier-1", challenge: "challenge-1" }),
		generateState: () => "state-1",
		buildAuthorizeUrl: ({ state }) => `https://auth.openai.com/oauth/authorize?state=${state}`,
		exchangeCodeForTokens: async (_deps, params) => {
			h.exchanged.push(params);
			if (params.code === "bad") throw new Error("token exchange failed: 400");
			return CHATGPT_TOKENS;
		},
		extractIdClaims: () => ({ email: "kara@example.com" }),
		createCopilotStore: (path) => store(copilotStores, path),
		createChatGptStore: (path) => store(chatgptStores, path),
	};
	const deps: OAuthProvidersDeps = {
		listBackends: () => opts.backends ?? BACKENDS,
		...(opts.providerRelay && { providerRelay: opts.providerRelay }),
		...(opts.callbackRelay && { callbackRelay: opts.callbackRelay }),
		...(opts.localHost && { localHost: opts.localHost }),
		onTokensSaved: async (id) => {
			h.saved.push(id);
			return true;
		},
		loopback: opts.loopback ?? true,
		now: () => 1_000_000,
		core,
		sleep: (_ms, signal) =>
			new Promise<void>((resolve) => {
				wake = resolve;
				signal.addEventListener("abort", () => resolve());
			}),
		startCallbackListener: (handler): CallbackListener => {
			if (opts.listenerThrows) throw new Error("EADDRINUSE");
			h.listener.handler = handler;
			if (opts.realListener) {
				const real = startLoopbackCallbackListener(handler, 0);
				h.listener.port = real.port;
				return {
					stop: () => {
						h.listener.stopped++;
						real.stop();
					},
				};
			}
			return { stop: () => h.listener.stopped++ };
		},
	};
	h.app = createOAuthProvidersRoutes(opts.withDeps === false ? null : deps);
	return h;
}

const post = (app: Harness["app"], path: string, body: unknown = {}) =>
	app.request(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

/** Let the background poller run until it parks in sleep or finishes. */
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("GET /", () => {
	it("lists only declared OAuth backends with their auth status", async () => {
		const h = setup();
		h.chatgptStores.set("/cfg/chatgpt-auth.json", new MemStore(CHATGPT_TOKENS));
		const res = await h.app.request("/");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			available: boolean;
			providers: Array<Record<string, unknown>>;
		};
		expect(body.available).toBe(true);
		expect(body.providers.map((p) => p.id)).toEqual(["copilot", "codex"]);
		expect(body.providers[0]).toMatchObject({
			provider: "github-copilot",
			authenticated: false,
			loopback: true,
			session: null,
		});
		expect(body.providers[1]).toMatchObject({
			provider: "chatgpt-oauth",
			authenticated: true,
			accountLabel: "kara@example.com",
			expiresAt: new Date(8_000_000).toISOString(),
		});
	});

	it("reports unavailable and every action as 503 without deps", async () => {
		const h = setup({ withDeps: false });
		expect(await (await h.app.request("/")).json()).toEqual({ available: false, providers: [] });
		expect((await post(h.app, "/copilot/start")).status).toBe(503);
	});
});

describe("github-copilot device flow", () => {
	it("returns the device code and the poller saves tokens and calls refreshAuth", async () => {
		const h = setup({ pollResults: ["pending", "complete"] });
		const res = await post(h.app, "/copilot/start");
		expect(res.status).toBe(200);
		const start = (await res.json()) as Record<string, unknown>;
		expect(start).toMatchObject({
			flow: "device_code",
			verificationUri: "https://github.com/login/device",
			userCode: "ABCD-1234",
			expiresIn: 900,
		});
		const sessionId = start.sessionId as string;
		const status = async () =>
			(await (await h.app.request(`/copilot/status?sessionId=${sessionId}`)).json()) as Record<
				string,
				unknown
			>;
		expect((await status()).status).toBe("pending");

		await tick();
		h.release(); // poll 1: pending
		await tick();
		expect(h.polls).toBe(1);
		expect((await status()).status).toBe("pending");
		h.release(); // poll 2: complete
		await tick();

		const done = await status();
		expect(done).toMatchObject({ status: "completed", accountLabel: "Copilot individual" });
		expect(h.copilotStores.get("/cfg/copilot-auth.json")?.value).toEqual(COPILOT_TOKENS);
		expect(h.saved).toEqual(["copilot"]);

		const list = (await (await h.app.request("/")).json()) as {
			providers: Array<Record<string, unknown>>;
		};
		expect(list.providers[0]).toMatchObject({ authenticated: true });
	});

	it("marks the session as error when the poll fails terminally", async () => {
		const h = setup({ pollResults: ["throw"] });
		const { sessionId } = (await (await post(h.app, "/copilot/start")).json()) as {
			sessionId: string;
		};
		await tick();
		h.release();
		await tick();
		const s = (await (await h.app.request(`/copilot/status?sessionId=${sessionId}`)).json()) as {
			status: string;
			error: string;
		};
		expect(s.status).toBe("error");
		expect(s.error).toContain("access_denied");
		expect(h.saved).toEqual([]);
	});

	it("cancel stops the poller before it saves anything", async () => {
		const h = setup({ pollResults: ["complete"] });
		const { sessionId } = (await (await post(h.app, "/copilot/start")).json()) as {
			sessionId: string;
		};
		await tick();
		const res = await post(h.app, "/copilot/cancel", { sessionId });
		expect(res.status).toBe(200);
		expect(((await res.json()) as { status: string }).status).toBe("cancelled");
		await tick();
		expect(h.polls).toBe(0);
		expect(h.copilotStores.get("/cfg/copilot-auth.json")?.value ?? null).toBeNull();
	});
});

describe("chatgpt-oauth PKCE flow", () => {
	it("auto-completes through the loopback callback listener", async () => {
		const h = setup();
		const res = await post(h.app, "/codex/start");
		const start = (await res.json()) as Record<string, unknown>;
		expect(start).toMatchObject({
			flow: "pkce",
			authorizeUrl: "https://auth.openai.com/oauth/authorize?state=state-1",
			callbackListening: true,
			supportsPasteFallback: true,
		});
		expect(h.listener.handler).not.toBeNull();

		const wrong = await h.listener.handler?.(
			new URL("http://localhost:1455/auth/callback?code=c&state=other"),
		);
		expect(wrong?.status).toBe(400);
		expect(h.exchanged).toEqual([]);

		const ok = await h.listener.handler?.(
			new URL("http://localhost:1455/auth/callback?code=code-1&state=state-1"),
		);
		expect(ok?.status).toBe(200);
		expect(h.exchanged).toEqual([{ code: "code-1", codeVerifier: "verifier-1" }]);
		expect(h.chatgptStores.get("/cfg/chatgpt-auth.json")?.value).toEqual(CHATGPT_TOKENS);
		expect(h.saved).toEqual(["codex"]);
		expect(h.listener.stopped).toBe(1);
		const s = (await (
			await h.app.request(`/codex/status?sessionId=${start.sessionId as string}`)
		).json()) as Record<string, unknown>;
		expect(s).toMatchObject({ status: "completed", accountLabel: "kara@example.com" });
	});

	it("falls back to paste when the callback port is taken, and completes from the redirect URL", async () => {
		const h = setup({ listenerThrows: true });
		const start = (await (await post(h.app, "/codex/start")).json()) as {
			sessionId: string;
			callbackListening: boolean;
		};
		expect(start.callbackListening).toBe(false);
		const res = await post(h.app, "/codex/complete", {
			sessionId: start.sessionId,
			redirectUrl: "http://localhost:1455/auth/callback?code=code-2&state=state-1",
		});
		expect(res.status).toBe(200);
		expect(((await res.json()) as { status: string }).status).toBe("completed");
		expect(h.exchanged).toEqual([{ code: "code-2", codeVerifier: "verifier-1" }]);
		expect(h.saved).toEqual(["codex"]);
		// A finished session rejects a second paste.
		const again = await post(h.app, "/codex/complete", {
			sessionId: start.sessionId,
			redirectUrl: "http://localhost:1455/auth/callback?code=code-2&state=state-1",
		});
		expect(again.status).toBe(409);
	});

	it("skips the listener when the web server is not loopback-bound", async () => {
		const h = setup({ loopback: false });
		const start = (await (await post(h.app, "/codex/start")).json()) as {
			callbackListening: boolean;
		};
		expect(start.callbackListening).toBe(false);
		expect(h.listener.handler).toBeNull();
	});

	/** Poll until a fetch to the port is refused, i.e. the listener closed. */
	const waitUntilClosed = async (port: number) => {
		for (let i = 0; i < 40; i++) {
			try {
				await fetch(`http://127.0.0.1:${port}/auth/callback`, {
					headers: { connection: "close" },
				});
			} catch {
				return true;
			}
			await new Promise((r) => setTimeout(r, 25));
		}
		return false;
	};

	it("the real callback listener delivers the success page before closing", async () => {
		const h = setup({ realListener: true });
		const start = (await (await post(h.app, "/codex/start")).json()) as {
			sessionId: string;
			callbackListening: boolean;
		};
		expect(start.callbackListening).toBe(true);
		const port = h.listener.port as number;
		expect(port).toBeGreaterThan(0);

		// finish() -> listener.stop() runs before the handler returns; the response
		// must still arrive intact instead of ECONNRESET.
		const res = await fetch(`http://127.0.0.1:${port}/auth/callback?code=code-1&state=state-1`);
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("Signed in to ChatGPT for bound. You can close this tab.");
		expect(h.listener.stopped).toBe(1);
		expect(h.saved).toEqual(["codex"]);
		expect(await waitUntilClosed(port)).toBe(true);
	});

	it("the real callback listener delivers the ?error= page before closing", async () => {
		const h = setup({ realListener: true });
		const start = (await (await post(h.app, "/codex/start")).json()) as { sessionId: string };
		const port = h.listener.port as number;

		const res = await fetch(`http://127.0.0.1:${port}/auth/callback?error=access_denied`);
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("Login failed: access_denied. You can close this tab.");
		expect(h.listener.stopped).toBe(1);
		expect(h.exchanged).toEqual([]);
		const s = (await (
			await h.app.request(`/codex/status?sessionId=${start.sessionId}`)
		).json()) as Record<string, unknown>;
		expect(s).toMatchObject({ status: "error", error: "Authorization failed: access_denied" });
		expect(await waitUntilClosed(port)).toBe(true);
	});

	it("rejects a pasted redirect URL whose state does not match, leaving the session pending", async () => {
		const h = setup({ loopback: false });
		const { sessionId } = (await (await post(h.app, "/codex/start")).json()) as {
			sessionId: string;
		};
		const res = await post(h.app, "/codex/complete", {
			sessionId,
			redirectUrl: "http://localhost:1455/auth/callback?code=code-3&state=forged",
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("State mismatch");
		expect(h.exchanged).toEqual([]);
		const s = (await (await h.app.request(`/codex/status?sessionId=${sessionId}`)).json()) as {
			status: string;
		};
		expect(s.status).toBe("pending");
	});

	it("rejects a paste that is not a URL or has no code", async () => {
		const h = setup({ loopback: false });
		const { sessionId } = (await (await post(h.app, "/codex/start")).json()) as {
			sessionId: string;
		};
		expect((await post(h.app, "/codex/complete", { sessionId, redirectUrl: "nope" })).status).toBe(
			400,
		);
		expect(
			(
				await post(h.app, "/codex/complete", {
					sessionId,
					redirectUrl: "http://localhost:1455/auth/callback?state=state-1",
				})
			).status,
		).toBe(400);
	});

	it("reports a failed code exchange as an error session", async () => {
		const h = setup({ loopback: false });
		const { sessionId } = (await (await post(h.app, "/codex/start")).json()) as {
			sessionId: string;
		};
		const res = await post(h.app, "/codex/complete", {
			sessionId,
			redirectUrl: "http://localhost:1455/auth/callback?code=bad&state=state-1",
		});
		expect(res.status).toBe(502);
		expect(h.saved).toEqual([]);
	});

	it("cancel stops the callback listener and a new start supersedes the old session", async () => {
		const h = setup();
		const first = (await (await post(h.app, "/codex/start")).json()) as { sessionId: string };
		const second = (await (await post(h.app, "/codex/start")).json()) as { sessionId: string };
		expect(second.sessionId).not.toBe(first.sessionId);
		expect(h.listener.stopped).toBe(1);
		expect((await h.app.request(`/codex/status?sessionId=${first.sessionId}`)).status).toBe(404);
		const res = await post(h.app, "/codex/cancel", { sessionId: second.sessionId });
		expect(((await res.json()) as { status: string }).status).toBe("cancelled");
		expect(h.listener.stopped).toBe(2);
	});

	it("records a warning when the backend does not pick up the new tokens", async () => {
		const h = setup({ loopback: false });
		const app = createOAuthProvidersRoutes({
			listBackends: () => BACKENDS,
			onTokensSaved: async () => false,
			loopback: false,
			core: {
				generatePkce: () => ({ verifier: "v", challenge: "c" }),
				generateState: () => "s",
				buildAuthorizeUrl: () => "https://auth.openai.com/x",
				exchangeCodeForTokens: async () => CHATGPT_TOKENS,
				extractIdClaims: () => ({}),
				createChatGptStore: () => new MemStore<ChatGptTokens>(),
			},
		});
		void h;
		const { sessionId } = (await (await post(app, "/codex/start")).json()) as {
			sessionId: string;
		};
		const res = await post(app, "/codex/complete", {
			sessionId,
			redirectUrl: "http://localhost:1455/auth/callback?code=c&state=s",
		});
		const body = (await res.json()) as { status: string; warning?: string; accountLabel?: string };
		expect(body.status).toBe("completed");
		expect(body.accountLabel).toBe("acct-1");
		expect(body.warning).toContain("did not reload");
	});
});

describe("backend validation", () => {
	it("404s an undeclared backend", async () => {
		const h = setup();
		const res = await post(h.app, "/missing/start");
		expect(res.status).toBe(404);
	});

	it("400s a declared non-OAuth backend", async () => {
		const h = setup();
		const res = await post(h.app, "/opus/start");
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("bedrock");
	});

	it("404s a status or cancel for an unknown session", async () => {
		const h = setup();
		expect((await h.app.request("/codex/status?sessionId=nope")).status).toBe(404);
		expect((await post(h.app, "/codex/cancel", { sessionId: "nope" })).status).toBe(404);
	});

	it("404s a status lookup with another backend's session id", async () => {
		const h = setup({ loopback: false });
		const { sessionId } = (await (await post(h.app, "/codex/start")).json()) as {
			sessionId: string;
		};
		expect((await h.app.request(`/copilot/status?sessionId=${sessionId}`)).status).toBe(404);
	});
});

describe("chatgpt-oauth spoke-relayed callback capture (#329)", () => {
	interface FakeRelay {
		relay: NonNullable<OAuthProvidersDeps["callbackRelay"]>;
		listens: Array<{
			siteId: string;
			payload: { session_id: string; state: string; ttl_ms: number };
		}>;
		stops: Array<{ siteId: string; sessionId: string }>;
		deliver: (
			payload: { session_id: string; state: string; code?: string; error?: string },
			sourceSiteId: string,
		) => Promise<void>;
	}

	function relaySetup(
		opts: {
			hosts?: Array<{ siteId: string; hostName: string }>;
			answer?: { listening: boolean; error?: string } | "throw";
			loopback?: boolean;
		} = {},
	) {
		const f: FakeRelay = {
			listens: [],
			stops: [],
			deliver: async () => {
				throw new Error("onDeliver was never registered");
			},
			relay: {
				listHosts: () => opts.hosts ?? [{ siteId: "laptop", hostName: "kara-mbp" }],
				listen: async (siteId, payload) => {
					f.listens.push({ siteId, payload });
					if (opts.answer === "throw") throw new Error("route_health timeout");
					return opts.answer ?? { listening: true };
				},
				stop: async (siteId, sessionId) => {
					f.stops.push({ siteId, sessionId });
				},
				onDeliver: (handler) => {
					f.deliver = handler;
				},
			},
		};
		const h = setup({ loopback: opts.loopback ?? false });
		return { h, f };
	}

	// The shared harness builds its app before a relay exists; rebuild here with
	// the harness' core and stores so every assertion runs through real routes.
	function build(opts: Parameters<typeof relaySetup>[0] = {}) {
		const { h, f } = relaySetup(opts);
		const chatgptStores = h.chatgptStores;
		const exchanged = h.exchanged;
		const saved = h.saved;
		h.app = createOAuthProvidersRoutes({
			listBackends: () => BACKENDS,
			onTokensSaved: async (id) => {
				saved.push(id);
				return true;
			},
			loopback: opts.loopback ?? false,
			now: () => 1_000_000,
			core: {
				generatePkce: () => ({ verifier: "verifier-1", challenge: "challenge-1" }),
				generateState: () => "state-1",
				buildAuthorizeUrl: ({ state }) => `https://auth.openai.com/oauth/authorize?state=${state}`,
				exchangeCodeForTokens: async (_d, params) => {
					exchanged.push(params);
					if (params.code === "bad") throw new Error("token exchange failed: 400");
					return CHATGPT_TOKENS;
				},
				extractIdClaims: () => ({ email: "kara@example.com" }),
				createChatGptStore: (path) => {
					let s = chatgptStores.get(path);
					if (!s) {
						s = new MemStore<ChatGptTokens>();
						chatgptStores.set(path, s);
					}
					return s;
				},
			},
			startCallbackListener: (handler) => {
				h.listener.handler = handler;
				return { stop: () => h.listener.stopped++ };
			},
			callbackRelay: f.relay,
			localHost: { siteId: "hub", hostName: "polaris" },
		});
		return { h, f };
	}

	const status = async (h: Harness, sessionId: string) =>
		(await (await h.app.request(`/codex/status?sessionId=${sessionId}`)).json()) as Record<
			string,
			unknown
		>;

	it("lists the serving host and online peers as capture hosts", async () => {
		const { h } = build();
		const body = (await (await h.app.request("/")).json()) as { captureHosts: unknown };
		expect(body.captureHosts).toEqual([
			{ siteId: "hub", hostName: "polaris", remote: false },
			{ siteId: "laptop", hostName: "kara-mbp", remote: true },
		]);
	});

	it("asks the best online peer to listen when the web server is not loopback-bound", async () => {
		const { h, f } = build();
		const start = (await (await post(h.app, "/codex/start")).json()) as Record<string, unknown>;
		expect(start).toMatchObject({
			flow: "pkce",
			callbackListening: true,
			callbackHost: { siteId: "laptop", hostName: "kara-mbp", remote: true },
			supportsPasteFallback: true,
		});
		expect(f.listens).toEqual([
			{
				siteId: "laptop",
				payload: { session_id: start.sessionId as string, state: "state-1", ttl_ms: 600_000 },
			},
		]);
		// The PKCE verifier never rides the relay.
		expect(JSON.stringify(f.listens)).not.toContain("verifier-1");
		expect(h.listener.handler).toBeNull();
		expect(await status(h, start.sessionId as string)).toMatchObject({
			status: "pending",
			callbackHost: { hostName: "kara-mbp", remote: true },
		});
	});

	it("completes the PKCE exchange from a callback the peer relays back", async () => {
		const { h, f } = build();
		const { sessionId } = (await (await post(h.app, "/codex/start")).json()) as {
			sessionId: string;
		};
		await f.deliver({ session_id: sessionId, state: "state-1", code: "code-r" }, "laptop");
		expect(h.exchanged).toEqual([{ code: "code-r", codeVerifier: "verifier-1" }]);
		expect(h.chatgptStores.get("/cfg/chatgpt-auth.json")?.value).toEqual(CHATGPT_TOKENS);
		expect(h.saved).toEqual(["codex"]);
		expect(await status(h, sessionId)).toMatchObject({
			status: "completed",
			accountLabel: "kara@example.com",
		});
		// The peer released its listener after delivering; no stop round trip.
		expect(f.stops).toEqual([]);
	});

	it("ignores a relayed callback with the wrong state, session, or capture host", async () => {
		const { h, f } = build();
		const { sessionId } = (await (await post(h.app, "/codex/start")).json()) as {
			sessionId: string;
		};
		await f.deliver({ session_id: sessionId, state: "other", code: "c" }, "laptop");
		await f.deliver({ session_id: sessionId, state: "state-1", code: "c" }, "intruder");
		await f.deliver({ session_id: "nope", state: "state-1", code: "c" }, "laptop");
		expect(h.exchanged).toEqual([]);
		expect((await status(h, sessionId)).status).toBe("pending");
	});

	it("records a relayed authorize-leg error", async () => {
		const { h, f } = build();
		const { sessionId } = (await (await post(h.app, "/codex/start")).json()) as {
			sessionId: string;
		};
		await f.deliver({ session_id: sessionId, state: "state-1", error: "access_denied" }, "laptop");
		expect(await status(h, sessionId)).toMatchObject({
			status: "error",
			error: "Authorization failed: access_denied",
		});
		expect(h.exchanged).toEqual([]);
	});

	it("falls back to paste when the peer's port is busy", async () => {
		const { h } = build({
			answer: { listening: false, error: "localhost:1455 is busy (EADDRINUSE)" },
		});
		const start = (await (await post(h.app, "/codex/start")).json()) as Record<string, unknown>;
		expect(start.callbackListening).toBe(false);
		expect(start.callbackHost).toBeUndefined();
		expect(start.callbackError).toContain("kara-mbp could not listen on localhost:1455");
		const res = await post(h.app, "/codex/complete", {
			sessionId: start.sessionId,
			redirectUrl: "http://localhost:1455/auth/callback?code=code-p&state=state-1",
		});
		expect(res.status).toBe(200);
		expect(h.exchanged).toEqual([{ code: "code-p", codeVerifier: "verifier-1" }]);
	});

	it("falls back to paste when the peer does not answer", async () => {
		const { h } = build({ answer: "throw" });
		const start = (await (await post(h.app, "/codex/start")).json()) as Record<string, unknown>;
		expect(start.callbackListening).toBe(false);
		expect(start.callbackError).toContain("did not answer the callback capture request");
	});

	it("falls back to paste when no peer is online", async () => {
		const { h, f } = build({ hosts: [] });
		const start = (await (await post(h.app, "/codex/start")).json()) as Record<string, unknown>;
		expect(start.callbackListening).toBe(false);
		expect(start.callbackError).toBeUndefined();
		expect(f.listens).toEqual([]);
	});

	it("cancel and expiry release the peer's listener", async () => {
		const { h, f } = build();
		const { sessionId } = (await (await post(h.app, "/codex/start")).json()) as {
			sessionId: string;
		};
		await post(h.app, "/codex/cancel", { sessionId });
		expect(f.stops).toEqual([{ siteId: "laptop", sessionId }]);
		// A late relayed callback for the cancelled session does nothing.
		await f.deliver({ session_id: sessionId, state: "state-1", code: "late" }, "laptop");
		expect(h.exchanged).toEqual([]);
	});

	it("honours an explicit capture host choice", async () => {
		const { h, f } = build({
			loopback: true,
			hosts: [
				{ siteId: "laptop", hostName: "kara-mbp" },
				{ siteId: "desk", hostName: "MSI" },
			],
		});
		const viaDesk = (await (
			await post(h.app, "/codex/start", { captureHost: "desk" })
		).json()) as Record<string, unknown>;
		expect(viaDesk.callbackHost).toEqual({ siteId: "desk", hostName: "MSI", remote: true });
		expect(f.listens.at(-1)?.siteId).toBe("desk");

		const local = (await (
			await post(h.app, "/codex/start", { captureHost: "local" })
		).json()) as Record<string, unknown>;
		expect(local.callbackHost).toEqual({ siteId: "hub", hostName: "polaris", remote: false });
		expect(h.listener.handler).not.toBeNull();
		// Starting the local attempt superseded the MSI one, which releases its listener.
		expect(f.stops).toEqual([{ siteId: "desk", sessionId: viaDesk.sessionId as string }]);

		const unknown = await post(h.app, "/codex/start", { captureHost: "ghost" });
		expect(unknown.status).toBe(400);
	});

	it("serves an HTML page from the local listener", async () => {
		const { h } = build({ loopback: true });
		await post(h.app, "/codex/start");
		const res = await h.listener.handler?.(
			new URL("http://localhost:1455/auth/callback?code=code-1&state=state-1"),
		);
		expect(res?.headers.get("content-type")).toContain("text/html");
		expect(await res?.text()).toContain("Signed in to ChatGPT for bound");
	});
});

/**
 * Cross-host model provider login (#448). Two route instances — the requester
 * the operator browses and the owner that declares the backend — wired through
 * an in-memory stand-in for the `oauth_provider_request` relay (payloads pass
 * through JSON, as they do over the durable-work spool).
 */
describe("relayed login across hosts", () => {
	const A: CaptureHostInfo = { siteId: "site-a", hostName: "laptop" };
	const B: CaptureHostInfo = { siteId: "site-b", hostName: "hub" };

	function cluster(
		opts: {
			ownerLoopback?: boolean;
			requesterLoopback?: boolean;
			bOffline?: boolean;
			bThrows?: boolean;
			bAnswer503?: boolean;
		} = {},
	) {
		const handlers = new Map<string, Parameters<OAuthProviderRelay["onRequest"]>[0]>();
		const requests: Array<{ from: string; to: string; payload: unknown }> = [];
		const relayFor = (
			self: CaptureHostInfo,
			peers: () => CaptureHostInfo[],
		): OAuthProviderRelay => ({
			listHosts: peers,
			request: async (siteId, payload) => {
				requests.push({ from: self.siteId, to: siteId, payload });
				if (opts.bThrows && siteId === B.siteId) throw new Error("Timeout waiting for response");
				if (opts.bAnswer503 && siteId === B.siteId) {
					return { status: 503, body: { error: "not available" } };
				}
				const handler = handlers.get(siteId);
				if (!handler) throw new Error(`no route to ${siteId}`);
				const answer = await handler(JSON.parse(JSON.stringify(payload)));
				return JSON.parse(JSON.stringify(answer));
			},
			onRequest: (handler) => handlers.set(self.siteId, handler),
		});
		const listens: Array<{ to: string; payload: unknown }> = [];
		let deliver: Parameters<OAuthCallbackRelay["onDeliver"]>[0] | null = null;
		const callbackRelay: OAuthCallbackRelay = {
			listHosts: () => [A],
			listen: async (siteId, payload) => {
				listens.push({ to: siteId, payload });
				return { listening: true };
			},
			stop: async () => {},
			onDeliver: (h) => {
				deliver = h;
			},
		};
		const owner = setup({
			loopback: opts.ownerLoopback ?? true,
			localHost: B,
			providerRelay: relayFor(B, () => [A]),
			callbackRelay,
		});
		const requester = setup({
			loopback: opts.requesterLoopback ?? true,
			localHost: A,
			backends: [{ id: "local-copilot", provider: "github-copilot", tokenStorePath: "/a/c.json" }],
			providerRelay: relayFor(A, () => (opts.bOffline ? [] : [B])),
		});
		return { owner, requester, requests, listens, deliver: () => deliver };
	}

	it("lists the requester's own backends and every online peer's, tagged by host", async () => {
		const { requester, owner } = cluster();
		owner.copilotStores.set("/cfg/copilot-auth.json", new MemStore(COPILOT_TOKENS));
		const body = (await (await requester.app.request("/")).json()) as {
			providers: Array<{ id: string; authenticated: boolean; host: unknown }>;
			unreachableHosts?: unknown;
		};
		expect(body.providers.map((p) => [p.id, p.host])).toEqual([
			["local-copilot", { ...A, remote: false }],
			["copilot", { ...B, remote: true }],
			["codex", { ...B, remote: true }],
		]);
		expect(body.providers[1]?.authenticated).toBe(true);
		expect(body.unreachableHosts).toBeUndefined();
	});

	it("reports a peer that does not answer, and skips one with no login support", async () => {
		const failing = cluster({ bThrows: true });
		const body = (await (await failing.requester.app.request("/")).json()) as {
			providers: Array<{ id: string }>;
			unreachableHosts: Array<{ siteId: string; error: string }>;
		};
		expect(body.providers.map((p) => p.id)).toEqual(["local-copilot"]);
		expect(body.unreachableHosts).toEqual([{ ...B, error: "Timeout waiting for response" }]);

		const bare = cluster({ bAnswer503: true });
		const quiet = (await (await bare.requester.app.request("/")).json()) as Record<string, unknown>;
		expect(quiet.unreachableHosts).toBeUndefined();
	});

	it("runs a Copilot device login on the owner and saves tokens only there", async () => {
		const { requester, owner, requests } = cluster();
		const res = await post(requester.app, "/copilot/start?host=site-b");
		expect(res.status).toBe(200);
		const start = (await res.json()) as { flow: string; sessionId: string; userCode: string };
		expect(start).toMatchObject({ flow: "device_code", userCode: "ABCD-1234" });
		expect(requests.at(-1)).toEqual({
			from: "site-a",
			to: "site-b",
			payload: { action: "start", backend_id: "copilot", capture_host: "site-a" },
		});

		await tick();
		owner.release();
		await tick();
		const status = (await (
			await requester.app.request(`/copilot/status?host=site-b&sessionId=${start.sessionId}`)
		).json()) as { status: string; accountLabel?: string };
		expect(status).toMatchObject({ status: "completed", accountLabel: "Copilot individual" });
		expect(owner.copilotStores.get("/cfg/copilot-auth.json")?.value).toEqual(COPILOT_TOKENS);
		expect(owner.saved).toEqual(["copilot"]);
		expect(requester.copilotStores.size).toBe(0);
		expect(requester.saved).toEqual([]);
	});

	it("asks the owner to catch a ChatGPT callback on the requester and finishes on delivery", async () => {
		const c = cluster();
		const res = await post(c.requester.app, "/codex/start?host=site-b", { captureHost: "auto" });
		const start = (await res.json()) as {
			flow: string;
			sessionId: string;
			callbackListening: boolean;
			callbackHost: unknown;
		};
		expect(start).toMatchObject({ flow: "pkce", callbackListening: true });
		// The owner sees site-a as a peer; the requester renders it as itself.
		expect(start.callbackHost).toEqual({ ...A, remote: false });
		expect(c.listens).toEqual([
			{
				to: "site-a",
				payload: { session_id: start.sessionId, state: "state-1", ttl_ms: 600_000 },
			},
		]);
		await c.deliver()?.(
			{ session_id: start.sessionId, state: "state-1", code: "the-code" },
			"site-a",
		);
		expect(c.owner.exchanged).toEqual([{ code: "the-code", codeVerifier: "verifier-1" }]);
		expect(c.owner.chatgptStores.get("/cfg/chatgpt-auth.json")?.value).toEqual(CHATGPT_TOKENS);
		const status = (await (
			await c.requester.app.request(`/codex/status?host=site-b&sessionId=${start.sessionId}`)
		).json()) as { status: string };
		expect(status.status).toBe("completed");
	});

	it("passes an explicit capture choice and the paste-only path to the owner", async () => {
		const c = cluster({ requesterLoopback: false });
		await post(c.requester.app, "/codex/start?host=site-b", { captureHost: "site-b" });
		expect(c.requests.at(-1)?.payload).toMatchObject({ capture_host: "site-b" });
		expect(c.listens).toEqual([]);
		expect(c.owner.listener.handler).not.toBeNull();

		const none = cluster({ requesterLoopback: false });
		// Not loopback and no capture peer here: the owner runs the paste-only path.
		const pasteOnly = (await (
			await post(none.requester.app, "/codex/start?host=site-b")
		).json()) as {
			callbackListening: boolean;
		};
		expect(none.requests.at(-1)?.payload).toMatchObject({ capture_host: "none" });
		expect(pasteOnly.callbackListening).toBe(false);
		expect(none.owner.listener.handler).toBeNull();

		const bad = await post(c.requester.app, "/codex/start?host=site-b", { captureHost: "site-z" });
		expect(bad.status).toBe(400);
	});

	it("completes a pasted redirect and cancels through the owner", async () => {
		const c = cluster();
		const start = (await (await post(c.requester.app, "/codex/start?host=site-b")).json()) as {
			sessionId: string;
		};
		const done = await post(c.requester.app, "/codex/complete?host=site-b", {
			sessionId: start.sessionId,
			redirectUrl: "http://localhost:1455/auth/callback?code=pasted&state=state-1",
		});
		expect(done.status).toBe(200);
		expect(c.owner.exchanged).toEqual([{ code: "pasted", codeVerifier: "verifier-1" }]);

		const second = (await (await post(c.requester.app, "/copilot/start?host=site-b")).json()) as {
			sessionId: string;
		};
		const cancelled = await post(c.requester.app, "/copilot/cancel?host=site-b", {
			sessionId: second.sessionId,
		});
		expect(((await cancelled.json()) as { status: string }).status).toBe("cancelled");
	});

	it("relays the owner's error statuses unchanged", async () => {
		const c = cluster();
		const missing = await post(c.requester.app, "/nope/start?host=site-b");
		expect(missing.status).toBe(404);
		const notOAuth = await post(c.requester.app, "/opus/start?host=site-b");
		expect(notOAuth.status).toBe(400);
		const unknownSession = await c.requester.app.request("/codex/status?host=site-b&sessionId=x");
		expect(unknownSession.status).toBe(404);
		const noSession = await c.requester.app.request("/codex/status?host=site-b");
		expect(noSession.status).toBe(400);
		const noSessionComplete = await post(c.requester.app, "/codex/complete?host=site-b", {});
		expect(noSessionComplete.status).toBe(400);
	});

	it("rejects an offline host and reports a relay failure as 502", async () => {
		const offline = cluster({ bOffline: true });
		const res = await post(offline.requester.app, "/copilot/start?host=site-b");
		expect(res.status).toBe(404);
		expect(((await res.json()) as { error: string }).error).toContain("not online");

		const failing = cluster({ bThrows: true });
		const err = await post(failing.requester.app, "/copilot/start?host=site-b");
		expect(err.status).toBe(502);
		expect(((await err.json()) as { error: string }).error).toContain("hub did not answer");
	});

	it("serves `host=local` and this host's site id from the local routes", async () => {
		const { requester, requests } = cluster();
		expect((await post(requester.app, "/local-copilot/start?host=local")).status).toBe(200);
		expect((await post(requester.app, "/local-copilot/start?host=site-a")).status).toBe(200);
		expect(requests).toEqual([]);
	});
});

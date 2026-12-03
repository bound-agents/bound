import { describe, expect, it } from "bun:test";
import type { ChatGptTokens, CopilotTokens } from "@bound/llm";
import {
	type CallbackListener,
	createOAuthProvidersRoutes,
	type DeclaredBackend,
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
		listBackends: () => BACKENDS,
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
		expect(await res.text()).toBe("Signed in to ChatGPT for bound. You can close this tab.");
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
		expect(await res.text()).toBe("Login failed: access_denied. You can close this tab.");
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

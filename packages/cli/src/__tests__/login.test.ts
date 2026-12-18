import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	openInBrowser,
	runBackendLogin,
	runLogin,
	runMcpLogin,
	selectOAuthBackend,
} from "../commands/login";

// These tests drive the impure edges of `bound login` through the injection
// seams the command exposes for exactly this purpose:
//  - runLogin({chatgpt}) binds a real loopback Bun.serve on an OS-assigned port
//    (callbackPort:0) and signals its bound port via onCallbackListening, so the
//    test can POST the OAuth redirect without racing the bind or touching port
//    1455. openBrowser and fetchImpl are stubbed so no browser spawns and no
//    network call escapes.
//  - runMcpLogin({challenge|mcp}) takes daemonUrl + fetchImpl, so a fake daemon
//    response drives the 404 / 503 / handled-error branches deterministically.

/** A browser stub that records the URL it was handed instead of spawning. */
function recordingBrowser(): { open: (url: string) => void; urls: string[] } {
	const urls: string[] = [];
	return { open: (url) => urls.push(url), urls };
}

describe("runLogin — chatgpt browser flow", () => {
	let configDir: string;

	beforeEach(() => {
		configDir = mkdtempSync(join(tmpdir(), "bound-login-"));
	});

	afterEach(() => {
		cleanupTmpDirSync(configDir);
	});

	it("completes the flow: opens the browser, catches the redirect, exchanges, and saves tokens", async () => {
		const browser = recordingBrowser();

		// Stub the token exchange: the callback hands a code to the auth core,
		// which this fetch stands in for. runLogin only reaches here after the
		// loopback callback resolves with a code, so hitting this proves the
		// browser-flow seam fired end to end.
		const fetchCalls: string[] = [];
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			fetchCalls.push(url);
			// Shape mirrors the OpenAI token endpoint response consumed by
			// exchangeCodeForTokens; the id_token is an unsigned JWT whose payload
			// carries the `auth.chatgpt_account_id` claim toTokens() requires, plus a
			// top-level email extractIdClaims reads.
			const payload = Buffer.from(
				JSON.stringify({
					email: "pilot@example.com",
					auth: { chatgpt_account_id: "acct-123" },
				}),
			).toString("base64url");
			const idToken = `eyJhbGciOiJub25lIn0.${payload}.`;
			return new Response(
				JSON.stringify({
					access_token: "acc-tok",
					refresh_token: "ref-tok",
					id_token: idToken,
					expires_in: 3600,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		// Drive the redirect as soon as the callback server reports its bound port.
		let redirectError: unknown;
		const done = runLogin({
			chatgpt: true,
			configDir,
			callbackPort: 0,
			openBrowser: browser.open,
			fetchImpl,
			onCallbackListening: (port) => {
				// onCallbackListening fires synchronously during awaitCallback's bind,
				// BEFORE runLogin calls openBrowser. Defer a tick so the browser stub
				// has recorded the authorize URL (whose `state` the callback verifies).
				setTimeout(() => {
					const state = new URL(browser.urls[0]).searchParams.get("state");
					const cb = `http://localhost:${port}/auth/callback?code=the-code&state=${state}`;
					void fetch(cb).catch((e) => {
						redirectError = e;
					});
				}, 0);
			},
		});

		await done;
		expect(redirectError).toBeUndefined();
		// The browser was opened with the authorize URL (never spawned a process).
		expect(browser.urls).toHaveLength(1);
		expect(browser.urls[0]).toContain("state=");
		// The token exchange ran against the injected fetch.
		expect(fetchCalls.length).toBeGreaterThanOrEqual(1);
		// Tokens landed on disk at the bound-owned store path.
		const { existsSync } = await import("node:fs");
		expect(existsSync(join(configDir, "chatgpt-auth.json"))).toBe(true);
	});

	it("writes to --token-store-path (relative to configDir) and prints the backend hint", async () => {
		const browser = recordingBrowser();
		const payload = Buffer.from(
			JSON.stringify({ email: "work@example.com", auth: { chatgpt_account_id: "acct-work" } }),
		).toString("base64url");
		const fetchImpl = (async () =>
			new Response(
				JSON.stringify({
					access_token: "acc",
					refresh_token: "ref",
					id_token: `eyJhbGciOiJub25lIn0.${payload}.`,
					expires_in: 3600,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			)) as unknown as typeof fetch;
		const logs: string[] = [];
		const origLog = console.log;
		console.log = (...a: unknown[]) => {
			logs.push(a.join(" "));
		};
		try {
			await runLogin({
				chatgpt: true,
				configDir,
				tokenStorePath: "chatgpt-work.json",
				callbackPort: 0,
				openBrowser: browser.open,
				fetchImpl,
				onCallbackListening: (port) => {
					setTimeout(() => {
						const state = new URL(browser.urls[0]).searchParams.get("state");
						void fetch(`http://localhost:${port}/auth/callback?code=c&state=${state}`).catch(
							() => {},
						);
					}, 0);
				},
			});
		} finally {
			console.log = origLog;
		}
		const { existsSync, realpathSync } = await import("node:fs");
		const expected = join(configDir, "chatgpt-work.json");
		expect(existsSync(expected)).toBe(true);
		// The provider default is untouched, so the first account's store survives.
		expect(existsSync(join(configDir, "chatgpt-auth.json"))).toBe(false);
		const out = logs.join("\n");
		expect(out).toContain(`Add \`token_store_path: "${expected}"\` to the backend`);
		expect(realpathSync(expected)).toBe(realpathSync(join(configDir, "chatgpt-work.json")));
	});

	it("rejects a callback whose state does not match (CSRF guard)", async () => {
		const browser = recordingBrowser();

		const failing = runLogin({
			chatgpt: true,
			configDir,
			callbackPort: 0,
			openBrowser: browser.open,
			onCallbackListening: (port) => {
				const cb = `http://localhost:${port}/auth/callback?code=c&state=WRONG-STATE`;
				// The server rejects and immediately stops the socket, so the client
				// fetch may see the 400 or an ECONNRESET depending on flush timing —
				// either way the server-side rejection is the behavior under test.
				void fetch(cb).catch(() => {});
			},
		});

		await expect(failing).rejects.toThrow("callback missing code or state mismatch");
	});

	it("rejects when the provider returns an error param on the callback", async () => {
		const browser = recordingBrowser();

		const failing = runLogin({
			chatgpt: true,
			configDir,
			callbackPort: 0,
			openBrowser: browser.open,
			onCallbackListening: (port) => {
				const cb = `http://localhost:${port}/auth/callback?error=access_denied`;
				void fetch(cb).catch(() => {});
			},
		});

		await expect(failing).rejects.toThrow("authorization failed: access_denied");
	});

	it("a request to an unknown callback path gets a 404 and does not resolve the flow", async () => {
		const browser = recordingBrowser();
		let notFoundStatus = 0;

		const done = runLogin({
			chatgpt: true,
			configDir,
			callbackPort: 0,
			openBrowser: browser.open,
			fetchImpl: (async () => {
				// The completed callback drives a token exchange; return a valid bundle
				// so the flow resolves (the 404 branch is what this test asserts).
				const payload = Buffer.from(
					JSON.stringify({ auth: { chatgpt_account_id: "acct-404" } }),
				).toString("base64url");
				return new Response(
					JSON.stringify({
						access_token: "a",
						refresh_token: "r",
						id_token: `eyJhbGciOiJub25lIn0.${payload}.`,
						expires_in: 3600,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}) as unknown as typeof fetch,
			onCallbackListening: async (port) => {
				// Hit a non-callback path: must 404 and leave the server listening
				// (the 404 branch returns a Response without stopping the server), so
				// the client reads the status cleanly.
				const bad = await fetch(`http://localhost:${port}/nope`);
				notFoundStatus = bad.status;
				// Then complete the flow properly so the promise resolves and the
				// server stops (otherwise the 5-min timer would leak).
				const state = new URL(browser.urls[0]).searchParams.get("state");
				void fetch(`http://localhost:${port}/auth/callback?code=c&state=${state}`).catch(() => {});
			},
		});

		await done;
		expect(notFoundStatus).toBe(404);
	});

	it("prints a usage message and exits non-zero when no mode flag is given", async () => {
		// runLogin with neither chatgpt nor challenge/mcp hits the usage branch,
		// which prints the three invocation forms and calls process.exit(1). Trap
		// process.exit so the test observes the code instead of killing the runner.
		const origExit = process.exit;
		const origErr = console.error;
		let exitCode: number | undefined;
		const errLines: string[] = [];
		process.exit = ((code?: number) => {
			exitCode = code;
			throw new Error("__exit__");
		}) as any;
		console.error = (m?: unknown) => {
			errLines.push(String(m));
		};
		try {
			await runLogin({}).catch((e) => {
				if (!(e instanceof Error) || e.message !== "__exit__") throw e;
			});
		} finally {
			process.exit = origExit;
			console.error = origErr;
		}
		expect(exitCode).toBe(1);
		expect(errLines.join("\n")).toContain("bound login --chatgpt");
	});
});

describe("runMcpLogin — daemon-backed claim flow", () => {
	it("throws an actionable error when the daemon is unreachable", async () => {
		// Point at a guaranteed-closed ephemeral port (bind then stop) so the
		// probe's connect refuses immediately — deterministic on any host.
		const probe = Bun.serve({ port: 0, hostname: "localhost", fetch: () => new Response("ok") });
		const deadUrl = `http://localhost:${probe.port}`;
		probe.stop(true);

		await expect(runMcpLogin({ mcp: "ghserver", daemonUrl: deadUrl })).rejects.toThrow(
			"requires a running local daemon",
		);
	});

	it("opens the browser with the authorize URL on a successful claim", async () => {
		const browser = recordingBrowser();
		const seen: string[] = [];
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			seen.push(url);
			if (url.endsWith("/api/status")) return new Response("{}", { status: 200 });
			// The claim POST returns an authorize URL + challenge id.
			expect(init?.method).toBe("POST");
			return new Response(
				JSON.stringify({ authorize_url: "https://idp.example/authz?x=1", challenge_id: "ch-9" }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		await runMcpLogin({
			challenge: "ch-9",
			daemonUrl: "http://daemon.test",
			fetchImpl,
			openBrowser: browser.open,
		});

		expect(seen.some((u) => u.endsWith("/api/status"))).toBe(true);
		expect(seen.some((u) => u.endsWith("/oauth/mcp/claim"))).toBe(true);
		expect(browser.urls).toEqual(["https://idp.example/authz?x=1"]);
	});

	it("maps a 404 claim response to a 'daemon too old' error", async () => {
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url.endsWith("/api/status")) return new Response("{}", { status: 200 });
			return new Response("Not Found", { status: 404 });
		}) as unknown as typeof fetch;

		await expect(
			runMcpLogin({ mcp: "ghserver", daemonUrl: "http://daemon.test", fetchImpl }),
		).rejects.toThrow("has no MCP OAuth claim endpoint (404)");
	});

	it("maps a 503 claim response (no resolver on this host) to the handled error, surfacing the JSON detail", async () => {
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url.endsWith("/api/status")) return new Response("{}", { status: 200 });
			return new Response(JSON.stringify({ error: "not configured here" }), {
				status: 503,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;

		await expect(
			runMcpLogin({ mcp: "ghserver", daemonUrl: "http://daemon.test", fetchImpl }),
		).rejects.toThrow("runs no MCP OAuth resolver");
		// The JSON `error` detail is surfaced in parentheses.
		await expect(
			runMcpLogin({ mcp: "ghserver", daemonUrl: "http://daemon.test", fetchImpl }),
		).rejects.toThrow("not configured here");
	});

	it("maps any other non-ok claim response to a generic claim-failed error", async () => {
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url.endsWith("/api/status")) return new Response("{}", { status: 200 });
			return new Response(JSON.stringify({ error: "ambiguous site" }), {
				status: 409,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;

		await expect(
			runMcpLogin({ challenge: "ch-1", daemonUrl: "http://daemon.test", fetchImpl }),
		).rejects.toThrow("daemon could not claim the challenge ch-1: ambiguous site");
	});

	it("throws when a successful claim omits the authorize URL", async () => {
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url.endsWith("/api/status")) return new Response("{}", { status: 200 });
			return new Response(JSON.stringify({ challenge_id: "ch-2" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;

		await expect(
			runMcpLogin({ mcp: "ghserver", daemonUrl: "http://daemon.test", fetchImpl }),
		).rejects.toThrow("did not return an authorize URL");
	});

	it("uses the default opener path without launching a browser", async () => {
		// This path calls the real openInBrowser; do not rely on root test preload.
		const saved = process.env.BOUND_NO_BROWSER;
		process.env.BOUND_NO_BROWSER = "1";
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url.endsWith("/api/status")) return new Response("{}", { status: 200 });
			return new Response(
				JSON.stringify({ authorize_url: "https://idp.example/authz?via=default-opener" }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		try {
			await expect(
				runMcpLogin({ mcp: "ghserver", daemonUrl: "http://daemon.test", fetchImpl }),
			).resolves.toBeUndefined();
		} finally {
			restoreNoBrowser(saved);
		}
	});
});

function restoreNoBrowser(value: string | undefined) {
	if (value === undefined) delete process.env.BOUND_NO_BROWSER;
	else process.env.BOUND_NO_BROWSER = value;
}

describe("openInBrowser", () => {
	let saved: string | undefined;
	beforeEach(() => {
		saved = process.env.BOUND_NO_BROWSER;
		process.env.BOUND_NO_BROWSER = "1";
	});
	afterEach(() => restoreNoBrowser(saved));

	it("does nothing when BOUND_NO_BROWSER=1", () => {
		expect(process.env.BOUND_NO_BROWSER).toBe("1");
		const calls: string[] = [];
		const fakeSpawn = ((cmd: string) => {
			calls.push(cmd);
			throw new Error("must not spawn");
		}) as unknown as typeof import("node:child_process").spawn;
		// Exercise the same opener after a launch-enabled invocation: the gate
		// must read the current flag, not cache the preceding call's decision.
		process.env.BOUND_NO_BROWSER = "0";
		openInBrowser("https://idp.example/authz", fakeSpawn);
		expect(calls).toHaveLength(1);
		calls.length = 0;
		process.env.BOUND_NO_BROWSER = "1";
		openInBrowser("https://idp.example/authz", fakeSpawn);
		expect(calls).toEqual([]);
	});

	it("spawns the platform opener detached when allowed", () => {
		process.env.BOUND_NO_BROWSER = "0";
		const calls: Array<{ cmd: string; args: string[] }> = [];
		const fakeSpawn = ((cmd: string, args: string[]) => {
			calls.push({ cmd, args });
			return { on() {}, unref() {} };
		}) as unknown as typeof import("node:child_process").spawn;
		openInBrowser("https://idp.example/authz", fakeSpawn);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.args).toContain("https://idp.example/authz");
	});

	it("swallows an async spawn error from the opener", () => {
		process.env.BOUND_NO_BROWSER = "0";
		let unrefed = false;
		const fakeSpawn = (() => ({
			on(event: string, handler: (error: Error) => void) {
				if (event === "error") handler(new Error("ENOENT: xdg-open"));
			},
			unref() {
				unrefed = true;
			},
		})) as unknown as typeof import("node:child_process").spawn;
		expect(() => openInBrowser("https://idp.example/authz", fakeSpawn)).not.toThrow();
		expect(unrefed).toBe(true);
	});
});

describe("selectOAuthBackend (#448)", () => {
	const here = { siteId: "a", hostName: "laptop", remote: false };
	const hub = { siteId: "b", hostName: "hub", remote: true };
	const desk = { siteId: "c", hostName: "desk", remote: true };
	const rows = [
		{ id: "copilot", provider: "github-copilot" as const, host: here },
		{ id: "copilot", provider: "github-copilot" as const, host: hub },
		{ id: "codex", provider: "chatgpt-oauth" as const, host: hub },
		{ id: "codex", provider: "chatgpt-oauth" as const, host: desk },
	];

	it("prefers the serving host, then a unique peer match", () => {
		expect(selectOAuthBackend(rows, "copilot").host).toEqual(here);
		expect(selectOAuthBackend(rows.slice(0, 3), "codex").host).toEqual(hub);
	});

	it("matches --host by name or site id", () => {
		expect(selectOAuthBackend(rows, "copilot", "hub").host).toEqual(hub);
		expect(selectOAuthBackend(rows, "codex", "c").host).toEqual(desk);
	});

	it("errors on an unknown backend, an unknown host, and an ambiguous peer match", () => {
		expect(() => selectOAuthBackend(rows, "nope")).toThrow("no OAuth backend");
		expect(() => selectOAuthBackend(rows, "copilot", "desk")).toThrow('on host "desk"');
		expect(() => selectOAuthBackend(rows, "codex")).toThrow("pass --host");
	});
});

describe("runBackendLogin (#448)", () => {
	type Route = (url: URL, init?: RequestInit) => unknown;
	function daemon(routes: Record<string, Route>) {
		const calls: Array<{ method: string; path: string; body?: unknown }> = [];
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString());
			const method = init?.method ?? "GET";
			calls.push({
				method,
				path: `${url.pathname}${url.search}`,
				...(init?.body && { body: JSON.parse(String(init.body)) }),
			});
			const route = routes[`${method} ${url.pathname}`];
			if (!route) return new Response(JSON.stringify({ error: "no route" }), { status: 404 });
			const out = route(url, init);
			if (out instanceof Response) return out;
			return new Response(JSON.stringify(out), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;
		return { calls, fetchImpl };
	}
	const LIST = {
		available: true,
		providers: [
			{
				id: "copilot",
				provider: "github-copilot",
				host: { siteId: "site-b", hostName: "hub", remote: true },
			},
			{
				id: "codex",
				provider: "chatgpt-oauth",
				host: { siteId: "site-b", hostName: "hub", remote: true },
			},
		],
	};

	it("runs a peer's Copilot device login through the daemon, scoped by host", async () => {
		let polls = 0;
		const d = daemon({
			"GET /api/oauth/providers": () => LIST,
			"POST /api/oauth/providers/copilot/start": () => ({
				flow: "device_code",
				sessionId: "s1",
				verificationUri: "https://github.com/login/device",
				userCode: "ABCD-1234",
			}),
			"GET /api/oauth/providers/copilot/status": () =>
				++polls < 2
					? { sessionId: "s1", status: "pending" }
					: { sessionId: "s1", status: "completed", accountLabel: "Copilot individual" },
		});
		const browser = recordingBrowser();
		await runBackendLogin({
			backend: "copilot",
			daemonUrl: "http://daemon.test",
			fetchImpl: d.fetchImpl,
			openBrowser: browser.open,
			pollIntervalMs: 1,
		});
		expect(browser.urls).toEqual(["https://github.com/login/device"]);
		expect(d.calls[1]).toEqual({
			method: "POST",
			path: "/api/oauth/providers/copilot/start?host=site-b",
			body: {},
		});
		expect(d.calls.at(-1)?.path).toBe(
			"/api/oauth/providers/copilot/status?host=site-b&sessionId=s1",
		);
	});

	it("catches a ChatGPT callback on this machine and falls back to a pasted URL", async () => {
		const d = daemon({
			"GET /api/oauth/providers": () => LIST,
			"POST /api/oauth/providers/codex/start": () => ({
				flow: "pkce",
				sessionId: "s2",
				authorizeUrl: "https://auth.openai.com/authorize?state=x",
				callbackListening: false,
				callbackError: "localhost:1455 is busy on laptop",
			}),
			"POST /api/oauth/providers/codex/complete": () => ({
				sessionId: "s2",
				status: "completed",
				accountLabel: "kara@example.com",
			}),
		});
		const prompts: string[] = [];
		await runBackendLogin({
			backend: "codex",
			host: "hub",
			daemonUrl: "http://daemon.test",
			fetchImpl: d.fetchImpl,
			openBrowser: recordingBrowser().open,
			readLine: async (prompt) => {
				prompts.push(prompt);
				return " http://localhost:1455/auth/callback?code=c&state=x ";
			},
		});
		expect(prompts).toEqual(["Redirect URL: "]);
		expect(d.calls[1]?.body).toEqual({ captureHost: "local" });
		expect(d.calls[2]).toEqual({
			method: "POST",
			path: "/api/oauth/providers/codex/complete?host=site-b",
			body: { sessionId: "s2", redirectUrl: "http://localhost:1455/auth/callback?code=c&state=x" },
		});
	});

	it("surfaces a failed session, a start error, and a missing daemon", async () => {
		const failed = daemon({
			"GET /api/oauth/providers": () => LIST,
			"POST /api/oauth/providers/copilot/start": () => ({
				flow: "device_code",
				sessionId: "s1",
				verificationUri: "https://github.com/login/device",
				userCode: "X",
			}),
			"GET /api/oauth/providers/copilot/status": () => ({
				sessionId: "s1",
				status: "error",
				error: "The device code expired before authorization. Sign in again.",
			}),
		});
		await expect(
			runBackendLogin({
				backend: "copilot",
				daemonUrl: "http://daemon.test",
				fetchImpl: failed.fetchImpl,
				openBrowser: recordingBrowser().open,
				pollIntervalMs: 1,
			}),
		).rejects.toThrow("device code expired");

		const refused = daemon({
			"GET /api/oauth/providers": () => LIST,
			"POST /api/oauth/providers/copilot/start": () =>
				new Response(JSON.stringify({ error: "hub did not answer: Timeout" }), { status: 502 }),
		});
		await expect(
			runBackendLogin({
				backend: "copilot",
				daemonUrl: "http://daemon.test",
				fetchImpl: refused.fetchImpl,
				openBrowser: recordingBrowser().open,
			}),
		).rejects.toThrow("hub did not answer");

		const probe = Bun.serve({ port: 0, hostname: "localhost", fetch: () => new Response("ok") });
		const deadUrl = `http://localhost:${probe.port}`;
		probe.stop(true);
		await expect(runBackendLogin({ backend: "copilot", daemonUrl: deadUrl })).rejects.toThrow(
			"requires a running local daemon",
		);
	});
});

describe("runLogin --copilot (device flow)", () => {
	let configDir: string;

	beforeEach(() => {
		configDir = mkdtempSync(join(tmpdir(), "bound-login-copilot-"));
	});

	afterEach(() => {
		cleanupTmpDirSync(configDir);
	});

	it("polls through slow_down and pending, saves tokens, and validates the account", async () => {
		const polls = [
			{ error: "slow_down", interval: 0 },
			{ error: "authorization_pending" },
			{ access_token: "ghu_test", refresh_token: "ghr_test", expires_in: 28800 },
		];
		const urls: string[] = [];
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			urls.push(url);
			const body = url.includes("/login/device/code")
				? {
						device_code: "dev",
						user_code: "ABCD-1234",
						verification_uri: "https://github.com/login/device",
						interval: 0,
						expires_in: 900,
					}
				: url.includes("/login/oauth/access_token")
					? polls.shift()
					: {
							endpoints: { api: "https://api.individual.githubcopilot.com" },
							copilot_plan: "individual",
						};
			return new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;
		const browser = recordingBrowser();

		await runLogin({ copilot: true, configDir, fetchImpl, openBrowser: browser.open });

		expect(browser.urls).toEqual(["https://github.com/login/device"]);
		expect(polls).toHaveLength(0);
		expect(urls.filter((u) => u.includes("access_token"))).toHaveLength(3);
		const stored = readFileSync(join(configDir, "copilot-auth.json"), "utf8");
		expect(stored).toContain("ghu_test");
	});
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { BoundClient } from "../client.js";
import type { OAuthLoginSession, OAuthProvidersResponse } from "../types.js";

describe("BoundClient OAuth provider methods", () => {
	const baseUrl = "http://bound-client-oauth-test.invalid";
	let originalFetch: typeof fetch;
	let mockFetch: ReturnType<typeof mock>;
	let body: unknown = {};

	const session: OAuthLoginSession = {
		sessionId: "s-1",
		backendId: "codex",
		flow: "pkce",
		status: "completed",
		startedAt: "2026-12-03T00:00:00.000Z",
	};

	beforeAll(() => {
		originalFetch = global.fetch;
	});

	afterAll(() => {
		global.fetch = originalFetch;
	});

	beforeEach(() => {
		body = session;
		mockFetch = mock(() =>
			Promise.resolve(
				new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }),
			),
		);
		global.fetch = mockFetch as unknown as typeof fetch;
	});

	const call = (i = 0) => mockFetch.mock.calls[i] as [string, RequestInit | undefined];

	it("listOAuthProviders GETs /api/oauth/providers", async () => {
		const list: OAuthProvidersResponse = { available: true, providers: [] };
		body = list;
		const result = await new BoundClient(baseUrl).listOAuthProviders();
		expect(result).toEqual(list);
		expect(call()[0]).toBe(`${baseUrl}/api/oauth/providers`);
	});

	it("startOAuthLogin POSTs to the encoded backend's start route", async () => {
		body = {
			flow: "device_code",
			sessionId: "s-2",
			verificationUri: "https://github.com/login/device",
			userCode: "ABCD-1234",
			expiresIn: 900,
		};
		const result = await new BoundClient(baseUrl).startOAuthLogin("my copilot");
		expect(result.flow).toBe("device_code");
		const [url, init] = call();
		expect(url).toBe(`${baseUrl}/api/oauth/providers/my%20copilot/start`);
		expect(init?.method).toBe("POST");
	});

	it("completeOAuthLogin POSTs the session id and redirect URL", async () => {
		const result = await new BoundClient(baseUrl).completeOAuthLogin(
			"codex",
			"s-1",
			"http://localhost:1455/auth/callback?code=c&state=s",
		);
		expect(result.status).toBe("completed");
		const [url, init] = call();
		expect(url).toBe(`${baseUrl}/api/oauth/providers/codex/complete`);
		expect(init?.method).toBe("POST");
		expect(JSON.parse(init?.body as string)).toEqual({
			sessionId: "s-1",
			redirectUrl: "http://localhost:1455/auth/callback?code=c&state=s",
		});
	});

	it("getOAuthLoginStatus GETs the status route with the session id", async () => {
		await new BoundClient(baseUrl).getOAuthLoginStatus("codex", "s 1");
		expect(call()[0]).toBe(`${baseUrl}/api/oauth/providers/codex/status?sessionId=s%201`);
	});

	it("cancelOAuthLogin POSTs the session id", async () => {
		await new BoundClient(baseUrl).cancelOAuthLogin("codex", "s-1");
		const [url, init] = call();
		expect(url).toBe(`${baseUrl}/api/oauth/providers/codex/cancel`);
		expect(JSON.parse(init?.body as string)).toEqual({ sessionId: "s-1" });
	});

	describe("Antigravity sign-in (R-ET67-R-ET69)", () => {
		const P = `${baseUrl}/api/oauth/providers/antigravity`;

		it("startAntigravitySignIn POSTs the antigravity start route with no host scope", async () => {
			body = { flow: "agy_login", sessionId: "agy-1", url: "https://x.invalid", notice: "n" };
			const result = await new BoundClient(baseUrl).startAntigravitySignIn();
			expect(result.sessionId).toBe("agy-1");
			const [url, init] = call();
			expect(url).toBe(`${P}/start`);
			expect(init?.method).toBe("POST");
		});

		it("completeAntigravitySignIn POSTs the session id and the code", async () => {
			await new BoundClient(baseUrl).completeAntigravitySignIn("agy-1", "4/code");
			const [url, init] = call();
			expect(url).toBe(`${P}/complete`);
			expect(JSON.parse(init?.body as string)).toEqual({ sessionId: "agy-1", code: "4/code" });
		});

		it("confirmAntigravitySignIn POSTs the session id and the account", async () => {
			await new BoundClient(baseUrl).confirmAntigravitySignIn("agy-1", "ada@example.com");
			const [url, init] = call();
			expect(url).toBe(`${P}/confirm`);
			expect(JSON.parse(init?.body as string)).toEqual({
				sessionId: "agy-1",
				account: "ada@example.com",
			});
		});

		it("getAntigravitySignInStatus GETs the status route with the session id", async () => {
			await new BoundClient(baseUrl).getAntigravitySignInStatus("agy 1");
			expect(call()[0]).toBe(`${P}/status?sessionId=agy%201`);
		});

		it("cancelAntigravitySignIn POSTs the session id", async () => {
			await new BoundClient(baseUrl).cancelAntigravitySignIn("agy-1");
			const [url, init] = call();
			expect(url).toBe(`${P}/cancel`);
			expect(JSON.parse(init?.body as string)).toEqual({ sessionId: "agy-1" });
		});

		it("signOutAntigravity POSTs the sign_out route", async () => {
			body = { backendId: "antigravity", authenticated: false };
			const result = await new BoundClient(baseUrl).signOutAntigravity();
			expect(result.authenticated).toBe(false);
			const [url, init] = call();
			expect(url).toBe(`${P}/sign_out`);
			expect(init?.method).toBe("POST");
		});
	});

	it("surfaces the server's error message", async () => {
		mockFetch.mockImplementation(() =>
			Promise.resolve(
				new Response(JSON.stringify({ error: "State mismatch" }), {
					status: 400,
					headers: { "Content-Type": "application/json" },
				}),
			),
		);
		await expect(
			new BoundClient(baseUrl).completeOAuthLogin("codex", "s-1", "http://x/?code=c&state=z"),
		).rejects.toThrow("State mismatch");
	});
});

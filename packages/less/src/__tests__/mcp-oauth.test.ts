/**
 * boundless MCP OAuth 2.1 (#527): the file-backed credential store, the
 * loopback-callback provider, and an end-to-end grant against a local
 * authorization server + Streamable HTTP MCP server (RFC 9728 discovery,
 * RFC 8414 metadata, dynamic registration, PKCE, code exchange, reconnect).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import type { McpServerConfig } from "../config";
import { AppLogger } from "../logging";
import { type McpChangeEvent, McpServerManager } from "../mcp/manager";
import {
	defaultLessMcpAuthPath,
	LessOAuthProvider,
	McpAuthStore,
	OAUTH_CALLBACK_PATH,
} from "../mcp/oauth";
import { proxyToolCall } from "../mcp/proxy";

let testDir: string;

beforeEach(() => {
	testDir = join(tmpdir(), `boundless-mcp-oauth-${randomBytes(4).toString("hex")}`);
	mkdirSync(testDir, { recursive: true });
});

afterEach(() => {
	rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function provider(options: Partial<ConstructorParameters<typeof LessOAuthProvider>[0]> = {}) {
	const store = new McpAuthStore(join(testDir, "mcp-auth.json"));
	const urls: string[] = [];
	const p = new LessOAuthProvider({
		serverName: "srv",
		serverUrl: "https://mcp.example/mcp",
		store,
		onAuthorizationUrl: (_name, url) => urls.push(url.href),
		...options,
	});
	return { p, store, urls };
}

describe("McpAuthStore", () => {
	it("round-trips records, drops empty ones, and writes mode 0600", () => {
		const path = join(testDir, "nested", "mcp-auth.json");
		const store = new McpAuthStore(path);
		expect(store.get("k")).toEqual({});
		store.update("k", (r) => {
			r.codeVerifier = "v";
		});
		expect(store.get("k")).toEqual({ codeVerifier: "v" });
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		store.update("k", (r) => {
			delete r.codeVerifier;
		});
		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ version: 1, servers: {} });
	});

	it("treats a corrupt or malformed file as empty", () => {
		const path = join(testDir, "mcp-auth.json");
		writeFileSync(path, "{not json");
		expect(new McpAuthStore(path).get("k")).toEqual({});
		writeFileSync(path, JSON.stringify({ servers: null }));
		expect(new McpAuthStore(path).get("k")).toEqual({});
	});

	it("defaultLessMcpAuthPath lives in the config dir", () => {
		expect(defaultLessMcpAuthPath(testDir)).toBe(join(testDir, "mcp-auth.json"));
	});
});

describe("LessOAuthProvider", () => {
	it("persists client info per issuer, tokens, verifier, and discovery state", () => {
		const { p } = provider({ clientMetadataUrl: "https://boundless.example/client.json" });
		expect(p.clientMetadataUrl).toBe("https://boundless.example/client.json");
		expect(p.clientInformation()).toBeUndefined();
		p.saveClientInformation({ client_id: "a" }, { issuer: "https://as1" });
		p.saveClientInformation({ client_id: "b" });
		expect(p.clientInformation({ issuer: "https://as1" })?.client_id).toBe("a");
		expect(p.clientInformation({ issuer: "https://other" })?.client_id).toBe("b");
		expect(() => p.codeVerifier()).toThrow("No PKCE code verifier");
		p.saveCodeVerifier("verifier");
		expect(p.codeVerifier()).toBe("verifier");
		p.saveTokens({ access_token: "t", token_type: "Bearer" });
		expect(p.tokens()?.access_token).toBe("t");
		expect(() => p.codeVerifier()).toThrow();
		p.saveDiscoveryState({ authorizationServerUrl: "https://as1" });
		expect(p.discoveryState()?.authorizationServerUrl).toBe("https://as1");
		p.invalidateCredentials("tokens");
		expect(p.tokens()).toBeUndefined();
		expect(p.clientInformation()).toBeDefined();
		p.saveCodeVerifier("v2");
		p.invalidateCredentials("verifier");
		p.invalidateCredentials("discovery");
		expect(p.discoveryState()).toBeUndefined();
		p.invalidateCredentials("client");
		expect(p.clientInformation()).toBeUndefined();
		p.saveTokens({ access_token: "t", token_type: "Bearer" });
		p.invalidateCredentials("all");
		expect(p.tokens()).toBeUndefined();
		p.dispose();
	});

	it("serves a loopback redirect and completes on a matching state", async () => {
		const { p, urls, store } = provider({ scope: "read write" });
		const redirect = new URL(p.redirectUrl);
		expect(redirect.hostname).toBe("127.0.0.1");
		expect(redirect.pathname).toBe(OAUTH_CALLBACK_PATH);
		expect(store.get("https://mcp.example/mcp").callbackPort).toBe(Number(redirect.port));
		expect(p.clientMetadata).toMatchObject({
			client_name: "boundless",
			redirect_uris: [redirect.href],
			token_endpoint_auth_method: "none",
			scope: "read write",
		});
		const state = p.state();
		p.redirectToAuthorization(new URL("https://as.example/authorize?x=1"));
		expect(urls).toEqual(["https://as.example/authorize?x=1"]);
		expect(p.pendingAuthorizationUrl).toBe("https://as.example/authorize?x=1");

		const wait = p.waitForAuthorization(5000);
		expect((await fetch(new URL("/other", redirect))).status).toBe(404);
		expect((await fetch(`${redirect.href}?code=c&state=wrong`)).status).toBe(400);
		const ok = await fetch(`${redirect.href}?code=the-code&state=${state}&iss=https://as`);
		expect(ok.status).toBe(200);
		expect(await ok.text()).toContain("boundless is authorized");
		const params = await wait;
		expect(params.get("code")).toBe("the-code");
		expect(p.pendingAuthorizationUrl).toBeNull();
		p.dispose();
	});

	it("buffers a callback that arrives before the wait starts", async () => {
		const { p } = provider();
		const state = p.state();
		await fetch(`${p.redirectUrl}?code=early&state=${state}`);
		expect((await p.waitForAuthorization(1000)).get("code")).toBe("early");
		p.dispose();
	});

	it("keeps the loopback listener for a re-authorization started right after a grant", async () => {
		const { p } = provider();
		const first = p.state();
		const redirect = p.redirectUrl;
		const wait = p.waitForAuthorization(5000);
		expect((await fetch(`${redirect}?code=first&state=${first}`)).status).toBe(200);
		expect((await wait).get("code")).toBe("first");

		// A step-up flow begins before the deferred post-grant teardown runs.
		const second = p.state();
		expect(p.redirectUrl).toBe(redirect);
		p.redirectToAuthorization(new URL("https://as.example/authorize?step=up"));
		const again = p.waitForAuthorization(5000);
		// Timers fire in deadline order, so the 50 ms teardown has run by now.
		await Bun.sleep(60);
		expect((await fetch(`${redirect}?code=second&state=${second}`)).status).toBe(200);
		expect((await again).get("code")).toBe("second");
		p.dispose();
	});

	it("rejects on an authorization error or a missing code", async () => {
		const { p } = provider();
		let state = p.state();
		const failed = p.waitForAuthorization(5000).catch((error: Error) => error);
		const response = await fetch(`${p.redirectUrl}?error=access_denied&state=${state}`);
		expect(response.status).toBe(400);
		expect((await failed).message).toContain("access_denied");

		state = p.state();
		const noCode = p.waitForAuthorization(5000).catch((error: Error) => error);
		expect((await fetch(`${p.redirectUrl}?state=${state}`)).status).toBe(400);
		expect((await noCode).message).toContain("no code");
		p.dispose();
	});

	it("times out, supersedes earlier waits, and cancels on dispose", async () => {
		const { p } = provider();
		p.state();
		void p.redirectUrl;
		await expect(p.waitForAuthorization(20)).rejects.toThrow("timed out");
		const first = p.waitForAuthorization(5000).catch((error: Error) => error);
		const second = p.waitForAuthorization(5000).catch((error: Error) => error);
		expect((await first).message).toContain("Superseded");
		p.dispose();
		expect((await second).message).toContain("cancelled");
	});

	it("reuses a stored callback port and falls back when it is taken", () => {
		const busy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
		try {
			const { p, store } = provider({ callbackPort: busy.port });
			const port = Number(new URL(p.redirectUrl).port);
			expect(port).not.toBe(busy.port);
			p.dispose();
			const again = new LessOAuthProvider({
				serverName: "srv",
				serverUrl: "https://mcp.example/mcp",
				store,
			});
			expect(Number(new URL(again.redirectUrl).port)).toBe(port);
			again.dispose();
		} finally {
			busy.stop(true);
		}
	});
});

/**
 * A local AS + protected MCP server on one listener. Each `initialize` opens
 * a fresh MCP session, so a client can reconnect after a grant. With
 * `stepUpScope`, `tools/call` demands that scope: a token without it gets
 * 403 `insufficient_scope`, and the next code redeemed carries it.
 */
function startProtectedServer(options: { stepUpScope?: string } = {}) {
	let base = "";
	let issued = 0;
	const registrations: unknown[] = [];
	const calls: string[] = [];
	const scopes = new Map<string, string>([["good-token", "read"]]);
	const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
	const openSession = async () => {
		const mcp = new McpServer(
			{ name: "protected", version: "1.0.0" },
			{ capabilities: { tools: {} }, instructions: "Authorized instructions." },
		);
		const raw = mcp.server as unknown as {
			setRequestHandler: (method: string, handler: (request: unknown) => unknown) => void;
		};
		raw.setRequestHandler("tools/list", async () => ({
			tools: [{ name: "whoami", inputSchema: { type: "object" } }],
		}));
		raw.setRequestHandler("tools/call", async () => ({
			content: [{ type: "text", text: "admin" }],
		}));
		const transport = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: () => randomUUID(),
			onsessioninitialized: (id) => {
				sessions.set(id, transport);
			},
		});
		await mcp.connect(transport);
		return transport;
	};
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const url = new URL(request.url);
			if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
				return json({ resource: `${base}/mcp`, authorization_servers: [base] });
			}
			if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
				return json({
					issuer: base,
					authorization_endpoint: `${base}/authorize`,
					token_endpoint: `${base}/token`,
					registration_endpoint: `${base}/register`,
					response_types_supported: ["code"],
					grant_types_supported: ["authorization_code", "refresh_token"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
				});
			}
			if (url.pathname === "/register") {
				const body = (await request.json()) as Record<string, unknown>;
				registrations.push(body);
				return json({ ...body, client_id: "registered-client" }, 201);
			}
			if (url.pathname === "/token") {
				const form = new URLSearchParams(await request.text());
				const code = form.get("code");
				if ((code !== "good-code" && code !== "step-up-code") || !form.get("code_verifier")) {
					return json({ error: "invalid_grant" }, 400);
				}
				issued++;
				const stepUp = code === "step-up-code";
				const token = stepUp ? "admin-token" : "good-token";
				const scope = stepUp ? `read ${options.stepUpScope}` : "read";
				scopes.set(token, scope);
				return json({
					access_token: token,
					token_type: "Bearer",
					expires_in: 3600,
					refresh_token: "refresh",
					scope,
				});
			}
			if (url.pathname === "/mcp") {
				const resourceMetadata = `${base}/.well-known/oauth-protected-resource/mcp`;
				const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
				const granted = scopes.get(token);
				if (!granted) {
					return new Response("unauthorized", {
						status: 401,
						headers: { "www-authenticate": `Bearer resource_metadata="${resourceMetadata}"` },
					});
				}
				if (options.stepUpScope && request.method === "POST") {
					const body = (await request.clone().json()) as { method?: string };
					if (body.method === "tools/call") {
						calls.push(token);
						if (!granted.split(" ").includes(options.stepUpScope)) {
							return new Response("forbidden", {
								status: 403,
								headers: {
									"www-authenticate": `Bearer error="insufficient_scope", scope="read ${options.stepUpScope}", resource_metadata="${resourceMetadata}"`,
								},
							});
						}
					}
				}
				const sessionId = request.headers.get("mcp-session-id");
				const transport = sessionId ? sessions.get(sessionId) : await openSession();
				if (!transport) return new Response("unknown session", { status: 404 });
				return transport.handleRequest(request);
			}
			return new Response("not found", { status: 404 });
		},
	});
	base = `http://127.0.0.1:${server.port}`;
	return {
		url: `${base}/mcp`,
		registrations,
		calls,
		issued: () => issued,
		stop: () => server.stop(true),
	};
}

/** Resolve on the next `status` event for one server. */
function nextStatus(manager: McpServerManager, serverName: string): Promise<void> {
	return new Promise((resolve) => {
		const stop = manager.onChange((event) => {
			if (event.kind !== "status" || event.serverName !== serverName) return;
			stop();
			resolve();
		});
	});
}

describe("McpServerManager OAuth flow", () => {
	it("parks an unauthorized http server, completes the grant, and connects", async () => {
		const logger = new AppLogger(testDir);
		const remote = startProtectedServer();
		const authUrls: string[] = [];
		const manager = new McpServerManager(logger, {
			authStorePath: defaultLessMcpAuthPath(testDir),
			onAuthorizationUrl: (_name, url) => authUrls.push(url),
		});
		const config: McpServerConfig = {
			name: "remote",
			transport: "http",
			url: remote.url,
			enabled: true,
		};
		try {
			await manager.ensureAllEnabled([config]);
			const parked = manager.getServerStates().get("remote");
			expect(parked?.status).toBe("auth-required");
			expect(authUrls).toHaveLength(1);
			expect(parked?.authUrl).toBe(authUrls[0]);
			expect(remote.registrations).toHaveLength(1);

			// A re-attach with the same config keeps the pending grant.
			await manager.ensureAllEnabled([config]);
			expect(authUrls).toHaveLength(1);

			const authorize = new URL(authUrls[0] as string);
			expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
			expect(authorize.searchParams.get("resource")).toBe(remote.url);
			const connected = new Promise<McpChangeEvent>((resolve) => {
				manager.onChange((event) => {
					if (event.kind === "status") resolve(event);
				});
			});
			const redirect = authorize.searchParams.get("redirect_uri") as string;
			const callback = await fetch(
				`${redirect}?code=good-code&state=${authorize.searchParams.get("state")}`,
			);
			expect(callback.status).toBe(200);
			expect(await connected).toEqual({ serverName: "remote", kind: "status" });

			const state = manager.getServerStates().get("remote");
			expect(state?.status).toBe("running");
			expect(state?.tools.map((t) => t.name)).toEqual(["whoami"]);
			expect(state?.instructions).toBe("Authorized instructions.");
			expect(remote.issued()).toBe(1);
			const stored = JSON.parse(readFileSync(defaultLessMcpAuthPath(testDir), "utf-8"));
			expect(stored.servers[remote.url].tokens.access_token).toBe("good-token");
		} finally {
			await manager.terminateAll();
			remote.stop();
			logger.close();
		}
	});

	it("marks the server failed when the authorization wait times out", async () => {
		const logger = new AppLogger(testDir);
		const remote = startProtectedServer();
		const manager = new McpServerManager(logger, {
			authStorePath: defaultLessMcpAuthPath(testDir),
			authTimeoutMs: 50,
		});
		try {
			const failed = new Promise<void>((resolve) => {
				manager.onChange((event) => {
					if (event.kind === "status") resolve();
				});
			});
			await manager.ensureAllEnabled([
				{ name: "remote", transport: "http", url: remote.url, enabled: true },
			]);
			await failed;
			const state = manager.getServerStates().get("remote");
			expect(state?.status).toBe("failed");
			expect(state?.error).toContain("timed out");
		} finally {
			await manager.terminateAll();
			remote.stop();
			logger.close();
		}
	});

	it("skips OAuth when disabled, without a store, or with a static Authorization header", async () => {
		const logger = new AppLogger(testDir);
		const remote = startProtectedServer();
		const withStore = new McpServerManager(logger, {
			authStorePath: defaultLessMcpAuthPath(testDir),
			connectTimeoutMs: 2000,
		});
		const withoutStore = new McpServerManager(logger, { connectTimeoutMs: 2000 });
		try {
			await withStore.ensureAllEnabled([
				{
					name: "off",
					transport: "http",
					url: remote.url,
					enabled: true,
					oauth: { enabled: false },
				},
				{
					name: "static",
					transport: "http",
					url: remote.url,
					enabled: true,
					headers: { Authorization: "Bearer good-token" },
				},
			]);
			await withoutStore.ensureAllEnabled([
				{ name: "nostore", transport: "http", url: remote.url, enabled: true },
			]);
			expect(withStore.getServerStates().get("off")?.status).toBe("failed");
			expect(withStore.getServerStates().get("static")?.status).toBe("running");
			expect(withoutStore.getServerStates().get("nostore")?.status).toBe("failed");
			expect(existsSync(defaultLessMcpAuthPath(testDir))).toBe(false);
		} finally {
			await withStore.terminateAll();
			await withoutStore.terminateAll();
			remote.stop();
			logger.close();
		}
	});

	it("re-authorizes a running server on a 403 insufficient_scope step-up", async () => {
		const logger = new AppLogger(testDir);
		const remote = startProtectedServer({ stepUpScope: "admin" });
		const authUrls: string[] = [];
		const manager = new McpServerManager(logger, {
			authStorePath: defaultLessMcpAuthPath(testDir),
			onAuthorizationUrl: (_name, url) => authUrls.push(url),
		});
		const grant = async (url: string, code: string) => {
			const authorize = new URL(url);
			const redirect = authorize.searchParams.get("redirect_uri") as string;
			const state = authorize.searchParams.get("state");
			const callback = await fetch(`${redirect}?code=${code}&state=${state}`);
			expect(callback.status).toBe(200);
			return authorize;
		};
		const mapping = { serverName: "remote", toolName: "whoami" };
		try {
			await manager.ensureAllEnabled([
				{ name: "remote", transport: "http", url: remote.url, enabled: true },
			]);
			const connected = nextStatus(manager, "remote");
			await grant(authUrls[0] as string, "good-code");
			await connected;
			expect(manager.getServerStatus("remote")).toBe("running");

			// The call hits 403 insufficient_scope; the server parks for step-up.
			const parked = nextStatus(manager, "remote");
			const denied = await proxyToolCall(manager, mapping, {}, "host", { mediaDir: testDir });
			await parked;
			expect(denied.isError).toBe(true);
			expect(JSON.stringify(denied.content)).toContain("needs re-authorization");
			const state = manager.getServerStates().get("remote");
			expect(state?.status).toBe("auth-required");
			expect(authUrls).toHaveLength(2);
			expect(state?.authUrl).toBe(authUrls[1]);
			expect(remote.calls).toEqual(["good-token"]);

			// Completing the step-up grant reconnects with the wider token.
			const reconnected = nextStatus(manager, "remote");
			const authorize = await grant(authUrls[1] as string, "step-up-code");
			expect(authorize.searchParams.get("scope")?.split(" ")).toContain("admin");
			await reconnected;
			expect(manager.getServerStatus("remote")).toBe("running");
			expect(manager.getServerStates().get("remote")?.authUrl).toBeNull();
			expect(remote.issued()).toBe(2);

			const allowed = await proxyToolCall(manager, mapping, {}, "host", { mediaDir: testDir });
			expect(allowed.isError).toBeUndefined();
			expect(JSON.stringify(allowed.content)).toContain("admin");
			expect(remote.calls).toEqual(["good-token", "admin-token"]);
		} finally {
			await manager.terminateAll();
			remote.stop();
			logger.close();
		}
	});

	it("cancels a pending grant when the server is removed on reload", async () => {
		const logger = new AppLogger(testDir);
		const remote = startProtectedServer();
		const manager = new McpServerManager(logger, {
			authStorePath: defaultLessMcpAuthPath(testDir),
		});
		try {
			await manager.ensureAllEnabled([
				{ name: "remote", transport: "http", url: remote.url, enabled: true },
			]);
			expect(manager.getServerStates().get("remote")?.status).toBe("auth-required");
			const result = await manager.reload([]);
			expect(result.removed).toEqual(["remote"]);
			expect(manager.getServerStates().has("remote")).toBe(false);
		} finally {
			await manager.terminateAll();
			remote.stop();
			logger.close();
		}
	});
});

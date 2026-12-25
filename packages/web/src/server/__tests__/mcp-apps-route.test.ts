import type { Database } from "bun:sqlite";
import { Database as BunDatabase } from "bun:sqlite";
import { beforeEach, describe, expect, it, mock } from "bun:test";
import {
	applySchema,
	type ChallengeDemand,
	insertRow,
	raiseChallenge,
	setMcpToolEnabled,
	upsertClusterBmsMcpServer,
	upsertClusterRemoteMcpServer,
} from "@bound/core";
import { MCP_APP_LIST_FILTER_MAX_BYTES, type McpConfig } from "@bound/shared";
import {
	createMcpAppsRoutes,
	type FetchImpl,
	type GetAccessTokenForServer,
	type RelayMcpAppProxy,
} from "../routes/mcp-apps";

const LOCAL_SITE = "site-local";
const PEER_SITE = "site-peer";

/** Seed a host row carrying an app-bearing capability binding + configured-server ownership. */
function seedHost(
	db: Database,
	siteId: string,
	opts: { servers: string[]; capabilities: Record<string, unknown> },
): void {
	insertRow(
		db,
		"hosts",
		{
			site_id: siteId,
			host_name: siteId,
			version: null,
			sync_url: null,
			mcp_servers: JSON.stringify(opts.servers),
			mcp_tools: null,
			models: null,
			online_at: "2026-09-22T00:00:00.000Z",
			modified_at: new Date().toISOString(),
			deleted: 0,
			platforms: null,
			mcp_tool_annotations: null,
			mcp_capabilities: JSON.stringify(opts.capabilities),
			commit_hash: null,
		},
		siteId,
	);
}

/** A local mcp.json with one no-auth http server, one oauth http server, one static-header server. */
function localConfig(): McpConfig {
	return {
		servers: [
			{ name: "docs", transport: "http", url: "https://docs.example/mcp" },
			{
				name: "gh",
				transport: "http",
				url: "https://gh.example/mcp",
				auth: { type: "oauth", scopes: ["repo"] },
			},
			{
				name: "static",
				transport: "http",
				url: "https://static.example/mcp",
				headers: { authorization: "Bearer static-token" },
			},
		],
	} as McpConfig;
}

const APP_BINDING = {
	docs: { tools: [{ name: "search", uiResourceUri: "ui://docs/search" }] },
	gh: { tools: [{ name: "get_me", uiResourceUri: "ui://gh/get-me" }] },
	static: { tools: [{ name: "run", uiResourceUri: "ui://static/run" }] },
};

let db: Database;

beforeEach(() => {
	db = new BunDatabase(":memory:");
	applySchema(db);
	db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", LOCAL_SITE);
});

describe("GET /api/mcp-apps list endpoint", () => {
	it("lists local app-bearing servers with a site-carrying proxyPath", async () => {
		seedHost(db, LOCAL_SITE, {
			servers: ["docs", "gh", "static"],
			capabilities: APP_BINDING,
		});
		const app = createMcpAppsRoutes(db, localConfig(), LOCAL_SITE);
		const res = await app.fetch(new Request("http://localhost/", { method: "GET" }));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			servers: Array<{ name: string; proxyPath: string; tools: unknown[] }>;
		};
		const names = body.servers.map((s) => s.name).sort();
		expect(names).toEqual(["docs", "gh", "static"]);
		for (const s of body.servers) {
			expect(s.proxyPath).toBe(
				`/api/mcp-apps/proxy/${encodeURIComponent(LOCAL_SITE)}/${encodeURIComponent(s.name)}`,
			);
		}
	});

	it("includes an app-bearing server configured only on a peer host", async () => {
		// Local host configures nothing; a peer owns `remote-only` and captured its binding.
		seedHost(db, PEER_SITE, {
			servers: ["remote-only"],
			capabilities: { "remote-only": { tools: [{ name: "t", uiResourceUri: "ui://remote/t" }] } },
		});
		const app = createMcpAppsRoutes(db, { servers: [] } as McpConfig, LOCAL_SITE);
		const res = await app.fetch(new Request("http://localhost/", { method: "GET" }));
		const body = (await res.json()) as {
			servers: Array<{ name: string; proxyPath: string }>;
		};
		expect(body.servers).toHaveLength(1);
		expect(body.servers[0].name).toBe("remote-only");
		expect(body.servers[0].proxyPath).toBe(
			`/api/mcp-apps/proxy/${encodeURIComponent(PEER_SITE)}/remote-only`,
		);
	});
});

describe("ALL /proxy/:site/:name — LEG A (local owner)", () => {
	it("no-auth local server: forwards unchanged, no Authorization added", async () => {
		seedHost(db, LOCAL_SITE, { servers: ["docs"], capabilities: APP_BINDING });
		let sawAuth: string | null = "unset";
		const fetchImpl: FetchImpl = async (_url, init) => {
			sawAuth = new Headers(init?.headers).get("authorization");
			return new Response('{"ok":true}', { status: 200 });
		};
		const app = createMcpAppsRoutes(db, localConfig(), LOCAL_SITE, fetchImpl);
		const res = await app.fetch(
			new Request(`http://localhost/proxy/${LOCAL_SITE}/docs`, {
				method: "POST",
				body: '{"jsonrpc":"2.0"}',
			}),
		);
		expect(res.status).toBe(200);
		expect(sawAuth).toBeNull();
	});

	it("static-header local server: injects the configured header byte-identically", async () => {
		seedHost(db, LOCAL_SITE, { servers: ["static"], capabilities: APP_BINDING });
		let sawAuth: string | null = null;
		const fetchImpl: FetchImpl = async (_url, init) => {
			sawAuth = new Headers(init?.headers).get("authorization");
			return new Response("{}", { status: 200 });
		};
		const app = createMcpAppsRoutes(db, localConfig(), LOCAL_SITE, fetchImpl);
		await app.fetch(
			new Request(`http://localhost/proxy/${LOCAL_SITE}/static`, {
				method: "POST",
				body: "{}",
			}),
		);
		expect(sawAuth).toBe("Bearer static-token");
	});

	it("oauth local server with a token: attaches the owner's Bearer from the store", async () => {
		seedHost(db, LOCAL_SITE, { servers: ["gh"], capabilities: APP_BINDING });
		let sawAuth: string | null = null;
		const fetchImpl: FetchImpl = async (_url, init) => {
			sawAuth = new Headers(init?.headers).get("authorization");
			return new Response("{}", { status: 200 });
		};
		const getToken: GetAccessTokenForServer = async () => ({
			ok: true,
			value: "live-access-token",
		});
		const app = createMcpAppsRoutes(db, localConfig(), LOCAL_SITE, fetchImpl, getToken);
		const res = await app.fetch(
			new Request(`http://localhost/proxy/${LOCAL_SITE}/gh`, { method: "POST", body: "{}" }),
		);
		expect(res.status).toBe(200);
		expect(sawAuth).toBe("Bearer live-access-token");
	});

	it("oauth local server with no grant: 401 naming the pending challenge, never fetches", async () => {
		seedHost(db, LOCAL_SITE, { servers: ["gh"], capabilities: APP_BINDING });
		const demand: ChallengeDemand = {
			serverName: "gh",
			owningSiteId: LOCAL_SITE,
			serverUrl: "https://gh.example/mcp",
			scopeDemand: "repo",
			grantedScopes: "",
		};
		raiseChallenge(db, demand, LOCAL_SITE);
		let fetched = false;
		const fetchImpl: FetchImpl = async () => {
			fetched = true;
			return new Response("{}", { status: 200 });
		};
		const getToken: GetAccessTokenForServer = async () => ({
			ok: false,
			error: { kind: "no_bundle" },
		});
		const app = createMcpAppsRoutes(db, localConfig(), LOCAL_SITE, fetchImpl, getToken);
		const res = await app.fetch(
			new Request(`http://localhost/proxy/${LOCAL_SITE}/gh`, { method: "POST", body: "{}" }),
		);
		expect(res.status).toBe(401);
		expect(fetched).toBe(false);
		const body = (await res.json()) as { challenge_id?: string; pending?: boolean };
		expect(body.challenge_id).toBeTruthy();
		expect(body.pending).toBe(true);
	});

	it("unknown local selector: 404 before any fetch", async () => {
		seedHost(db, LOCAL_SITE, { servers: ["docs"], capabilities: APP_BINDING });
		let fetched = false;
		const fetchImpl: FetchImpl = async () => {
			fetched = true;
			return new Response("{}", { status: 200 });
		};
		const app = createMcpAppsRoutes(db, localConfig(), LOCAL_SITE, fetchImpl);
		const res = await app.fetch(
			new Request(`http://localhost/proxy/${LOCAL_SITE}/nonexistent`, {
				method: "POST",
				body: "{}",
			}),
		);
		expect(res.status).toBe(404);
		expect(fetched).toBe(false);
	});

	it("oauth local server with no token accessor wired: 503, never fetches", async () => {
		seedHost(db, LOCAL_SITE, { servers: ["gh"], capabilities: APP_BINDING });
		let fetched = false;
		const fetchImpl: FetchImpl = async () => {
			fetched = true;
			return new Response("{}", { status: 200 });
		};
		// getAccessTokenForServer omitted -> the host has no way to mint the Bearer.
		const app = createMcpAppsRoutes(db, localConfig(), LOCAL_SITE, fetchImpl);
		const res = await app.fetch(
			new Request(`http://localhost/proxy/${LOCAL_SITE}/gh`, { method: "POST", body: "{}" }),
		);
		expect(res.status).toBe(503);
		expect(fetched).toBe(false);
		const body = (await res.json()) as { error: string };
		expect(body.error).toContain("no token accessor is wired");
	});
});

function appToolCall(name: string) {
	return {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }),
	};
}

describe("HTTP MCP App tool restrictions", () => {
	it.each(["origin config", "cluster registration"])(
		"checks confirm from %s before a peer relay",
		async (source) => {
			seedHost(db, PEER_SITE, { servers: ["gh"], capabilities: APP_BINDING });
			const policy = {
				name: "gh",
				transport: "http" as const,
				url: "https://gh.example/mcp",
				confirm: ["write"],
			};
			if (source === "cluster registration") upsertClusterRemoteMcpServer(db, policy, LOCAL_SITE);
			const config = { servers: source === "origin config" ? [policy] : [] };
			const relay = mock(async () => ({ status: 200, headers: {}, body_base64: "" }));
			const app = createMcpAppsRoutes(db, config, LOCAL_SITE, undefined, undefined, relay);
			const denied = await app.request(`/proxy/${PEER_SITE}/gh`, appToolCall("write"));
			expect(denied.status).toBe(403);
			expect(await denied.text()).toContain("approval is not available");
			expect(relay).not.toHaveBeenCalled();
			expect((await app.request(`/proxy/${PEER_SITE}/gh`, appToolCall("get_me"))).status).toBe(200);
			expect(relay).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		[LOCAL_SITE, "allow list"],
		[LOCAL_SITE, "disable toggle"],
		[PEER_SITE, "allow list"],
		[PEER_SITE, "disable toggle"],
	])("blocks an HTTP call at %s under the %s", async (site, restriction) => {
		seedHost(db, site, { servers: ["gh"], capabilities: APP_BINDING });
		const server = {
			name: "gh",
			transport: "http" as const,
			url: "https://gh.example/mcp",
			// An empty allow list denies every tool; absence means unrestricted.
			allow_tools: restriction === "allow list" ? [] : undefined,
		};
		if (site === PEER_SITE && restriction === "allow list") {
			upsertClusterRemoteMcpServer(db, server, LOCAL_SITE);
		}
		const upstream = mock(async () => new Response("ok"));
		const relay = mock(async () => ({ status: 200, headers: {}, body_base64: "" }));
		const config = { servers: site === LOCAL_SITE ? [server] : [] };
		const app = createMcpAppsRoutes(db, config, LOCAL_SITE, upstream, undefined, relay);
		if (restriction === "disable toggle") setMcpToolEnabled(db, "gh", "get_me", false, LOCAL_SITE);
		const request = () => app.request(`/proxy/${site}/gh`, appToolCall("get_me"));
		const denied = await request();
		expect(denied.status).toBe(403);
		expect(await denied.text()).toContain(
			restriction === "allow list" ? "allow_tools" : "disabled",
		);
		expect(upstream).not.toHaveBeenCalled();
		expect(relay).not.toHaveBeenCalled();
		if (restriction === "disable toggle") {
			setMcpToolEnabled(db, "gh", "get_me", true, LOCAL_SITE);
			expect((await request()).status).toBe(200);
			expect(site === PEER_SITE ? relay : upstream).toHaveBeenCalledTimes(1);
		}
	});

	it("intersects the BMS allowlist with origin allowlists before a peer relay", async () => {
		seedHost(db, PEER_SITE, { servers: ["gh"], capabilities: APP_BINDING });
		upsertClusterBmsMcpServer(
			db,
			{ name: "gh", transport: "bms", command: "node", allow_tools: ["write"] },
			LOCAL_SITE,
		);
		const origin = {
			name: "gh",
			transport: "http" as const,
			url: "https://gh.example/mcp",
			allow_tools: ["get_me", "write"],
		};
		const relay = mock(async () => ({ status: 200, headers: {}, body_base64: "" }));
		const app = createMcpAppsRoutes(db, { servers: [] }, LOCAL_SITE, undefined, undefined, relay);
		const denied = await app.request(`/proxy/${PEER_SITE}/gh`, appToolCall("get_me"));
		expect(denied.status).toBe(403);
		expect(await denied.text()).toContain("allow_tools");
		expect(relay).not.toHaveBeenCalled();
		const withOrigin = createMcpAppsRoutes(
			db,
			{ servers: [origin] },
			LOCAL_SITE,
			undefined,
			undefined,
			relay,
		);
		expect((await withOrigin.request(`/proxy/${PEER_SITE}/gh`, appToolCall("get_me"))).status).toBe(
			403,
		);
		expect((await withOrigin.request(`/proxy/${PEER_SITE}/gh`, appToolCall("write"))).status).toBe(
			200,
		);
		expect(relay).toHaveBeenCalledTimes(1);
	});

	const toolsList = {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
	};
	const listBody = JSON.stringify({
		jsonrpc: "2.0",
		id: 7,
		result: { tools: [{ name: "get_me" }, { name: "write" }, { name: "delete" }] },
	});
	const listedNames = async (res: Response) =>
		((await res.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(
			(t) => t.name,
		);

	it("filters a direct HTTP tools/list by allow_tools and disables", async () => {
		seedHost(db, LOCAL_SITE, { servers: ["gh"], capabilities: APP_BINDING });
		const server = {
			name: "gh",
			transport: "http" as const,
			url: "https://gh.example/mcp",
			allow_tools: ["get_me", "write"],
		};
		const upstream = mock(
			async () => new Response(listBody, { headers: { "content-type": "application/json" } }),
		);
		const app = createMcpAppsRoutes(db, { servers: [server] }, LOCAL_SITE, upstream);
		setMcpToolEnabled(db, "gh", "write", false, LOCAL_SITE);
		const res = await app.request(`/proxy/${LOCAL_SITE}/gh`, toolsList);
		expect(await listedNames(res)).toEqual(["get_me"]);
	});

	it("filters a relayed tools/list by replicated BMS allow_tools", async () => {
		seedHost(db, PEER_SITE, { servers: ["gh"], capabilities: APP_BINDING });
		upsertClusterBmsMcpServer(
			db,
			{ name: "gh", transport: "bms", command: "node", allow_tools: ["get_me", "delete"] },
			LOCAL_SITE,
		);
		const relay = mock(async () => ({
			status: 200,
			headers: { "content-type": "application/json" },
			body_base64: Buffer.from(listBody).toString("base64"),
		}));
		const app = createMcpAppsRoutes(db, { servers: [] }, LOCAL_SITE, undefined, undefined, relay);
		const res = await app.request(`/proxy/${PEER_SITE}/gh`, toolsList);
		expect(await listedNames(res)).toEqual(["get_me", "delete"]);
		const denied = await app.request(`/proxy/${PEER_SITE}/gh`, appToolCall("write"));
		expect(denied.status).toBe(403);
		expect(relay).toHaveBeenCalledTimes(1);
	});

	const ghWithAllowList = {
		name: "gh",
		transport: "http" as const,
		url: "https://gh.example/mcp",
		allow_tools: ["get_me"],
	};

	it("streams a filtered SSE tools/list event before the upstream stream ends", async () => {
		seedHost(db, LOCAL_SITE, { servers: ["gh"], capabilities: APP_BINDING });
		const encoder = new TextEncoder();
		let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
		const upstreamBody = new ReadableStream<Uint8Array>({
			start(controller) {
				upstreamController = controller;
				controller.enqueue(encoder.encode(`event: message\r\ndata: ${listBody}\r\n\r\n`));
			},
		});
		const upstream = mock(
			async () => new Response(upstreamBody, { headers: { "content-type": "text/event-stream" } }),
		);
		const app = createMcpAppsRoutes(db, { servers: [ghWithAllowList] }, LOCAL_SITE, upstream);
		const res = await app.request(`/proxy/${LOCAL_SITE}/gh`, toolsList);
		expect(res.status).toBe(200);
		const reader = res.body?.getReader();
		if (!reader) throw new Error("no body");
		// The upstream is still open: the first event arrives on its own.
		const first = await reader.read();
		expect(first.done).toBe(false);
		const event = new TextDecoder().decode(first.value);
		expect(event.startsWith("event: message\n")).toBe(true);
		const data = JSON.parse(event.split("data: ")[1] ?? "") as {
			result: { tools: Array<{ name: string }> };
		};
		expect(data.result.tools.map((t) => t.name)).toEqual(["get_me"]);
		upstreamController?.close();
		expect((await reader.read()).done).toBe(true);
	});

	it("returns 502 when a filtered response body exceeds the size bound", async () => {
		seedHost(db, LOCAL_SITE, { servers: ["gh"], capabilities: APP_BINDING });
		const oversized = "x".repeat(MCP_APP_LIST_FILTER_MAX_BYTES + 1);
		const upstream = mock(
			async () => new Response(oversized, { headers: { "content-type": "application/json" } }),
		);
		const app = createMcpAppsRoutes(db, { servers: [ghWithAllowList] }, LOCAL_SITE, upstream);
		const res = await app.request(`/proxy/${LOCAL_SITE}/gh`, toolsList);
		expect(res.status).toBe(502);
		expect(await res.text()).toContain("too large or too slow");
	});

	it("returns 502 when a relayed body to filter exceeds the size bound", async () => {
		seedHost(db, PEER_SITE, { servers: ["gh"], capabilities: APP_BINDING });
		upsertClusterRemoteMcpServer(db, ghWithAllowList, LOCAL_SITE);
		const oversized = Buffer.from("x".repeat(MCP_APP_LIST_FILTER_MAX_BYTES + 3)).toString("base64");
		const relay = mock(async () => ({
			status: 200,
			headers: { "content-type": "application/json" },
			body_base64: oversized,
		}));
		const app = createMcpAppsRoutes(db, { servers: [] }, LOCAL_SITE, undefined, undefined, relay);
		const res = await app.request(`/proxy/${PEER_SITE}/gh`, toolsList);
		expect(res.status).toBe(502);
		expect(await res.text()).toContain("too large or too slow");
	});
});

describe("ALL /proxy/:site/:name — LEG B (peer owner relay)", () => {
	it("relays to the owning host and returns the relayed response", async () => {
		seedHost(db, PEER_SITE, {
			servers: ["remote"],
			capabilities: { remote: { tools: [{ name: "t", uiResourceUri: "ui://remote/t" }] } },
		});
		let relayedTo: string | null = null;
		let relayedPayload: { server_name: string; headers: Record<string, string> } | null = null;
		const relay: RelayMcpAppProxy = async (ownerSiteId, payload) => {
			relayedTo = ownerSiteId;
			relayedPayload = payload;
			return {
				status: 200,
				headers: { "content-type": "application/json" },
				body_base64: Buffer.from('{"relayed":true}').toString("base64"),
			};
		};
		const app = createMcpAppsRoutes(
			db,
			{ servers: [] } as McpConfig,
			LOCAL_SITE,
			undefined,
			undefined,
			relay,
		);
		const res = await app.fetch(
			new Request(`http://localhost/proxy/${PEER_SITE}/remote`, {
				method: "POST",
				headers: { "content-type": "application/json", cookie: "session=secret" },
				body: '{"jsonrpc":"2.0"}',
			}),
		);
		expect(res.status).toBe(200);
		expect(relayedTo).toBe(PEER_SITE);
		expect(relayedPayload?.server_name).toBe("remote");
		// Browser cookie/authorization NEVER forwarded; content-type IS forwarded.
		expect(relayedPayload?.headers.cookie).toBeUndefined();
		expect(relayedPayload?.headers.authorization).toBeUndefined();
		expect(relayedPayload?.headers["content-type"]).toBe("application/json");
		expect(await res.text()).toBe('{"relayed":true}');
	});

	it("browser Authorization header is never relayed to the owner", async () => {
		seedHost(db, PEER_SITE, {
			servers: ["remote"],
			capabilities: { remote: { tools: [{ name: "t", uiResourceUri: "ui://remote/t" }] } },
		});
		let relayedHeaders: Record<string, string> = {};
		const relay: RelayMcpAppProxy = async (_owner, payload) => {
			relayedHeaders = payload.headers;
			return { status: 200, headers: {}, body_base64: "" };
		};
		const app = createMcpAppsRoutes(
			db,
			{ servers: [] } as McpConfig,
			LOCAL_SITE,
			undefined,
			undefined,
			relay,
		);
		await app.fetch(
			new Request(`http://localhost/proxy/${PEER_SITE}/remote`, {
				method: "POST",
				headers: { authorization: "Bearer browser-forged", "content-type": "application/json" },
				body: "{}",
			}),
		);
		expect(relayedHeaders.authorization).toBeUndefined();
	});

	it("ambiguous / unknown peer selector: 404 before relaying", async () => {
		seedHost(db, PEER_SITE, {
			servers: ["remote"],
			capabilities: { remote: { tools: [{ name: "t", uiResourceUri: "ui://remote/t" }] } },
		});
		let relayed = false;
		const relay: RelayMcpAppProxy = async () => {
			relayed = true;
			return { status: 200, headers: {}, body_base64: "" };
		};
		const app = createMcpAppsRoutes(
			db,
			{ servers: [] } as McpConfig,
			LOCAL_SITE,
			undefined,
			undefined,
			relay,
		);
		// A site that does not own this server → unknown selector.
		const res = await app.fetch(
			new Request("http://localhost/proxy/site-nobody/remote", { method: "POST", body: "{}" }),
		);
		expect(res.status).toBe(404);
		expect(relayed).toBe(false);
	});

	it("relay timeout: 504 with a clear body", async () => {
		seedHost(db, PEER_SITE, {
			servers: ["remote"],
			capabilities: { remote: { tools: [{ name: "t", uiResourceUri: "ui://remote/t" }] } },
		});
		const relay: RelayMcpAppProxy = async () => {
			throw new Error("Timeout waiting for mcp_app_proxy response from site-peer");
		};
		const app = createMcpAppsRoutes(
			db,
			{ servers: [] } as McpConfig,
			LOCAL_SITE,
			undefined,
			undefined,
			relay,
		);
		const res = await app.fetch(
			new Request(`http://localhost/proxy/${PEER_SITE}/remote`, { method: "POST", body: "{}" }),
		);
		expect(res.status).toBe(504);
	});

	it("peer-owned server with no relay dispatcher wired: 502", async () => {
		seedHost(db, PEER_SITE, {
			servers: ["remote"],
			capabilities: { remote: { tools: [{ name: "t", uiResourceUri: "ui://remote/t" }] } },
		});
		// relayMcpAppProxy omitted -> the selector resolves to a peer owner this host
		// cannot reach, so the proxy refuses rather than fetching upstream directly.
		const app = createMcpAppsRoutes(db, { servers: [] } as McpConfig, LOCAL_SITE);
		const res = await app.fetch(
			new Request(`http://localhost/proxy/${PEER_SITE}/remote`, { method: "POST", body: "{}" }),
		);
		expect(res.status).toBe(502);
		const body = (await res.json()) as { error: string };
		expect(body.error).toContain("no relay dispatcher wired");
	});
});

describe("createMcpAppsRoutes — malformed synced JSON columns", () => {
	it("tolerates a host row with malformed mcp_capabilities and mcp_servers (GET /)", async () => {
		// Write a host row directly with non-JSON capability + server columns so both
		// collectAppBindings and collectServerOwners hit their parse-catch arms.
		insertRow(
			db,
			"hosts",
			{
				site_id: PEER_SITE,
				host_name: PEER_SITE,
				version: null,
				sync_url: null,
				mcp_servers: "{not json",
				mcp_tools: null,
				models: null,
				online_at: "2026-09-22T00:00:00.000Z",
				modified_at: new Date().toISOString(),
				deleted: 0,
				platforms: null,
				mcp_tool_annotations: null,
				mcp_capabilities: "{also not json",
				commit_hash: null,
			},
			PEER_SITE,
		);
		const app = createMcpAppsRoutes(db, { servers: [] } as McpConfig, LOCAL_SITE);
		const res = await app.fetch(new Request("http://localhost/", { method: "GET" }));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { servers: unknown[] };
		// A malformed row contributes no bindings and no ownership -> no servers.
		expect(body.servers).toEqual([]);
	});
});

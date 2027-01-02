import type { Client } from "@modelcontextprotocol/client";
import { isToolVisibilityAppOnly } from "@modelcontextprotocol/ext-apps/app-bridge";
import { get } from "svelte/store";
// Turns the web UI into an MCP Apps *renderer* (NOT a tool provider).
// App-bearing servers are sourced from the agent-side mcp.json — the agent
// connects to them server-side and calls their tools as usual, so the browser
// must NOT also register them as bound client tools (that would create two
// doors for the same tool: an agent-side one and a dead browser-side one
// whenever there's no live web session — see invariant #21). Instead the
// browser opens an in-page MCP connection to each app-bearing server purely so
// it can (a) read the server's `ui://` app resources and (b) route an app's
// AppBridge.callServerTool callbacks back to the server. The render trigger
// watches the conversation message stream for results on tools the capability
// inventory flags as UI-bearing (see mcp-app-store / McpAppPanel).
//
// The server list changes while a page is open: a server is installed,
// enabled, authorized, or comes back after a failed connect, or is removed or
// disabled (#1118). `refreshMcpApps` re-runs discovery against the live list,
// keeps connections that are still valid, retries every server that is not
// connected, and drops servers the list no longer names.
import { createApi } from "./api";
import { connectToMcpServer, McpAppHost } from "./mcp-app-host";
import { mcpAppHost } from "./mcp-app-store";

/**
 * Shape of one server entry from GET /api/mcp-apps. The real upstream URL and
 * any auth `headers` stay server-side; the browser connects to `proxyPath`, a
 * same-origin reverse proxy in the web router that forwards to the real server
 * (sidestepping CORS, which most MCP servers don't enable for browser origins).
 * `tools` lists the server's UI-bearing tools (the ones the renderer should
 * mount as apps when their results land in the message stream).
 */
export interface McpAppServer {
	name: string;
	transport: "http";
	proxyPath: string;
	tools?: Array<{ name: string; uiResourceUri: string }>;
}

/** Connector used to open an MCP session; injectable for tests. */
export type ConnectFn = (url: URL, headers?: Record<string, string>) => Promise<Client>;

type McpServerTools = Awaited<ReturnType<Client["listTools"]>>["tools"];

/** One live in-page connection, keyed by the server's `proxyPath`. */
interface ConnectedServer {
	server: McpAppServer;
	/** Identity of the listing the connection was made for; a change reconnects. */
	signature: string;
	client: Client;
	tools: McpServerTools;
}

const connected = new Map<string, ConnectedServer>();
let started = false;
let inflight: Promise<McpAppHost | null> | null = null;
let rerunRequested = false;

/** Fetch the configured MCP App servers from the web router. */
async function fetchMcpAppServers(): Promise<McpAppServer[]> {
	const res = await createApi().api["mcp-apps"].$get();
	if (!res.ok) {
		throw new Error(`GET /api/mcp-apps failed: ${res.status}`);
	}
	const body: { servers?: McpAppServer[] } = await res.json();
	return body.servers ?? [];
}

function serverSignature(server: McpAppServer): string {
	return JSON.stringify([server.name, server.transport, server.proxyPath, server.tools ?? []]);
}

function pageOrigin(): string {
	return typeof window !== "undefined" ? window.location.origin : "http://localhost";
}

/** Open one server connection and list its model-visible tools. */
async function openServer(
	server: McpAppServer,
	connect: ConnectFn,
	origin: string,
): Promise<{ client: Client; tools: McpServerTools }> {
	// proxyPath is same-origin; resolve against the page origin. Auth headers
	// are injected by the web-router proxy, not sent from here.
	const mcpClient = await connect(new URL(server.proxyPath, origin));
	const { tools } = await mcpClient.listTools();
	// Honor MCP Apps tool visibility (_meta.ui.visibility). App-only tools (e.g.
	// ["app"]) are widget-only: the rendered app calls them back via
	// AppBridge.callServerTool — which routes through the in-page SDK client
	// directly, not this host — so dropping them here hides them from the model
	// without breaking the app's ability to invoke them. Default (absent) and
	// ["model"]/["model","app"] stay visible to the model.
	return { client: mcpClient, tools: tools.filter((t) => !isToolVisibilityAppOnly(t)) };
}

function registerOn(host: McpAppHost, name: string, client: Client, tools: McpServerTools): number {
	// The SDK Client satisfies McpClientLike at runtime; its callTool union is
	// broader at the type level (legacy toolResult variant), so cast.
	return host.registerServer(
		name,
		client as unknown as Parameters<McpAppHost["registerServer"]>[1],
		tools as Parameters<McpAppHost["registerServer"]>[2],
	).length;
}

function closeQuietly(client: Client): void {
	try {
		void Promise.resolve(client.close?.()).catch(() => {});
	} catch {
		// Closing a dead session has nothing left to report.
	}
}

/**
 * Connect to each server, list its tools, and register them on a fresh
 * `McpAppHost`. Per-server failures are logged and skipped so one unreachable
 * server doesn't sink the rest. Pure of module/client state so it can be unit
 * tested; the caller decides what to do with the returned host.
 */
export async function connectMcpServers(
	servers: McpAppServer[],
	connect: ConnectFn = connectToMcpServer,
	origin: string = pageOrigin(),
): Promise<McpAppHost> {
	const host = new McpAppHost();
	for (const server of servers) {
		try {
			const { client, tools } = await openServer(server, connect, origin);
			const count = registerOn(host, server.name, client, tools);
			console.info(`[mcp-apps] ${server.name}: registered ${count} tool(s)`);
		} catch (err) {
			console.error(`[mcp-apps] failed to connect to "${server.name}" (${server.proxyPath}):`, err);
		}
	}
	return host;
}

/**
 * Reconcile the live connections with `servers`: keep a connection whose
 * listing is unchanged, (re)connect every server that is new, changed, or
 * failed before, and close servers the list no longer names. Returns whether
 * the connected set changed.
 */
async function reconcile(
	servers: McpAppServer[],
	connect: ConnectFn,
	origin: string,
): Promise<boolean> {
	let changed = false;
	const wanted = new Map(servers.map((s) => [s.proxyPath, s]));
	for (const [key, entry] of connected) {
		const next = wanted.get(key);
		if (next && serverSignature(next) === entry.signature) continue;
		connected.delete(key);
		closeQuietly(entry.client);
		changed = true;
	}
	for (const server of servers) {
		if (connected.has(server.proxyPath)) continue;
		try {
			const { client, tools } = await openServer(server, connect, origin);
			connected.set(server.proxyPath, {
				server,
				signature: serverSignature(server),
				client,
				tools,
			});
			changed = true;
			console.info(`[mcp-apps] ${server.name}: connected (${tools.length} tool(s))`);
		} catch (err) {
			// Not latched: the next refresh retries this server.
			console.error(`[mcp-apps] failed to connect to "${server.name}" (${server.proxyPath}):`, err);
		}
	}
	return changed;
}

/** Build a host over the current connections, in server-list order. */
function buildHost(servers: McpAppServer[]): McpAppHost | null {
	if (connected.size === 0) return null;
	const host = new McpAppHost();
	for (const server of servers) {
		const entry = connected.get(server.proxyPath);
		if (entry) registerOn(host, entry.server.name, entry.client, entry.tools);
	}
	return host;
}

async function runRefresh(
	fetchServers: () => Promise<McpAppServer[]>,
	connect: ConnectFn,
	origin: string,
): Promise<McpAppHost | null> {
	let servers: McpAppServer[];
	try {
		servers = await fetchServers();
	} catch (err) {
		// Keep whatever is connected; the next refresh tries the list again.
		console.error("[mcp-apps] could not load server list:", err);
		return get(mcpAppHost);
	}
	const changed = await reconcile(servers, connect, origin);
	const current = get(mcpAppHost);
	if (!changed && (current !== null || connected.size === 0)) return current;
	// Publish a fresh host so per-thread views can resolve persisted tool names
	// back to UI-bearing registrations and mount app panels from the message
	// stream (see mcp-app-store / McpAppPanel).
	const host = buildHost(servers);
	mcpAppHost.set(host);
	return host;
}

/**
 * Re-run discovery and connection against the current server list. Safe to
 * call any number of times: already-connected servers are left alone, servers
 * that failed or are new are (re)tried, and removed or disabled servers are
 * closed and dropped. Calls made while a refresh runs coalesce into one more
 * pass once it finishes, so a burst of triggers costs at most two fetches.
 * A failed server-list fetch is logged and keeps the current host.
 */
export function refreshMcpApps(
	fetchServers: () => Promise<McpAppServer[]> = fetchMcpAppServers,
	connect: ConnectFn = connectToMcpServer,
	origin: string = pageOrigin(),
): Promise<McpAppHost | null> {
	started = true;
	if (inflight) {
		rerunRequested = true;
		return inflight;
	}
	const run = async (): Promise<McpAppHost | null> => {
		let host = await runRefresh(fetchServers, connect, origin);
		while (rerunRequested) {
			rerunRequested = false;
			host = await runRefresh(fetchServers, connect, origin);
		}
		return host;
	};
	inflight = run().finally(() => {
		inflight = null;
	});
	return inflight;
}

/**
 * Startup hook: the first call runs a refresh; later calls return null without
 * work (App.svelte fires it once after first paint). Later discovery goes
 * through `refreshMcpApps`, which the config, OAuth, reconnect, and
 * unknown-server triggers call. The agent calls these servers' tools
 * SERVER-SIDE, so we do NOT register them on the BoundClient as client tools —
 * that would double the tool surface and strand the browser door whenever no
 * live session exists (invariant #21).
 */
export async function initMcpApps(
	fetchServers: () => Promise<McpAppServer[]> = fetchMcpAppServers,
	connect: ConnectFn = connectToMcpServer,
): Promise<McpAppHost | null> {
	if (started) return null;
	return refreshMcpApps(fetchServers, connect);
}

/**
 * Test-only: drop every connection and the `started` latch so the next call
 * starts from a clean slate. A test that mounts a component whose onMount fires
 * `initMcpApps` (e.g. App.svelte) must call this in teardown.
 */
export function __resetMcpAppsForTests(): void {
	started = false;
	inflight = null;
	rerunRequested = false;
	for (const entry of connected.values()) closeQuietly(entry.client);
	connected.clear();
	mcpAppHost.set(null);
}

// Lightweight triggers for re-running MCP Apps discovery (#1118). The bootstrap
// module pulls in the MCP SDK, so callers reach it through a dynamic import and
// views that never render an app don't pay for it on first paint (#257).

type RefreshFn = () => Promise<unknown>;

const loadRefresh: () => Promise<RefreshFn> = () =>
	import("./mcp-apps-bootstrap").then((m) => () => m.refreshMcpApps());

let refreshImpl: () => Promise<RefreshFn> = loadRefresh;

/** Re-run MCP Apps discovery. Concurrent calls coalesce inside the bootstrap. */
export function requestMcpAppsRefresh(): Promise<void> {
	return refreshImpl()
		.then((refresh) => refresh())
		.then(
			() => undefined,
			(err) => {
				console.error("[mcp-apps] refresh failed:", err);
			},
		);
}

/** Minimum gap between on-demand refreshes for the same unknown server. */
export const UNKNOWN_SERVER_RETRY_MS = 30_000;

const lastUnknownRequest = new Map<string, number>();

/**
 * A message names an MCP App server the browser has no connection to: refresh
 * discovery, at most once per server per {@link UNKNOWN_SERVER_RETRY_MS}, so a
 * thread full of results from a server that stays unreachable doesn't refetch
 * on every message. Returns whether a refresh was requested.
 */
export function requestRefreshForUnknownServer(server: string, now: number = Date.now()): boolean {
	const last = lastUnknownRequest.get(server);
	if (last !== undefined && now - last < UNKNOWN_SERVER_RETRY_MS) return false;
	lastUnknownRequest.set(server, now);
	void requestMcpAppsRefresh();
	return true;
}

/** Test-only: replace the refresh loader and clear the per-server throttle. */
export function __setMcpAppsRefreshForTests(impl: RefreshFn | null): void {
	refreshImpl = impl ? () => Promise.resolve(impl) : loadRefresh;
	lastUnknownRequest.clear();
}

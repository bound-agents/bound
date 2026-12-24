import { isAllowedWebHostName } from "./loopback";

/**
 * Cross-origin browser guard for the unauthenticated web listener. The web
 * API has no authentication (#21), so a page in the operator's browser must
 * not be able to drive it. Browsers mark every request with `Origin` (CORS
 * fetches, form posts, WebSocket handshakes) and `Sec-Fetch-Site`; clients
 * that are not browsers (`boundless`, `boundctl`, `curl`) send neither and
 * pass unchanged.
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** `same-site` covers other ports on the same host, such as a second localhost dev server. */
const CROSS_ORIGIN_FETCH_SITES = new Set(["cross-site", "same-site"]);

export type OriginRejection = "cross-site-fetch" | "null-origin" | "foreign-origin";

/**
 * Paths guarded on every method: the API (whose GET routes can have side
 * effects or leak data), the Responses API, and `/ws` (chat and web terminals).
 * Elsewhere only unsafe methods are checked, so a link or an OAuth redirect from
 * another site can still open the UI or `GET /oauth/mcp/callback`.
 */
export function isOriginGuardedPath(pathname: string): boolean {
	return (
		pathname === "/ws" ||
		pathname === "/api" ||
		pathname.startsWith("/api/") ||
		pathname === "/v1" ||
		pathname.startsWith("/v1/")
	);
}

/** `authority` as `URL.host` renders it under `protocol`: lowercase, default port dropped. */
function normalizeAuthority(authority: string, protocol: string): string | null {
	const trimmed = authority.trim();
	if (trimmed === "" || /[/?#@\s]/.test(trimmed)) return null;
	try {
		return new URL(`${protocol}//${trimmed}`).host;
	} catch {
		return null;
	}
}

/**
 * Whether a browser `Origin` names this server. It must equal the request's
 * own `Host` authority, or the first `X-Forwarded-Host` a reverse proxy set
 * (a cross-origin page cannot send that header without a CORS preflight this
 * server never answers). With no `Host` header the origin's host name must be
 * one the Host guard accepts.
 */
export function isAllowedOrigin(origin: string, headers: Headers, bindHost: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(origin.trim());
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

	const host = headers.get("host");
	const forwarded = headers.get("x-forwarded-host")?.split(",")[0];
	for (const candidate of [host, forwarded]) {
		if (candidate && normalizeAuthority(candidate, parsed.protocol) === parsed.host) return true;
	}
	return !host && isAllowedWebHostName(parsed.hostname, bindHost);
}

/**
 * Reject a browser request from another origin. The caller supplies the path
 * used for dispatch, not a separately parsed or decoded URL.
 */
export function checkBrowserOrigin(
	request: Request,
	bindHost: string,
	routePath: string,
): OriginRejection | null {
	const unsafe = !SAFE_METHODS.has(request.method.toUpperCase());
	const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
	if (!unsafe && !upgrade && !isOriginGuardedPath(routePath)) return null;

	const site = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
	if (site && CROSS_ORIGIN_FETCH_SITES.has(site)) return "cross-site-fetch";

	const origin = request.headers.get("origin");
	if (origin === null) return null;
	// Sandboxed frames (MCP Apps), file: pages, and cross-origin redirects send `null`.
	if (origin.trim().toLowerCase() === "null") return "null-origin";
	return isAllowedOrigin(origin, request.headers, bindHost) ? null : "foreign-origin";
}

export const CROSS_ORIGIN_REJECTED = "Cross-origin request rejected";

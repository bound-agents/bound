const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
/** Bind addresses that name every interface rather than one host name. */
const WILDCARD_BIND_HOSTS = new Set(["", "0.0.0.0", "[::]"]);

export function isLoopbackHost(host: string): boolean {
	return LOOPBACK_HOSTS.has(host);
}

/** Strip the port from a Host header, keeping the brackets of an IPv6 literal. */
export function extractHostName(hostHeader: string): string {
	if (hostHeader.startsWith("[")) {
		const end = hostHeader.indexOf("]");
		return end === -1 ? hostHeader : hostHeader.slice(0, end + 1);
	}
	return hostHeader.split(":")[0];
}

/** Lowercase a bind host and bracket a bare IPv6 literal so it compares with Host-header names. */
function normalizeBindHost(bindHost: string): string {
	const host = bindHost.trim().toLowerCase();
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * Host names the web listener answers: loopback names, plus the configured
 * bind host when it names one specific non-loopback host (not a wildcard such
 * as `0.0.0.0`). The operator chose that name, so a page cannot rebind it.
 */
export function isAllowedWebHostName(name: string, bindHost = "localhost"): boolean {
	const host = name.trim().toLowerCase();
	if (isLoopbackHost(host)) return true;
	const bind = normalizeBindHost(bindHost);
	return !WILDCARD_BIND_HOSTS.has(bind) && !isLoopbackHost(bind) && host === bind;
}

/**
 * DNS-rebinding guard: an absent Host header passes; a present one must name
 * loopback or the specific host the server binds.
 */
export function hasAllowedHostHeader(
	hostHeader: string | null | undefined,
	bindHost = "localhost",
): boolean {
	if (!hostHeader) return true;
	return isAllowedWebHostName(extractHostName(hostHeader.trim()), bindHost);
}

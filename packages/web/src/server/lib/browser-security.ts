// Policy for the trusted SPA only. App documents have a separate response policy.
export const SPA_CSP = [
	"default-src 'none'",
	// Vite's JS chunks and Shiki's Oniguruma WebAssembly, not JavaScript eval.
	"script-src 'self' 'wasm-unsafe-eval'",
	// Generated Svelte, Shiki and Mermaid styles, plus the existing font stylesheet.
	"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
	"font-src https://fonts.gstatic.com",
	// HTTP(S) images are assigned a source only after opt-in in message renderers.
	"img-src 'self' blob: data: https: http:",
	"media-src 'self' data: https: http:",
	"connect-src 'self'",
	"worker-src 'self'",
	"frame-src 'self'",
	"frame-ancestors 'none'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'self'",
].join("; ");

// Mermaid creates a live measurement DOM before returning its SVG. Serve the
// fixed renderer document with a policy that cannot load any external assets.
export const MERMAID_CSP = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'unsafe-inline'",
	"img-src data:",
	"frame-ancestors 'self'",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

// A full origin (or a scoped wildcard subdomain per MCP Apps), never a raw CSP
// source list. Match the whole value before parsing, so URL normalization cannot
// turn a malformed token into a broader grant.
const HOST_SOURCE =
	/^(https?|wss?):\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::([0-9]{1,5}))?\/?$/i;

function allowedSources(value: unknown, allowWebSocket = false): string[] {
	if (!Array.isArray(value)) return [];
	const sources = new Set<string>();
	for (const entry of value) {
		if (typeof entry !== "string" || entry !== entry.trim()) continue;
		const match = HOST_SOURCE.exec(entry);
		if (!match) continue;
		const [, scheme, wildcard, host, port] = match;
		const protocol = scheme.toLowerCase();
		if (!allowWebSocket && protocol.startsWith("ws")) continue;
		if (wildcard && !host.includes(".")) continue;
		try {
			const url = new URL(`${protocol}://${host}${port ? `:${port}` : ""}`);
			if (url.hostname !== host.toLowerCase()) continue;
			sources.add(`${protocol}://${wildcard ?? ""}${url.host}`);
		} catch {
			// Invalid host or port: no grant.
		}
	}
	return [...sources];
}

const sourceList = (...sources: string[]) => sources.join(" ") || "'none'";

/** MCP Apps 2026-01-26: each declaration can widen only its own directives. */
export function mcpAppCsp(metadata: unknown): string {
	const csp = metadata as Record<string, unknown> | null;
	const resources = allowedSources(csp?.resourceDomains);
	return [
		"sandbox allow-scripts",
		"frame-ancestors 'self'",
		"default-src 'none'",
		`script-src ${sourceList("'unsafe-inline'", ...resources)}`,
		`style-src ${sourceList("'unsafe-inline'", ...resources)}`,
		`img-src ${sourceList("data:", "blob:", ...resources)}`,
		`media-src ${sourceList("data:", "blob:", ...resources)}`,
		`font-src ${sourceList("data:", ...resources)}`,
		`connect-src ${sourceList(...allowedSources(csp?.connectDomains, true))}`,
		`frame-src ${sourceList(...allowedSources(csp?.frameDomains))}`,
		`base-uri ${sourceList(...allowedSources(csp?.baseUriDomains))}`,
		"object-src 'none'",
		"form-action 'none'",
	].join("; ");
}

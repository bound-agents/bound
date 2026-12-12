/**
 * Built-in in-process MCP servers (#167). These ship with bound, run inside the
 * daemon over an in-memory transport, and are enabled automatically on every
 * host. They are code, not configuration: neither `mcp.json`, cluster
 * registration, nor the agent's `bms-mcp` command can define, replace, or
 * remove them. The operator can switch any MCP server (built-in or not) off
 * with the replicated per-server toggle (`mcp.disabled_server:<name>`).
 */

/** The document viewer MCP App server (#167a). */
export const BUILTIN_DOCUMENTS_SERVER_NAME = "bound-documents";

/** The generative-UI visualizer MCP App server (#552). */
export const BUILTIN_VISUALIZER_SERVER_NAME = "bound-visualizer";

/** Every reserved built-in server name. */
export const BUILTIN_MCP_SERVER_NAMES: readonly string[] = [
	BUILTIN_DOCUMENTS_SERVER_NAME,
	BUILTIN_VISUALIZER_SERVER_NAME,
];

/** True when `name` is reserved for a built-in MCP server. */
export function isBuiltinMcpServerName(name: string): boolean {
	return BUILTIN_MCP_SERVER_NAMES.includes(name);
}

/**
 * Error text every registration route (config schema, cluster HTTP API,
 * `bms-mcp install`) returns when an operator or agent tries to define a server
 * under a reserved built-in name (#563).
 */
export function reservedMcpServerNameMessage(name: string): string {
	return `"${name}" is reserved for a built-in MCP server; choose a different name`;
}

/** UI resource the document viewer tools bind to (`_meta.ui.resourceUri`). */
export const DOCUMENT_VIEWER_RESOURCE_URI = "ui://bound-documents/viewer.html";

/** UI resource the visualizer `show_widget` tool binds to (`_meta.ui.resourceUri`). */
export const VISUALIZER_WIDGET_RESOURCE_URI = "ui://bound-visualizer/widget.html";

/** Tool that renders a visualizer widget. */
export const VISUALIZER_SHOW_WIDGET_TOOL = "show_widget";

/**
 * The only external origins a visualizer widget may load from (#552). The
 * widget resource declares exactly these as its CSP `resourceDomains` and
 * `connectDomains`; every other external origin stays blocked.
 */
export const VISUALIZER_CDN_ORIGINS: readonly string[] = [
	"https://cdnjs.cloudflare.com",
	"https://esm.sh",
	"https://cdn.jsdelivr.net",
	"https://unpkg.com",
];

/** True when `url` is served from one of {@link VISUALIZER_CDN_ORIGINS}. */
export function isVisualizerCdnUrl(url: string): boolean {
	let origin: string;
	try {
		origin = new URL(url).origin;
	} catch {
		return false;
	}
	return VISUALIZER_CDN_ORIGINS.includes(origin);
}

/**
 * Effective-config entry for a built-in server. Not accepted from any config
 * file: the strict `mcpSchema` has no `builtin` member, so this only enters the
 * effective MCP config through the daemon's own merge.
 */
export interface BuiltinMcpServerEntry {
	name: string;
	transport: "builtin";
	allow_tools?: string[];
	confirm?: string[];
}

/** Built-in entries every host's effective MCP config starts from. */
export function builtinMcpServerEntries(): BuiltinMcpServerEntry[] {
	return BUILTIN_MCP_SERVER_NAMES.map((name) => ({ name, transport: "builtin" as const }));
}

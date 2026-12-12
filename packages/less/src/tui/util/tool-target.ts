/**
 * Explicit tool target badges (#627, prep for multi-satellite #547).
 *
 * A tool card used to carry a binary `[remote]` tag for every call whose name
 * did not start with `boundless_`. That lumped the server VFS/unkernel tools
 * (`bms_*`) together with daemon built-ins and MCP servers, and it has no way
 * to say WHICH satellite ran a host tool. The badge names the target instead:
 *
 * - `bms_*` tools run in the server-side sandbox → `bms`.
 * - A call stamped with a target host (`metadata.target_host`) that is not
 *   the attached local host → that host's name.
 * - Everything else (local `boundless_*` tools, daemon built-ins, MCP) → no
 *   badge: the attached host is the default and needs no annotation.
 */

export interface ToolTargetOptions {
	/** Host that executed the call, when the row records one. */
	targetHost?: string | null;
	/** Host name of the attached boundless session; its calls carry no badge. */
	localHost?: string | null;
}

/** The muted target badge for a tool call, or null when it ran on the attached host. */
export function toolTargetBadge(
	toolName: string | null | undefined,
	options: ToolTargetOptions = {},
): string | null {
	if (!toolName) return null;
	if (toolName.startsWith("bms_")) return "bms";
	const target = options.targetHost?.trim();
	if (!target) return null;
	if (options.localHost && target === options.localHost) return null;
	return target;
}

/** The `target_host` a tool row's metadata records, when any. */
export function readToolTargetHost(metadata: string | null | undefined): string | null {
	if (!metadata) return null;
	try {
		const parsed = JSON.parse(metadata) as { target_host?: unknown } | null;
		const host = parsed?.target_host;
		return typeof host === "string" && host.trim() !== "" ? host.trim() : null;
	} catch {
		return null;
	}
}

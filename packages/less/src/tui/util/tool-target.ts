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
 *
 * Tool-name color follows the same provenance: `isLocalToolCall` decides
 * whether a call ran on this client's own host, and `toolNameStyle` turns
 * that into the one name style every render path uses, whatever the call's
 * state (pending, running, done, failed). State lives in the ⏵/✓/✗ glyph.
 */

import { isSatelliteToolName, parseSatelliteRef } from "@bound/shared";
import { tokens } from "../theme";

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

/** The satellite ref a call names in its `target` argument (#547), when any. */
export function readToolInputTarget(input: Record<string, unknown> | undefined): string | null {
	const target = input?.target;
	return typeof target === "string" && target.trim() !== "" ? target.trim() : null;
}

/**
 * Whether a call ran on this client's own host: a `boundless_*` tool whose
 * target (a `name@host` satellite ref, or a bare host) names `localHost`.
 * Sandbox (`bms_*`), server-native, and MCP-on-daemon tools never do, and a
 * call with no recorded target is not claimed as local.
 */
export function isLocalToolCall(
	toolName: string | null | undefined,
	options: ToolTargetOptions = {},
): boolean {
	if (!toolName || !isSatelliteToolName(toolName)) return false;
	const target = options.targetHost?.trim();
	const local = options.localHost?.trim();
	if (!target || !local) return false;
	const host = parseSatelliteRef(target)?.host ?? target;
	return sameHost(host, local);
}

/** Host names compare case-insensitively, and a bare name matches its FQDN (`mac` ≡ `mac.local`). */
function sameHost(a: string, b: string): boolean {
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	if (x === y) return true;
	return x.split(".")[0] === y.split(".")[0] && (!x.includes(".") || !y.includes("."));
}

export interface ToolNameStyle {
	color?: string;
	bold: boolean;
	dim: boolean;
}

const LOCAL_TOOL_NAME_STYLE: ToolNameStyle = {
	color: tokens.toolRequestMarker,
	bold: true,
	dim: false,
};
const OTHER_TOOL_NAME_STYLE: ToolNameStyle = { bold: false, dim: true };

/** The tool-name style: the request accent for local calls, muted for every other target. */
export function toolNameStyle(local: boolean): ToolNameStyle {
	return local ? LOCAL_TOOL_NAME_STYLE : OTHER_TOOL_NAME_STYLE;
}

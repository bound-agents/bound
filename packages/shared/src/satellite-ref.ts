/**
 * Satellite addressing (#547). Every `boundless` client attached to a thread —
 * an interactive TUI or a headless `boundless --workspace` worker — is a
 * Boundless Satellite Station addressed as `name@host`:
 *
 *   - `name` is the workspace name for a headless worker, or the basename of
 *     the interactive session's working directory;
 *   - `host` is the `host_name` of the bound host holding the WS connection.
 *
 * This is the same shape as a workspace reference (`parseWorkspaceRef` in
 * `@bound/core`), so headless and interactive clients share one addressing
 * scheme. `bms` names the Bound Main Station (the bound VFS); it carries no
 * `@`, so it can never collide with a satellite ref.
 */

import { trimHyphens } from "./strings.js";

/** Reserved station id for the Bound Main Station (the bound VFS). */
export const BMS_STATION_REF = "bms";

/** Argument every `boundless_*` client tool takes to name its satellite. */
export const SATELLITE_TARGET_ARG = "target";

/** The one client tool whose `source` / `target` name stations, not a single satellite. */
export const SATELLITE_COPY_TOOL_NAME = "boundless_copy";

/** Satellite names: letters, digits, `.`, `_`, `-`; 1-64 chars (the workspace-name rule). */
const SATELLITE_NAME_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

export interface SatelliteRef {
	name: string;
	host: string;
}

/** Parse a fully qualified `name@host` satellite ref. Returns null when malformed. */
export function parseSatelliteRef(raw: unknown): SatelliteRef | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	const at = trimmed.indexOf("@");
	if (at === -1) return null;
	const name = trimmed.slice(0, at);
	const host = trimmed.slice(at + 1);
	if (!SATELLITE_NAME_REGEX.test(name)) return null;
	if (host.length === 0 || /[\s@]/.test(host)) return null;
	return { name, host };
}

export function formatSatelliteRef(ref: SatelliteRef): string {
	return `${ref.name}@${ref.host}`;
}

/** True when `raw` names the Bound Main Station. */
export function isBmsStationRef(raw: unknown): boolean {
	return typeof raw === "string" && raw.trim() === BMS_STATION_REF;
}

/**
 * Coerce a directory basename into a valid satellite name: characters outside
 * the name alphabet become `-`, and an empty result falls back to `boundless`.
 */
export function satelliteNameFromBasename(basename: string): string {
	const cleaned = trimHyphens(basename.replace(/[^A-Za-z0-9._-]/g, "-")).slice(0, 64);
	return cleaned.length > 0 ? cleaned : "boundless";
}

export type ClientToolTargetResolution =
	| { ok: true; ref: string; copy?: { source: string; target: string } }
	| { ok: false; error: string };

/**
 * The satellite a client tool call must run on (#547).
 *
 * Every `boundless_*` tool names its satellite in `target`. `boundless_copy`
 * instead names a station on each side (`source` / `target`, each `bms` or a
 * satellite ref); it runs on the source satellite, or on the target satellite
 * when the source is `bms`. A satellite → satellite copy runs on the source
 * and reports both ends in `copy` so the caller can stage the bytes.
 */
export function resolveClientToolTarget(
	toolName: string,
	args: Record<string, unknown> | undefined,
): ClientToolTargetResolution {
	const input = args ?? {};
	if (toolName === SATELLITE_COPY_TOOL_NAME) {
		const source = normalizeStation(input.source);
		const target = normalizeStation(input.target);
		if (source === null || target === null) {
			return {
				ok: false,
				error: `${toolName}: source and target must each be "${BMS_STATION_REF}" or a satellite ref (name@host)`,
			};
		}
		if (source === BMS_STATION_REF && target === BMS_STATION_REF) {
			return {
				ok: false,
				error: `${toolName}: at least one of source or target must be a satellite ref (name@host)`,
			};
		}
		const ref = source === BMS_STATION_REF ? target : source;
		return { ok: true, ref, copy: { source, target } };
	}
	const raw = input[SATELLITE_TARGET_ARG];
	const parsed = parseSatelliteRef(raw);
	if (!parsed) {
		return {
			ok: false,
			error:
				raw === undefined
					? `${toolName}: missing required "${SATELLITE_TARGET_ARG}" (a satellite ref, name@host)`
					: `${toolName}: "${SATELLITE_TARGET_ARG}" must be a satellite ref (name@host), got ${JSON.stringify(raw)}`,
		};
	}
	return { ok: true, ref: formatSatelliteRef(parsed) };
}

function normalizeStation(raw: unknown): string | null {
	if (isBmsStationRef(raw)) return BMS_STATION_REF;
	const parsed = parseSatelliteRef(raw);
	return parsed ? formatSatelliteRef(parsed) : null;
}

/**
 * True for a tool name the satellite target rule applies to: the fixed
 * `boundless_*` client tools. MCP tools proxied by a satellite
 * (`boundless_mcp_*`) also route by `target`.
 */
export function isSatelliteToolName(toolName: string): boolean {
	return toolName.startsWith("boundless_");
}

/** VFS directory where a satellite → satellite copy stages its bytes. */
export const SATELLITE_TRANSFER_STAGING_DIR = "/tmp/.boundless-transfer";

/** Bounded so a base64 file plus relay envelope fits a single spool frame. */
export const SATELLITE_TRANSFER_MAX_BYTES = 8 * 1024 * 1024;

export const SATELLITE_TRANSFER_ID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Not an absolute BMS path: older satellites fail closed at /api/sandbox/file. */
export const SATELLITE_TRANSFER_PATH_PREFIX = "transfer:";

/**
 * Satellite feature (#637): the client's `boundless_copy` can read and write
 * `transfer:<id>` relay stages, so it can serve one leg of a cross-daemon
 * copy. A satellite without it hands the stage path to its daemon's VFS
 * route, which rejects it as not absolute.
 */
export const SATELLITE_FEATURE_COPY_TRANSFER = "copy-transfer";

/** Features this build's satellites advertise in `session:configure`. */
export const SATELLITE_FEATURES: readonly string[] = [SATELLITE_FEATURE_COPY_TRANSFER];

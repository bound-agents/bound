import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	BMS_STATION_REF,
	isSatelliteToolName,
	resolveClientToolTarget,
	SATELLITE_TRANSFER_STAGING_DIR,
} from "@bound/shared";
import { resolveSatelliteSessionHost } from "./delegation";
import type { EligibleHost } from "./relay-router";

/**
 * How one client tool call reaches its satellite (#547).
 *
 * - `legacy`: not a satellite tool (an external BoundClient's own tool); it
 *   keeps the pre-#547 thread-session routing.
 * - `local` / `remote`: the named `target` satellite is held by this host's
 *   WS registry, or by `host`. A local route names the satellite's
 *   `connectionId` when its session is bound to another thread (#673), so a
 *   loop with no connection of its own can still dispatch to it.
 * - `satellite-copy`: a `boundless_copy` between two satellites held by the
 *   same host; the caller stages the bytes through that host's Bound Main
 *   Station in two hops.
 * - `error`: no call is made; `error` is the tool result.
 */
export type ClientToolRoute =
	| { kind: "legacy" }
	| { kind: "local"; ref: string; connectionId?: string }
	| { kind: "remote"; ref: string; host: EligibleHost }
	| { kind: "satellite-copy"; source: string; target: string }
	| { kind: "error"; error: string };

/**
 * Route a client tool call strictly by its satellite `target` (#547): an
 * unknown or offline satellite is an error, never a fallback to another
 * session. `threadIds` are the dispatching thread and, for an aux thread,
 * the parent whose sessions serve it.
 */
export function routeClientToolCall(
	db: Database,
	input: {
		threadIds: string[];
		localSiteId: string;
		toolName: string;
		args: Record<string, unknown> | undefined;
	},
): ClientToolRoute {
	if (!isSatelliteToolName(input.toolName)) return { kind: "legacy" };
	const resolved = resolveClientToolTarget(input.toolName, input.args);
	if (!resolved.ok) return { kind: "error", error: `Error: ${resolved.error}` };
	if (
		resolved.copy &&
		resolved.copy.source !== BMS_STATION_REF &&
		resolved.copy.target !== BMS_STATION_REF &&
		resolved.copy.source !== resolved.copy.target
	) {
		// Each hop reads or writes the staging file through its satellite's own
		// daemon, and `/api/sandbox/file` serves that daemon's live VFS, which is
		// not replicated. Both satellites must therefore sit on one holding host;
		// a cross-host pair would stage on one VFS and read from another.
		const holders: string[] = [];
		for (const ref of [resolved.copy.source, resolved.copy.target]) {
			const location = resolveSatelliteSessionHost(db, input.threadIds, input.localSiteId, ref);
			if (location.kind === "missing") {
				return { kind: "error", error: `Error: ${input.toolName}: ${location.error}` };
			}
			holders.push(location.kind === "local" ? input.localSiteId : location.host.site_id);
		}
		if (holders[0] !== holders[1]) {
			return {
				kind: "error",
				error: `Error: ${input.toolName}: ${resolved.copy.source} and ${resolved.copy.target} are held by different hosts, so they share no staging area; copy ${resolved.copy.source} → bms and bms → ${resolved.copy.target} in two calls instead`,
			};
		}
		return { kind: "satellite-copy", source: resolved.copy.source, target: resolved.copy.target };
	}
	const location = resolveSatelliteSessionHost(
		db,
		input.threadIds,
		input.localSiteId,
		resolved.ref,
	);
	if (location.kind === "local") {
		return location.connectionId
			? { kind: "local", ref: resolved.ref, connectionId: location.connectionId }
			: { kind: "local", ref: resolved.ref };
	}
	if (location.kind === "remote") return { kind: "remote", ref: resolved.ref, host: location.host };
	return { kind: "error", error: `Error: ${input.toolName}: ${location.error}` };
}

/** The satellite ref a call targets, for the relayed payload; undefined for non-satellite tools. */
export function clientToolTargetRef(
	toolName: string,
	args: Record<string, unknown> | undefined,
): string | undefined {
	if (!isSatelliteToolName(toolName)) return undefined;
	const resolved = resolveClientToolTarget(toolName, args);
	return resolved.ok ? resolved.ref : undefined;
}

/** One leg of a satellite → satellite copy, run like any other client tool call. */
export type SatelliteCopyHop = (
	args: Record<string, unknown>,
) => Promise<{ content: string; isError: boolean } | null>;

/**
 * Copy a file between two satellites without the bytes entering model
 * context (#547): the source satellite copies into a one-off staging file on
 * the Bound Main Station, then the target satellite copies it out and removes
 * the staging file. Each hop is an ordinary `boundless_copy` with one `bms`
 * end, so each satellite applies its own sandbox, database guard, and path
 * policy to its side of the transfer. Both satellites reach the staging file
 * through their own daemon's live VFS, so `routeClientToolCall` only routes
 * here when one host holds both.
 */
export async function runSatelliteToSatelliteCopy(
	args: Record<string, unknown>,
	hop: SatelliteCopyHop,
): Promise<{ content: string; isError: boolean }> {
	const source = String(args.source);
	const target = String(args.target);
	const sourcePath = typeof args.source_path === "string" ? args.source_path : "";
	const targetPath = typeof args.target_path === "string" ? args.target_path : "";
	const staging = `${SATELLITE_TRANSFER_STAGING_DIR}/${randomUUID()}`;

	const first = await hop({
		source,
		source_path: sourcePath,
		target: BMS_STATION_REF,
		target_path: staging,
	});
	if (!first) {
		return {
			content: `Error: boundless_copy: ${source} did not answer while staging ${sourcePath}`,
			isError: true,
		};
	}
	if (first.isError) return first;

	const second = await hop({
		source: BMS_STATION_REF,
		source_path: staging,
		target,
		target_path: targetPath,
		remove_source: true,
	});
	if (!second) {
		return {
			content: `Error: boundless_copy: ${target} did not answer while writing ${targetPath} (staged at bms:${staging})`,
			isError: true,
		};
	}
	if (second.isError) return second;
	return {
		content: `${first.content}\n${second.content}\nCopied ${source}:${sourcePath} to ${target}:${targetPath} via bms staging.`,
		isError: false,
	};
}

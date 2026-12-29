import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	BMS_STATION_REF,
	isSatelliteToolName,
	resolveClientToolTarget,
	SATELLITE_FEATURE_COPY_TRANSFER,
	SATELLITE_TRANSFER_STAGING_DIR,
} from "@bound/shared";
import { listThreadSatellites, resolveSatelliteSessionHost } from "./delegation";
import type { EligibleHost } from "./relay-router";

/**
 * How one client tool call reaches its satellite (#547).
 *
 * - `legacy`: not a satellite tool (an external BoundClient's own tool); it
 *   keeps the pre-#547 thread-session routing.
 * - `local` / `remote`: the named `target` satellite is held by this host's
 *   WS registry, or by `host`. A local route names the satellite's live
 *   `connectionId`, read when the call is dispatched, so a loop with no
 *   connection of its own (#673) or a stale one from before a restart
 *   (#1060) still reaches it.
 * - `satellite-copy`: stage on the holding daemon for a same-daemon pair;
 *   otherwise `transfer` names the owners of the private relay stages.
 * - `error`: no call is made; `error` is the tool result.
 */
export type ClientToolRoute =
	| { kind: "legacy" }
	| { kind: "local"; ref: string; connectionId?: string }
	| { kind: "remote"; ref: string; host: EligibleHost }
	| {
			kind: "satellite-copy";
			source: string;
			target: string;
			transfer?: { sourceSiteId: string; targetSiteId: string };
	  }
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
		const { source, target } = resolved.copy;
		const sourceLocation = resolveSatelliteSessionHost(
			db,
			input.threadIds,
			input.localSiteId,
			source,
		);
		if (sourceLocation.kind === "missing") {
			return { kind: "error", error: `Error: ${input.toolName}: ${sourceLocation.error}` };
		}
		const targetLocation = resolveSatelliteSessionHost(
			db,
			input.threadIds,
			input.localSiteId,
			target,
		);
		if (targetLocation.kind === "missing") {
			return { kind: "error", error: `Error: ${input.toolName}: ${targetLocation.error}` };
		}
		const sourceSiteId =
			sourceLocation.kind === "local" ? input.localSiteId : sourceLocation.host.site_id;
		const targetSiteId =
			targetLocation.kind === "local" ? input.localSiteId : targetLocation.host.site_id;
		if (sourceSiteId !== targetSiteId) {
			// #637: each leg of a cross-daemon copy hands its satellite a
			// `transfer:<id>` stage. A satellite running an older boundless sends
			// that path to its daemon's VFS route, which fails with "Path must be
			// absolute"; refuse up front and name the stale end instead.
			const stale = staleTransferSatellites(db, input, [source, target]);
			if (stale.length > 0) {
				return {
					kind: "error",
					error: `Error: ${input.toolName}: copies between satellites on different hosts need an up-to-date boundless and daemon on both ends; ${stale.join(" and ")} did not advertise relay staging support. Restart ${stale.length === 1 ? "that boundless" : "those boundless sessions"} on the current release, or copy through bms in two calls.`,
				};
			}
		}
		return {
			kind: "satellite-copy",
			source,
			target,
			...(sourceSiteId !== targetSiteId && { transfer: { sourceSiteId, targetSiteId } }),
		};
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

/** Satellites among `refs` that do not advertise relay-staging support (#637). */
function staleTransferSatellites(
	db: Database,
	input: { threadIds: string[]; localSiteId: string },
	refs: string[],
): string[] {
	const roster = listThreadSatellites(db, input.threadIds, input.localSiteId);
	return refs.filter((ref) => {
		const features = roster.find((s) => s.ref === ref)?.meta.features;
		return !features?.includes(SATELLITE_FEATURE_COPY_TRANSFER);
	});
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
 * policy to its side of the transfer. This is the same-daemon fast path.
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

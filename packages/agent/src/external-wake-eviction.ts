import type { Database } from "bun:sqlite";
import { type ExternalWakeProbeOutcome, probeOrVoidExternalWake } from "@bound/core";
import { externalWakeProbeAnswerSchema, injectTraceContext } from "@bound/shared";
import { awaitPlatformRequestResponse } from "./relay-await-helpers";
import { routeRelayRequest, serializeRelayTraceCarrier } from "./relay-router";
import type { TopologyRole } from "./topology";

/** How long a host about to evict a task waits for the route host's answer (R-ET178). */
const EXTERNAL_WAKE_PROBE_TIMEOUT_MS = 15_000;

/** The wake and route host a task record's `external_wake` mark names (R-ET174). */
export interface TaskExternalWakeMark {
	wakeId: string;
	routeSiteId: string;
}

export function parseTaskExternalWakeMark(raw: unknown): TaskExternalWakeMark | null {
	if (typeof raw !== "string" || raw.length === 0) return null;
	try {
		const value = JSON.parse(raw) as { wakeId?: unknown; routeSiteId?: unknown };
		if (typeof value.wakeId !== "string" || value.wakeId.length === 0) return null;
		if (typeof value.routeSiteId !== "string" || value.routeSiteId.length === 0) return null;
		return { wakeId: value.wakeId, routeSiteId: value.routeSiteId };
	} catch {
		return null;
	}
}

/**
 * #1085 R-ET178 to R-ET184: what the evicting host does with a running task whose record
 * carries the mark. `evict`: clear the mark and evict as a task without it (R-ET182).
 * `finish`: the turn ended; finish the occurrence in the write that clears the mark
 * (R-ET197). `hold`: leave the task `running` (R-ET184).
 */
export type ExternalWakeEvictionDecision =
	| { kind: "evict"; reason: "voided" | "refused" }
	| {
			kind: "finish";
			turnId: string | null;
			turnStatus: string | null;
			finalMessageId: string | null;
	  }
	| { kind: "hold"; reason: string };

export type ExternalWakeEvictionProbe = (input: {
	taskId: string;
	mark: TaskExternalWakeMark;
}) => Promise<ExternalWakeEvictionDecision>;

/** An answer the route host sent, or what became of the question. Anything else holds. */
export function decideFromProbeAnswer(answer: unknown): ExternalWakeEvictionDecision {
	const parsed = externalWakeProbeAnswerSchema.safeParse(answer);
	if (!parsed.success) return { kind: "hold", reason: "invalid answer" };
	const value = parsed.data;
	switch (value.status) {
		case "voided":
		case "refused":
			return { kind: "evict", reason: value.status };
		case "ended":
			return {
				kind: "finish",
				turnId: value.turn_id,
				turnStatus: value.turn_status,
				finalMessageId: value.final_message_id,
			};
		case "running":
			return { kind: "hold", reason: "running" };
		case "declined":
			// R-ET200: a declined question is not answered.
			return { kind: "hold", reason: "declined" };
	}
}

/**
 * Asks a peer route host over the relay (`external_wake_probe`), as the thread-cancel
 * forwarder does. Resolves with the parsed answer; rejects on a routing error, an error
 * reply (an older host's `unsupported_relay_kind` included) or the timeout.
 */
export function createPeerExternalWakeProbeAsker(deps: {
	db: Database;
	siteId: string;
	topologyRole: TopologyRole | undefined;
	timeoutMs?: number;
	route?: typeof routeRelayRequest;
	awaitResponse?: typeof awaitPlatformRequestResponse;
}): (input: { taskId: string; wakeId: string; routeSiteId: string }) => Promise<unknown> {
	const timeoutMs = deps.timeoutMs ?? EXTERNAL_WAKE_PROBE_TIMEOUT_MS;
	const route = deps.route ?? routeRelayRequest;
	const awaitResponse = deps.awaitResponse ?? awaitPlatformRequestResponse;
	return async ({ taskId, wakeId, routeSiteId }) => {
		const routed = route(deps.db, {
			targetSiteId: routeSiteId,
			sourceSiteId: deps.siteId,
			kind: "external_wake_probe",
			payload: JSON.stringify({ wake_id: wakeId, task_id: taskId }),
			timeoutMs,
			traceContext: serializeRelayTraceCarrier(injectTraceContext()) ?? undefined,
			topologyRole: deps.topologyRole,
		});
		if (routed.path === "error") throw new Error(routed.reason);
		return await awaitResponse({ db: deps.db, siteId: deps.siteId }, routed.id, {
			deadline: Date.now() + timeoutMs,
			targetSiteId: routeSiteId,
		});
	};
}

/**
 * #1085 R-ET178: the question a host asks before it evicts a running task whose record
 * carries the mark. A route that is this host is answered in process; any other route
 * host is always asked. No answer, an error or a timeout holds the task (R-ET184): a
 * route host that looks gone may still be running the wake, and certainty wins over
 * availability (§7.14).
 */
export function createExternalWakeEvictionProbe(deps: {
	db: Database;
	siteId: string;
	askPeer: (input: { taskId: string; wakeId: string; routeSiteId: string }) => Promise<unknown>;
	probeLocal?: (input: { wakeId: string; taskId: string }) => ExternalWakeProbeOutcome;
	now?: () => number;
}): ExternalWakeEvictionProbe {
	const now = deps.now ?? Date.now;
	const probeLocal =
		deps.probeLocal ??
		((input: { wakeId: string; taskId: string }) =>
			probeOrVoidExternalWake(deps.db, { ...input, now: new Date(now()).toISOString() }));
	return async ({ taskId, mark }) => {
		if (mark.routeSiteId === deps.siteId) {
			try {
				return decideFromProbeAnswer(probeLocal({ wakeId: mark.wakeId, taskId }));
			} catch (error) {
				return { kind: "hold", reason: `local probe failed: ${errorText(error)}` };
			}
		}
		try {
			const answer = await deps.askPeer({
				taskId,
				wakeId: mark.wakeId,
				routeSiteId: mark.routeSiteId,
			});
			return decideFromProbeAnswer(answer);
		} catch (error) {
			return { kind: "hold", reason: `not answered: ${errorText(error)}` };
		}
	};
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

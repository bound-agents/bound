import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	awaitExternalWakeRun,
	type ExternalWakeFinalMessage,
	type ExternalWakeGate,
	ExternalWakeRouteWatch,
	type ExternalWakeRunOptions,
	readExternalWakeSend,
} from "@bound/core";
import { buildAndQueueExternalWake, type ExternalWakeBuildInput } from "./external-wake-builder";

type ExternalWakeAnswerLogger = Parameters<typeof awaitExternalWakeRun>[3];

/** The run kinds that start an external turn (R-ET70). */
export type ExternalTurnKind = "message" | "task" | "aux";
/** Build refusals (step 8): each proves nothing was sent. `not_queued` is not one. */
type ExternalTurnBuildRefusal =
	| "no_parts"
	| "repeated_unknown"
	| "repeated_changed"
	| "history_changed"
	| "invalid"
	| "too_large";

/**
 * Why a route took nothing (R-ET81, R-ET76). `refused`: the route host refused the
 * wake. `dead_lettered`: the wake was withdrawn before it left this host.
 * `version_gate`: the gate (version or fence) refused to queue it. `build_refused`:
 * this host refused to build it (`buildRefusal` says why).
 */
type ExternalTurnNotAcceptedReason = "refused" | "dead_lettered" | "version_gate" | "build_refused";

interface ExternalTurnNotAccepted {
	/** Null when no wake was queued (gate, fence, build refusal). */
	wakeId: string | null;
	/** The route that took nothing: the caller excludes it when it re-resolves. */
	routeId: string;
	reason: ExternalTurnNotAcceptedReason;
	buildRefusal?: ExternalTurnBuildRefusal;
}

export type ExternalTurnRunResult =
	| {
			kind: "result";
			wakeId: string;
			turnId: string | null;
			status: string | null;
			message: ExternalWakeFinalMessage;
	  }
	/** Known not accepted: the caller may re-resolve once without `routeId`. */
	| ({ kind: "redirect" } & ExternalTurnNotAccepted)
	/**
	 * A not-accepted outcome after the one redirect (its reason says which), a
	 * `failed` answer, or `stale` after the one rebuild.
	 */
	| ({ kind: "failed" } & Omit<ExternalTurnNotAccepted, "reason"> & {
				reason: ExternalTurnNotAcceptedReason | "failed" | "stale";
			})
	| { kind: "erased"; wakeId: string }
	| { kind: "interrupted"; wakeId: string }
	/**
	 * `wakeId` is the wake the signal ended, or the last wake sent when the signal
	 * was seen before a rebuild (null when nothing was sent).
	 */
	| { kind: "timed_out" | "stopped"; wakeId: string | null }
	/** `releaseSignal` fired: the turn is still running, the record untouched. */
	| { kind: "released"; wakeId: string | null };

export interface ExternalTurnRunInput {
	db: Database;
	siteId: string;
	logger: ExternalWakeAnswerLogger;
	kind: ExternalTurnKind;
	/** Task id or aux run id that owns the turn; ignored for a message turn. */
	ownerId: string | null;
	/**
	 * Assemble the turn and return the builder input. Called once, and at most once
	 * more after a `stale` answer or a `history_changed` / `repeated_changed` build
	 * refusal (one shared rebuild), so the same content is never sent again.
	 */
	assemble: () => ExternalWakeBuildInput;
	gate: ExternalWakeGate;
	maxPayloadBytes?: number;
	/** True when this run was already redirected once: a second not-accepted fails. */
	redirected?: boolean;
	deadline?: ExternalWakeRunOptions["deadline"];
	stopSignal?: AbortSignal;
	releaseSignal?: AbortSignal;
	requestStop: ExternalWakeRunOptions["requestStop"];
	stopWaitMs?: number;
	pollMs?: number;
	messageWaitMs?: number;
	/** Defaults to the message sweep's rule at its shipped threshold. */
	routeWatch?: ExternalWakeRouteWatch;
}
/**
 * Piece 13 step 9 (S2), starting host: build and queue one external wake, wait for
 * its outcome and return it typed (D9-2). A `stale` answer, or a build refused
 * because a source changed after assembly, assembles and builds once more on the
 * same route (one rebuild in all); every other outcome ends here: nothing is sent
 * a second time and nothing is rerun. Before each assembly and again before each
 * queue the release, the run's limit and the caller's stop are checked (the last
 * two not for a message turn, which has neither), so no wake is queued after one
 * fired. The wait judges the route host by the message sweep's staleness rule
 * (R-ET72), so a task or aux run whose route host is gone ends `interrupted`
 * instead of waiting forever. No production caller (step 9 S5).
 *
 * Nothing here catches a throw. One from `assemble` or from building and queueing
 * means nothing was sent for that attempt; one from the wait leaves the record
 * unsettled, for a resume to wait on (S3).
 */
export async function runExternalTurn(input: ExternalTurnRunInput): Promise<ExternalTurnRunResult> {
	const { db, siteId, logger } = input;
	const watch = input.routeWatch ?? new ExternalWakeRouteWatch(db, siteId);
	const ownerId = input.kind === "message" ? null : input.ownerId;
	// Checked before each assembly and each queue, in this order: release, deadline,
	// stop. Inside the wait (awaitExternalWakeRun) a release wins and otherwise
	// whichever signal fired first.
	const signalled = (): "released" | "timed_out" | "stopped" | null => {
		if (input.releaseSignal?.aborted) return "released";
		if (input.kind === "message") return null;
		if (input.deadline !== undefined && Date.now() >= input.deadline) return "timed_out";
		if (input.stopSignal?.aborted) return "stopped";
		return null;
	};
	const notAccepted = (
		wakeId: string | null,
		routeId: string,
		reason: ExternalTurnNotAcceptedReason,
		buildRefusal?: ExternalTurnBuildRefusal,
	): ExternalTurnRunResult => {
		const body = { wakeId, routeId, reason, ...(buildRefusal ? { buildRefusal } : {}) };
		return input.redirected ? { kind: "failed", ...body } : { kind: "redirect", ...body };
	};
	let rebuilt = false;
	let lastSent: string | null = null;
	for (;;) {
		const before = signalled();
		if (before) return { kind: before, wakeId: lastSent };
		const build = input.assemble();
		// Assembly takes time: the limit may have passed, or a signal fired, meanwhile.
		const after = signalled();
		if (after) return { kind: after, wakeId: lastSent };
		const wakeId = randomUUID();
		const queued = buildAndQueueExternalWake(
			db,
			build,
			{ id: wakeId, kind: "notify_wakeup", idempotency_key: `notify:${wakeId}` },
			{ thread_id: build.threadId, turn_kind: input.kind, owner_id: ownerId },
			input.gate,
			{ maxPayloadBytes: input.maxPayloadBytes },
		);
		if (!queued.ok) {
			if (queued.reason === "not_queued") return notAccepted(null, build.routeId, "version_gate");
			// Some of these are defects on this host: IDs only, never the wake's text.
			logger.warn("external turn build refused; nothing sent", {
				reason: queued.reason,
				threadId: build.threadId,
				routeId: build.routeId,
				turnKind: input.kind,
				rebuilt,
			});
			const changed = queued.reason === "history_changed" || queued.reason === "repeated_changed";
			if (changed && !rebuilt) {
				rebuilt = true;
				continue;
			}
			return notAccepted(null, build.routeId, "build_refused", queued.reason);
		}
		// The record's route host never changes: read it once per wake.
		const routeSiteId = readExternalWakeSend(db, wakeId)?.route_site_id ?? null;
		const outcome = await awaitExternalWakeRun(db, wakeId, siteId, logger, {
			leaderLive: () => watch.leaderLive(routeSiteId),
			deadline: input.deadline,
			stopSignal: input.stopSignal,
			releaseSignal: input.releaseSignal,
			requestStop: input.requestStop,
			stopWaitMs: input.stopWaitMs,
			pollMs: input.pollMs,
			messageWaitMs: input.messageWaitMs,
		});
		switch (outcome.outcome) {
			case "result":
				return {
					kind: "result",
					wakeId,
					turnId: outcome.turnId,
					status: outcome.status,
					message: outcome.message,
				};
			case "refused":
				return notAccepted(wakeId, build.routeId, "refused");
			case "not_accepted":
				return notAccepted(wakeId, build.routeId, "dead_lettered");
			case "stale":
				if (rebuilt) return { kind: "failed", wakeId, routeId: build.routeId, reason: "stale" };
				rebuilt = true;
				lastSent = wakeId;
				continue;
			case "failed":
				return { kind: "failed", wakeId, routeId: build.routeId, reason: "failed" };
			case "erased":
				return { kind: "erased", wakeId };
			case "interrupted":
				return { kind: "interrupted", wakeId };
			case "stopped":
			case "timed_out":
				return { kind: outcome.outcome, wakeId };
			case "aborted":
				return { kind: "released", wakeId };
		}
	}
}

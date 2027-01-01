import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	awaitExternalWakeRun,
	awaitRunExternalWake,
	type ExternalWakeFinalMessage,
	type ExternalWakeGate,
	ExternalWakeRouteWatch,
	type ExternalWakeRunOptions,
	type ExternalWakeUnstartedProbe,
	findRunExternalWake,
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
	/**
	 * The route that took nothing: the caller excludes it when it re-resolves. From the
	 * send record for a resumed wake; null for a record from before `route_id`.
	 */
	routeId: string | null;
	reason: ExternalTurnNotAcceptedReason;
	buildRefusal?: ExternalTurnBuildRefusal;
}

/**
 * Every result carries `take` (step 9 S5a): the settled wake whose outcome the caller
 * marks taken with `markExternalWakeOutcomeTaken` inside the transaction that ends (or
 * reschedules) the run, never before. Null when nothing is left to mark: no wake was
 * queued, or the run was `released`, when nothing may be marked or retired at all.
 */
export type ExternalTurnRunResult = (
	| {
			kind: "result";
			wakeId: string;
			turnId: string | null;
			status: string | null;
			message: ExternalWakeFinalMessage;
	  }
	/**
	 * Known not accepted: the caller may re-resolve once without `routeId`. If that
	 * attempt is external too, the caller passes `redirectedFrom: take` so it does not
	 * resume this record; either way `take` is marked when the run ends.
	 */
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
	| { kind: "released"; wakeId: string | null }
) & { take: string | null };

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
	 * refusal (one shared rebuild), so the same content is never sent again. Not
	 * called when a task or aux run resumes a wake that ends the run.
	 */
	assemble: () => ExternalWakeBuildInput;
	gate: ExternalWakeGate;
	maxPayloadBytes?: number;
	/** True when this run was already redirected once: a second not-accepted fails. */
	redirected?: boolean;
	/**
	 * The `take` of the redirect this attempt follows: never resumed by this attempt.
	 * Required (null allowed) on a task or aux attempt with `redirected`: without it the
	 * attempt would resume the refused record and fail silently, so the runner throws
	 * before anything is queued.
	 */
	redirectedFrom?: string | null;
	/**
	 * The run's limit. Stored on each task or aux wake (`run_deadline_at`); a resumed
	 * wake keeps its stored limit, which wins over this one.
	 */
	deadline?: ExternalWakeRunOptions["deadline"];
	stopSignal?: AbortSignal;
	releaseSignal?: AbortSignal;
	requestStop: ExternalWakeRunOptions["requestStop"];
	/** Task and aux runs: the route host's `only_if_unstarted` answer (R-ET82). */
	probe?: ExternalWakeUnstartedProbe | null;
	probeCheckMs?: number;
	probeEveryMs?: number;
	stopWaitMs?: number;
	pollMs?: number;
	messageWaitMs?: number;
	/** Defaults to the message sweep's rule at its shipped threshold. */
	routeWatch?: ExternalWakeRouteWatch;
}
/**
 * Piece 13 step 9 (S2, S5a), starting host: build and queue one external wake, wait
 * for its outcome and return it typed (D9-2). A `stale` answer, or a build refused
 * because a source changed after assembly, assembles and builds once more on the
 * same route (one rebuild in all); every other outcome ends here: nothing is sent
 * a second time and nothing is rerun. Before each assembly and again before each
 * queue the release, the run's limit and the caller's stop are checked (the last
 * two not for a message turn, which has neither), so no wake is queued after one
 * fired. The wait judges the route host by the message sweep's staleness rule
 * (R-ET72), so a task or aux run whose route host is gone ends `interrupted`
 * instead of waiting forever. No production caller (step 9 S5).
 *
 * S5a: a task or aux run first looks for a wake it already queued whose outcome no
 * run took (a restart, or an evicted `running` task run again). It waits on that wake
 * instead of building, under the wake's stored limit, and its outcome follows the
 * same rules as a fresh one: a resumed `stale` rebuilds once, a resumed refusal
 * redirects. A signal that fired before the resume goes to the wait, exactly as for
 * a fresh wake (a settled answer wins, a release leaves the record alone). Task and
 * aux waits go through `awaitRunExternalWake` (stored limit, `only_if_unstarted`
 * probe); a message turn keeps `awaitExternalWakeRun`. The runner never marks an
 * outcome taken: see `take`.
 *
 * Caller contract (task and aux runs): look up the owner's untaken record
 * (`findRunExternalWake`) before choosing a route, so a run with a record left over is
 * never routed natively and never sent twice; and on every finish, native or external,
 * mark `take` with `markExternalWakeOutcomeTaken` or retire the owner's records with
 * `retireRunExternalWakes` inside the transaction that ends the run.
 *
 * Nothing here catches a throw. One from `assemble` or from building and queueing
 * means nothing was sent for that attempt; one from the wait leaves the record
 * unsettled, for a resume to wait on (S3).
 */
export async function runExternalTurn(input: ExternalTurnRunInput): Promise<ExternalTurnRunResult> {
	const { db, siteId, logger } = input;
	const watch = input.routeWatch ?? new ExternalWakeRouteWatch(db, siteId);
	const runKind = input.kind === "message" ? null : input.kind;
	const ownerId = runKind ? input.ownerId : null;
	if (runKind && input.redirected && input.redirectedFrom === undefined)
		throw new Error("runExternalTurn: a redirected task or aux attempt needs redirectedFrom");
	let resumed = runKind && ownerId ? findRunExternalWake(db, runKind, ownerId) : null;
	if (resumed && resumed.wake_id === input.redirectedFrom) resumed = null;
	// A rebuild after a resumed wake keeps that wake's limit, not a new one.
	const storedDeadline = resumed?.run_deadline_at
		? Date.parse(resumed.run_deadline_at)
		: Number.NaN;
	const deadline = Number.isFinite(storedDeadline) ? storedDeadline : input.deadline;
	// Checked before each assembly and each queue, in this order: release, deadline,
	// stop. Inside the wait (awaitExternalWakeRun) a release wins and otherwise
	// whichever signal fired first.
	const signalled = (): "released" | "timed_out" | "stopped" | null => {
		if (input.releaseSignal?.aborted) return "released";
		if (input.kind === "message") return null;
		if (deadline !== undefined && Date.now() >= deadline) return "timed_out";
		if (input.stopSignal?.aborted) return "stopped";
		return null;
	};
	const notAccepted = (
		wakeId: string | null,
		routeId: string | null,
		reason: ExternalTurnNotAcceptedReason,
		take: string | null,
		buildRefusal?: ExternalTurnBuildRefusal,
	): ExternalTurnRunResult => {
		const body = { wakeId, routeId, reason, take, ...(buildRefusal ? { buildRefusal } : {}) };
		return input.redirected ? { kind: "failed", ...body } : { kind: "redirect", ...body };
	};
	const waitOn = (wakeId: string) => {
		// The record's route host never changes: read it once per wake.
		const routeSiteId = readExternalWakeSend(db, wakeId)?.route_site_id ?? null;
		const common = {
			leaderLive: () => watch.leaderLive(routeSiteId),
			stopSignal: input.stopSignal,
			releaseSignal: input.releaseSignal,
			requestStop: input.requestStop,
			stopWaitMs: input.stopWaitMs,
			pollMs: input.pollMs,
			messageWaitMs: input.messageWaitMs,
		};
		if (input.kind === "message") return awaitExternalWakeRun(db, wakeId, siteId, logger, common);
		return awaitRunExternalWake(db, wakeId, siteId, logger, {
			...common,
			probe: input.probe,
			probeCheckMs: input.probeCheckMs,
			probeEveryMs: input.probeEveryMs,
		});
	};
	let rebuilt = false;
	let lastSent: string | null = null;
	let pending: { wakeId: string; routeId: string | null } | null = resumed
		? { wakeId: resumed.wake_id, routeId: resumed.route_id }
		: null;
	for (;;) {
		if (!pending) {
			const before = signalled();
			if (before)
				return { kind: before, wakeId: lastSent, take: before === "released" ? null : lastSent };
			const build = input.assemble();
			// Assembly takes time: the limit may have passed, or a signal fired, meanwhile.
			const after = signalled();
			if (after)
				return { kind: after, wakeId: lastSent, take: after === "released" ? null : lastSent };
			const wakeId = randomUUID();
			const queued = buildAndQueueExternalWake(
				db,
				build,
				{ id: wakeId, kind: "notify_wakeup", idempotency_key: `notify:${wakeId}` },
				{
					thread_id: build.threadId,
					turn_kind: input.kind,
					owner_id: ownerId,
					route_id: build.routeId,
					run_deadline_at:
						runKind && deadline !== undefined ? new Date(deadline).toISOString() : null,
				},
				input.gate,
				{ maxPayloadBytes: input.maxPayloadBytes },
			);
			if (!queued.ok) {
				if (queued.reason === "not_queued")
					return notAccepted(null, build.routeId, "version_gate", lastSent);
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
				return notAccepted(null, build.routeId, "build_refused", lastSent, queued.reason);
			}
			pending = { wakeId, routeId: build.routeId };
		}
		const { wakeId, routeId } = pending;
		pending = null;
		const outcome = await waitOn(wakeId);
		switch (outcome.outcome) {
			case "result":
				return {
					kind: "result",
					wakeId,
					turnId: outcome.turnId,
					status: outcome.status,
					message: outcome.message,
					take: wakeId,
				};
			case "refused":
				return notAccepted(wakeId, routeId, "refused", wakeId);
			case "not_accepted":
				return notAccepted(wakeId, routeId, "dead_lettered", wakeId);
			case "stale":
				if (rebuilt) return { kind: "failed", wakeId, routeId, reason: "stale", take: wakeId };
				rebuilt = true;
				lastSent = wakeId;
				continue;
			case "failed":
				return { kind: "failed", wakeId, routeId, reason: "failed", take: wakeId };
			case "erased":
				return { kind: "erased", wakeId, take: wakeId };
			case "interrupted":
				return { kind: "interrupted", wakeId, take: wakeId };
			case "stopped":
			case "timed_out":
				return { kind: outcome.outcome, wakeId, take: wakeId };
			case "aborted":
				return { kind: "released", wakeId, take: null };
		}
	}
}

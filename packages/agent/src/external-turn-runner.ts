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
	markExternalWakeOutcomeTaken,
	readExternalWakeSend,
	updateRowIf,
} from "@bound/core";
import { BUILTIN_OUTCOME_UNKNOWN } from "./agy-turn/builtin-calls";
import { buildAndQueueExternalWake, type ExternalWakeBuildInput } from "./external-wake-builder";
import type { ModelResolution } from "./model-resolution";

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
	/**
	 * #1085 R-ET36: the route host returned the work as a continuation. A live waiting run
	 * within its mode-switch budget takes it over (consuming `continuation:<wakeId>`) and
	 * continues natively in the same run; otherwise the run ends quietly and the queued
	 * `external_turn_continuation` notification drives the one continuing turn.
	 */
	| { kind: "continued"; wakeId: string }
	| { kind: "interrupted"; wakeId: string }
	/**
	 * `wakeId` is the wake the signal ended, or the last wake sent when the signal
	 * was seen before a rebuild (null when nothing was sent).
	 */
	| { kind: "timed_out" | "stopped"; wakeId: string | null }
	/** `releaseSignal` fired: the turn is still running, the record untouched. */
	/**
	 * `releaseSignal` fired: the turn is still running, the record untouched. Also a task
	 * run that gave up before a send because its mark was not confirmed (R-ET207,
	 * `markUnconfirmed`), or whose wake the route host refused because another wake of the
	 * task is live there (R-ET177, R-ET193; that wake's outcome is taken here, so no resume
	 * waits on it): another host holds the run, so this one writes nothing.
	 */
	| { kind: "released"; wakeId: string | null; markUnconfirmed?: true }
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
	/**
	 * #1085 R-ET174, R-ET175, R-ET207: a task run's mark. Before each send the runner writes
	 * `external_wake` onto the task row under `leaseId`, then waits on `confirm` (the hub's
	 * stored copy names the wake and the lease). A lost lease or an unconfirmed mark sends
	 * nothing and gives the run up.
	 */
	taskMark?: TaskMarkInput;
}

export interface TaskMarkInput {
	taskId: string;
	leaseId: string;
	/** `signal` is the run's release: a wait for the hub ends as soon as it fires. */
	confirm: (
		mark: { taskId: string; wakeId: string; leaseId: string },
		signal?: AbortSignal,
	) => Promise<boolean>;
}

/** The JSON a task's `external_wake` holds (R-ET174, §4.2). */
function taskMarkValue(wakeId: string, routeSiteId: string): string {
	return JSON.stringify({ wakeId, routeSiteId });
}

/**
 * Writes the mark under the run's lease (R-ET174) and waits for its confirmation
 * (R-ET175). False: no send may follow (R-ET207).
 */
async function markTaskSend(
	db: Database,
	siteId: string,
	mark: TaskMarkInput,
	wakeId: string,
	routeSiteId: string,
	releaseSignal: AbortSignal | undefined,
): Promise<boolean> {
	const written = updateRowIf(
		db,
		"tasks",
		mark.taskId,
		{ status: "running", lease_id: mark.leaseId, deleted: 0 },
		{ external_wake: taskMarkValue(wakeId, routeSiteId) },
		siteId,
	);
	if (!written) return false;
	return mark.confirm({ taskId: mark.taskId, wakeId, leaseId: mark.leaseId }, releaseSignal);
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
			if (runKind === "task" && input.taskMark) {
				const held = await markTaskSend(
					db,
					siteId,
					input.taskMark,
					wakeId,
					build.routeHostSiteId,
					input.releaseSignal,
				);
				if (!held) {
					logger.warn("external task wake not sent: mark not confirmed (R-ET207)", {
						taskId: input.taskMark.taskId,
						wakeId,
					});
					return { kind: "released", wakeId: lastSent, take: null, markUnconfirmed: true };
				}
				// The confirmation takes time: a signal may have fired meanwhile.
				const confirmed = signalled();
				if (confirmed)
					return {
						kind: confirmed,
						wakeId: lastSent,
						take: confirmed === "released" ? null : lastSent,
					};
			}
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
			case "task_wake_live":
				// R-ET177, R-ET193: another wake of this task is live on the route host, so
				// another run holds the task. Never redirected (a native route would run it a
				// second time); the run is given up, and this wake's outcome is taken so no
				// resume of the occurrence waits on it again.
				markExternalWakeOutcomeTaken(db, wakeId);
				logger.warn("external task wake refused: another wake of the task is live (R-ET177)", {
					wakeId,
				});
				return { kind: "released", wakeId, take: null, markUnconfirmed: true };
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
			case "continued":
				return { kind: "continued", wakeId, take: wakeId };
			case "stopped":
			case "timed_out":
				return { kind: outcome.outcome, wakeId, take: wakeId };
			case "aborted":
				return { kind: "released", wakeId, take: null };
		}
	}
}

/**
 * #1085 piece 14d (R-ET33 to R-ET35, R-ET18, R-ET19): what follows an external turn whose
 * route failed. `continue_native`: every tool call it started has a known outcome, so the
 * turn ends and the work continues in a new turn on the next eligible route (excluding
 * the failed ones), within the run's mode-switch budget. `interrupted`: a tool call's
 * outcome is unknown, so the turn is marked interrupted and does not continue. `end`:
 * the budget is spent. The failed prompt is never sent again either way; the partial
 * text and records the turn wrote are kept where they are.
 */
export function externalFailureNext(input: {
	toolOutcomesKnown: boolean;
	switchesUsed: number;
	maxSwitches: number;
}): "continue_native" | "interrupted" | "end" {
	if (!input.toolOutcomesKnown) return "interrupted";
	if (input.switchesUsed >= input.maxSwitches) return "end";
	return "continue_native";
}

/**
 * S3: the exact result `HarnessToolRecorder` (agy-turn/builtin-calls) and
 * `ToolCallDispatcher` write for a call whose outcome is unknown, anchored at the start so
 * ordinary tool output that mentions the phrase is not read as one.
 */
const UNKNOWN_OUTCOME_RESULT = new RegExp(`^Error: tool "[^"\\n]*" ${BUILTIN_OUTCOME_UNKNOWN}: `);

function isUnknownOutcomeResult(content: string): boolean {
	return UNKNOWN_OUTCOME_RESULT.test(content);
}

/**
 * #1085 piece 14d (R-ET35): whether any tool result recorded in the thread since `since`
 * is an unknown outcome. A native run checks its own rows before handing its work to an
 * external route.
 */
export function hasUnknownToolOutcomeSince(db: Database, threadId: string, since: string): boolean {
	const rows = db
		.query(
			`SELECT content FROM messages
			 WHERE thread_id = ? AND deleted = 0 AND created_at >= ? AND role = 'tool_result'`,
		)
		.all(threadId, since) as Array<{ content: string }>;
	return rows.some((row) => isUnknownOutcomeResult(row.content));
}

/**
 * #1085 piece 14d (R-ET33, R-ET35): whether every tool call the external turn of `wakeId`
 * recorded in the thread has a known outcome. The turn's rows are those written since its
 * wake was queued; a call with no result, or whose result is `outcome unknown`, is unknown.
 * No wake sent: nothing ran, so known. A wake with no send record: unknown. The rows are
 * read here, so they are complete only when the route ran on this host (`siteId`); a
 * remote route's outcomes are unknown here and come back in its continuation (R-ET36).
 */
export function areTurnToolOutcomesKnown(
	db: Database,
	siteId: string,
	threadId: string,
	wakeId: string | null,
): boolean {
	if (wakeId === null) return true;
	const send = readExternalWakeSend(db, wakeId);
	if (!send) return false;
	if (send.route_site_id !== siteId) return false;
	const rows = db
		.query(
			`SELECT role, content, tool_name FROM messages
			 WHERE thread_id = ? AND deleted = 0 AND created_at >= ? AND role IN ('tool_call', 'tool_result')`,
		)
		.all(threadId, send.created_at) as Array<{
		role: string;
		content: string;
		tool_name: string | null;
	}>;
	const started = new Set<string>();
	const known = new Set<string>();
	for (const row of rows) {
		if (row.role === "tool_result") {
			if (row.tool_name && !isUnknownOutcomeResult(row.content)) known.add(row.tool_name);
			continue;
		}
		let blocks: unknown;
		try {
			blocks = JSON.parse(row.content);
		} catch {
			return false;
		}
		if (!Array.isArray(blocks)) return false;
		for (const block of blocks) {
			const id = (block as { id?: unknown } | null)?.id;
			if (typeof id === "string") started.add(id);
		}
	}
	for (const id of started) if (!known.has(id)) return false;
	return true;
}

/** What the loop hands the hook for one external attempt (step 9 S5d). */
export interface ExternalTurnHookInput {
	/** The run's resolution of the external route. */
	resolution: Exclude<ModelResolution, { kind: "error" }>;
	/** The route's RouteId; null when the resolution names none. */
	routeId: string | null;
	/** The route host (this host for a local route). */
	routeSiteId: string;
	/** True on the one attempt after a redirect: pass it as `redirected`. */
	redirected: boolean;
	/** The redirect's `take`: pass it as `redirectedFrom` (undefined before a redirect). */
	redirectedFrom: string | null | undefined;
	/**
	 * #1085 piece 14d (R-ET38): set when this external turn continues a native turn whose
	 * route failed at a step boundary. The prompt must say the work stopped partway and is
	 * to be continued from the completed steps the rendered session holds.
	 */
	continuationCue?: string;
	/**
	 * Assembles the thread cold, with parts, from the same inputs a native cold assembly
	 * of this run would use, and returns the builder input: pass it as
	 * `runExternalTurn`'s `assemble`. Synchronous; writes no loop, cache or database
	 * state. Each call reads the rows afresh, so a rebuild sees what changed. The loop
	 * fills the context, thread, model, route, route host, agent, tools and clock; the
	 * wake's thinking level is the resolution's effort when it names a native level,
	 * else `caller.thinkingLevel`. Throws when the route has no RouteId. An event
	 * task's intake is not folded here (S5e).
	 */
	assemble: (caller: ExternalTurnAssembleCaller) => ExternalWakeBuildInput;
}

/** The builder inputs only the caller of a run knows (R-ET75, R-ET76). */
export type ExternalTurnAssembleCaller = Pick<
	ExternalWakeBuildInput,
	| "triggers"
	| "triggerCount"
	| "ownerUserId"
	| "fileReadScope"
	| "thinkingLevel"
	| "confirmedWatermark"
>;

/**
 * Injected into a loop (`AgentLoopConfig.externalTurn`) by the caller that owns a run
 * (S5e tasks, S5f aux runs, S5g message turns). Absent, a run never asks for a whole
 * turn and resolves exactly as before.
 *
 * - `admits`: checked once, before the run's first resolution. False keeps the
 *   `whole_turn` flag off that resolution. Callers return false while
 *   `EXTERNAL_WAKE_MIN_VERSION` is null (no path can pass).
 * - `pathSupported`: `externalWakePathSupported` for the resolved route host (with the
 *   caller's hub). False resolves again without the flag, as today.
 * - `run`: `runExternalTurn` with the caller's kind, owner, deadline, signals,
 *   `requestStop`, probe and gate, plus `redirected` / `redirectedFrom` from the input.
 *
 * The loop never marks or retires a wake: after `run()` the caller reads
 * `AgentLoopResult.externalTurn` (kind and `take`) and marks `take` (or retires the
 * owner's records) in the transaction that ends the run; on `released` it touches nothing.
 *
 * Caller contract (S5e tasks, S5f aux runs, S5g message turns):
 * - `mayHaveRun` with no `externalTurn`, or with `externalTurn.kind === "redirect"`:
 *   the hook threw (a redirect then a throw on the one attempt after it carries the
 *   redirect's `take`). Mark only that redirect's `take`; never retire the owner's
 *   records; leave every other record as it is. The caller must not let a later
 *   occurrence of the same owner (the next cron or heartbeat firing, the next event
 *   intake) resume that record and report its answer as its own: a resume is for the
 *   same occurrence only.
 * - `externalTurn.kind === "released"`: the turn is still running on the route host.
 *   Never record the run as completed (no status, result, run_count or failure
 *   counter write); leave the row for the occurrence that resumes it. The scheduler
 *   records an `aborted` run as completed today: the task slice (S5e) must change that.
 * - `mayHaveRun`: no automatic rerun of this occurrence (no deferred retry, no aux
 *   recovery rerun, no event re-arm on the intake this run held). Today an event
 *   task's intake is claimed again within 60 s after such an end: S5e must settle it.
 * - `externalTurn.kind === "stopped"` (aux runs): fatal to an enclosing Yard run as a
 *   native parent cancel is (`aborted` plus `mayHaveRun`), with the report stored so
 *   recovery delivers it and never reruns the errand. `interrupted`, `timed_out` and
 *   `erased` are finished errands with an error.
 * - Message turns (S5g): a `mayHaveRun` end is reported on the thread as the turn's
 *   outcome; the thread executor never re-drives that turn, and a user's next message
 *   starts a new turn.
 */
export interface ExternalTurnHook {
	admits(): boolean;
	pathSupported(routeSiteId: string): boolean;
	run(input: ExternalTurnHookInput): Promise<ExternalTurnRunResult>;
	/**
	 * S5f: consulted once, before the run's first resolution, when the run may ask for a
	 * whole turn (tools on). Null: the owner has no untaken record, and the run resolves
	 * exactly as without this seam. A settled or awaited record's outcome ends the run as
	 * a fresh one would, whatever the first resolution would have picked. `stale` and
	 * `redirect` continue to an ordinary resolution: stale as a fresh run (the next
	 * external attempt rebuilds it once), redirect as the one redirect, with the refused
	 * route (or, when the record names none, its route host) excluded.
	 */
	resume?(): Promise<ExternalTurnResumed | null>;
}

/** A resumed record's outcome (S5f): a run result, or `stale` when a rebuild is needed. */
export type ExternalTurnResumed = (
	ExternalTurnRunResult | { kind: "stale"; wakeId: string; take: string }
) & {
	/** The record's route host: excluded after a redirect whose record names no route. */
	routeSiteId?: string | null;
};

const STALE_RESUME = new Error("external turn resume: stale, needs a resolution");

/**
 * S5f: a task or aux run's resume before its first resolution. One indexed read when the
 * owner has no untaken record (null). Otherwise waits on that record as
 * `runExternalTurn` would; a `stale` answer returns `stale` instead of assembling, since
 * assembly needs the resolution the loop has not made yet.
 */
export async function resumeRunExternalTurn(
	input: Omit<ExternalTurnRunInput, "assemble" | "redirected" | "redirectedFrom">,
): Promise<ExternalTurnResumed | null> {
	if (input.kind === "message" || !input.ownerId) return null;
	const record = findRunExternalWake(input.db, input.kind, input.ownerId);
	if (!record) return null;
	const routeSiteId = record.route_site_id ?? null;
	try {
		const outcome = await runExternalTurn({
			...input,
			assemble: () => {
				throw STALE_RESUME;
			},
		});
		return { ...outcome, routeSiteId };
	} catch (error) {
		if (error !== STALE_RESUME) throw error;
		return { kind: "stale", wakeId: record.wake_id, take: record.wake_id, routeSiteId };
	}
}

/** Reasons that prove the route host never ran the turn (R-ET81, R-ET76). */
const NOT_RUN_REASONS: ReadonlySet<string> = new Set<ExternalTurnNotAcceptedReason>([
	"refused",
	"dead_lettered",
	"version_gate",
	"build_refused",
]);

/**
 * How an external outcome ends the loop run. `result`: completed (the route host wrote
 * the turn). A failure known not to have run (refused, dead-lettered, version gate,
 * build refusal, or a redirect the loop may not follow) is model-failed and handled as
 * a model failure is today. A turn that may have run on the route host (a `failed` or
 * `stale` answer, `interrupted`, `timed_out`, `stopped`, `erased`) carries
 * `mayHaveRun`, so no scheduler, aux or loop path runs it again automatically.
 * `released` ends the run aborted with nothing marked: the record is left for a resume.
 */
export function externalTurnLoopEnd(outcome: ExternalTurnRunResult): {
	outcome: "completed" | "model-failed" | "aborted";
	error?: string;
	abortReason?: string;
	mayHaveRun?: true;
} {
	switch (outcome.kind) {
		case "result":
			return { outcome: "completed" };
		case "continued":
			// Quiet: the continuation's own turn reports the work.
			return { outcome: "completed" };
		case "failed":
		case "redirect": {
			const error = `External turn failed (${outcome.reason})`;
			return NOT_RUN_REASONS.has(outcome.reason)
				? { outcome: "model-failed", error }
				: { outcome: "model-failed", error, mayHaveRun: true };
		}
		case "released":
			return { outcome: "aborted", abortReason: "external turn released" };
		case "stopped":
			// A user's stop or a cancel ends as a native cancel does: no error, so no
			// failure is counted; mayHaveRun, so nothing reruns it.
			return { outcome: "aborted", abortReason: "external turn stopped", mayHaveRun: true };
		default: {
			const what = outcome.kind === "timed_out" ? "timed out" : outcome.kind;
			return {
				outcome: "aborted",
				error: `External turn ${what}; it may have run on the route host`,
				abortReason: `external turn ${what}`,
				mayHaveRun: true,
			};
		}
	}
}

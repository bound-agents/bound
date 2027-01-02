import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import {
	acknowledgeDurableWork,
	awaitSyncedFinalMessage,
	claimLocalDurableWork,
	countPendingIntakeDurableWork,
	DEFAULT_MODEL_HINT,
	deadLetterClaimedDurableWork,
	deleteResumeWait,
	EXTERNAL_WAKE_FINAL_MESSAGE_WAIT_MS,
	type ExternalWakeFinalMessage,
	failureText,
	findClusterConfigValueByKey,
	findMessageById,
	findRunExternalWake,
	findTaskById,
	findTaskIdAndStatusById,
	findTaskWorkspaceBinding,
	findThreadById,
	findThreadIdById,
	findThreadWorkspaceBinding,
	HOST_HEARTBEAT_INTERVAL,
	hasPending,
	holdBackgroundWakes,
	insertDurableWork,
	insertMessageRow,
	insertRow,
	listEventTaskIdsWithPendingIntake,
	listEventTasksByTrigger,
	listHostsWithLiveness,
	listRateLimitParkTasksWithoutThread,
	listResumeWaits,
	logTaskCasWrite,
	readTaskRowForWrite,
	releaseDurableWorkClaim,
	reopenExpiredDurableWork,
	resolveEffectiveModelHint,
	setResumeWait,
	setThreadWorkspaceBinding,
	startThreadRun,
	type ThreadRun,
	updateRow,
	updateRowIf,
	withTx,
} from "@bound/core";
import type { PlatformRegisteredTool } from "@bound/platforms";
import type { Task } from "@bound/shared";
import {
	BOUND_NAMESPACE,
	deterministicUUID,
	formatError,
	isUncancellableTaskType,
	MODEL_UNRESOLVABLE_PARK_REASON,
	parseJsonUntyped,
	RESERVED_MODEL_ROLES,
	ROUTING_MODEL_ROLES_KEY,
	RPC_REQUEST_TTL_MS,
} from "@bound/shared";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { createAdvisory, hasAdvisoryWithTitle } from "./advisories";
import type { MainAgentLoop } from "./agent-loop";
import { buildConsolidationContext } from "./consolidation-context";
import { foldEventWakeup } from "./event-payload";
import {
	type ExternalWakeEvictionDecision,
	type ExternalWakeEvictionProbe,
	parseTaskExternalWakeMark,
	type TaskExternalWakeMark,
} from "./external-wake-eviction";
import { reportFriction } from "./friction";
import { buildHeartbeatContext, runHeartbeatValidations } from "./heartbeat-context";
import {
	recordAgentOperationalMetric,
	recordSchedulerClaimDelay,
	recordSchedulerExecutionDuration,
} from "./operational-metrics";
import { findResumeEnding, parseRateLimitParkSpec } from "./rate-limit-park";
import { resolveRequestFallback } from "./resolve-request-fallback";
import { logSlowStep } from "./slow-step";
import {
	applyDeferredCancel,
	deferredCancelUpdates,
	HEARTBEAT_REFRESH_MAX_LAG_MS,
	hasDeferredCancel,
	reassertCancels,
	registerTaskRunAborter,
	settleDeferredCancel,
} from "./task-cancel";
import {
	createTaskExternalTurn,
	type TaskExternalTurn,
	type TaskExternalTurnDeps,
} from "./task-external-turn";
import { closeTaskFailureAdvisory, raiseTaskFailureAdvisory } from "./task-failure-advisory";
import {
	resolveReadScope,
	resolveTaskExecutionOwnership,
	TASK_OWNERSHIP_PARK_REASON,
} from "./task-ownership";
import {
	cancelExtraSystemTasks,
	computeFiringKey,
	computeNextRunAt,
	deriveFiringArtifactId,
	deriveFiringWakeupIds,
	ensureLiveSystemTask,
	findLiveSystemTaskId,
	shouldDispatchHere,
	verifyLeaseStillHeld,
} from "./task-resolution";
import {
	buildTaskWakeupContent,
	buildTaskWakeupMetadata,
	carryInterruption,
	EVICTION_ERROR,
	findInterruption,
	LEASE_LOST_ERROR,
	taskWakeupAttributes,
} from "./task-wakeup";
import type { AgentLoopConfig } from "./types";

const getTracer = () => trace.getTracer("bound.scheduler");

const LEASE_DURATION = 300000; // 5 minutes

/**
 * Settle window before re-verifying lease ownership in `runTask`.
 *
 * The phase1/phase3 CAS updates (`pending → claimed → running`) are local-only
 * on each replica's SQLite. In a multi-master cluster, two hosts polling
 * concurrently can each succeed at their local CAS. After this delay we
 * re-read the row; LWW resolution should have converged on a single winner
 * and the loser bails before any agent-loop side effects.
 *
 * Heuristic, not consensus — tracks sync RTT. Tests can set
 * BOUND_LEASE_VERIFY_SETTLE_MS=0 to disable the wait and exercise the
 * verification path synchronously.
 */
const LEASE_VERIFY_SETTLE_MS = (() => {
	const raw = process.env.BOUND_LEASE_VERIFY_SETTLE_MS;
	if (raw === undefined) return 250;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 250;
})();

/**
 * TTL for an enqueued `task_fire` durable_work row. The registry declares
 * `ttlMs: null` for `task_fire`, so the producer picks the window at enqueue
 * time. The consumer lane runs on the same tick that enqueues, so a firing is
 * normally claimed within one {@link POLL_INTERVAL}; the RPC-request window
 * leaves headroom for a briefly-stalled scheduler. A firing not claimed within
 * it dead-letters into workspool-redrivable state.
 */
const TASK_FIRE_TTL_MS = RPC_REQUEST_TTL_MS;

/**
 * Extracts the raw cron expression from a trigger_spec string.
 * The schedule command stores trigger_spec as JSON like {"type":"cron","expression":"0 * * * *"},
 * but older rows may carry a raw cron string like "0 * * * *".
 * This helper handles both formats.
 */
function extractCronExpression(triggerSpec: string): string {
	const result = parseJsonUntyped(triggerSpec, "trigger_spec");
	if (result.ok && typeof result.value === "object" && result.value !== null) {
		const obj = result.value as Record<string, unknown>;
		if (typeof obj.expression === "string") {
			return obj.expression;
		}
	}
	// Not JSON or no expression field — treat as raw cron expression
	return triggerSpec;
}
const EVICTION_TIMEOUT = 600_000; // 10 minutes

/**
 * Host-offline threshold: the wall-clock window past which a peer's view of a
 * lease-holder's `hosts.modified_at` (or `hosts.online_at` fallback) is considered
 * stale enough that the peer is permitted to evict. Defined as MAX(EVICTION_TIMEOUT,
 * 2 × HOST_HEARTBEAT_INTERVAL) so the gate is at least as strict as heartbeat staleness
 * AND tolerant of one missed host-heartbeat tick. With current values
 * (EVICTION_TIMEOUT=600_000, HOST_HEARTBEAT_INTERVAL=120_000), this evaluates to
 * 600_000 ms (10 min). See docs/design/specs/2026-05-26-task-lifecycle-resilience.md
 * §3.1 R-LR2.
 *
 * IMPORTANT INVARIANT: HOST_OFFLINE_TIMEOUT >= EVICTION_TIMEOUT is operationally
 * meaningful. With current values, EVICTION_TIMEOUT dominates. Raising
 * HOST_HEARTBEAT_INTERVAL above 300_000 ms would shift the dominant term to
 * 2 × HOST_HEARTBEAT_INTERVAL, widening the eviction window beyond R-LR2's intent.
 * Future maintainers: verify this invariant when tuning heartbeat cadence.
 */
const HOST_OFFLINE_TIMEOUT = Math.max(EVICTION_TIMEOUT, 2 * HOST_HEARTBEAT_INTERVAL);

/**
 * Stuck-row healer threshold. Rows with `claimed_at` older than this are eligible for
 * recovery via `healStuckTasks`. Set to 2× EVICTION_TIMEOUT so the healer never races
 * primary recovery: by the time a row is "stuck" by this measure, the eviction CAS or
 * the type-specific reschedule helper has had a full eviction cycle to land its
 * cleanup write. See docs/design/specs/2026-05-26-task-lifecycle-resilience.md §3.1
 * R-LR4 and §4.1 sequencing.
 */
export const STUCK_THRESHOLD = 2 * EVICTION_TIMEOUT;

/**
 * Orphaned-task eviction threshold. A `running` task whose `heartbeat_at` is stale
 * beyond this is evictable by a peer REGARDLESS of host-process liveness.
 *
 * The host-liveness gate (R-LR2) treats a fresh `hosts.modified_at` as proof the
 * lease holder is alive and protects its task from peer eviction. But host-process
 * liveness is NOT task-lease liveness: `hosts.modified_at` is bumped every
 * HOST_HEARTBEAT_INTERVAL independent of task servicing, so a host that restarted and
 * re-registered — but whose interrupted task never resumed — looks "alive" forever and
 * wedges the task indefinitely. (Observed in production: a webhook task sat stuck for
 * ~17h after its host restarted mid-run.) Set to 2× EVICTION_TIMEOUT so the orphan arm
 * never races the normal gate:
 * the host-liveness path owns the first eviction window, and the orphan arm is the
 * backstop for the host-alive-but-task-orphaned case the gate cannot see.
 */
export const ORPHAN_HEARTBEAT_TIMEOUT = 2 * EVICTION_TIMEOUT;

/**
 * Peer eviction selector for crashed/orphaned `running` tasks. Exported so tests
 * exercise the exact production statement rather than a hand-copied duplicate (the
 * divergence that previously hid a syntax error in the bootstrap SQL).
 *
 * Bind order: (evictionTime, hostOfflineThreshold, orphanThreshold).
 * - heartbeat_at < evictionTime gates all eviction (task missed its lease refresh).
 * - host offline/gone (R-LR2) OR heartbeat_at < orphanThreshold (orphan backstop)
 *   permits eviction. The orphan arm fires when heartbeat is stale past
 *   ORPHAN_HEARTBEAT_TIMEOUT even if the host process looks alive.
 * - LEFT JOIN with claimed_by=NULL: ON clause never matches → h.site_id IS NULL fires
 *   → row evicted. Covers the corruption state where status='running' but lease is unset.
 */
export const EVICTION_SELECTOR_SQL = `SELECT t.*
	 FROM tasks t
	 LEFT JOIN hosts h ON h.site_id = t.claimed_by
	 WHERE t.status = 'running'
	   AND t.deleted = 0
	   AND t.heartbeat_at < ?
	   AND (
		   h.site_id IS NULL
		   OR COALESCE(h.modified_at, h.online_at) < ?
		   OR t.heartbeat_at < ?
	   )`;

/** The selector's bind values for a pass at `nowMs`. */
function evictionThresholds(nowMs: number): [string, string, string] {
	return [
		new Date(nowMs - EVICTION_TIMEOUT).toISOString(),
		new Date(nowMs - HOST_OFFLINE_TIMEOUT).toISOString(),
		new Date(nowMs - ORPHAN_HEARTBEAT_TIMEOUT).toISOString(),
	];
}

/**
 * #1085 R-ET172: the final message as the synced task record keeps it: its state and ID,
 * never its text, which stays in `messages` where redaction and deletion reach it.
 */
function recordedFinalMessage(
	message: ExternalWakeFinalMessage | null,
): { state: ExternalWakeFinalMessage["state"]; id?: string } | null {
	if (message === null) return null;
	if (message.state === "none") return { state: "none" };
	return { state: message.state, id: message.id };
}

/**
 * #1085 R-ET179: the eviction rule for one task, the same statement and thresholds as
 * {@link EVICTION_SELECTOR_SQL}, read from this host's own copies of the task and host rows.
 */
export function isTaskEvictable(
	db: AppContext["db"],
	taskId: string,
	nowMs: number = Date.now(),
): boolean {
	return (
		db
			.query<{ id: string }, [string, string, string, string]>(
				`${EVICTION_SELECTOR_SQL} AND t.id = ?`,
			)
			.get(...evictionThresholds(nowMs), taskId) !== null
	);
}
const CRON_THREAD_ROTATION_THRESHOLD = 200;
/** How long a due usage-limit resume waits for its thread row before a notice (#974). */
export const RESUME_WAIT_NOTICE_MS = 24 * 60 * 60 * 1000;
/** Keeps a late thread row from starting a resume whose end is still syncing. */
export const RESUME_SETTLE_MS = 5 * 60 * 1000;
/** How often the time waited is stored. */
const RESUME_WAIT_SAVE_MS = 60 * 1000;
export const DEFERRED_MAX_RETRIES = 2;
export const DEFERRED_RETRY_BACKOFF_MS_DEFAULT = 5_000; // 5 seconds per consecutive failure

/** Whether the scheduler could still run this deferred task. A failed one runs only if healed. */
function mayRunAgain(
	task: Pick<Task, "claimed_by"> & {
		status: string;
		consecutive_failures: number | null;
		deleted?: number;
	},
): boolean {
	if (task.deleted) return false;
	if (task.status === "failed")
		return task.claimed_by !== null && (task.consecutive_failures ?? 0) < DEFERRED_MAX_RETRIES;
	return task.status === "pending" || task.status === "claimed" || task.status === "running";
}

/**
 * Connectivity-error signatures (lowercased substrings). Matched against task
 * error strings to decide whether a failure is environmental (host offline /
 * remote inference unreachable) rather than a genuine task-config or logic fault.
 * See `isConnectivityFailure`.
 */
const CONNECTIVITY_ERROR_SIGNATURES = [
	"not available on any remote host", // relay-router: model/tool unresolvable (no reachable peer)
	"eligible host(s) timed out", // legacy relay-stream$ exhaustion
	"distinct host(s) timed out", // relay-stream$: exhausted remote route attempts
	"fetch failed", // undici/AI SDK wrapper for a failed network call
	"getaddrinfo", // DNS resolution failed (offline)
	"enotfound", // DNS: host not found
	"eai_again", // DNS: transient failure (offline)
	"econnrefused", // TCP connect refused
	"econnreset", // connection reset mid-flight
	"etimedout", // TCP/socket timeout
	"socket hang up", // connection dropped before response
	"network error", // generic transport-layer failure
	"unable to connect", // generic connect failure
	"connection refused", // generic connect failure (worded)
] as const;

/**
 * Heuristic: does this task error indicate an environmental connectivity /
 * remote-model reachability problem rather than a genuine task-configuration or
 * logic fault?
 *
 * Tasks that require a remote model fail repeatedly while the host is
 * disconnected from the internet (or the hub / remote inference host is
 * unreachable). Those failures are expected and self-resolve when connectivity
 * returns — but filing a "task has failed N times" advisory for each such task
 * floods the operator with unactionable noise (#67). We skip the advisory for
 * these; the failure is still recorded on the task row (status + error +
 * consecutive_failures) and cron/heartbeat tasks keep retrying, so nothing is
 * lost — only the redundant advisory.
 *
 * Deliberately conservative: matches only signatures that are unambiguously
 * connectivity- or remote-availability-related. A genuine task bug that happens
 * to contain one of these substrings is rare, and the cost of a missed advisory
 * (the operator can still see the failed task row) is far lower than the cost of
 * the flood the issue describes.
 */
export function isConnectivityFailure(error: string): boolean {
	const lowered = error.toLowerCase();
	const noRoute = lowered.indexOf(NO_ROUTE_MARKER);
	if (noRoute !== -1) return allRoutesOffline(error.slice(noRoute + NO_ROUTE_MARKER.length));
	return CONNECTIVITY_ERROR_SIGNATURES.some((sig) => lowered.includes(sig));
}

/** Model resolution's error when every known route is ineligible; the route states follow. */
const NO_ROUTE_MARKER = "no route can serve it right now";
const OFFLINE_ROUTE_STATE = /^\S+: host "[^"]*" offline \(last heartbeat [^)]*\)$/;

/**
 * Whether a no-route error names only routes on offline hosts (#1078). A route
 * in backoff, drained, or at a usage limit, or no named route at all, is a
 * condition the operator may need to see.
 */
function allRoutesOffline(rest: string): boolean {
	if (!rest.startsWith(": ")) return false;
	const bracket = rest.indexOf(" [");
	const states = (bracket === -1 ? rest.slice(2) : rest.slice(2, bracket))
		.trim()
		.replace(/\.$/, "");
	const parts = states.split("; ");
	return parts.length > 0 && parts.every((part) => OFFLINE_ROUTE_STATE.test(part.trim()));
}

export function getCronNextRunAt(
	task: Task,
	logger: AppContext["logger"],
	context: string,
): string | null {
	if (task.type !== "cron" || !task.trigger_spec) return null;
	try {
		return computeNextRunAt(extractCronExpression(task.trigger_spec), new Date()).toISOString();
	} catch (cronError) {
		logger.error(`Failed to compute next cron time after ${context}`, {
			error: formatError(cronError),
			taskId: task.id,
		});
		return null;
	}
}

/**
 * Reschedules a cron task to its next run time and resets status to 'pending'.
 * Used for duplicate firings and stuck-row recovery. Firing outcomes persist
 * their next schedule with the result.
 *
 * Lease-CAS guard (cron-resurrection fix). `expectedLease` is the claim token
 * the caller acquired for this run. When it is a string, the write is gated via
 * `updateRowIf` on `lease_id = expectedLease`, so the reschedule only lands if
 * THIS run still holds the claim. If a peer evicted us mid-run (eviction clears
 * `lease_id` to NULL — scheduler.ts ~926) or re-claimed the row (fresh lease),
 * the CAS misses and we do NOT clobber the peer's state by re-arming the row.
 *
 * `expectedLease === null` is the HEALER path: `healStuckTasks` recovers orphaned
 * rows it does not (and cannot) hold a lease on, so that call rebuilds the
 * schedule unconditionally — that is the healer's entire job. This differs from
 * `parkTask`, which refuses on a null lease because parking an unowned row could
 * clobber a peer's active task; rescheduling a stuck orphan is safe and intended.
 *
 * Scope note: the lease CAS defeats same-generation eviction/re-claim races. It
 * does NOT by itself defeat a stale peer that re-pends the row via a fresher
 * `modified_at` — that requires soft-delete tombstones to take LWW precedence
 * over a plain field update, which is separate, not-yet-done work.
 */
export function rescheduleCronTask(
	db: AppContext["db"],
	task: Task,
	logger: AppContext["logger"],
	context: string,
	siteId: string,
	expectedLease: string | null,
): void {
	const nextRunAt = getCronNextRunAt(task, logger, context);
	if (nextRunAt === null) return;
	const updates: Partial<Task> = {
		next_run_at: nextRunAt,
		status: "pending",
		claimed_by: null,
		claimed_at: null,
		lease_id: null,
	};
	try {
		if (expectedLease === null) {
			// Healer path: recover an orphaned/stuck row unconditionally.
			updateRow(db, "tasks", task.id, updates, siteId);
			return;
		}
		const wrote = updateRowIf(
			db,
			"tasks",
			task.id,
			{ lease_id: expectedLease, deleted: 0 },
			updates,
			siteId,
		);
		if (!wrote) {
			// Peer evicted or re-claimed this row after we started the run; the
			// evictor already set next_run_at. Do not re-arm and clobber its state.
			logger.info(`Cron reschedule skipped after ${context}: lease no longer held`, {
				taskId: task.id,
				expectedLease,
			});
		}
	} catch (cronError) {
		logger.error(`Failed to persist next cron time after ${context}`, {
			error: formatError(cronError),
			taskId: task.id,
		});
	}
}

/**
 * Whether a task `model_hint` targets a cluster role or alias rather than a
 * literal model ID (2026-11-21-model-routing.md §6.3). An empty hint, a reserved
 * role (`default` / `heavy` / `fast`), or an operator-named alias in
 * `routing.model_roles` follows the mapping's current assignment, so a missing
 * role target is an operator fix to the mapping and the task must keep re-arming
 * instead of being poison-pill parked.
 */
function isRoleTargetedHint(db: AppContext["db"], hint: string | null): boolean {
	const name = hint?.trim() ?? "";
	if (name.length === 0) return true;
	if ((RESERVED_MODEL_ROLES as readonly string[]).includes(name)) return true;
	const row = findClusterConfigValueByKey(db, ROUTING_MODEL_ROLES_KEY);
	if (!row) return false;
	const parsed = parseJsonUntyped(row.value, "routing.model_roles");
	if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") return false;
	return Object.hasOwn(parsed.value, name);
}

type TaskModelValidation = ReturnType<NonNullable<SchedulerConfig["modelValidator"]>>;

/**
 * Validate a task's primary model hint and, when the task opted into fallback
 * (`tasks.allow_fallback`), walk the logical model's fallback chain
 * (2026-11-21-model-routing.md §6.3). Returns the validation outcome plus the
 * fallback hint this firing should run on, if one resolved. The stored
 * `model_hint` is never rewritten, so every firing tries the primary first.
 *
 * When no candidate resolves, the failure is permanent only if the primary AND
 * every fallback candidate are permanent (an empty or `never` chain counts as
 * exhausted). One transiently unavailable candidate keeps the task retryable.
 */
function validateTaskModelWithFallback(
	db: AppContext["db"],
	task: Task,
	validator: NonNullable<SchedulerConfig["modelValidator"]>,
): { validation: TaskModelValidation; fallbackModelHint: string | null } {
	const primaryHint = task.model_hint ?? "";
	const primary = validator(primaryHint);
	if (primary.ok || !task.allow_fallback) {
		return { validation: primary, fallbackModelHint: null };
	}
	const chain = resolveRequestFallback(db, primaryHint.trim() || DEFAULT_MODEL_HINT);
	let allPermanent = true;
	const attempts: string[] = [];
	for (const candidate of chain.fallback_models) {
		const result = validator(candidate);
		if (result.ok) return { validation: result, fallbackModelHint: candidate };
		if (!result.permanent) allPermanent = false;
		attempts.push(
			`"${candidate}" (${result.permanent ? "permanent" : "transient"}: ${result.error})`,
		);
	}
	const chainDescription =
		chain.fallback_policy.mode === "never"
			? "fallback policy is 'never'"
			: attempts.length === 0
				? "fallback chain is empty"
				: `fallback chain exhausted: ${attempts.join("; ")}`;
	return {
		validation: {
			ok: false,
			error: `Primary model "${primaryHint || DEFAULT_MODEL_HINT}" unresolvable (${primary.error}); ${chainDescription}`,
			permanent: Boolean(primary.permanent) && allPermanent,
		},
		fallbackModelHint: null,
	};
}

// Park a firing that cannot proceed because its thread or ownership is invalid.
function parkTask(
	db: AppContext["db"],
	task: Task,
	logger: AppContext["logger"],
	errorMsg: string,
	siteId: string,
	expectedLease: string | null,
	reason: string,
): void {
	if (expectedLease === null) {
		// No lease to guard against; refuse to park rather than risk clobbering an
		// unowned row. Callers only reach here under a held lease in practice.
		logger.warn("[scheduler] parkTask: no lease to guard, skipping park", {
			taskId: task.id,
		});
		return;
	}
	const parked = updateRowIf(
		db,
		"tasks",
		task.id,
		{ lease_id: expectedLease },
		{
			status: "failed",
			next_run_at: null,
			claimed_by: null,
			claimed_at: null,
			lease_id: null,
			error: `parked (${reason}): ${errorMsg}`,
		},
		siteId,
	);
	if (!parked) {
		logger.warn("[scheduler] parkTask: lease CAS rejected, task not parked", {
			taskId: task.id,
			expectedLease,
		});
		return;
	}
	logger.warn(`[scheduler] parked task: ${reason}`, {
		taskId: task.id,
		type: task.type,
		modelHint: task.model_hint,
		threadId: task.thread_id,
		error: errorMsg,
	});
}

/**
 * The version a claim or start writes to the row and to its change_log entry:
 * now, and always past the version stored here (#1076). Peers store the entry's
 * version, so the row must carry the same one. A heartbeat refresh is stamped
 * just past the stored version (#1032); from a version older than the peers'
 * copy, every refresh would lose there and a backfill would pull the peer's
 * older state over the live run.
 */
function nextTaskVersion(db: AppContext["db"], taskId: string): string {
	const stored = findTaskById(db, taskId)?.modified_at;
	const previous = stored ? Date.parse(stored) : Number.NaN;
	const now = Date.now();
	return new Date(Number.isFinite(previous) ? Math.max(now, previous + 1) : now).toISOString();
}

/**
 * Release a firing another dispatcher already started (#432). The deterministic
 * wakeup message id for `(task.id, next_run_at)` already exists in `messages`,
 * either because a peer's wakeup triplet replicated here before this host
 * dispatched the same firing or because a prior local dispatch persisted it
 * before dying (stale-running recovery). Re-inserting would throw
 * `UNIQUE constraint failed: messages.id`, and the hard-error path would then
 * fail the task and write a `failalert` into the live thread. The firing is not
 * a failure, so the claim is released the way a completed firing releases it,
 * without touching `consecutive_failures`, `run_count`, or the thread:
 *  - cron: advance to the next cron instant (lease-guarded).
 *  - heartbeat / consolidation: release the claim and advance in one write.
 *  - event: release to `pending`; intake was not folded, so it stays pending for re-arm.
 *  - deferred: one-shot, owned by the dispatcher that started it. Re-pending it
 *    would re-derive the same firing key and skip forever, so it is closed as
 *    `completed` with a result naming the existing wakeup. A peer's own
 *    completion or failure write for the firing lands later and wins LWW.
 * Every write is CAS-guarded on this dispatcher's lease; a miss means a peer
 * already re-owned the row. With `interrupted`, the earlier run was this host's
 * own and stopped on a lost lease, so the firing is recorded as a failure (#1076).
 */
function releaseAlreadyDispatchedFiring(
	db: AppContext["db"],
	task: Task,
	logger: AppContext["logger"],
	siteId: string,
	leaseId: string,
	wakeupMessageId: string,
	lastUserInteractionAt: Date,
	interrupted = false,
): void {
	const context = "already dispatched";
	const message = interrupted
		? "[scheduler] Firing was interrupted here by a lost lease; recording it and releasing claim"
		: "[scheduler] Firing already dispatched elsewhere; releasing claim";
	logger.info(message, {
		taskId: task.id,
		type: task.type,
		nextRunAt: task.next_run_at,
		wakeupMessageId,
		interrupted,
	});
	// #1076: this host's own run of the firing stopped when it lost its lease.
	// Rerunning would reuse the firing's message ids, so the firing is recorded
	// as a failure instead of passing for one that completed.
	const failure = interrupted
		? {
				error: LEASE_LOST_ERROR,
				consecutive_failures: (task.consecutive_failures ?? 0) + 1,
			}
		: {};
	if (task.type === "cron" && !interrupted) {
		rescheduleCronTask(db, task, logger, context, siteId, leaseId);
		return;
	}
	if (task.type === "deferred") {
		updateRowIf(
			db,
			"tasks",
			task.id,
			{ status: "running", lease_id: leaseId, deleted: 0 },
			{
				...(interrupted
					? { status: "failed", ...failure }
					: {
							status: "completed",
							result: `skipped: firing already dispatched (wakeup message ${wakeupMessageId} exists)`,
						}),
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
			},
			siteId,
		);
		return;
	}
	const nextRunAt =
		task.type === "event"
			? getEventNextRunAt(db, task, false, task.consecutive_failures ?? 0)
			: task.type === "cron"
				? (getCronNextRunAt(task, logger, context) ?? task.next_run_at)
				: (getHeartbeatNextRunAt(task, lastUserInteractionAt, logger) ?? task.next_run_at);
	const released = updateRowIf(
		db,
		"tasks",
		task.id,
		{ status: "running", lease_id: leaseId, deleted: 0 },
		{
			status: "pending",
			claimed_by: null,
			claimed_at: null,
			lease_id: null,
			next_run_at: nextRunAt,
			...failure,
		},
		siteId,
	);
	if (!released) {
		logger.info(`[scheduler] Claim release skipped (${context}): lease no longer held`, {
			taskId: task.id,
			leaseId,
		});
	}
}

function getDeferredRetry(
	task: Task,
	consecutiveFailures: number,
	retryBackoffMs = DEFERRED_RETRY_BACKOFF_MS_DEFAULT,
): { nextRunAt: string; backoffMs: number } | null {
	if (task.type !== "deferred" || consecutiveFailures > DEFERRED_MAX_RETRIES) return null;
	const backoffMs = retryBackoffMs * consecutiveFailures;
	return { nextRunAt: new Date(Date.now() + backoffMs).toISOString(), backoffMs };
}

function logDeferredRetry(
	logger: AppContext["logger"],
	taskId: string,
	consecutiveFailures: number,
	backoffMs: number,
): void {
	logger.info(
		`Retrying deferred task ${taskId} (attempt ${consecutiveFailures}/${DEFERRED_MAX_RETRIES})`,
		{ taskId, backoffMs },
	);
}
/**
 * Auto-retries a failed deferred task if consecutiveFailures (already post-incremented by the
 * caller) does not exceed DEFERRED_MAX_RETRIES. Uses linear backoff:
 * backoffMs = retryBackoffMs * consecutiveFailures (default retryBackoffMs =
 * DEFERRED_RETRY_BACKOFF_MS_DEFAULT = 5_000ms). Returns true if the row was rewritten to pending
 * with a future next_run_at.
 */
function retryDeferredTask(
	db: AppContext["db"],
	task: Task,
	consecutiveFailures: number,
	logger: AppContext["logger"],
	siteId: string,
	retryBackoffMs: number = DEFERRED_RETRY_BACKOFF_MS_DEFAULT,
): boolean {
	try {
		const retry = getDeferredRetry(task, consecutiveFailures, retryBackoffMs);
		if (!retry) return false;
		const { nextRunAt, backoffMs } = retry;
		// A cancel or a peer's newer outcome may have landed since the row was read (#1032).
		const wrote = updateRowIf(
			db,
			"tasks",
			task.id,
			{ status: "failed", deleted: 0 },
			{
				status: "pending",
				next_run_at: nextRunAt,
				consecutive_failures: consecutiveFailures,
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
			},
			siteId,
		);
		if (!wrote) return false;
		logDeferredRetry(logger, task.id, consecutiveFailures, backoffMs);
		return true;
	} catch (retryError) {
		logger.error("Failed to retry deferred task", {
			error: formatError(retryError),
			taskId: task.id,
		});
		return false;
	}
}

// Retry only while durable intake remains, and stop backing off at this cap
// so a broken listener waits for a real event rather than spinning forever.
export const MAX_EVENT_TASK_FAILURE_BACKOFFS = 5;

function getEventNextRunAt(
	db: AppContext["db"],
	task: Task,
	isCompletion: boolean,
	failures: number,
): string | null {
	// Only retry real, unfolded intake: a wakeup usually drains its claims before the loop runs.
	// This also catches events that arrived mid-run, when the event handler could not claim the task.
	if (!task.thread_id || countPendingIntakeDurableWork(db, task.thread_id) === 0) return null;
	if (isCompletion) return new Date().toISOString();
	return failures < MAX_EVENT_TASK_FAILURE_BACKOFFS
		? new Date(Date.now() + 60_000).toISOString()
		: null;
}

// Repair a listener left with a stale claim by an interrupted firing or older peer.
function resetEventTask(
	db: AppContext["db"],
	task: Task,
	logger: AppContext["logger"],
	context: string,
	siteId: string,
): void {
	if (task.type !== "event") return;

	// A cancelled or deleted listener must not be resurrected by recovery.
	const current = db
		.query("SELECT status, deleted, consecutive_failures FROM tasks WHERE id = ?")
		.get(task.id) as {
		status: string;
		deleted: number;
		consecutive_failures: number | null;
	} | null;
	if (!current || current.deleted === 1 || current.status === "cancelled") {
		logger.info(
			`[@bound/agent/scheduler] Skipping event task reset — task externally ${current?.status ?? "removed"} (${context})`,
			{ taskId: task.id },
		);
		return;
	}

	const nextRunAt = getEventNextRunAt(db, task, false, current.consecutive_failures ?? 0);

	updateRow(
		db,
		"tasks",
		task.id,
		{
			status: "pending",
			claimed_by: null,
			claimed_at: null,
			lease_id: null,
			next_run_at: nextRunAt,
		},
		siteId,
	);
	logger.info(`[@bound/agent/scheduler] Reset event task to pending (${context})`, {
		taskId: task.id,
		triggerSpec: task.trigger_spec,
		nextRunAt,
	});
}

/**
 * Pure function to compute the next run time for a heartbeat task.
 * Returns an ISO 8601 timestamp for the next clock-aligned boundary.
 * Clock alignment ensures heartbeats fire at predictable times (e.g., every 30 minutes at :00 and :30).
 * Respects quiescence multipliers to reduce frequency during idle periods.
 *
 * Extracted so eviction recovery can compute next_run_at inside a transaction without writing.
 */
function computeHeartbeatNextRunAt(task: Task, lastUserInteractionAt: Date): string {
	return getHeartbeatNextRunAt(task, lastUserInteractionAt) ?? new Date().toISOString();
}

export function getHeartbeatNextRunAt(
	task: Task,
	lastUserInteractionAt: Date,
	logger?: AppContext["logger"],
): string | null {
	if (task.type !== "heartbeat" && task.type !== "consolidation") return null;
	const specResult = parseJsonUntyped(task.trigger_spec, "heartbeat trigger_spec");
	if (!specResult.ok) {
		logger?.error("[@bound/agent/scheduler] Failed to parse heartbeat trigger_spec", {
			error: specResult.error,
		});
		return null;
	}

	const spec = specResult.value as Record<string, unknown> | null;
	const intervalMs = typeof spec?.interval_ms === "number" ? spec.interval_ms : 0;
	if (!intervalMs || intervalMs < 60_000) {
		logger?.error(`[@bound/agent/scheduler] Invalid heartbeat interval_ms: ${intervalMs}`);
		return null;
	}

	// Consolidation runs on a fixed 4h schedule — idle time is ideal for
	// memory maintenance, so quiescence stretching provides no benefit.
	const multiplier =
		task.type === "consolidation" ? 1 : computeQuiescenceMultiplier(lastUserInteractionAt);
	const effectiveInterval = intervalMs * multiplier;
	const nextBoundary = Math.ceil(Date.now() / effectiveInterval) * effectiveInterval;
	return new Date(nextBoundary).toISOString();
}

/**
 * Reschedules a heartbeat task to the next clock-aligned boundary and resets status to 'pending'.
 * Clock alignment ensures heartbeats fire at predictable times (e.g., every 30 minutes at :00 and :30).
 * Respects quiescence multipliers to reduce frequency during idle periods.
 *
 * The next schedule is replicated through the outbox; recovery preserves the last error.
 */
export function rescheduleHeartbeat(
	db: AppContext["db"],
	task: Task,
	logger: AppContext["logger"],
	context: string,
	siteId: string,
	lastUserInteractionAt: Date,
): void {
	const nextRunAtIso = getHeartbeatNextRunAt(task, lastUserInteractionAt, logger);
	if (nextRunAtIso === null) return;
	// #1112: no write moves a task out of cancelled in place; a cancelled
	// heartbeat or consolidation gets a successor instead (healStuckTasks).
	const current = findTaskIdAndStatusById(db, task.id);
	if (!current || current.status === "cancelled") return;

	updateRow(db, "tasks", task.id, { next_run_at: nextRunAtIso, status: "pending" }, siteId);

	logger.info(
		`[@bound/agent/scheduler] Rescheduled heartbeat (${context}): next_run_at=${nextRunAtIso}`,
	);
}

/**
 * Generalized stuck-row healer (R-LR4). Recovers rows with claim metadata left
 * in a failed/cancelled state across all task types (cron, heartbeat, event, deferred).
 *
 * Recovers orphaned claims left by older nodes or interrupted firings.
 * Called from phase0 every tick.
 * See docs/design/specs/2026-05-26-task-lifecycle-resilience.md §3.1 R-LR4.
 *
 * lastUserInteractionAt is forwarded to rescheduleHeartbeat only; other dispatch
 * arms ignore it.
 *
 * Returns the number of rows healed.
 */
export function healStuckTasks(
	db: AppContext["db"],
	logger: AppContext["logger"],
	siteId: string,
	lastUserInteractionAt: Date,
	held?: ReadonlySet<string>,
): number {
	const stuckThreshold = new Date(Date.now() - STUCK_THRESHOLD).toISOString();
	let recovered = 0;
	// #1112: at most one live heartbeat and one live consolidation. Extras (two
	// hosts seeding before they synced) are cancelled; every host keeps the same one.
	for (const type of ["heartbeat", "consolidation"] as const) {
		try {
			for (const id of cancelExtraSystemTasks(db, siteId, type, held)) {
				logger.warn("[scheduler] healStuckTasks: cancelled an extra live system task", {
					taskId: id,
					type,
					keptId: findLiveSystemTaskId(db, type),
				});
				recovered++;
			}
		} catch (err) {
			logger.error("[scheduler] healStuckTasks: error cancelling extra system tasks", {
				type,
				error: formatError(err),
			});
		}
	}
	const stuck = db
		.query(
			// Type-aware recovery predicate (#87). The old predicate was
			// `status IN ('failed', 'cancelled')` for every type, which had two
			// defects:
			//   1. Heartbeats and consolidation are uncancellable by design, so a
			//      cancelled one is replaced by a live successor under a new id (the
			//      cancelled row itself stays cancelled, #1112). A cancelled row is
			//      selected with or without claim metadata, so a cancel written
			//      properly (claim cleared) is healed on the next tick. For
			//      cron/event/deferred, cancellation is a
			//      deliberate terminal action and re-dispatching them resurrects
			//      work the operator explicitly stopped.
			//   2. A deferred task whose retries are exhausted
			//      (consecutive_failures >= DEFERRED_MAX_RETRIES) can no longer be
			//      retried — retryDeferredTask refuses at prev+1 > MAX and leaves the
			//      row failed + claimed. Re-selecting it every cycle produced no
			//      recovery, only a repeated WARN ("recovering stuck row") — the
			//      reported log spam. Such rows are excluded so they settle.
			//
			// Heartbeats and consolidation are perpetual: also heal legacy rows
			// stranded in 'completed' by the former two-write completion path (#104).
			// Successful runs now persist the result and next schedule together.
			//
			// Events still finish and re-arm separately. A peer's newer completion
			// snapshot can overwrite the re-arm (#87), so heal 'completed' events too.
			// A completed cron row is not a healer candidate: a successful run with
			// a valid schedule re-arms atomically; invalid schedules need correction.
			`SELECT * FROM tasks
			WHERE deleted = 0
			  AND (
			    (type IN ('heartbeat', 'consolidation') AND status = 'cancelled' AND claimed_by IS NULL)
			    OR (claimed_by IS NOT NULL
			      AND claimed_at < ?
			      AND (
			        (type IN ('heartbeat', 'consolidation') AND status IN ('failed', 'cancelled', 'completed'))
			        OR (type = 'event' AND status IN ('failed', 'completed'))
			        OR (type = 'cron' AND status = 'failed')
			        OR (type = 'deferred' AND status = 'failed' AND consecutive_failures < ?)
			      ))
			  )`,
		)
		.all(stuckThreshold, DEFERRED_MAX_RETRIES) as Task[];

	for (const task of stuck) {
		if (held?.has(task.id)) continue;
		// #1112: a cancelled perpetual task stays cancelled. Once a live successor
		// exists the row needs nothing more, so it is not reported every tick.
		if (
			(task.type === "heartbeat" || task.type === "consolidation") &&
			task.status === "cancelled" &&
			findLiveSystemTaskId(db, task.type)
		)
			continue;
		try {
			logger.warn("[scheduler] healStuckTasks: recovering stuck row", {
				taskId: task.id,
				type: task.type,
				previousStatus: task.status,
				claimedBy: task.claimed_by,
				elapsedMs: task.claimed_at ? Date.now() - new Date(task.claimed_at).getTime() : 0,
			});

			switch (task.type) {
				case "cron":
					// Healer path: orphaned/stuck row, no lease held — rebuild schedule unconditionally.
					rescheduleCronTask(db, task, logger, "stuck-row healer", siteId, null);
					recovered++;
					break;
				case "heartbeat":
				case "consolidation":
					if (task.status === "cancelled") {
						// Leave the cancelled row alone; start a live successor under a new id
						// derived from it, so every host names the same successor.
						const successor = ensureLiveSystemTask(db, siteId, task.type, task.id);
						if (successor) {
							logger.warn("[scheduler] healStuckTasks: replaced a cancelled system task", {
								taskId: task.id,
								successorId: successor,
							});
							recovered++;
						}
						break;
					}
					rescheduleHeartbeat(db, task, logger, "stuck-row healer", siteId, lastUserInteractionAt);
					// rescheduleHeartbeat updates next_run_at + status via the outbox.
					// It does NOT clear claim metadata; that is left to the next phase1 claim CAS, which
					// overwrites stale claim columns. AC4.1's 'claim metadata cleared' is fully satisfied
					// via that pathway. Stale columns are visible to peers via sync but harmless: phase1
					// reclaim semantics are CAS-on-status='pending'.
					recovered++;
					break;
				case "event":
					resetEventTask(db, task, logger, "stuck-row healer", siteId);
					recovered++;
					break;
				case "deferred":
					retryDeferredTask(
						db,
						task,
						(task.consecutive_failures ?? 0) + 1,
						logger,
						siteId,
						DEFERRED_RETRY_BACKOFF_MS_DEFAULT,
					);
					recovered++;
					break;
				default:
					// warn for expected recovery activity, error for unexpected schema/state —
					// unknown task.type indicates corrupted data and warrants error-level logging.
					logger.error("[scheduler] healStuckTasks: unknown task type", {
						taskId: task.id,
						type: task.type,
					});
					// Do not increment recovered; do not throw — continue to next row
					break;
			}
		} catch (err) {
			logger.error("[scheduler] healStuckTasks: error dispatching row", {
				taskId: task.id,
				type: task.type,
				error: formatError(err),
			});
			// Do not increment recovered; continue to next row
		}
	}

	return recovered;
}

const POLL_INTERVAL = 5000; // 5 seconds
const MAX_EVENT_DEPTH = 5;
const HEARTBEAT_INTERVAL = 30000; // 30 seconds

// Graduated quiescence tiers (idle duration in ms → multiplier)
// Thresholds are the lower bound of each idle band
const QUIESCENCE_TIERS: Array<{ threshold: number; multiplier: number }> = [
	{ threshold: 0, multiplier: 1 }, // 0-30m idle: ×1 (active user, use configured interval)
	{ threshold: 1_800_000, multiplier: 2 }, // 30m-1h idle: ×2
	{ threshold: 3_600_000, multiplier: 3 }, // 1-4h idle: ×3
	{ threshold: 14_400_000, multiplier: 5 }, // 4-12h idle: ×5
	{ threshold: 43_200_000, multiplier: 10 }, // 12-24h idle: ×10
];

/** Minimum idle duration before quiescence note is injected into task context. */
const QUIESCENCE_NOTE_THRESHOLD = 1_800_000; // 30 minutes

/**
 * Compute quiescence multiplier based on idle duration.
 * Returns the multiplier from QUIESCENCE_TIERS based on how long
 * the system has been idle.
 */
export function computeQuiescenceMultiplier(lastUserInteractionAt: Date): number {
	const inactivityMs = Date.now() - lastUserInteractionAt.getTime();
	let multiplier = 1;
	for (let i = QUIESCENCE_TIERS.length - 1; i >= 0; i--) {
		const tier = QUIESCENCE_TIERS[i];
		if (inactivityMs >= tier.threshold) {
			multiplier = tier.multiplier;
			break;
		}
	}
	return multiplier;
}

/**
 * Format idle duration in milliseconds to a human-readable string.
 * Examples: "30m", "2h 15m", "0m".
 */
export function formatIdleDuration(ms: number): string {
	const hours = Math.floor(ms / 3_600_000);
	const minutes = Math.floor((ms % 3_600_000) / 60_000);
	if (hours > 0) return `${hours}h ${minutes}m`;
	return `${minutes}m`;
}

/**
 * Identity payload of a single deterministic task firing (R-DW15–21).
 *
 * A `task_fire` durable_work row carries ONLY the firing's identity — the
 * `(task_id, scheduled_at)` pair that names one due instant of a synced
 * schedule binding. It deliberately does not snapshot the binding: the `tasks`
 * row is synced and locally readable, so the consumer reads the live row at
 * claim time. A binding that was deleted, paused, re-armed, or already claimed
 * elsewhere makes this firing STALE — the consumer no-ops it (structured log,
 * not an error), never re-executing a moved-on binding.
 *
 * `scheduled_at` is the task's `next_run_at` at enqueue time — the same due
 * instant `computeFiringKey` keys on — so a firing whose live `next_run_at` has
 * advanced past it is detectably stale.
 */
export interface TaskFirePayload {
	task_id: string;
	scheduled_at: string;
}

/**
 * Deterministic `(kind, idempotency_key)` fence for a task firing, matching the
 * registry declaration in {@link DURABLE_WORK_REGISTRY} (`task_fire`). Two
 * enqueues of the same `(task_id, scheduled_at)` collapse to one durable row.
 */
export function taskFireIdempotencyKey(payload: TaskFirePayload): string {
	return `task-fire:${payload.task_id}:${payload.scheduled_at}`;
}

/** Attempt budget before an infrastructure-failing firing is dead-lettered. */
const TASK_FIRE_MAX_ATTEMPTS = 3;

/**
 * Retries of a completion write that times out on the write lock. Each attempt
 * can wait busy_timeout (5 s), so the worst case is about 3 × 5 s + 2 × 250 ms.
 */
const COMPLETION_WRITE_RETRY = { retries: 2, delayMs: 250 };

function isSqliteBusy(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && code.startsWith("SQLITE_BUSY");
}

/** How long a host without an event retry's deliveries leaves it to the host with them (#943). */
const EVENT_RETRY_HOLDER_GRACE_MS = 2 * 60_000;

export interface SchedulerConfig {
	pollInterval?: number;
	syncEnabled?: boolean;
	/**
	 * Optional model-hint validator called before each task run.
	 * Returns { ok: true } when the model is available, { ok: false, error } otherwise.
	 * When absent, model hints are not validated at run time (existing behaviour).
	 *
	 * `permanent: true` signals that the model is unresolvable cluster-wide (not merely
	 * transiently unavailable). Permanently unresolvable literal hints park the
	 * task instead of rescheduling forever, except for heartbeat and consolidation.
	 */
	modelValidator?: (
		modelId: string,
	) => { ok: true } | { ok: false; error: string; permanent?: boolean };
	/**
	 * Optional callback to generate a thread title after a task's agent loop completes.
	 * Called with the thread ID; fire-and-forget (errors are logged, not propagated).
	 */
	generateTitle?: (threadId: string) => Promise<void>;
	/** Optional resolver for platform tools available for a thread. */
	platformToolResolver?: (threadId: string) => PlatformRegisteredTool[];
	/**
	 * Optional resolver for connector-authored server instructions available
	 * for a thread. Returns undefined for threads not bound to a connector.
	 */
	platformInstructionsResolver?: (threadId: string) => string | undefined;
	/**
	 * Optional resolver for the client tools (boundless_*) a workspace-bound
	 * firing thread's session advertises, the local connection holding them
	 * (undefined when the session lives on another host, so calls relay there),
	 * and the session's prompt additions (#697). Consulted only for threads with
	 * a workspace binding.
	 */
	clientToolResolver?: (threadId: string) => SchedulerClientToolResolution;
	/** Override deferred retry backoff (default 5000ms). Useful for tests. */
	retryBackoffMs?: number;
	/**
	 * Retries of a completion write that finds the database locked past
	 * busy_timeout, and the pause between attempts. Useful for tests.
	 */
	completionWriteRetry?: { retries: number; delayMs: number };
	/** Override the sync settle delay before checking a firing's lease. */
	leaseVerifySettleMs?: number;
	/**
	 * Holds due tasks at startup until this host has seen its peers' takeovers, or
	 * `maxWaitMs` has passed (#942). Absent on a host with no peers.
	 */
	startupHold?: { caughtUp: () => boolean; maxWaitMs: number };
	/** Elapsed-time clock for the startup bound; defaults to performance.now. */
	monotonicNow?: () => number;
	/** Override base poll interval for getEffectivePollInterval (default 5000ms). Useful for tests. */
	basePollIntervalMs?: number;
	/**
	 * #1085 S5e: the host's external-turn wiring. Each task run gets a hook owned by its
	 * occurrence. Absent: task loops get no hook and run exactly as before.
	 */
	externalTurnDeps?: TaskExternalTurnDeps;
	/**
	 * #1085 R-ET178: asks the route host what became of the external wake a running task's
	 * mark names before that task is evicted. Absent: a marked task is evicted as before.
	 */
	externalWakeEvictionProbe?: ExternalWakeEvictionProbe;
	/**
	 * #1085 R-ET171, R-ET210: how long an `ended` probe finish waits for the turn's final
	 * message to sync before it ends the occurrence interrupted. Default 10 minutes.
	 */
	externalWakeFinalMessageWaitMs?: number;
	/** Poll interval of that wait; default 250 ms. */
	externalWakeFinalMessagePollMs?: number;
}

/** Client-tool surface of a workspace session, as resolved for one thread (#697). */
export interface SchedulerClientToolResolution {
	clientTools: AgentLoopConfig["clientTools"];
	connectionId: string | undefined;
	systemPromptAddition: string | undefined;
	frozenSessionPrompt: string | undefined;
	/** The connection that declared `frozenSessionPrompt` (#1085 R-ET78). */
	frozenSessionPromptConnectionId?: string | undefined;
}

export class Scheduler {
	private running = false;
	private intervalId: ReturnType<typeof setTimeout> | null = null;
	private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
	private lastUserInteractionAt = new Date();
	private eventDepth = 0;
	private runningTasks = new Map<
		string,
		{
			leaseId: string;
			startedAt: Date;
			/** A user's cancel: the run's stop. */
			abort: AbortController;
			/** #1085 R-ET187: a lost lease or this scheduler stopping; never a stop. */
			releaseAbort: AbortController;
			firing?: string | null;
			/** #1085: true while the run waits on, or runs, an external turn. */
			external?: () => boolean;
		}
	>();
	/** Firings whose run here stopped on a lost lease, by task id (#1076). */
	private leaseLostFirings = new Map<string, string | null>();
	private unregisterAborter: (() => void) | null = null;
	private intakePaused = false;
	private heartbeatValidationActive = false;
	private readonly startupWaitStartedAt: number;
	private startupHoldOpen = false;
	/** Events for interrupted tasks that arrived during the startup hold. */
	private heldEvents = new Set<string>();
	/** Event tasks this process claimed during the startup hold; only these run in it. */
	private claimedDuringHold = new Set<string>();
	/**
	 * Event tasks whose deliveries were waiting here at startup or when the hold
	 * ended, mapped to whether a declined claim was logged (#948).
	 */
	private startupDeliveries = new Map<string, boolean>();
	private startupDeliveriesListed = false;
	/** Usage-limit resumes this host must neither run nor write (#974). */
	private heldResumes = new Set<string>();
	/** #1085 R-ET203: eviction questions in flight, by task id. */
	private externalWakeProbes = new Map<string, Promise<void>>();
	/** Aborted by stop(): a final-message wait then writes nothing (the next pass asks again). */
	private externalWakeWaitAbort = new AbortController();
	/** #1085 R-ET185: tasks held under R-ET184 whose hold was already reported. */
	private externalWakeHeld = new Set<string>();
	/** Time waited per held resume, and when its thread row was first seen. */
	private resumeWaits = new Map<string, number>();
	private resumeThreadSeenAt = new Map<string, number>();
	/**
	 * Held resumes whose thread shows that they ended, so it is not read again every
	 * tick, with the missing task rows that the answer relied on (#983).
	 */
	private endedResumes = new Map<string, Set<string>>();
	private resumesCheckedAt: number | null = null;
	private operatorUserId: string;

	constructor(
		private ctx: AppContext,
		private agentLoopFactory: (config: AgentLoopConfig) => MainAgentLoop,
		private config: SchedulerConfig = {},
		_sandbox?: {
			exec?: (cmd: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
		},
	) {
		this.startupWaitStartedAt = (config.monotonicNow ?? (() => performance.now()))();
		if (config.startupHold) this.listStartupDeliveries();
		// Resolve operator user ID so scheduler threads are visible in the operator's cross-thread digest.
		// allowlist is a required config — startup fails without it, so default_web_user is always present.
		this.operatorUserId = deterministicUUID(BOUND_NAMESPACE, ctx.config.allowlist.default_web_user);

		// Register event handler for all event types
		ctx.eventBus.on("message:created", () => this.onUserInteraction());
	}

	start(pollInterval: number = POLL_INTERVAL): {
		stop: () => void;
		pauseIntake: () => void;
		readonly activeTaskCount: number;
	} {
		if (this.running) {
			throw new Error("Scheduler already running");
		}

		this.running = true;
		if (this.externalWakeWaitAbort.signal.aborted)
			this.externalWakeWaitAbort = new AbortController();
		this.lastUserInteractionAt = new Date();
		// #1032: a cancel made on this host stops a run here at once.
		this.unregisterAborter = registerTaskRunAborter(this.ctx.siteId, (taskId, reason) =>
			this.abortRun(taskId, reason),
		);

		// Start heartbeat updates for running tasks
		this.heartbeatInterval = setInterval(() => {
			try {
				this.updateHeartbeats();
			} catch (err: unknown) {
				if (err instanceof RangeError && String(err.message).includes("closed database")) {
					this.running = false;
					if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
					if (this.intervalId) clearTimeout(this.intervalId);
					return;
				}
				throw err;
			}
		}, HEARTBEAT_INTERVAL);
		// The scheduler never holds a process open by itself: a daemon stays up
		// on its servers, and a node a test forgot to stop can still exit.
		this.heartbeatInterval.unref?.();

		// Start main scheduler loop with dynamic quiescence-based interval
		const scheduleTick = () => {
			if (!this.running) return;

			try {
				this.tick();

				// Recalculate interval based on quiescence and reset timer
				const effectiveInterval = this.getEffectivePollInterval();
				this.intervalId = setTimeout(scheduleTick, effectiveInterval);
				this.intervalId.unref?.();
			} catch (err: unknown) {
				// Auto-stop on closed database — prevents leaked timers from
				// crashing the process when a test closes the DB before stop().
				if (err instanceof RangeError && String(err.message).includes("closed database")) {
					this.running = false;
					return;
				}
				throw err;
			}
		};

		this.intervalId = setTimeout(scheduleTick, pollInterval);
		this.intervalId.unref?.();

		this.ctx.logger.info("Scheduler started");

		const scheduler = this;
		return {
			stop: () => this.stop(),
			pauseIntake: () => this.pauseIntake(),
			get activeTaskCount() {
				return scheduler.activeTaskCount;
			},
		};
	}

	/** Tasks this scheduler instance has claimed and is still running. */
	get activeTaskCount(): number {
		return this.runningTasks.size;
	}

	/** True once {@link pauseIntake} has been called. */
	get isIntakePaused(): boolean {
		return this.intakePaused;
	}

	/**
	 * Graceful-restart drain (#530): stop claiming new work — no further ticks
	 * and no event-task claims — while tasks already running finish. Heartbeats
	 * keep refreshing so a long drain does not get those tasks evicted as
	 * orphans. One-way: a paused scheduler is only ever stopped.
	 */
	pauseIntake(): void {
		if (this.intakePaused) return;
		this.intakePaused = true;
		if (this.intervalId) {
			clearTimeout(this.intervalId);
			this.intervalId = null;
		}
		this.ctx.logger.info("[scheduler] Intake paused for drain");
	}

	stop(): void {
		if (!this.running) {
			return;
		}

		this.running = false;
		this.externalWakeWaitAbort.abort();
		this.unregisterAborter?.();
		this.unregisterAborter = null;
		// #1085 R-ET187: a stop releases every external turn here (it keeps running on its
		// route host). A native run never reads this signal and ends as before.
		for (const info of this.runningTasks.values()) {
			if (!info.releaseAbort.signal.aborted)
				info.releaseAbort.abort(new Error("scheduler stopped"));
		}

		if (this.intervalId) {
			clearTimeout(this.intervalId);
			this.intervalId = null;
		}

		if (this.heartbeatInterval) {
			clearInterval(this.heartbeatInterval);
			this.heartbeatInterval = null;
		}

		this.ctx.logger.info("Scheduler stopped");
	}

	private onUserInteraction(): void {
		this.lastUserInteractionAt = new Date();
		this.eventDepth = 0;
	}

	/** Stop a run of `taskId` on this host. Returns false when none is running here. */
	private abortRun(taskId: string, reason: string): boolean {
		const info = this.runningTasks.get(taskId);
		if (!info) return false;
		if (!info.abort.signal.aborted) {
			this.ctx.logger.info("[scheduler] Stopping a cancelled run", { taskId, reason });
			info.abort.abort(new Error(reason));
		}
		return true;
	}

	/**
	 * Run a completion write, retrying it while the database stays locked past
	 * busy_timeout. A rolled-back attempt leaves nothing behind, and the write's
	 * compare-and-swap on status and lease makes a later attempt safe. Retries stop
	 * when the run no longer holds its lease (returns false, as a lost CAS does) or
	 * the scheduler stops (rethrows). The run stays in `runningTasks`, so its
	 * heartbeat keeps refreshing while it waits.
	 */
	private async retryCompletionWrite(
		taskId: string,
		leaseId: string,
		write: () => boolean,
	): Promise<boolean> {
		const { retries, delayMs } = this.config.completionWriteRetry ?? COMPLETION_WRITE_RETRY;
		for (let attempt = 0; ; attempt++) {
			try {
				return write();
			} catch (error) {
				if (!isSqliteBusy(error) || attempt >= retries || !this.running) throw error;
				this.ctx.logger.warn("[scheduler] Completion write found the database locked; retrying", {
					taskId,
					attempt: attempt + 1,
					retries,
				});
				await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
				// A stop during the pause must not wait out another busy_timeout.
				if (!this.running) throw error;
			}
			if (!verifyLeaseStillHeld(this.ctx.db, taskId, this.ctx.siteId, leaseId).held) return false;
		}
	}

	/**
	 * Refresh this run's heartbeat while it still owns the row, or stop it.
	 *
	 * The refresh is stamped just past the stored version, never at the wall
	 * clock, so a cancel a peer wrote before this host has seen it stays newer
	 * and wins on every host (#1032). A row that is no longer this run's (cancelled,
	 * deleted, evicted or re-leased) stops the run.
	 */
	private refreshRun(taskId: string, leaseId: string, heartbeatAt: string): boolean {
		const updated = updateRowIf(
			this.ctx.db,
			"tasks",
			taskId,
			{ lease_id: leaseId, status: "running", deleted: 0 },
			{ heartbeat_at: heartbeatAt },
			this.ctx.siteId,
			{ advanceStoredVersion: true, maxLagMs: HEARTBEAT_REFRESH_MAX_LAG_MS },
		);
		if (!updated) {
			const info = this.runningTasks.get(taskId);
			const reason = `Task ${taskId} no longer runs under this lease`;
			// #1085 R-ET209, R-ET196: a cancel or delete, here or synced from a peer, is a
			// stop. Only an eviction or another host's lease releases the run.
			const row = findTaskById(this.ctx.db, taskId);
			const stopped =
				!row ||
				row.status === "cancelled" ||
				(row.deleted === 1 &&
					(row.lease_id === null || row.lease_id === leaseId) &&
					(row.claimed_by === null || row.claimed_by === this.ctx.siteId));
			if (stopped) {
				this.abortRun(taskId, reason);
				return updated;
			}
			// A released external turn keeps running on its route host: a re-claim resumes it,
			// so the firing is not recorded as lost (#1076).
			if (info && !info.abort.signal.aborted && info.external?.() !== true) {
				this.leaseLostFirings.set(taskId, info.firing ?? null);
			}
			// #1085 R-ET187: released before the stop below, so an external turn sees a
			// release, never a stop. A native run stops on the lost lease as before.
			if (info && !info.releaseAbort.signal.aborted) {
				info.releaseAbort.abort(new Error(reason));
			}
			this.abortRun(taskId, reason);
		}
		return updated;
	}

	private updateHeartbeats(): void {
		if (!this.running) return;

		const now = new Date().toISOString();
		for (const [taskId, info] of this.runningTasks.entries()) {
			if (info.abort.signal.aborted) continue;
			if (!this.refreshRun(taskId, info.leaseId, now)) {
				this.ctx.logger.debug(
					`[@bound/agent/scheduler] Heartbeat refresh failed: lease lost for task ${taskId}`,
				);
			}
		}
		reassertCancels(this.ctx.db, this.ctx.siteId, {
			runIsLive: (taskId) => this.runningTasks.has(taskId),
		});
	}

	private tick(): void {
		if (!this.running || this.intakePaused) return;

		try {
			// Check for emergency stop. deleted = 0 so a cleared (soft-deleted) flag
			// does not keep halting the scheduler.
			const emergencyStop = this.ctx.db
				.query("SELECT value FROM cluster_config WHERE key = 'emergency_stop' AND deleted = 0")
				.get() as { value: string } | undefined;

			if (emergencyStop) {
				this.ctx.logger.info("[scheduler] Emergency stop active, skipping tick");
				return;
			}

			// #942: a peer may have taken a due task over while this host was down.
			// Only events claimed by this process run until that can be known.
			if (this.isStartupHeld()) {
				this.phase3Run([...this.claimedDuringHold]);
				return;
			}
			this.claimedDuringHold.clear();
			if (!this.startupDeliveriesListed) {
				this.listStartupDeliveries();
				this.startupDeliveriesListed = true;
			}
			for (const eventType of this.heldEvents) this.onEvent(eventType, {});
			this.heldEvents.clear();

			this.holdResumesWithoutThread();

			// Phase 0: Eviction
			this.phase0Eviction();

			// Before phase 1, so a due retry is delivered here and not put to the rendezvous.
			this.claimStartupDelivery();

			// Phase 1: Schedule
			this.phase1Schedule();

			// Phase 2: Sync (deferred for Phase 5)
			// this.phase2Sync();

			// Phase 3: Run
			this.phase3Run();

			// task_fire consumer lane: fire-and-forget on the tick cadence so it never
			// blocks the synchronous phases above.
			void this.processPendingTaskFire().catch((error) => {
				this.ctx.logger.error("[scheduler] task_fire consumer pass escaped", {
					error: formatError(error),
				});
			});
		} catch (error) {
			const errorMsg = formatError(error);
			this.ctx.logger.error("Scheduler tick failed", { error: errorMsg });
		}
	}

	/**
	 * Find the usage-limit resumes to leave alone in this tick (#974). Without the
	 * thread row there is no turn to resume, and the resume may already have ended
	 * where the thread is. A write to the synced task here would be newer than that
	 * and undo it, so the wait is kept in local storage. It is measured in elapsed
	 * time, so a clock change cannot end it early; downtime does not count.
	 */
	private holdResumesWithoutThread(): void {
		const { db } = this.ctx;
		const now = (this.config.monotonicNow ?? (() => performance.now()))();
		const elapsed = Math.max(0, now - (this.resumesCheckedAt ?? now));
		this.resumesCheckedAt = now;
		const stored = listResumeWaits(db);
		const missing = listRateLimitParkTasksWithoutThread(db);
		this.heldResumes = new Set(missing.map((task) => task.id));

		const waiting = new Set<string>();
		for (const task of missing) {
			if (!mayRunAgain(task) || !task.thread_id) continue;
			waiting.add(task.id);
			if (!stored.has(task.id)) {
				// Any other status means that it came due on some host.
				const due = task.next_run_at && Date.parse(task.next_run_at) <= Date.now();
				if (task.status !== "pending" || due) setResumeWait(db, task.id, 0);
				continue;
			}
			const saved = stored.get(task.id) ?? 0;
			if (saved >= RESUME_WAIT_NOTICE_MS) continue;
			const waited = (this.resumeWaits.get(task.id) ?? saved) + elapsed;
			this.resumeWaits.set(task.id, waited);
			if (waited >= RESUME_WAIT_NOTICE_MS) this.reportResumeWait(task.id, task.thread_id);
			if (waited >= RESUME_WAIT_NOTICE_MS || waited - saved >= RESUME_WAIT_SAVE_MS)
				setResumeWait(db, task.id, waited);
		}

		for (const id of stored.keys()) {
			if (waiting.has(id)) continue;
			// A claimed, running or failed copy can be as old as a pending one, and
			// eviction or healing would reset it.
			const task = findTaskById(db, id);
			if (task && mayRunAgain(task)) {
				const seenAt = this.resumeThreadSeenAt.get(id) ?? now;
				this.resumeThreadSeenAt.set(id, seenAt);
				if (now - seenAt < RESUME_SETTLE_MS) {
					this.heldResumes.add(id);
					continue;
				}
				// #982: the end may sync much later than the thread. Once it is visible on
				// the thread, wait for the task row itself: a write here would replace it.
				let missing = this.endedResumes.get(id);
				if (!missing || [...missing].some((taskId) => findTaskById(db, taskId))) {
					const found = new Set<string>();
					missing = findResumeEnding(db, task, found) ? found : undefined;
				}
				if (missing) {
					this.endedResumes.set(id, missing);
					this.heldResumes.add(id);
					continue;
				}
			}
			deleteResumeWait(db, id);
			this.resumeWaits.delete(id);
			this.resumeThreadSeenAt.delete(id);
			this.endedResumes.delete(id);
		}
	}

	private heldResumesJson(): string {
		return JSON.stringify([...this.heldResumes]);
	}

	/** Tell the operator once that a resume is still waiting. The task is not changed. */
	private reportResumeWait(taskId: string, threadId: string): void {
		const { db, siteId, hostName, eventBus } = this.ctx;
		const title = `A turn paused by a usage limit may not have resumed: ${threadId} (resume ${taskId})`;
		if (hasAdvisoryWithTitle(db, title)) return;
		// Not linked to the thread: resolving it must not wake a missing one.
		createAdvisory(
			db,
			{
				type: "general",
				status: "proposed",
				title,
				detail: `Host ${hostName} has waited a day for thread ${threadId} to sync, and has not seen its paused turn end. The turn may have ended on a host that is not syncing.`,
				action:
					"Check that the thread's host is online and syncing. If the turn did not resume there, send a message on the thread.",
				impact: "The work on that thread may have stopped.",
				evidence: JSON.stringify({ taskId, threadId }),
			},
			siteId,
			null,
			eventBus,
		);
	}

	private phase0Eviction(): void {
		const now = new Date();
		const leaseExpiry = new Date(now.getTime() - LEASE_DURATION).toISOString();

		// (a) Expire stale claimed tasks
		const staleClaimedTasks = this.ctx.db
			.query("SELECT * FROM tasks WHERE status = 'claimed' AND deleted = 0 AND claimed_at < ?")
			.all(leaseExpiry) as Task[];

		for (const task of staleClaimedTasks) {
			if (this.heldResumes.has(task.id)) continue;
			updateRow(
				this.ctx.db,
				"tasks",
				task.id,
				{
					status: "pending",
					claimed_by: null,
					claimed_at: null,
					lease_id: null,
				},
				this.ctx.siteId,
				{ taskWrite: "lease-end" },
			);
		}

		// (b) Evict crashed running tasks. #1085 R-ET178: a task whose record carries an
		// external wake mark is asked about first; none of its runs starts while the question is
		// in flight (R-ET203), since it stays `running` until the answer is applied.
		const tasksToEvict = (
			this.ctx.db
				.query<Task, [string, string, string]>(EVICTION_SELECTOR_SQL)
				.all(...evictionThresholds(now.getTime())) as Task[]
		).filter((task) => !this.heldResumes.has(task.id) && !this.externalWakeProbes.has(task.id));
		const probe = this.config.externalWakeEvictionProbe;
		const unmarked: Task[] = [];
		for (const task of tasksToEvict) {
			const mark = probe ? parseTaskExternalWakeMark(task.external_wake) : null;
			if (probe && mark && typeof task.external_wake === "string") {
				this.askBeforeEviction(probe, task, mark, task.external_wake);
			} else {
				unmarked.push(task);
			}
		}

		if (unmarked.length > 0) {
			this.ctx.logger.warn("[scheduler] Evicting crashed tasks", {
				count: unmarked.length,
				tasks: unmarked.map((t) => ({
					id: t.id,
					triggerSpec: t.trigger_spec,
					type: t.type,
					consecutiveFailures: (t.consecutive_failures ?? 0) + 1,
				})),
			});
			const nowMs = Date.now();
			for (const task of unmarked) this.evictTask(task, nowMs);
		}

		// (c) Heal stuck rows in terminal state with stale next_run_at.
		// Generalized healer covering all four task types and all failed-write paths.
		// Defends against any future eviction-vs-completion race that escapes the
		// CAS in (b), and recovers existing stuck rows on restart.
		healStuckTasks(
			this.ctx.db,
			this.ctx.logger,
			this.ctx.siteId,
			this.lastUserInteractionAt,
			this.heldResumes,
		);
	}

	/** The `next_run_at` an evicted or finished run leaves, per task type. Throws on an unknown type. */
	private evictionNextRunAt(task: Task, consecutiveFailures: number, nowMs: number): string | null {
		switch (task.type) {
			case "cron": {
				if (!task.trigger_spec) return null;
				try {
					const cronExpr = extractCronExpression(task.trigger_spec);
					return computeNextRunAt(cronExpr, new Date()).toISOString();
				} catch (e) {
					this.ctx.logger.error("[scheduler] Failed to compute next cron time during eviction", {
						error: formatError(e),
						taskId: task.id,
					});
					return null;
				}
			}
			case "heartbeat":
			case "consolidation":
				return computeHeartbeatNextRunAt(task, this.lastUserInteractionAt);
			case "event":
				// The durable spool is the sole intake store, drained by
				// buildEventWakeupContent's claim/ack, so a failed event task does
				// not self-rearm on a backlog count.
				return null;
			case "deferred":
				// R-LR3 deferred-task parity with retryDeferredTask's linear backoff:
				// now + DEFERRED_RETRY_BACKOFF_MS_DEFAULT * (consecutive_failures + 1), where the
				// caller passes the value about to be written. Past DEFERRED_MAX_RETRIES the task
				// parks permanently; recovery clears the claim only.
				if (consecutiveFailures > DEFERRED_MAX_RETRIES) return null;
				return new Date(
					nowMs + DEFERRED_RETRY_BACKOFF_MS_DEFAULT * consecutiveFailures,
				).toISOString();
			default:
				this.ctx.logger.error("[scheduler] eviction: unknown task type", {
					taskId: task.id,
					type: task.type,
				});
				throw new Error(`Unknown task type: ${task.type}`);
		}
	}

	/**
	 * Evict one crashed running task. With `mark`, the write also requires that the copy
	 * still carries that mark, and clears it (R-ET182).
	 */
	private evictTask(task: Task, nowMs: number, mark?: string): void {
		try {
			const newConsecutiveFailures = (task.consecutive_failures ?? 0) + 1;
			const committed = withTx(
				this.ctx.db,
				() => {
					const nextRunAtIso = this.evictionNextRunAt(task, newConsecutiveFailures, nowMs);
					// Single updateRowIf — emits exactly one change_log entry. CAS precondition gates on
					// status='running' so a concurrent local write losing the lease can't double-evict.
					return updateRowIf(
						this.ctx.db,
						"tasks",
						task.id,
						{ status: "running", ...(mark !== undefined && { external_wake: mark, deleted: 0 }) },
						{
							status: "pending",
							error: EVICTION_ERROR,
							consecutive_failures: newConsecutiveFailures,
							next_run_at: nextRunAtIso,
							claimed_by: null,
							claimed_at: null,
							lease_id: null,
							...(mark !== undefined && { external_wake: null }),
						},
						this.ctx.siteId,
						{ taskWrite: "lease-end" },
					);
				},
				{ immediate: true },
			);

			if (committed) {
				// Failure-advisory trigger AFTER commit (invariant #6: events after commit).
				if (newConsecutiveFailures === task.alert_threshold) {
					this.triggerFailureAdvisory(task, EVICTION_ERROR, newConsecutiveFailures);
				}
			} else {
				// CAS lost: the agent loop's completion path already won the race
				// and transitioned status='running' → 'completed'. Do NOT trample
				// the result row with a phantom eviction error.
				this.ctx.logger.info(
					"[scheduler] Eviction CAS lost — task already completed before reaper ran",
					{ taskId: task.id, type: task.type, triggerSpec: task.trigger_spec },
				);
			}
		} catch (err) {
			this.ctx.logger.error("[scheduler] eviction failed for task; continuing batch", {
				taskId: task.id,
				type: task.type,
				error: err instanceof Error ? err.message : String(err),
			});
			// Do not rethrow; continue to next task in the batch
		}
	}

	/**
	 * #1085 R-ET178, R-ET203: ask the route host about the marked task's wake. The task stays
	 * `running` and out of every later pass's selection until the answer is applied.
	 */
	private askBeforeEviction(
		probe: ExternalWakeEvictionProbe,
		task: Task,
		mark: TaskExternalWakeMark,
		markRaw: string,
	): void {
		const question = (async () => {
			let decision: ExternalWakeEvictionDecision;
			try {
				decision = await probe({ taskId: task.id, mark });
			} catch (error) {
				decision = { kind: "hold", reason: `probe failed: ${formatError(error)}` };
			}
			try {
				await this.applyEvictionDecision(task.id, mark, markRaw, decision);
			} catch (error) {
				this.ctx.logger.error("[scheduler] Applying an external wake eviction answer failed", {
					taskId: task.id,
					error: formatError(error),
				});
			}
		})().finally(() => this.externalWakeProbes.delete(task.id));
		this.externalWakeProbes.set(task.id, question);
	}

	private async applyEvictionDecision(
		taskId: string,
		mark: TaskExternalWakeMark,
		markRaw: string,
		decision: ExternalWakeEvictionDecision,
	): Promise<void> {
		const { db, logger } = this.ctx;
		const current = findTaskById(db, taskId);
		// R-ET186, R-ET197: a task cancelled, deleted, ended or re-marked meanwhile is left alone.
		if (
			!current ||
			current.deleted === 1 ||
			current.status !== "running" ||
			current.external_wake !== markRaw
		) {
			this.externalWakeHeld.delete(taskId);
			logger.info("[scheduler] External wake eviction answer ignored: the task changed", {
				taskId,
				decision: decision.kind,
			});
			return;
		}
		if (decision.kind === "hold") {
			logger.warn("[scheduler] Task held running: its external wake was not answered for", {
				taskId,
				wakeId: mark.wakeId,
				routeSiteId: mark.routeSiteId,
				reason: decision.reason,
			});
			if (!this.externalWakeHeld.has(taskId)) {
				this.externalWakeHeld.add(taskId);
				this.reportExternalWakeHold(current, mark, decision.reason);
			}
			return;
		}
		this.externalWakeHeld.delete(taskId);
		if (decision.kind === "evict") {
			// The holder may have come back while the question was out.
			if (!isTaskEvictable(db, taskId)) return;
			logger.warn("[scheduler] Evicting a task whose external wake never started", {
				taskId,
				wakeId: mark.wakeId,
				reason: decision.reason,
			});
			this.evictTask(current, Date.now(), markRaw);
			return;
		}
		await this.finishEndedExternalTurn(current, markRaw, decision);
	}

	/**
	 * #1085 R-ET183, R-ET197, R-ET198, R-ET210, R-ET211: the wake's turn ended, so the
	 * occurrence is finished (never run again) in the one write that clears the mark, only
	 * while this host's copy still carries it. The result records the turn's ID, status,
	 * final message ID and the final message's state as it arrived by sync (R-ET171): present,
	 * redacted or deleted, with its ID. Its text is never copied into the synced task record,
	 * which a later redaction would not reach (R-ET172). A final message that never arrives within the wait ends the
	 * occurrence interrupted (R-ET173). A stop during the wait writes nothing; the task stays
	 * running with its mark and the next eviction pass asks again.
	 */
	private async finishEndedExternalTurn(
		answered: Task,
		markRaw: string,
		turn: { turnId: string | null; turnStatus: string | null; finalMessageId: string | null },
	): Promise<void> {
		let finalMessage: ExternalWakeFinalMessage | null = { state: "none" };
		let turnStatus = turn.turnStatus;
		if (turn.finalMessageId !== null) {
			const signal = this.externalWakeWaitAbort.signal;
			finalMessage = await awaitSyncedFinalMessage(this.ctx.db, turn.finalMessageId, {
				waitMs: this.config.externalWakeFinalMessageWaitMs ?? EXTERNAL_WAKE_FINAL_MESSAGE_WAIT_MS,
				pollMs: this.config.externalWakeFinalMessagePollMs ?? 250,
				signal,
			});
			if (!finalMessage && signal.aborted) return;
			// R-ET173: never arrived, so the run is interrupted and not started again.
			if (!finalMessage) turnStatus = "interrupted";
		}
		// The wait may have been long: read the copy again for the counters the write carries.
		const task = findTaskById(this.ctx.db, answered.id) ?? answered;
		const succeeded = turnStatus === "ok" || turnStatus === "completed";
		const failures = succeeded ? 0 : (task.consecutive_failures ?? 0) + 1;
		const nowMs = Date.now();
		const deferred = task.type === "deferred";
		const error = succeeded
			? null
			: finalMessage === null
				? `external turn interrupted: its final message ${turn.finalMessageId} did not arrive`
				: `external turn ended: ${turnStatus ?? "unknown"}`;
		// R-ET211: an event listener re-arms as a native completion or failure does.
		const nextRunAt = () =>
			deferred
				? null
				: task.type === "event"
					? getEventNextRunAt(this.ctx.db, task, succeeded, failures)
					: this.evictionNextRunAt(task, failures, nowMs);
		const committed = withTx(
			this.ctx.db,
			() =>
				updateRowIf(
					this.ctx.db,
					"tasks",
					task.id,
					{ status: "running", external_wake: markRaw, deleted: 0 },
					{
						status: deferred ? (succeeded ? "completed" : "failed") : "pending",
						result: JSON.stringify({
							external_turn: {
								turn_id: turn.turnId,
								status: turnStatus,
								final_message_id: turn.finalMessageId,
								final_message: recordedFinalMessage(finalMessage),
							},
						}),
						error,
						consecutive_failures: failures,
						run_count: (task.run_count ?? 0) + 1,
						last_run_at: new Date(nowMs).toISOString(),
						next_run_at: nextRunAt(),
						claimed_by: null,
						claimed_at: null,
						lease_id: null,
						external_wake: null,
					},
					this.ctx.siteId,
					{ taskWrite: "lease-end" },
				),
			{ immediate: true },
		);
		this.ctx.logger.info("[scheduler] Finished a task whose external turn ended elsewhere", {
			taskId: task.id,
			turnId: turn.turnId,
			turnStatus,
			committed,
		});
		if (committed && error && failures === task.alert_threshold) {
			this.triggerFailureAdvisory(task, error, failures);
		}
		// R-ET185: the hold report (and any earlier failure advisory) ends with a successful finish.
		if (committed && succeeded) {
			try {
				closeTaskFailureAdvisory(this.ctx.db, this.ctx.siteId, task.id, {
					mayExist:
						(task.consecutive_failures ?? 0) >= (task.alert_threshold ?? 1) &&
						!isConnectivityFailure(task.error ?? ""),
					eventBus: this.ctx.eventBus,
				});
			} catch (advisoryError) {
				this.ctx.logger.warn("[scheduler] Failed to close task failure advisory", {
					taskId: task.id,
					error: formatError(advisoryError),
				});
			}
		}
	}

	/** #1085 R-ET185: the one report of a task first held under R-ET184. */
	private reportExternalWakeHold(task: Task, mark: TaskExternalWakeMark, reason: string): void {
		const running = reason === "running";
		try {
			raiseTaskFailureAdvisory(
				this.ctx.db,
				this.ctx.siteId,
				{ id: task.id, thread_id: task.thread_id ?? null },
				{
					title: running
						? "Task held running: its route host reports the external turn is still running"
						: "Task held running: its external wake's route host has not answered",
					detail: `Task ${task.id} stopped heartbeating, but its run sent external wake ${mark.wakeId} to ${mark.routeSiteId} (${reason.slice(0, 200)}). It stays running and is asked about again at each eviction pass.`,
					action: running
						? "No action needed unless the turn runs far longer than expected; the task finishes when the route host reports the turn ended."
						: "Check that the route host is online and runs a release that answers external_wake_probe.",
					impact: running
						? "The task does not run again until its external turn ends."
						: "The task does not run again until the route host answers.",
					evidence: JSON.stringify({
						taskId: task.id,
						wakeId: mark.wakeId,
						routeSiteId: mark.routeSiteId,
						reason: reason.slice(0, 200),
					}),
				},
				this.ctx.eventBus,
			);
		} catch (error) {
			this.ctx.logger.error("[scheduler] Failed to report a held task", {
				taskId: task.id,
				error: formatError(error),
			});
		}
	}

	private phase1Schedule(): void {
		const now = new Date().toISOString();

		const pendingTasks = this.ctx.db
			.query(
				`SELECT * FROM tasks WHERE status = 'pending' AND deleted = 0 AND next_run_at IS NOT NULL AND next_run_at <= ?
			 AND id NOT IN (SELECT value FROM json_each(?))
			 ORDER BY next_run_at ASC LIMIT 100`,
			)
			.all(now, this.heldResumesJson()) as Task[];

		for (const task of pendingTasks) {
			// The rendezvous winner enqueues a task_fire durable_work row; the
			// same-tick consumer lane (processPendingTaskFire) claims it and performs
			// the pending→claimed CAS before runTask, so the synced tasks row
			// lifecycle is unchanged (R-DW17). The INSERT OR IGNORE fence on
			// (kind, idempotency_key) dedupes re-enqueues while next_run_at is unchanged.
			if (this.shouldScheduleHere(task)) {
				this.enqueueTaskFire(task);
			}
		}
	}

	/**
	 * An event retry's deliveries never sync, so the host holding them fires it
	 * whatever the rendezvous says, and other hosts wait a grace period for that
	 * claim to sync before they follow the rendezvous (#943).
	 */
	private shouldScheduleHere(task: Task): boolean {
		if (task.type === "event" && task.thread_id !== null && task.next_run_at !== null) {
			if (countPendingIntakeDurableWork(this.ctx.db, task.thread_id) > 0) {
				return shouldDispatchHere(
					this.ctx.db,
					{ ...task, next_run_at: null },
					this.ctx.hostName,
					this.ctx.siteId,
				);
			}
			if (
				Date.parse(task.next_run_at) > Date.now() - EVENT_RETRY_HOLDER_GRACE_MS &&
				this.hasLivePeer()
			) {
				return false;
			}
		}
		return shouldDispatchHere(
			this.ctx.db,
			task,
			this.ctx.hostName,
			this.ctx.siteId,
			undefined,
			undefined,
			() => this.canResolveTaskModel(task),
		);
	}

	/**
	 * Whether this host can currently resolve the model `task` would run on,
	 * including an empty hint's effective default and any fallback chain the
	 * task opted into. A host that cannot passes its rendezvous turn (#1103).
	 */
	private canResolveTaskModel(task: Task): boolean {
		if (!this.config.modelValidator) return true;
		return validateTaskModelWithFallback(this.ctx.db, task, this.config.modelValidator).validation
			.ok;
	}

	/** Whether another host has been seen within the rendezvous liveness window. */
	private hasLivePeer(): boolean {
		const cutoff = Date.now() - EVENT_RETRY_HOLDER_GRACE_MS - 3 * 60_000;
		return listHostsWithLiveness(this.ctx.db).some((row) => {
			const ts = row.modified_at ?? row.online_at;
			return row.site_id !== this.ctx.siteId && !!ts && Date.parse(ts) >= cutoff;
		});
	}

	/**
	 * Enqueue a `task_fire` durable_work row for a due scheduled firing
	 * the rendezvous named this host to win. Identity-only payload (R-DW15); the
	 * (kind, idempotency_key) fence collapses re-enqueues across ticks while the
	 * binding's `next_run_at` is unchanged. Returns the fence result (true = a new
	 * row became durable, false = deduped by a prior tick's enqueue).
	 *
	 * Event tasks never reach here — phase-1 scans `next_run_at IS NOT NULL`
	 * (R-DW18) — but the null guard defends the payload shape anyway.
	 */
	private enqueueTaskFire(task: Task): boolean {
		const scheduledAt = task.next_run_at;
		if (scheduledAt === null) return false;
		const payload: TaskFirePayload = { task_id: task.id, scheduled_at: scheduledAt };
		const idempotencyKey = taskFireIdempotencyKey(payload);
		const expiresAt = new Date(Date.now() + TASK_FIRE_TTL_MS).toISOString();
		const inserted = insertDurableWork(this.ctx.db, {
			id: randomUUID(),
			target_site_id: this.ctx.siteId,
			kind: "task_fire",
			payload: JSON.stringify(payload),
			idempotency_key: idempotencyKey,
			expires_at: expiresAt,
		});
		// One firing starts per tick, so a long queue can outlive the TTL. The
		// expired row would otherwise block this still-due task.
		return (
			inserted || reopenExpiredDurableWork(this.ctx.db, "task_fire", idempotencyKey, expiresAt)
		);
	}

	/**
	 * Consumer lane for `task_fire` durable-work rows.
	 *
	 * Mirrors the relay processor's `processPendingDurableWork`: claim a pending
	 * row targeted at this host (local-exclusive, BEGIN IMMEDIATE), execute it,
	 * then token-fenced ack. The consumer validates the payload, re-reads the
	 * live `tasks` binding, verifies the firing is still due for the payload's
	 * `scheduled_at`, performs the `pending → claimed` CAS, and invokes
	 * {@link runTask}. The firing is consumed
	 * only after `runTask` returns — its completion/failure write-backs ARE the
	 * task outcome, so the firing was executed either way.
	 *
	 * Disposition matrix:
	 *  - malformed payload (not `{task_id, scheduled_at}`) → token-fenced
	 *    dead-letter (redrivable after a producer fix).
	 *  - binding gone / paused / re-armed / claimed elsewhere / next_run_at moved
	 *    / event task (next_run_at NULL) → STALE: consume as a no-op with a
	 *    structured log, never an error, never re-executing a moved-on binding.
	 *  - `pending → claimed` CAS loses (a peer claimed first) → STALE:
	 *    consume as a no-op.
	 *  - infrastructure failure BEFORE `runTask` starts → leave the row
	 *    `processing` (claim-owned) for boot recovery; only after the attempt
	 *    budget is exhausted across reclaims do we token-fence it into a dead
	 *    letter.
	 */
	async processPendingTaskFire(): Promise<void> {
		let claimed: ReturnType<typeof claimLocalDurableWork> | undefined;
		try {
			claimed = claimLocalDurableWork(this.ctx.db, this.ctx.siteId, "task_fire");
			if (!claimed) return;

			const token = claimed.claim_token ?? "";

			// Payload validation: malformed input is a producer defect, not an
			// infrastructure failure — dead-letter it immediately (workspool-redrivable
			// after a fix) rather than cycling forever or consuming it silently.
			const parsedPayload = this.parseTaskFirePayload(claimed.payload);
			if (!parsedPayload.payload) {
				deadLetterClaimedDurableWork(
					this.ctx.db,
					claimed.id,
					token,
					`malformed task_fire payload: ${parsedPayload.error}`,
				);
				this.ctx.logger.warn("[scheduler] Dead-lettered malformed task_fire row", {
					durableWorkId: claimed.id,
				});
				return;
			}
			const payload = parsedPayload.payload;

			// Read the LIVE binding. The row is synced and locally readable; the
			// payload carries identity only (R-DW15), so staleness is decided against
			// the current row, never a snapshot.
			const task = this.ctx.db
				.query("SELECT * FROM tasks WHERE id = ? AND deleted = 0")
				.get(payload.task_id) as Task | null;

			const stale = this.classifyStaleFiring(task, payload);
			if (stale) {
				// Self-vs-peer disposition for a non-pending binding. The default stale
				// disposition is to CONSUME (the firing is superseded — a peer owns the
				// instant, or the binding moved on). But the crash window is the
				// exception: the bridge's pending→claimed CAS committed, then this host
				// crashed before runTask; boot recovery reset the FIRING to pending, but
				// the BINDING is stuck `claimed`/`running` owned by THIS host until
				// phase-0 eviction resets it. Consuming here (plus the fence) would block
				// the post-eviction re-enqueue exactly as the budget case does. So when
				// the binding is claimed/running by THIS host, RELEASE the firing back to
				// pending (attempt-neutral): it retries next tick, and once phase-0
				// eviction resets the binding to pending the bridge CAS succeeds and it
				// executes — convergence without waiting out the fence. A peer-owned
				// binding stays a consume (the firing is genuinely superseded there).
				const selfOwnedCrashWindow =
					stale === "binding_not_pending" &&
					task !== null &&
					(task.status === "claimed" || task.status === "running") &&
					task.claimed_by === this.ctx.siteId;
				if (selfOwnedCrashWindow) {
					this.ctx.logger.info(
						"[scheduler] task_fire binding is self-claimed (crash window); releasing firing to retry after eviction",
						{
							durableWorkId: claimed.id,
							taskId: payload.task_id,
							scheduledAt: payload.scheduled_at,
							bindingStatus: task.status,
						},
					);
					if (!releaseDurableWorkClaim(this.ctx.db, claimed.id, token)) {
						this.ctx.logger.warn(
							"[scheduler] Lost task_fire claim before self-crash-window release",
							{ durableWorkId: claimed.id },
						);
					}
					return;
				}
				this.ctx.logger.info("[scheduler] task_fire is stale; consuming as no-op", {
					durableWorkId: claimed.id,
					taskId: payload.task_id,
					scheduledAt: payload.scheduled_at,
					reason: stale,
				});
				if (!acknowledgeDurableWork(this.ctx.db, claimed.id, token)) {
					this.ctx.logger.warn("[scheduler] Lost task_fire claim before stale no-op ack", {
						durableWorkId: claimed.id,
					});
				}
				return;
			}
			// classifyStaleFiring returning null guarantees a live, due, scheduled task.
			const dueTask = task as Task;

			try {
				// pending → claimed CAS. This is the exclusion
				// point: if a peer already claimed/ran this firing, the CAS no-ops and we
				// treat it as a stale firing rather than double-running. runTask's own
				// claimed → running lease CAS then works unchanged.
				const claimedAt = new Date().toISOString();
				const bridged = this.ctx.db
					.transaction(() => {
						const version = nextTaskVersion(this.ctx.db, dueTask.id);
						const before = readTaskRowForWrite(this.ctx.db, dueTask.id);
						const result = this.ctx.db
							.query(
								"UPDATE tasks SET status = 'claimed', claimed_by = ?, claimed_at = ?, modified_at = ? WHERE id = ? AND status = 'pending'", // outbox-routed: logTaskCasWrite follows the CAS UPDATE in this transaction (pending → claimed)
							)
							.run(this.ctx.siteId, claimedAt, version, dueTask.id);
						if (result.changes > 0 && before) {
							return logTaskCasWrite(this.ctx.db, this.ctx.siteId, before, version, "claim");
						}
						return null;
					})
					.immediate();

				if (!bridged) {
					// CAS lost — a peer claimed the binding between our read and here.
					// Stale firing: consume as a no-op.
					this.ctx.logger.info(
						"[scheduler] task_fire bridge CAS lost (binding claimed elsewhere); consuming as no-op",
						{ durableWorkId: claimed.id, taskId: dueTask.id },
					);
					if (!acknowledgeDurableWork(this.ctx.db, claimed.id, token)) {
						this.ctx.logger.warn("[scheduler] Lost task_fire claim before stale no-op ack", {
							durableWorkId: claimed.id,
						});
					}
					return;
				}

				const claimedTask: Task = {
					...dueTask,
					status: "claimed",
					claimed_by: this.ctx.siteId,
					claimed_at: claimedAt,
				};

				// Daily-budget gate (R-U35, R-DW17): an autonomous task over budget must
				// not run. phase3Run applies the same gate; this bridge reaches runTask
				// by a different path, so it must check too. Release the freshly-claimed binding to pending (as
				// phase-3 does) and RELEASE the firing's claim back to pending (NOT
				// consume): budget deferral does not advance next_run_at, so the next
				// tick's producer re-mints the identical key task-fire:<id>:<instant>.
				// A consumed row's (kind, idempotency_key) fence would deduplicate that
				// re-enqueue and strand the task until the fence prunes (~1h). Releasing
				// leaves the SAME row claimable next tick: it re-claims, re-checks
				// budget, and releases again until budget clears — a cheap retry loop
				// with correct convergence and no fence collision. The release is
				// attempt-neutral (decrements attempt_count) so repeated deferrals never
				// march the row toward the attempt-budget dead-letter.
				if (this.shouldSkipDueToBudget(claimedTask)) {
					this.ctx.logger.warn("[scheduler] Skipping autonomous task_fire due to daily budget", {
						taskId: dueTask.id,
						durableWorkId: claimed.id,
					});
					// Stamped past the claim's version, so peers do not keep the claim (#1076).
					updateRowIf(
						this.ctx.db,
						"tasks",
						dueTask.id,
						{ status: "claimed", claimed_by: this.ctx.siteId },
						{ status: "pending", claimed_by: null, claimed_at: null },
						this.ctx.siteId,
					);
					if (!releaseDurableWorkClaim(this.ctx.db, claimed.id, token)) {
						this.ctx.logger.warn("[scheduler] Lost task_fire claim before budget-skip release", {
							durableWorkId: claimed.id,
						});
					}
					return;
				}

				// runTask launches the agent
				// loop asynchronously (setImmediate); its completion/failure write-backs
				// land the task outcome independently. We hand off with the freshly-
				// claimed row snapshot so runTask's claimed → running lease CAS matches.
				this.runTask(claimedTask);

				// Ack (→ consumed) after runTask RETURNS. runTask returns synchronously
				// once it has committed the claimed → running CAS and scheduled the async
				// loop; the firing is executed either way (its outcome is the task
				// completion/failure write-back), so this consumes the firing.
				if (!acknowledgeDurableWork(this.ctx.db, claimed.id, token)) {
					this.ctx.logger.warn("[scheduler] Lost task_fire claim before acknowledgement", {
						durableWorkId: claimed.id,
					});
				}
			} catch (error) {
				// Infrastructure failure before the firing was durably driven. Leave the
				// row `processing` (claim-owned) so boot recovery reclaims it — NO
				// consume, NO immediate dead-letter. Only after the attempt budget is
				// exhausted across reclaims do we token-fence it into a dead letter.
				this.ctx.logger.error("[scheduler] task_fire processing failed before completion", {
					error: formatError(error),
					durableWorkId: claimed.id,
				});
				if (claimed.attempt_count >= TASK_FIRE_MAX_ATTEMPTS) {
					deadLetterClaimedDurableWork(this.ctx.db, claimed.id, token, formatError(error));
				}
			}
		} catch (error) {
			// Includes failures before the bridge (claim/payload/binding/staleness). A
			// claimed row stays processing for recovery; do not consume it here.
			this.ctx.logger.error("[scheduler] task_fire processing failed before completion", {
				error: formatError(error),
				durableWorkId: claimed?.id,
			});
			if (claimed && claimed.attempt_count >= TASK_FIRE_MAX_ATTEMPTS) {
				deadLetterClaimedDurableWork(
					this.ctx.db,
					claimed.id,
					claimed.claim_token ?? "",
					formatError(error),
				);
			}
		}
	}

	/** Parse and validate a task_fire payload, including scheduled_at timestamp syntax. */
	private parseTaskFirePayload(raw: string): { payload: TaskFirePayload | null; error: string } {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return { payload: null, error: "payload is not valid JSON" };
		}
		if (typeof parsed !== "object" || parsed === null)
			return { payload: null, error: "payload must be an object" };
		const { task_id, scheduled_at } = parsed as Record<string, unknown>;
		if (typeof task_id !== "string" || task_id.length === 0) {
			return { payload: null, error: "task_id must be a non-empty string" };
		}
		if (typeof scheduled_at !== "string" || scheduled_at.length === 0) {
			return { payload: null, error: "scheduled_at must be a non-empty string" };
		}
		if (Number.isNaN(Date.parse(scheduled_at))) {
			return { payload: null, error: "scheduled_at must be a valid ISO-8601 timestamp" };
		}
		return { payload: { task_id, scheduled_at }, error: "" };
	}

	/**
	 * Classify whether a firing is stale against its live binding. Returns a
	 * reason string when stale (caller no-op-consumes) or null when the firing is
	 * live, due, and safe to execute.
	 */
	private classifyStaleFiring(task: Task | null, payload: TaskFirePayload): string | null {
		if (!task) return "binding_missing";
		// Event tasks (next_run_at NULL) fire through onEvent, never this lane
		// (R-DW18 preserves event semantics). Producers never mint task_fire rows
		// for them; guard by payload/binding shape anyway.
		if (task.next_run_at === null) return "event_task";
		// The binding must still be pending to fire. A claimed/running/failed/
		// completed row means another host (or a prior run) already owns this
		// firing's instant.
		if (task.status !== "pending") return "binding_not_pending";
		// The live due instant must still match the firing we were minted for. A
		// re-arm (cron/heartbeat advance, reschedule) moves next_run_at forward,
		// making this firing a stale duplicate of a past instant.
		if (new Date(task.next_run_at).toISOString() !== new Date(payload.scheduled_at).toISOString()) {
			return "next_run_at_moved";
		}
		return null;
	}

	private isStartupHeld(): boolean {
		const hold = this.config.startupHold;
		if (!hold || this.startupHoldOpen) return false;
		const caughtUp = hold.caughtUp();
		const now = (this.config.monotonicNow ?? (() => performance.now()))();
		if (!caughtUp && now - this.startupWaitStartedAt < hold.maxWaitMs) return true;
		this.startupHoldOpen = true;
		this.ctx.logger.info("[scheduler] Startup hold ended", { caughtUp });
		return false;
	}

	private listStartupDeliveries(): void {
		for (const id of listEventTaskIdsWithPendingIntake(this.ctx.db)) {
			if (!this.startupDeliveries.has(id)) this.startupDeliveries.set(id, false);
		}
	}

	/**
	 * Claim one event task whose deliveries were waiting on this host when the
	 * startup hold ended (#948). Intake rows never sync, so the rendezvous could
	 * name a peer with nothing to deliver, and a peer's eviction can leave the task
	 * with no scheduled run. The same tick's phase 3 starts the claimed task.
	 */
	private claimStartupDelivery(): void {
		const { db, siteId } = this.ctx;
		for (const [id, declineLogged] of this.startupDeliveries) {
			const task = findTaskById(db, id);
			// Another run is in progress, here or on a peer. Look again once it ends.
			if (task && !task.deleted && (task.status === "claimed" || task.status === "running")) {
				continue;
			}
			if (
				!task?.thread_id ||
				task.deleted ||
				task.status !== "pending" ||
				// At the limit a listener waits for a new event, not another retry.
				(task.consecutive_failures ?? 0) >= MAX_EVENT_TASK_FAILURE_BACKOFFS ||
				countPendingIntakeDurableWork(db, task.thread_id) === 0
			) {
				this.startupDeliveries.delete(id);
				continue;
			}
			if (task.next_run_at !== null && Date.parse(task.next_run_at) > Date.now()) continue;
			// Phase 3 would release it again, and it would hold up the tasks behind it.
			if (this.shouldSkipDueToBudget(task)) continue;
			if (!this.canClaimEventTask(task, !declineLogged)) {
				this.startupDeliveries.set(id, true);
				continue;
			}
			// Without the scheduled instant, the wakeup cannot collide with one a peer
			// wrote for the same firing.
			const claimed = updateRowIf(
				db,
				"tasks",
				id,
				{ status: "pending", deleted: 0 },
				{
					status: "claimed",
					claimed_by: siteId,
					claimed_at: new Date().toISOString(),
					next_run_at: null,
				},
				siteId,
				{ taskWrite: "claim" },
			);
			if (claimed) return;
		}
	}

	/** Run tasks this host has claimed; `only` limits the pass to those ids. */
	private phase3Run(only?: string[]): void {
		const claimedTasks = this.ctx.db
			.query(
				`SELECT * FROM tasks WHERE status = 'claimed' AND claimed_by = ?1
			 AND (?2 IS NULL OR id IN (SELECT value FROM json_each(?2)))
			 AND id NOT IN (SELECT value FROM json_each(?3))
			 ORDER BY created_at ASC LIMIT 10`,
			)
			.all(this.ctx.siteId, only ? JSON.stringify(only) : null, this.heldResumesJson()) as Task[];

		for (const task of claimedTasks) {
			// Check daily budget for autonomous tasks (R-U35)
			if (this.shouldSkipDueToBudget(task)) {
				this.ctx.logger.warn("[scheduler] Skipping autonomous task due to daily budget", {
					taskId: task.id,
				});
				// Release the claim so it can be re-evaluated later, stamped past the
				// claim's version so peers do not keep the claim (#1076).
				updateRowIf(
					this.ctx.db,
					"tasks",
					task.id,
					{ status: "claimed", claimed_by: this.ctx.siteId },
					{ status: "pending", claimed_by: null, claimed_at: null },
					this.ctx.siteId,
				);
				continue;
			}

			this.runTask(task);
		}
	}

	private shouldSkipDueToBudget(task: Task): boolean {
		// Only check budget for autonomous (non-interactive) tasks
		// Interactive tasks (created by a user) should always run even when over budget
		const isInteractive = task.created_by !== null && task.created_by !== "system";
		if (isInteractive) {
			return false;
		}

		const modelBackends = this.ctx.config.modelBackends;
		const dailyBudget = modelBackends.daily_budget_usd;

		// If no budget configured, allow all tasks
		if (dailyBudget === undefined || dailyBudget === null) {
			return false;
		}

		// Query today's spend from turns table. Use a sargable half-open range on
		// created_at rather than wrapping the column in date() — the latter is
		// non-sargable and forces a full SCAN of the (ever-growing) turns table on
		// every budgeted tick. created_at is an ISO-8601 UTC string that sorts
		// lexicographically, so the bounds are computed in JS as ISO strings and
		// compare correctly against the stored `2026-07-18T...Z` format (never
		// SQLite's space-separated datetime()). Covered by idx_turns_created_at.
		const now = Date.now();
		const dayStart = `${new Date(now).toISOString().split("T")[0]}T00:00:00.000Z`;
		const dayEnd = `${new Date(now + 86_400_000).toISOString().split("T")[0]}T00:00:00.000Z`;
		const result = this.ctx.db
			.query("SELECT SUM(cost_usd) as total FROM turns WHERE created_at >= ? AND created_at < ?")
			.get(dayStart, dayEnd) as { total: number | null } | null;

		const todaySpend = result?.total ?? 0;

		// Skip task if over budget
		return todaySpend >= dailyBudget;
	}

	private persistTaskFailure(
		task: Task,
		leaseId: string,
		error: string,
		outcome:
			| { kind: "soft error"; result: string; completedAt: string; mayHaveRun?: boolean }
			| { kind: "hard error"; mayHaveRun?: boolean }
			| { kind: "model validation failure"; park: boolean },
	): number | null {
		const { db, logger, siteId } = this.ctx;
		const persisted = withTx(
			db,
			() => {
				const current = findTaskById(db, task.id);
				if (
					!current ||
					current.lease_id !== leaseId ||
					current.status !== "running" ||
					current.deleted
				) {
					return null;
				}
				const consecutiveFailures = (current.consecutive_failures ?? 0) + 1;
				const park = outcome.kind === "model validation failure" && outcome.park;
				// #1085: an external turn that may have run on its route host is never rerun.
				const mayHaveRun =
					(outcome.kind === "soft error" || outcome.kind === "hard error") &&
					outcome.mayHaveRun === true;
				const retry =
					park || mayHaveRun
						? null
						: getDeferredRetry(current, consecutiveFailures, this.config.retryBackoffMs);
				const nextRunAt = park
					? null
					: current.type === "event"
						? getEventNextRunAt(db, current, false, consecutiveFailures)
						: (getCronNextRunAt(current, logger, outcome.kind) ??
							getHeartbeatNextRunAt(current, this.lastUserInteractionAt, logger) ??
							retry?.nextRunAt ??
							null);
				const rearm = !park && (current.type === "event" || nextRunAt !== null);
				// LWW drops separate writes carrying the same modified_at. Replicate the
				// failure, counters, and re-arm together while this firing owns the row.
				const storedError = carryInterruption(error, current.error);
				// #1058: a cancel deferred until this run ended is part of the same row change.
				const cancel = deferredCancelUpdates(db, siteId, task.id);
				const wrote = updateRowIf(
					db,
					"tasks",
					task.id,
					{ status: "running", lease_id: leaseId, deleted: 0 },
					{
						status: rearm ? "pending" : "failed",
						error: park
							? `parked (${MODEL_UNRESOLVABLE_PARK_REASON}): ${storedError}`
							: storedError,
						consecutive_failures: consecutiveFailures,
						...(outcome.kind === "soft error" && {
							result: outcome.result,
							run_count: (current.run_count ?? 0) + 1,
							last_run_at: outcome.completedAt,
						}),
						...((rearm || park) && {
							next_run_at: nextRunAt,
							claimed_by: null,
							claimed_at: null,
							lease_id: null,
						}),
						...cancel,
					},
					siteId,
				);
				if (wrote && cancel) settleDeferredCancel(db, siteId, task.id);
				return wrote ? { consecutiveFailures, retry: cancel ? null : retry, park } : null;
			},
			{ immediate: true },
		);
		if (!persisted) return null;
		if (persisted.park) {
			logger.warn(`[scheduler] parked task: ${MODEL_UNRESOLVABLE_PARK_REASON}`, {
				taskId: task.id,
				type: task.type,
				modelHint: task.model_hint,
				threadId: task.thread_id,
				error,
			});
		}
		if (persisted.retry) {
			logDeferredRetry(logger, task.id, persisted.consecutiveFailures, persisted.retry.backoffMs);
		}
		return persisted.consecutiveFailures;
	}

	private runTask(task: Task): void {
		const leaseId = randomUUID();
		const now = new Date().toISOString();

		// #1055: a task that detached its own handle may have been claimed again
		// before its deferred cancel was written. Never start that run: with no
		// run of it live here, write the cancel now; otherwise the live run's end
		// writes it and clears this claim.
		if (hasDeferredCancel(this.ctx.db, this.ctx.siteId, task.id)) {
			if (!this.runningTasks.has(task.id)) {
				applyDeferredCancel(this.ctx.db, this.ctx.siteId, task.id);
			}
			this.ctx.logger.info("[scheduler] Not starting a run with a deferred cancel", {
				taskId: task.id,
			});
			return;
		}

		// Mark as running (CAS: only if still claimed by this host)
		const txFn = this.ctx.db.transaction(() => {
			// #1076: the row carries the version its change_log entry does, past the claim's.
			const version = nextTaskVersion(this.ctx.db, task.id);
			const before = readTaskRowForWrite(this.ctx.db, task.id);
			const result = this.ctx.db
				.query(
					"UPDATE tasks SET status = 'running', lease_id = ?, heartbeat_at = ?, modified_at = ? WHERE id = ? AND status = 'claimed' AND claimed_by = ?", // outbox-routed: logTaskCasWrite follows the CAS UPDATE in this transaction (claimed → running, includes heartbeat_at)
				)
				.run(leaseId, now, version, task.id, this.ctx.siteId);
			if (result.changes === 0 || !before) {
				return null;
			}

			// Full row and keys for the successful CAS; a start raises only run_modified_at.
			return logTaskCasWrite(this.ctx.db, this.ctx.siteId, before, version);
		});

		// Write lock first: the version read cannot be upgraded to a write after a peer's commit.
		const hlc = txFn.immediate();
		if (!hlc) {
			this.ctx.logger.warn("[scheduler] CAS failed: task was reclaimed before runTask", {
				taskId: task.id,
			});
			return;
		}

		const abort = new AbortController();
		const releaseAbort = new AbortController();
		this.runningTasks.set(task.id, {
			leaseId,
			startedAt: new Date(),
			abort,
			releaseAbort,
			firing: task.next_run_at,
		});

		this.ctx.logger.info("[scheduler] Task starting", {
			taskId: task.id,
			triggerSpec: task.trigger_spec,
			type: task.type,
			modelHint: task.model_hint ?? "default",
			threadId: task.thread_id ?? null,
			runCount: task.run_count ?? 0,
		});
		const dispatchStartedAt = performance.now();

		// Create agent loop and run asynchronously
		setImmediate(async () => {
			const executionStartedAt = performance.now();
			if (task.type === "heartbeat") {
				logSlowStep(
					this.ctx.logger,
					"[heartbeat] Slow setup step",
					"scheduler-dispatch",
					dispatchStartedAt,
					{ taskId: task.id },
				);
			}
			let schedulerOutcome = "hard_failed";
			// #1085 S5e: the run's external turn; every finish below goes through it.
			let taskTurn: TaskExternalTurn | undefined;
			const finishRun = <T>(end: Parameters<TaskExternalTurn["finish"]>[0], write: () => T) =>
				taskTurn ? taskTurn.finish(end, write) : write();
			let activeThreadId: string | undefined;
			let releaseWakes: (() => void) | undefined;
			let statusRun: ThreadRun | undefined;
			let rootSpan: import("@opentelemetry/api").Span | undefined;
			// Cross-host lease verification: the phase1/phase3 CAS updates above
			// (`pending → claimed → running`) are local-only on each replica's
			// SQLite. In a multi-master cluster, two hosts polling concurrently
			// can both succeed at their local CAS, both proceed to runTask, and
			// both insert `[Task wakeup]` developer rows on the same thread.
			//
			// Wait for sync to settle, re-read the row, and bail if LWW resolution
			// has overwritten our claim with a peer's. This is defense-in-depth —
			// the settle wait is heuristic (sync RTT-bound), not consensus. The
			// proper fix is cluster-wide singleton coordination (tracked separately).
			const leaseVerifySettleMs = this.config.leaseVerifySettleMs ?? LEASE_VERIFY_SETTLE_MS;
			if (leaseVerifySettleMs > 0) {
				await new Promise<void>((resolve) => setTimeout(resolve, leaseVerifySettleMs));
			}
			// Preflight starts after the deliberate sync wait; execution metrics
			// still capture end-to-end task duration.
			const preflightStartedAt = performance.now();
			const verification = verifyLeaseStillHeld(this.ctx.db, task.id, this.ctx.siteId, leaseId);
			if (!verification.held) {
				this.ctx.logger.warn(
					"[scheduler] Lease verification failed after settle; aborting runTask to avoid split-brain",
					{
						taskId: task.id,
						leaseId,
						reason: verification.reason,
						actual: verification.actual,
					},
				);
				this.runningTasks.delete(task.id);
				return;
			}

			try {
				// A task bound to a thread the user soft-deleted must not run:
				// writing wakeup rows into the tombstone or recreating/rebinding the
				// thread would override the deletion. Park the task (terminal
				// `failed`, claim + next_run_at cleared, so neither the pending sweep,
				// onEvent, nor healStuckTasks re-claims it) with an actionable error.
				// This runs BEFORE the event fold, so durable intake for the thread
				// is never claimed and stays `pending` for an operator decision.
				if (task.thread_id) {
					const boundThread = findThreadById(this.ctx.db, task.thread_id);
					if (boundThread && boundThread.deleted === 1) {
						parkTask(
							this.ctx.db,
							task,
							this.ctx.logger,
							`task ${task.id} is bound to thread ${task.thread_id}, which was deleted; the task will not run against a deleted thread. Deleted threads are not restored and parked tasks do not resume: cancel this task and schedule a replacement on a live thread.`,
							this.ctx.siteId,
							leaseId,
							"associated thread deleted",
						);
						schedulerOutcome = "parked_deleted_thread";
						this.runningTasks.delete(task.id);
						return;
					}
					// #969: this path builds a main loop, which must never run on an aux
					// thread. Builds up to v0.0.354 stored usage-limit resumes for them.
					if (boundThread?.agent_id) {
						parkTask(
							this.ctx.db,
							task,
							this.ctx.logger,
							`task ${task.id} is bound to thread ${task.thread_id}, which belongs to an auxiliary agent; a task runs as the main agent, so it will not run there. Invoke the auxiliary agent again instead.`,
							this.ctx.siteId,
							leaseId,
							"auxiliary agent thread",
						);
						schedulerOutcome = "parked_aux_thread";
						this.runningTasks.delete(task.id);
						return;
					}
					// #973: a usage-limit resume continues a turn that is already on its
					// thread. With no thread row there is nothing to continue, and nothing
					// to show whether the thread was an aux's. Other tasks may create theirs.
					if (!boundThread && parseRateLimitParkSpec(task.trigger_spec)) {
						parkTask(
							this.ctx.db,
							task,
							this.ctx.logger,
							`task ${task.id} resumes a turn on thread ${task.thread_id}, which does not exist on this host, so there is no turn to resume. Send a message on the original thread to continue the work.`,
							this.ctx.siteId,
							leaseId,
							"usage-limit resume without a thread",
						);
						schedulerOutcome = "parked_missing_thread";
						this.runningTasks.delete(task.id);
						return;
					}
					// #982: this copy may be older than the resume's end, or than a turn that
					// replaced it. The thread shows either one.
					const ending = findResumeEnding(this.ctx.db, task);
					if (ending) {
						updateRowIf(
							this.ctx.db,
							"tasks",
							task.id,
							{ status: "running", lease_id: leaseId, deleted: 0 },
							{
								status: ending,
								result: `skipped: the thread shows that this resume was already ${ending}`,
								next_run_at: null,
								claimed_by: null,
								claimed_at: null,
								lease_id: null,
							},
							this.ctx.siteId,
						);
						this.ctx.logger.info("[scheduler] Usage-limit resume already ended; not running it", {
							taskId: task.id,
							threadId: task.thread_id,
							ending,
						});
						schedulerOutcome = "resume_already_ended";
						this.runningTasks.delete(task.id);
						return;
					}
				}

				// Ownership provenance: the firing runs as the task's durable owner,
				// never as this host's default user. Unresolvable or inconsistent
				// provenance parks the task (fail closed) before any thread is
				// minted or wakeup row written.
				const ownership = resolveTaskExecutionOwnership(this.ctx.db, task, this.operatorUserId);
				if (!ownership.ok) {
					parkTask(
						this.ctx.db,
						task,
						this.ctx.logger,
						ownership.error,
						this.ctx.siteId,
						leaseId,
						TASK_OWNERSHIP_PARK_REASON,
					);
					schedulerOutcome = "parked_ownership";
					this.runningTasks.delete(task.id);
					return;
				}
				if (ownership.backfill) {
					updateRow(
						this.ctx.db,
						"tasks",
						task.id,
						{ owner_user_id: ownership.ownerUserId },
						this.ctx.siteId,
					);
				}

				// #915: a system task bound to another operator's thread gets a new
				// system-owned thread instead of writing into theirs.
				const boundThreadId = ownership.freshThread ? null : task.thread_id;
				if (ownership.freshThread) {
					this.ctx.logger.info(
						"[scheduler] System task bound to another operator's thread; running in a new thread",
						{ taskId: task.id, oldThreadId: task.thread_id },
					);
				}
				let threadId = boundThreadId || randomUUID();
				const taskNow = new Date().toISOString();

				// Rotate cron task threads that have grown too large.
				// Large threads cause slow context assembly and long LLM calls,
				// making them vulnerable to heartbeat timeout eviction.
				if (task.type === "cron" && boundThreadId) {
					const countRow = this.ctx.db
						.query("SELECT COUNT(*) as count FROM messages WHERE thread_id = ?")
						.get(task.thread_id) as { count: number };

					if (countRow.count > CRON_THREAD_ROTATION_THRESHOLD) {
						const newThreadId = randomUUID();
						this.ctx.logger.info(
							`[scheduler] Rotating cron task thread: ${countRow.count} messages exceeds threshold of ${CRON_THREAD_ROTATION_THRESHOLD}`,
							{ taskId: task.id, oldThreadId: task.thread_id, newThreadId },
						);
						const rotated = updateRowIf(
							this.ctx.db,
							"tasks",
							task.id,
							{ status: "running", lease_id: leaseId, deleted: 0 },
							{ thread_id: newThreadId },
							this.ctx.siteId,
						);
						if (!rotated) {
							schedulerOutcome = "lease_lost";
							return;
						}
						threadId = newThreadId;
					}
				}

				// Persist thread_id back to the task row so the UI can find the
				// thread later. Without this, tasks created without a thread_id
				// would run fine but the detail view couldn't show their messages.
				// Gated on this firing's lease: a run whose task a peer has claimed
				// again must not rebind it (#915).
				if (!boundThreadId) {
					const rebound = updateRowIf(
						this.ctx.db,
						"tasks",
						task.id,
						{ status: "running", lease_id: leaseId, deleted: 0 },
						{ thread_id: threadId },
						this.ctx.siteId,
					);
					if (!rebound) {
						schedulerOutcome = "lease_lost";
						return;
					}
				}
				// Later steps of this firing (event fold, failure alert) address the
				// thread it actually runs in.
				if (ownership.freshThread) task.thread_id = threadId;

				// Bug #4: Ensure a thread row exists for the threadId.
				// The thread may not exist if this is a system task with no pre-created thread.
				const existingThread = findThreadIdById(this.ctx.db, threadId);

				if (!existingThread) {
					insertRow(
						this.ctx.db,
						"threads",
						{
							id: threadId,
							user_id: ownership.threadUserId,
							interface: "scheduler",
							host_origin: this.ctx.siteId,
							color: 0,
							title: null,
							summary: null,
							summary_through: null,
							summary_model_id: null,
							extracted_through: null,
							created_at: taskNow,
							last_message_at: taskNow,
							modified_at: taskNow,
							deleted: 0,
							model_hint: task.model_hint ?? null,
						},
						this.ctx.siteId,
					);
				}

				// #342: a task scheduled with `workspace` binds its thread to that
				// headless workspace session on every firing (cron rotation mints a
				// fresh thread), so the run gets boundless_* tools with no TUI.
				const taskWorkspace = findTaskWorkspaceBinding(this.ctx.db, task.id);
				// Resolved once per firing; reused for the loop's client tools below.
				let workspaceSession: SchedulerClientToolResolution | undefined;
				if (taskWorkspace) {
					const workspaceRef = taskWorkspace.host
						? `${taskWorkspace.name}@${taskWorkspace.host}`
						: taskWorkspace.name;
					const current = findThreadWorkspaceBinding(this.ctx.db, threadId);
					if (current?.name !== taskWorkspace.name || current?.host !== taskWorkspace.host) {
						setThreadWorkspaceBinding(this.ctx.db, threadId, workspaceRef, this.ctx.siteId);
					}
					// #749: a firing no live satellite serves would run without its host
					// tools. Fail it here, before any wakeup row or model turn, through the
					// hard-error path (failure count, alert, normal retry/reschedule).
					workspaceSession = this.config.clientToolResolver?.(threadId);
					if (!workspaceSession?.clientTools || workspaceSession.clientTools.size === 0) {
						throw new Error(
							`no live satellite serves workspace '${workspaceRef}'; the task did not run. Start \`boundless --workspace\` for it (or reschedule against a served workspace).`,
						);
					}
				}

				let heartbeatContent: string | undefined;
				if (task.type === "heartbeat") {
					logSlowStep(
						this.ctx.logger,
						"[heartbeat] Slow setup step",
						"scheduler-preflight",
						preflightStartedAt,
						{ taskId: task.id },
					);
					heartbeatContent = buildHeartbeatContext(this.ctx.db, task.last_run_at, {
						siteId: this.ctx.siteId,
						logger: this.ctx.logger,
						taskId: task.id,
						threadId,
					});
					const lease = verifyLeaseStillHeld(this.ctx.db, task.id, this.ctx.siteId, leaseId);
					if (!lease.held) {
						schedulerOutcome = "lease_lost";
						return;
					}
					if (findThreadById(this.ctx.db, threadId)?.deleted === 1) {
						parkTask(
							this.ctx.db,
							task,
							this.ctx.logger,
							`task ${task.id} is bound to a thread deleted during heartbeat setup; cancel this task and schedule a replacement on a live thread.`,
							this.ctx.siteId,
							leaseId,
							"associated thread deleted",
						);
						schedulerOutcome = "parked_deleted_thread";
						return;
					}
				}

				// Deliver the task payload as ONE developer-role <task-wakeup> row (#51)
				// carrying the run identity. No forged tool call: the old
				// tool_call(retrieve_task) -> tool_result triplet taught models to emit
				// their own retrieve_task({}) reflex calls. Providers that require a
				// user-first message receive the wakeup as the synthetic head user
				// message built by the ai-sdk-bridge's toModelMessages().
				// Deterministic idempotency key for this firing (#46 split-brain
				// blast-radius bound). When two hosts race the same pending row they
				// read the same (id, next_run_at) snapshot and derive the same wakeup
				// message ids, so the triplets they each insert LWW-collapse to one
				// set on sync rather than doubling the synthetic wakeup structure in
				// the thread. Converges the persisted effect of a double-dispatch; it
				// does not prevent the second run (that needs consensus over claims —
				// tracked in #46). Null for firings with no scheduled instant (event
				// tasks: next_run_at NULL) → random ids, i.e. current behavior.
				const firingKey = computeFiringKey(task.id, task.next_run_at);
				const firingIds = firingKey ? deriveFiringWakeupIds(firingKey) : null;
				const wakeupMessageId = firingIds?.wakeupMessageId ?? randomUUID();
				// Legacy triplet ids stay in the dispatched-firing check below: a peer
				// on an older build may still persist the forged triplet for a firing.
				const toolCallMessageId = firingIds?.toolCallMessageId ?? randomUUID();
				const toolResultMessageId = firingIds?.toolResultMessageId ?? randomUUID();
				// #432: any deterministic triplet id already existing proves another
				// dispatcher (a peer whose rows replicated here, or a prior local run
				// before stale-running recovery) started this exact firing. Release
				// the claim instead of re-inserting (UNIQUE violation → hard-error →
				// failed task + failalert) or running a second loop. Every triplet id
				// is checked, not just the wakeup (#445): a partially-present triplet
				// (tool_call or tool_result without its wakeup row) collides on the
				// second or third insert otherwise, after the wakeup row has already
				// been written. Checked before the event fold so no durable intake is
				// claimed for a skipped firing; no await separates this check from the
				// inserts below.
				const existingFiringId = firingIds
					? [wakeupMessageId, toolCallMessageId, toolResultMessageId].find(
							(id) => findMessageById(this.ctx.db, id) !== null,
						)
					: undefined;
				// #1085 S5e: a re-claim of this firing whose external wake no run has taken yet
				// waits on that wake (the loop's resume) instead of releasing the claim. Its
				// wakeup row is already in the thread and is not written again.
				const resumesWake =
					existingFiringId !== undefined &&
					firingKey !== null &&
					task.type !== "event" &&
					this.config.externalTurnDeps !== undefined &&
					!isUncancellableTaskType(task.type) &&
					findRunExternalWake(this.ctx.db, "task", firingKey) !== null;
				if (resumesWake) this.leaseLostFirings.delete(task.id);
				if (existingFiringId !== undefined && !resumesWake) {
					const interrupted =
						this.leaseLostFirings.has(task.id) &&
						this.leaseLostFirings.get(task.id) === task.next_run_at;
					this.leaseLostFirings.delete(task.id);
					releaseAlreadyDispatchedFiring(
						this.ctx.db,
						task,
						this.ctx.logger,
						this.ctx.siteId,
						leaseId,
						existingFiringId,
						this.lastUserInteractionAt,
						interrupted,
					);
					const failures = (task.consecutive_failures ?? 0) + 1;
					if (
						interrupted &&
						failures === task.alert_threshold &&
						findTaskById(this.ctx.db, task.id)?.error === LEASE_LOST_ERROR
					) {
						this.triggerFailureAdvisory(task, LEASE_LOST_ERROR, failures);
					}
					schedulerOutcome = "already_dispatched";
					this.runningTasks.delete(task.id);
					return;
				}
				const wakeupAttrs = taskWakeupAttributes(task, taskNow);
				// #748: an event wakeup is folded by the agent loop, not here. The
				// loop assembles the rest of the turn first and folds only the intake
				// that fits in the room left; rows past it stay pending and the
				// completion reset re-arms for them.
				let eventWakeup: AgentLoopConfig["eventWakeup"];
				if (task.type === "event") {
					// `next_run_at` on an event task is the mid-run re-arm path. Intake
					// rows are local-only, but the re-armed task row syncs; a peer can
					// therefore claim this firing without the rows that caused it. Do not
					// invoke the loop without locally foldable intake. Resetting returns
					// the listener to pending; the host holding the rows consumes them on
					// its own re-arm.
					if (
						(task.run_count ?? 0) > 0 &&
						countPendingIntakeDurableWork(this.ctx.db, threadId) === 0
					) {
						this.ctx.logger.info(
							"[scheduler] Skipping re-armed event task with no local inbox payload",
							{
								taskId: task.id,
								threadId: task.thread_id,
							},
						);
						const db = this.ctx.db;
						const siteId = this.ctx.siteId;
						const released = withTx(
							db,
							() => {
								const cancel = deferredCancelUpdates(db, siteId, task.id);
								const wrote = updateRowIf(
									db,
									"tasks",
									task.id,
									{ status: "running", lease_id: leaseId, deleted: 0 },
									{
										status: "pending",
										next_run_at: null,
										claimed_by: null,
										claimed_at: null,
										lease_id: null,
										...cancel,
									},
									siteId,
								);
								if (wrote && cancel) settleDeferredCancel(db, siteId, task.id);
								return wrote;
							},
							{ immediate: true },
						);
						if (!released) schedulerOutcome = "lease_lost";
						this.runningTasks.delete(task.id);
						return;
					}
					const db = this.ctx.db;
					const siteId = this.ctx.siteId;
					const foldThreadId = threadId;
					let intakeFolded = false;
					eventWakeup = {
						// Once per run: the native frame or an external wake's assembly, whichever first.
						fold: (budgetTokens: number) => {
							if (intakeFolded) return { folded: 0 };
							intakeFolded = true;
							const folded = foldEventWakeup(db, task, siteId, {
								messageId: wakeupMessageId,
								threadId: foldThreadId,
								attrs: wakeupAttrs,
								createdAt: taskNow,
								budgetTokens,
							});
							return { folded: folded.durableClaims.length };
						},
					};
				}

				// Validate the model before the wakeup row is written: a wakeup whose turn
				// never ran would look like the start of a new turn (#983).
				// This catches models that became unavailable after the task was scheduled.
				// A task that opted into fallback is validated even with an empty hint, and
				// may run this firing on a resolvable fallback model (§6.3).
				let fallbackModelHint: string | null = null;
				if ((task.model_hint || task.allow_fallback) && this.config.modelValidator) {
					const checked = validateTaskModelWithFallback(
						this.ctx.db,
						task,
						this.config.modelValidator,
					);
					const validation = checked.validation;
					fallbackModelHint = checked.fallbackModelHint;
					if (fallbackModelHint) {
						this.ctx.logger.info(
							"[scheduler] Task primary model unresolvable; running on fallback",
							{
								taskId: task.id,
								modelHint: task.model_hint,
								fallbackModelHint,
							},
						);
					}
					if (!validation.ok) {
						this.ctx.logger.warn("[scheduler] Task model validation failed", {
							taskId: task.id,
							triggerSpec: task.trigger_spec,
							modelHint: task.model_hint,
							error: validation.error,
						});
						// Only permanently unavailable literal models are parked; cadence tasks
						// and role/alias hints must retry so they can recover on their own.
						const park =
							Boolean(validation.permanent) &&
							task.type !== "heartbeat" &&
							task.type !== "consolidation" &&
							!isRoleTargetedHint(this.ctx.db, task.model_hint);
						const failures = this.persistTaskFailure(task, leaseId, validation.error, {
							kind: "model validation failure",
							park,
						});
						if (failures === null) {
							schedulerOutcome = "lease_lost";
						} else if (failures === task.alert_threshold) {
							this.triggerFailureAdvisory(task, validation.error, failures);
						}
						return; // exit runTask — agent loop is not created
					}
				}

				if (task.type !== "event" && !resumesWake) {
					let taskContent: string;
					if (heartbeatContent !== undefined) {
						taskContent = heartbeatContent;
					} else if (task.type === "consolidation") {
						taskContent = buildConsolidationContext(this.ctx.db);
					} else {
						taskContent = task.payload ?? "Execute scheduled task.";
					}

					// One developer row per firing: <task-wakeup> run identity + payload,
					// scheduler provenance in metadata.
					insertMessageRow(
						this.ctx.db,
						{
							id: wakeupMessageId,
							thread_id: threadId,
							role: "developer",
							content: buildTaskWakeupContent(wakeupAttrs, taskContent, []),
							model_id: null,
							tool_name: null,
							created_at: taskNow,
							modified_at: taskNow,
							host_origin: this.ctx.siteId,
							deleted: 0,
							exit_code: null,
							metadata: JSON.stringify(buildTaskWakeupMetadata(wakeupAttrs)),
						},
						this.ctx.siteId,
					);
					this.ctx.logger.debug("Task wakeup persisted", {
						taskId: task.id,
						threadId,
						wakeupMessageId,
					});
				}

				// Inject quiescence note for scheduled tasks when system is idle
				if (task.type === "heartbeat" || task.type === "cron") {
					const idleMs = Date.now() - this.lastUserInteractionAt.getTime();
					if (idleMs >= QUIESCENCE_NOTE_THRESHOLD) {
						const multiplier = computeQuiescenceMultiplier(this.lastUserInteractionAt);
						const idleDuration = formatIdleDuration(idleMs);

						let baseInterval: string;
						let effectiveInterval: string;
						if (task.type === "heartbeat") {
							const specResult = parseJsonUntyped(task.trigger_spec, "heartbeat trigger_spec");
							let baseMs = 1_800_000;
							if (
								specResult.ok &&
								typeof specResult.value === "object" &&
								specResult.value !== null
							) {
								const spec = specResult.value as Record<string, unknown>;
								if (typeof spec.interval_ms === "number") {
									baseMs = spec.interval_ms;
								}
							}
							baseInterval = `${Math.round(baseMs / 60_000)}min`;
							effectiveInterval = `${Math.round((baseMs * multiplier) / 60_000)}min`;
						} else {
							// Cron tasks don't have a simple interval, extract and use the schedule expression
							baseInterval = extractCronExpression(task.trigger_spec);
							effectiveInterval = `schedule stretched by ${multiplier}x`;
						}

						const quiescenceNote = `[System note: Quiescence is active (idle ${idleDuration}). Task intervals are stretched by ${multiplier}x. Normal interval: ${baseInterval}, effective: ${effectiveInterval}.]`;

						// Same firing-key convergence as the wakeup triplet (#46): two
						// hosts racing this firing derive the same id, so the quiescence
						// note they each insert LWW-collapses to one row instead of
						// doubling in the thread. Random fallback for event firings. An
						// already-present row (#432) is the same note, so skip the insert
						// rather than throw a UNIQUE violation into the hard-error path.
						const quiescenceId = firingKey
							? deriveFiringArtifactId(firingKey, "quiescence")
							: randomUUID();
						if (!firingKey || !findMessageById(this.ctx.db, quiescenceId)) {
							insertMessageRow(
								this.ctx.db,
								{
									id: quiescenceId,
									thread_id: threadId,
									role: "developer",
									content: quiescenceNote,
									model_id: null,
									tool_name: null,
									created_at: taskNow,
									modified_at: taskNow,
									host_origin: this.ctx.siteId,
									deleted: 0,
									exit_code: null,
									metadata: null,
								},
								this.ctx.siteId,
							);
						}
					}
				}

				const modelId =
					fallbackModelHint ??
					resolveEffectiveModelHint(this.ctx.db, threadId, DEFAULT_MODEL_HINT, task.id);
				const loopConfig: AgentLoopConfig = {
					threadId,
					taskId: task.id,
					taskType: task.type,
					wakeupMessageId,
					...(eventWakeup ? { eventWakeup } : {}),
					userId: "system",
					modelId,
					// The turn-boundary hint refresh compares against the stored hint the
					// fallback stands in for, so it does not snap back to the primary.
					modelHintBaseline: fallbackModelHint
						? resolveEffectiveModelHint(this.ctx.db, threadId, DEFAULT_MODEL_HINT, task.id)
						: undefined,
					noHistory: task.no_history === 1,
					// #619: the run's captured claim instant, so a mid-run rebuildFrame
					// keeps this run's history even if a peer clears tasks.claimed_at.
					runStartedAt: task.claimed_at ?? taskNow,
					systemPromptAddition: task.system_prompt_addition ?? undefined,
					// Progress-driven heartbeat. The setInterval-driven heartbeat at
					// scheduler.ts:357 covers the common case but can stall when the
					// in-memory runningTasks Map is lost (process restart, host
					// transition, or a long sync block on the main event loop).
					// onActivity fires from the agent loop itself at meaningful
					// progress points (turn boundaries, post-tool, periodic during
					// long tool execution — see agent-loop.ts call sites), so as long
					// as work is happening, heartbeat refreshes regardless of the
					// timer's health.
					onActivity: () => {
						if (abort.signal.aborted) return;
						this.refreshRun(task.id, leaseId, new Date().toISOString());
					},
					// #1032: a cancel, here or synced from a peer, stops the run. #1085: a release
					// (lost lease, scheduler stop) reaches only the external turn's hook.
					abortSignal: abort.signal,
				};
				// R-ET208: an uncancellable task type (heartbeat, consolidation) never takes an
				// external route.
				if (this.config.externalTurnDeps && !isUncancellableTaskType(task.type)) {
					const wakeup = eventWakeup;
					const scopeThreadId = threadId;
					taskTurn = createTaskExternalTurn({
						deps: this.config.externalTurnDeps,
						db: this.ctx.db,
						siteId: this.ctx.siteId,
						logger: this.ctx.logger,
						task,
						ownerUserId: ownership.ownerUserId,
						triggerMessageId: wakeupMessageId,
						stopSignal: abort.signal,
						releaseSignal: releaseAbort.signal,
						// The native run's caller-fs scope (createCallerFs): thread, task, operator.
						fileReadScope: () =>
							resolveReadScope(this.ctx.db, {
								threadId: scopeThreadId,
								taskId: task.id,
								operatorUserId: this.operatorUserId,
							}),
						leaseId,
						// An external event turn carries its intake: folded (and its claims
						// acknowledged) before the wake is assembled, so nothing replays it.
						...(wakeup && {
							beforeAssemble: () => {
								wakeup.fold(Number.MAX_SAFE_INTEGER);
							},
						}),
					});
					loopConfig.externalTurn = taskTurn.hook;
					const turn = taskTurn;
					const info = this.runningTasks.get(task.id);
					if (info) info.external = () => turn.external();
				}

				// Inject platform tools if resolver is available
				if (this.config.platformToolResolver) {
					const platformTools = this.config.platformToolResolver(threadId);
					if (platformTools.length > 0) {
						loopConfig.platformTools = platformTools;
					}
				}

				// Inject connector-authored instructions for connector-bound threads
				if (this.config.platformInstructionsResolver) {
					loopConfig.platformInstructions = this.config.platformInstructionsResolver(threadId);
				}

				// #697: a workspace-bound firing gets the session's client tools, the
				// same resolution the interactive message path performs. The firing
				// host is not pinned to the workspace host: with no local connection
				// the tools resolve from synced session rows or the workspace
				// advertisement and their calls relay to the session host. #805: a
				// firing with no workspace resolves too: the registry offers it the
				// owner's live satellites (addressed by `target`) and no session
				// prompts, since no session serves its thread.
				if (this.config.clientToolResolver) {
					const session = workspaceSession ?? this.config.clientToolResolver(threadId);
					if (session.clientTools && session.clientTools.size > 0) {
						loopConfig.clientTools = session.clientTools;
						loopConfig.connectionId = session.connectionId;
					}
					if (session.systemPromptAddition !== undefined) {
						// Keep the task's own errand instructions alongside the session's.
						loopConfig.systemPromptAddition = loopConfig.systemPromptAddition
							? `${loopConfig.systemPromptAddition}\n\n${session.systemPromptAddition}`
							: session.systemPromptAddition;
					}
					if (session.frozenSessionPrompt !== undefined) {
						loopConfig.frozenSessionPrompt = session.frozenSessionPrompt;
						loopConfig.frozenSessionPromptConnectionId = session.frozenSessionPromptConnectionId;
					}
				}

				const agentLoop = this.agentLoopFactory(loopConfig);
				if (task.claimed_at) {
					recordSchedulerClaimDelay(Date.now() - new Date(task.claimed_at).getTime(), {
						type: task.type,
					});
				}

				const tracer = getTracer();
				rootSpan = tracer.startSpan("scheduler.execute-task", {
					attributes: {
						"task.id": task.id,
						"task.type": task.type,
						"task.trigger_spec": task.trigger_spec ?? "",
						"thread.id": loopConfig.threadId,
					},
				});

				let result: Awaited<ReturnType<typeof agentLoop.run>>;
				// Emit "thinking" so WebSocket clients (web UI / TUI) watching this
				// thread show an active indicator while a scheduler-driven wakeup
				// (event, cron, deferred) runs its agent loop. Without this the web
				// UI shows the thread as idle for event wakeups, since the scheduler
				// path never went through the web/relay status:forward emitters (#42).
				activeThreadId = loopConfig.threadId;
				// Released in the `finally` below, however the run ends (#955).
				releaseWakes = holdBackgroundWakes(this.ctx.db, activeThreadId);
				statusRun = startThreadRun(this.ctx.db, this.ctx.eventBus, activeThreadId);
				statusRun.thinking();
				try {
					const loop = context.with(trace.setSpan(context.active(), rootSpan), () =>
						agentLoop.run(),
					);
					let validations: Promise<void> | undefined;
					let loopFailed = false;
					let validationDeadline = Infinity;
					if (task.type === "heartbeat" && !this.heartbeatValidationActive) {
						this.heartbeatValidationActive = true;
						validations = runHeartbeatValidations(
							this.ctx.db,
							{ siteId: this.ctx.siteId, logger: this.ctx.logger, taskId: task.id },
							() =>
								!loopFailed &&
								performance.now() < validationDeadline &&
								this.running &&
								!this.intakePaused &&
								verifyLeaseStillHeld(this.ctx.db, task.id, this.ctx.siteId, leaseId).held,
						).finally(() => {
							this.heartbeatValidationActive = false;
						});
					}
					try {
						result = await loop;
					} catch (error) {
						loopFailed = true;
						throw error;
					} finally {
						// Keep the lease through cleanup, but do not keep a finished
						// heartbeat busy while advisory work drains a large backlog.
						// The cooperative deadline is checked between pages; an
						// unfinished check keeps its previous cadence/progress.
						validationDeadline = performance.now() + 250;
						await validations;
					}
				} catch (err) {
					rootSpan.recordException(err instanceof Error ? err : new Error(String(err)));
					rootSpan.addEvent("bound.scheduler.outcome", {
						"scheduler.outcome": "hard_failed",
					});
					rootSpan.setStatus({
						code: SpanStatusCode.ERROR,
						message: err instanceof Error ? err.message : String(err),
					});
					throw err;
				}

				// #1085 R-ET194: a released external turn writes nothing (no status, result,
				// run_count or failure count); the occurrence that resumes it, or eviction, ends
				// it. A native run ends exactly as before.
				if (result.externalTurn?.kind === "released") {
					schedulerOutcome = "released";
					rootSpan.addEvent("bound.scheduler.outcome", { "scheduler.outcome": "released" });
					return;
				}

				// Verify lease_id still matches
				const currentTask = this.ctx.db
					.query("SELECT lease_id FROM tasks WHERE id = ?")
					.get(task.id) as { lease_id: string | null } | undefined;

				if (currentTask?.lease_id === leaseId) {
					const resultStr = JSON.stringify(result);
					const completedAt = new Date().toISOString();

					// An error can be blank, so only its absence means that the run succeeded (#1018).
					if (result.error !== undefined) {
						const error = failureText(result.error);
						rootSpan.addEvent("bound.scheduler.outcome", { "scheduler.outcome": "soft_failed" });
						rootSpan.setStatus({ code: SpanStatusCode.ERROR, message: error });
						schedulerOutcome = "soft_failed";
						this.ctx.logger.warn("[scheduler] Task soft-failed", {
							taskId: task.id,
							triggerSpec: task.trigger_spec,
							type: task.type,
							error,
							messagesCreated: result.messagesCreated,
							toolCallsMade: result.toolCallsMade,
						});

						const newConsecutiveFailures =
							finishRun(result, () =>
								this.persistTaskFailure(task, leaseId, error, {
									kind: "soft error",
									result: resultStr,
									completedAt,
									mayHaveRun: result.mayHaveRun === true,
								}),
							) ?? null;
						if (newConsecutiveFailures === null) {
							schedulerOutcome = "lease_lost";
							rootSpan.addEvent("bound.scheduler.outcome", {
								"scheduler.outcome": "lease_lost",
							});
							return;
						}
						if (newConsecutiveFailures === task.alert_threshold) {
							this.triggerFailureAdvisory(task, error, newConsecutiveFailures);
						}
					} else {
						const db = this.ctx.db;
						const siteId = this.ctx.siteId;
						let nextRunAt: string | null = null;
						const writeCompletion = () =>
							withTx(
								db,
								() => {
									// Computed in the write, so a retried write re-arms from when it lands.
									nextRunAt =
										task.type === "event"
											? getEventNextRunAt(db, { ...task, thread_id: threadId }, true, 0)
											: (getCronNextRunAt(task, this.ctx.logger, "completion") ??
												getHeartbeatNextRunAt(task, this.lastUserInteractionAt, this.ctx.logger));
									// An event listener with no pending intake is still re-armed, but without a timer.
									const rearm = task.type === "event" || nextRunAt !== null;
									// A recurring result and its re-arm must share one outbox entry:
									// a peer's LWW reducer drops a second write with the same modified_at.
									// Check status as well as lease so a heartbeat-timeout eviction stays sticky.
									// #1058: a cancel deferred until this run ended is part of the same row
									// change, so no peer can receive the re-armed row without it.
									const cancel = deferredCancelUpdates(db, siteId, task.id);
									const written = updateRowIf(
										db,
										"tasks",
										task.id,
										{ status: "running", lease_id: leaseId, deleted: 0 },
										{
											status: rearm ? "pending" : "completed",
											result: resultStr,
											error: "",
											run_count: (task.run_count ?? 0) + 1,
											last_run_at: completedAt,
											consecutive_failures: 0,
											...(rearm && {
												next_run_at: nextRunAt,
												claimed_by: null,
												claimed_at: null,
												lease_id: null,
											}),
											...cancel,
										},
										siteId,
									);
									if (written && cancel) settleDeferredCancel(db, siteId, task.id);
									return written;
								},
								{ immediate: true },
							);
						const wrote = await this.retryCompletionWrite(
							task.id,
							leaseId,
							() => finishRun(result, writeCompletion) ?? false,
						);

						if (!wrote) {
							schedulerOutcome = "lease_lost";
							rootSpan.addEvent("bound.scheduler.outcome", { "scheduler.outcome": "lease_lost" });
							this.ctx.logger.warn(
								"[scheduler] Completion update skipped — task no longer running (likely evicted)",
								{ taskId: task.id, triggerSpec: task.trigger_spec, type: task.type },
							);
						} else {
							rootSpan.addEvent("bound.scheduler.outcome", { "scheduler.outcome": "completed" });
							rootSpan.setStatus({ code: SpanStatusCode.OK });
							schedulerOutcome = "completed";
							// #1078: the run of failures is over, on whichever host it ends.
							try {
								closeTaskFailureAdvisory(db, siteId, task.id, {
									// Connectivity failures file no advisory, so there is none to close elsewhere.
									mayExist:
										(task.consecutive_failures ?? 0) >= (task.alert_threshold ?? 1) &&
										!isConnectivityFailure(task.error ?? ""),
									eventBus: this.ctx.eventBus,
								});
							} catch (advisoryError) {
								this.ctx.logger.warn("[scheduler] Failed to close task failure advisory", {
									taskId: task.id,
									error: formatError(advisoryError),
								});
							}
							this.ctx.logger.info("[scheduler] Task completed", {
								taskId: task.id,
								triggerSpec: task.trigger_spec,
								type: task.type,
								nextRunAt,
								messagesCreated: result.messagesCreated,
								toolCallsMade: result.toolCallsMade,
								filesChanged: result.filesChanged,
							});
						}
					}
				} else {
					schedulerOutcome = "lease_lost";
					rootSpan.addEvent("bound.scheduler.outcome", {
						"scheduler.outcome": "lease_lost",
					});
				}

				// Fire-and-forget: generate a proper thread title (replaces the
				// null placeholder set during thread creation).
				if (this.config.generateTitle) {
					this.config
						.generateTitle(threadId)
						.catch((err) =>
							this.ctx.logger.warn(`Title generation failed for thread ${threadId}: ${err}`),
						);
				}
			} catch (error) {
				const errorMsg = failureText(error);

				this.ctx.logger.error("[scheduler] Task hard-failed", {
					taskId: task.id,
					triggerSpec: task.trigger_spec,
					type: task.type,
					error: errorMsg,
				});

				// An external wake may have gone out: never rerun this occurrence.
				const mayHaveRun =
					taskTurn?.external() === true ||
					(error as { mayHaveRun?: unknown } | null)?.mayHaveRun === true;
				if (mayHaveRun && releaseAbort.signal.aborted) {
					// #1085 R-ET194: an external turn released, so nothing is written.
					schedulerOutcome = "released";
					return;
				}
				let newConsecutiveFailures: number | null;
				try {
					// A wake may be live: mark nothing, retire nothing (as a hook that threw).
					newConsecutiveFailures =
						finishRun({ mayHaveRun }, () =>
							this.persistTaskFailure(task, leaseId, errorMsg, {
								kind: "hard error",
								mayHaveRun,
							}),
						) ?? null;
				} catch (persistError) {
					// The row keeps this run's lease; eviction ends it once heartbeats stop.
					this.ctx.logger.error("[scheduler] Task failure not recorded", {
						taskId: task.id,
						error: formatError(persistError),
					});
					return;
				}
				if (newConsecutiveFailures !== null) {
					if (newConsecutiveFailures === task.alert_threshold) {
						this.triggerFailureAdvisory(task, errorMsg, newConsecutiveFailures);
					}

					// Persist alert message per R-E15
					if (task.thread_id) {
						try {
							const now = new Date().toISOString();
							// The in-memory task still holds the claim-time instant, even
							// if its next firing was already persisted above.
							const firingKey = computeFiringKey(task.id, task.next_run_at);
							const alertId = firingKey
								? deriveFiringArtifactId(firingKey, "failalert")
								: randomUUID();
							// A peer that failed the same firing already wrote this alert
							// (same deterministic id); skip instead of colliding (#445).
							if (!firingKey || findMessageById(this.ctx.db, alertId) === null)
								insertMessageRow(
									this.ctx.db,
									{
										// Firing-key convergence (#46): a split-brain double-dispatch
										// that fails on both hosts derives the same alert id, so the
										// "Task failed" rows LWW-collapse to one instead of doubling.
										// Random fallback for event firings (no scheduled instant).
										id: alertId,
										thread_id: task.thread_id,
										role: "alert",
										content: `Task ${task.id} failed: ${errorMsg}`,
										model_id: null,
										tool_name: null,
										created_at: now,
										modified_at: now,
										host_origin: this.ctx.siteId,
										deleted: 0,
										exit_code: null,
										metadata: null,
									},
									this.ctx.siteId,
								);
						} catch (alertError) {
							this.ctx.logger.error("Failed to persist task failure alert", {
								error: alertError instanceof Error ? alertError.message : String(alertError),
							});
						}
						// #343: aggregate the alert into a friction signature so the same
						// defect across many threads lands on one advisory.
						reportFriction(this.ctx.db, {
							source: "task_failure_alert",
							message: `Task failed: ${errorMsg}`,
							siteId: this.ctx.siteId,
							threadId: task.thread_id,
							eventBus: this.ctx.eventBus,
							impact: "The task run failed; the scheduler retries or reschedules it.",
							logger: this.ctx.logger,
						});
					}
				} else {
					schedulerOutcome = "lease_lost";
				}
			} finally {
				releaseWakes?.();
				if (rootSpan) rootSpan.end();
				const metricAttributes = { outcome: schedulerOutcome, type: task.type };
				recordAgentOperationalMetric("scheduler", metricAttributes);
				recordSchedulerExecutionDuration(performance.now() - executionStartedAt, metricAttributes);
				this.runningTasks.delete(task.id);
				// #1055: a cancel deferred until this run ended and not already written
				// with its end (#1058; e.g. the lease was lost) lands here, so an event
				// already queued cannot start another run before a tick.
				try {
					applyDeferredCancel(this.ctx.db, this.ctx.siteId, task.id);
				} catch (err) {
					this.ctx.logger.warn("[scheduler] Deferred cancel not applied at run end", {
						taskId: task.id,
						error: err instanceof Error ? err.message : String(err),
					});
				}
				// Clear the local indicator after persisting the outcome, unless a turn is
				// still live on the thread (#981). Remote watchers observe the task row
				// through sync instead.
				statusRun?.end();
				if (activeThreadId !== undefined && hasPending(this.ctx.db, activeThreadId)) {
					this.ctx.eventBus.emit("notify:enqueued", { thread_id: activeThreadId });
				}
			}
		});
	}

	/**
	 * Whether this host may claim `task` for an event. Pending intake exists only
	 * here, so a scheduled retry instant must not hand it to a rendezvous peer.
	 */
	private canClaimEventTask(task: Task, logDecline = true): boolean {
		const holdsIntake =
			task.thread_id !== null && countPendingIntakeDurableWork(this.ctx.db, task.thread_id) > 0;
		const candidate = holdsIntake ? { ...task, next_run_at: null } : task;
		if (!shouldDispatchHere(this.ctx.db, candidate, this.ctx.hostName, this.ctx.siteId)) {
			return false;
		}
		// Capability-gated claim (chain BEGINNING fix): never claim an
		// inference-bearing task this host cannot resolve a model for. The
		// injected validator closes over the LOCAL ModelRouter, so this is a
		// per-host self-check — a backend-less hub whose empty model_hint
		// resolves to an unservable default declines the claim and leaves the
		// task pending for a capable host (or the durable-intake drain) rather
		// than claiming it and burning the failure budget. Validate the
		// EFFECTIVE model: an empty/"default" hint resolves to the host's
		// default inside the validator, so it is checked here too (unlike the
		// run-time validator at phase3Run, which short-circuits on a falsy
		// hint and so never caught this case). Event firings have no HRW
		// rendezvous, so a self-decline cannot deadlock a sole capable host.
		if (!this.config.modelValidator) return true;
		// A task that opted into fallback claims when any candidate in its
		// model's fallback chain resolves here; the run re-derives the choice.
		const { validation } = validateTaskModelWithFallback(
			this.ctx.db,
			task,
			this.config.modelValidator,
		);
		if (!validation.ok && logDecline) {
			this.ctx.logger.info(
				"[scheduler] Declining event-task claim: model unresolvable on this host",
				{
					taskId: task.id,
					triggerSpec: task.trigger_spec,
					modelHint: task.model_hint ?? "",
					error: validation.error,
				},
			);
		}
		return validation.ok;
	}

	// Event handler to be called when an event is emitted
	onEvent(eventType: string, _payload: unknown): void {
		// Draining for a restart (#530): leave event tasks pending for the next process.
		if (this.intakePaused) return;
		if (this.eventDepth >= MAX_EVENT_DEPTH) {
			this.ctx.logger.warn("Max event depth exceeded");
			return;
		}

		this.eventDepth++;

		try {
			// Matches both the raw key and the legacy JSON trigger shape the
			// `task` tool stored before #343, so pre-existing rows still fire.
			const eventTasks = listEventTasksByTrigger(this.ctx.db, eventType, ["pending"]);

			for (const task of eventTasks) {
				// Claiming now would beat a peer's takeover that has not synced yet (#942).
				const waiting = this.startupDeliveries.has(task.id);
				if ((waiting || findInterruption(task.error)) && this.isStartupHeld()) {
					this.heldEvents.add(eventType);
					continue;
				}
				// The next ticks deliver these one at a time, along with this event.
				if (
					waiting &&
					task.next_run_at === null &&
					task.thread_id !== null &&
					countPendingIntakeDurableWork(this.ctx.db, task.thread_id) > 0 &&
					(task.consecutive_failures ?? 0) < MAX_EVENT_TASK_FAILURE_BACKOFFS
				) {
					continue;
				}
				if (!this.canClaimEventTask(task)) continue;
				{
					const claimedAt = new Date().toISOString();
					// CAS: only claim if still pending (prevents duplicate event execution)
					const txFn = this.ctx.db.transaction(() => {
						const version = nextTaskVersion(this.ctx.db, task.id);
						const before = readTaskRowForWrite(this.ctx.db, task.id);
						const result = this.ctx.db
							.query(
								"UPDATE tasks SET status = 'claimed', claimed_by = ?, claimed_at = ?, modified_at = ? WHERE id = ? AND status = 'pending'", // outbox-routed: logTaskCasWrite follows the CAS UPDATE in this transaction (post-eviction reclaim)
							)
							.run(this.ctx.siteId, claimedAt, version, task.id);
						if (result.changes > 0 && before) {
							// Full row and keys for the successful claim
							return logTaskCasWrite(this.ctx.db, this.ctx.siteId, before, version, "claim");
						}
						return null;
					});

					if (txFn.immediate() && this.isStartupHeld()) this.claimedDuringHold.add(task.id);
				}
			}
		} finally {
			this.eventDepth--;
		}
	}

	private triggerFailureAdvisory(task: Task, error: string, consecutiveFailures: number): void {
		// #67: suppress advisories for environmental connectivity failures. A host
		// disconnected from the internet fails every remote-model task at once, which
		// would otherwise file one unactionable "task failed N times" advisory per
		// task — a flood. The failure remains recorded on the task row; only the
		// redundant advisory is skipped, and it self-resolves when connectivity returns.
		if (isConnectivityFailure(error)) {
			this.ctx.logger.info(
				"[scheduler] Suppressing failure advisory for connectivity-class error (#67)",
				{ taskId: task.id, consecutiveFailures, error: error.slice(0, 200) },
			);
			return;
		}
		try {
			raiseTaskFailureAdvisory(
				this.ctx.db,
				this.ctx.siteId,
				{ id: task.id, thread_id: task.thread_id ?? null },
				{
					title: `Task has failed ${consecutiveFailures} times consecutively`,
					detail: `Task ${task.id} has failed ${consecutiveFailures} consecutive times. Latest error: ${error.slice(0, 500)}`,
					action: "Review the task configuration, model availability, and error details.",
					impact:
						"Scheduled task is not completing. Cron tasks will continue retrying on schedule.",
					evidence: JSON.stringify({
						taskId: task.id,
						consecutiveFailures,
						error: error.slice(0, 500),
					}),
				},
				this.ctx.eventBus,
			);
		} catch (advisoryError) {
			this.ctx.logger.error("[scheduler] Failed to create task failure advisory", {
				error: formatError(advisoryError),
				taskId: task.id,
			});
		}
		// #343: terminal task failure is friction too; the signature is the error
		// text, so every task failing on one defect shares an entry.
		reportFriction(this.ctx.db, {
			source: "task_failure_threshold",
			message: `Task failed repeatedly: ${error}`,
			siteId: this.ctx.siteId,
			threadId: task.thread_id ?? null,
			eventBus: this.ctx.eventBus,
			impact: "A scheduled task keeps failing; cron tasks keep retrying on schedule.",
			logger: this.ctx.logger,
		});
	}

	// Get current quiescence-adjusted poll interval using 4-tier graduated table
	getEffectivePollInterval(): number {
		const baseInterval = this.config.basePollIntervalMs ?? POLL_INTERVAL;

		// Check if any pending tasks have no_quiescence set. A held resume does not
		// count: every tick looks for its thread row, at any rate (#982).
		const noQuiescenceTasks = this.ctx.db
			.query(
				`SELECT COUNT(*) as count FROM tasks WHERE status = 'pending' AND no_quiescence = 1
				 AND id NOT IN (SELECT value FROM json_each(?))`,
			)
			.get(this.heldResumesJson()) as { count: number } | null;

		// If any task requires immediate attention, use base interval
		if (noQuiescenceTasks && noQuiescenceTasks.count > 0) {
			return baseInterval;
		}

		// Compute quiescence multiplier using the shared helper
		const multiplier = computeQuiescenceMultiplier(this.lastUserInteractionAt);

		return baseInterval * multiplier;
	}
}

import type { Database } from "bun:sqlite";
import {
	dangerouslyExecuteRawWrite,
	findOldestUnackedLocalChangeForRow,
	findTaskById,
	findTaskClaimById,
	findTaskIdAndStatusById,
	findTaskIdById,
	hasSyncRecoveryObligation,
	insertRow,
	listHostsWithLiveness,
	listSyncState,
	updateRow,
} from "@bound/core";
import type { Task } from "@bound/shared";
import { BOUND_NAMESPACE, deterministicUUID, formatError, SYSTEM_TASK_OWNER } from "@bound/shared";

/** How long each host is offered a due firing before the next one is. */
const RESUME_OFFER_MS = 5 * 60 * 1000;

/**
 * When `task`'s offer window opens: `next_run_at`, or the latest completion of
 * a `depends_on` task when that is later. A dependency-gated task keeps the
 * `next_run_at` stamped at creation, so measuring turns from it alone would
 * count the hours spent waiting on the dependency as turns every candidate
 * already had. The dependency's `last_run_at` (falling back to `modified_at`)
 * is synced, so every peer computes the same instant.
 */
function offerStartMs(db: Database, task: Task): number {
	let start = Date.parse(task.next_run_at ?? "");
	for (const depId of parseDependencyIds(task) ?? []) {
		const dep = findTaskById(db, depId);
		const completedAt = Date.parse(dep?.last_run_at ?? dep?.modified_at ?? "");
		if (completedAt > start) start = completedAt;
	}
	return start;
}

/** How long `task`'s offer window has been open, or 0 when not yet due or it has no instant. */
function firingOverdueMs(db: Database, task: Task): number {
	return Math.max(0, Date.now() - offerStartMs(db, task)) || 0;
}

/**
 * The host that should run a due scheduled firing. The rendezvous order applies,
 * moving on every {@link RESUME_OFFER_MS} of `overdueMs` (measured from
 * {@link offerStartMs}): a host that cannot run the firing (no thread row for a
 * usage-limit resume, #974; no route to the task's model, #1103) stays silent,
 * so no peer can tell that it passed. The first turn must stay equal to
 * {@link selectFiringHost}, which older builds use for every turn; otherwise
 * both builds, or neither, would pick the firing.
 */
function selectResumeHost(
	firingKey: string,
	candidates: FiringCandidateHost[],
	overdueMs: number,
): string | null {
	let skip = Math.floor(overdueMs / RESUME_OFFER_MS) % candidates.length;
	let left = candidates;
	for (; skip > 0; skip--) {
		const passed = selectFiringHost(firingKey, left);
		left = left.filter((host) => host.siteId !== passed);
	}
	return selectFiringHost(firingKey, left);
}

/**
 * Deterministic idempotency key for a single task firing, stable across hosts.
 *
 * Two hosts that race the same pending row both read the same `(id, next_run_at)`
 * snapshot — that pair IS the firing they collide on — so they compute the same
 * key and (via {@link deriveFiringWakeupIds}) the same synthetic-wakeup message
 * ids. The two wakeup triplets they each insert then LWW-collapse to one set on
 * sync, bounding the blast radius of a split-brain double-dispatch (#46) to wasted
 * inference rather than a doubled, interleaved wakeup structure in the thread.
 *
 * `scheduledRunAt` is the task's `next_run_at` at claim time — the due instant,
 * before `rescheduleHeartbeat` / `rescheduleCronTask` advances it at completion.
 * The claim CAS (`pending → claimed → running`) never touches `next_run_at`, so
 * the value in the `runTask` snapshot is still the scheduled instant.
 *
 * Returns `null` when there is no scheduled instant to key on (event tasks carry
 * `next_run_at = NULL`); callers fall back to random ids — i.e. current behavior —
 * for those firings.
 *
 * Note: this converges the persisted *effect* of a double-dispatch; it does not
 * prevent the second run. Leaderless exactly-once dispatch needs consensus over
 * claims, which is tracked separately (#46). Idempotent effects are the
 * topology-independent half of that fix.
 */
export function computeFiringKey(taskId: string, scheduledRunAt: string | null): string | null {
	if (!scheduledRunAt) {
		return null;
	}
	return `firing:${taskId}:${scheduledRunAt}`;
}

export interface FiringWakeupIds {
	wakeupMessageId: string;
	toolCallMessageId: string;
	toolResultMessageId: string;
	toolUseId: string;
}

/**
 * Derive the deterministic ids for the synthetic wakeup triplet
 * (developer notice → assistant `tool_call` → `tool_result`) from a firing key.
 *
 * `toolUseId` keeps the `tooluse_` prefix + 22-char body shape the random path
 * produced, within the `[a-zA-Z0-9_-]` charset (and ≤ 64-char length) every
 * supported provider accepts — see the cross-provider tool_use portability note
 * in CONTRIBUTING.md.
 */
export function deriveFiringWakeupIds(firingKey: string): FiringWakeupIds {
	return {
		wakeupMessageId: deterministicUUID(BOUND_NAMESPACE, `${firingKey}:wakeup`),
		toolCallMessageId: deterministicUUID(BOUND_NAMESPACE, `${firingKey}:toolcall`),
		toolResultMessageId: deterministicUUID(BOUND_NAMESPACE, `${firingKey}:toolresult`),
		toolUseId: `tooluse_${deterministicUUID(BOUND_NAMESPACE, `${firingKey}:tooluse`)
			.replace(/-/g, "")
			.slice(0, 22)}`,
	};
}

/**
 * Derive a deterministic message id for one *other* per-firing artifact (beyond
 * the wakeup triplet) from a firing key — the quiescence note the scheduler
 * appends at wakeup, the alert it persists on a hard failure, etc.
 *
 * Same convergence property as {@link deriveFiringWakeupIds}: two hosts racing
 * the same firing derive the same `(firing key, artifact)` id, so the rows they
 * each insert LWW-collapse to one on sync rather than doubling in the thread.
 * The `artifact` suffix keeps these distinct from the triplet ids and from each
 * other within a single firing. Callers fall back to a random id when the firing
 * has no scheduled instant to key on (event tasks).
 */
export function deriveFiringArtifactId(firingKey: string, artifact: string): string {
	return deterministicUUID(BOUND_NAMESPACE, `${firingKey}:${artifact}`);
}

/** A host eligible to dispatch a firing, identified by its synced `hosts` row. */
export interface FiringCandidateHost {
	siteId: string;
	hostName: string;
}

/**
 * Leaderless rendezvous (highest-random-weight) selection of the single host
 * that should dispatch a given firing.
 *
 * Each host scores every candidate as `deterministicUUID(firingKey:siteId)` and
 * the highest score wins. Because the firing key and the candidate set are both
 * synced cluster state, every host that observes the same inputs computes the
 * same winner with no coordination round-trip — two dispatchers working a
 * single-track 交換駅 off the same 運行図, each deriving the identical passing
 * assignment without speaking. They only diverge when their views of the inputs
 * diverge (a real partition / clock skew), where dispatch degrades cleanly back
 * to the firing-key idempotency backstop (#46).
 *
 * HRW (vs. modulo-hashing the key onto a host index) keeps the assignment stable
 * under membership churn: when a host leaves, only the firings it owned move, and
 * they redistribute deterministically across the survivors rather than reshuffling
 * the whole map. The UUID string compare is a total order; the explicit `<`/`>`
 * tie-break on `siteId` keeps selection deterministic even in the (astronomically
 * unlikely) event of equal scores.
 *
 * Returns the winning `siteId`, or `null` when there are no candidates.
 */
export function selectFiringHost(
	firingKey: string,
	candidates: FiringCandidateHost[],
): string | null {
	let winnerSiteId: string | null = null;
	let winnerScore = "";
	for (const { siteId } of candidates) {
		const score = deterministicUUID(BOUND_NAMESPACE, `${firingKey}:${siteId}`);
		if (
			winnerSiteId === null ||
			score > winnerScore ||
			(score === winnerScore && siteId > winnerSiteId)
		) {
			winnerSiteId = siteId;
			winnerScore = score;
		}
	}
	return winnerSiteId;
}

/**
 * Liveness window for firing-key rendezvous candidacy. A host is a dispatch
 * candidate only when its heartbeat-maintained `modified_at` (falling back to
 * `online_at`) is fresh within this window — mirrors the client-session window
 * in `delegation.ts` and `relay-router`'s `STALE_THRESHOLD_MS`.
 */
const FIRING_HOST_STALE_MS = 5 * 60 * 1000; // 5 minutes

/**
 * How long a locally authored `tasks` change may sit unacknowledged by the
 * peer before the rendezvous stops deferring to a remote winner (#592). A
 * healthy drain confirms within seconds; past this window the remote winner
 * has evidently never seen the row (inbound heartbeats can stay fresh while
 * the outbound changelog drain is stalled), so stepping aside would strand the
 * firing in `pending`.
 */
const FIRING_OUTBOUND_ACK_GRACE_MS = 2 * 60 * 1000; // 2 minutes

/**
 * True when this host authored a change to `taskId` that the sync peer on the
 * path to `winnerSiteId` has not confirmed within `graceMs`.
 *
 * The peer watermark is the winner's own `sync_state.last_confirmed` when the
 * winner is a direct peer (hub view of a spoke); otherwise the minimum across
 * all direct peers (a spoke reaches another spoke only through its hub). Any
 * pending gap on that path makes the result unreplicated even without a retained
 * task entry: deletion can erase the evidence needed to apply the grace window.
 * Without a gap, no local authorship in the unacked tail means replicated.
 */
export function hasUnreplicatedLocalTaskChange(
	db: Database,
	taskId: string,
	siteId: string,
	winnerSiteId: string,
	graceMs: number = FIRING_OUTBOUND_ACK_GRACE_MS,
	now: number = Date.now(),
): boolean {
	const peers = listSyncState(db);
	const direct = peers.find((p) => p.peer_site_id === winnerSiteId);
	if (hasSyncRecoveryObligation(db, direct?.peer_site_id)) return true;
	if (peers.length === 0) return false;
	// HLCs are lexically ordered strings, so the minimum is a string compare.
	let watermark = direct ? direct.last_confirmed : peers[0].last_confirmed;
	if (!direct) {
		for (const peer of peers) {
			if (peer.last_confirmed < watermark) watermark = peer.last_confirmed;
		}
	}
	const unacked = findOldestUnackedLocalChangeForRow(db, "tasks", taskId, siteId, watermark);
	if (!unacked) return false;
	const writtenAt = new Date(unacked.timestamp).getTime();
	if (Number.isNaN(writtenAt)) return true;
	return writtenAt <= now - graceMs;
}

/**
 * Per-host dispatch gate: `canRunHere` AND (when this firing has a schedule key)
 * the rendezvous winner.
 *
 * This is the leaderless coordination layer for singleton dispatch (#46). The
 * firing-key idempotency keys converge the *persisted effects* of a double
 * dispatch after the fact; this gate avoids the double dispatch in the first
 * place during normal operation, where every live host shares the same `hosts`
 * view and so agrees on one winner. It does NOT claim exactly-once under a
 * partition — when views diverge, two hosts can each believe they won, and the
 * idempotency backstop is what bounds the blast radius there. Eliminating the
 * partition case is consensus, tracked separately.
 *
 * Degradation is deliberate:
 * - Event firings carry `next_run_at = NULL` → no firing key → no rendezvous;
 *   returns the bare `canRunHere` verdict (event intake is hub-affined and
 *   idempotency-keyed elsewhere).
 * - A lone live host (or only this host) → no contention → runs.
 * - This host is ALWAYS a candidate even if the `hosts` table hasn't caught up
 *   to its own registration — a host knows it is live. A peer that is
 *   fresh-in-table but already dead, or that declines, holds the firing only
 *   for its turn: the winner moves on every {@link RESUME_OFFER_MS}
 *   ({@link selectResumeHost}). The turn clock starts at
 *   `max(next_run_at, latest dependency completion)` ({@link offerStartMs}),
 *   so a `depends_on` chain gives every candidate a full turn after the
 *   dependency completes. A task held back by budget deferral or cluster
 *   downtime still measures from `next_run_at`, so an unroutable host can
 *   spend one attempt before retry backoff moves `next_run_at` forward.
 * - A host that reads the turn boundary a sync round ahead of a peer can
 *   enqueue a duplicate `task_fire`; firing-key idempotency collapses its
 *   effects.
 *
 * Candidates are the live hosts that are THEMSELVES eligible for this task
 * (`canRunHere` evaluated against each peer's host_name/site_id), so a
 * host-pinned task rendezvouses only over the hosts its affinity admits.
 *
 * `canResolveHere` reports whether this host can currently resolve the task's
 * model. Peers cannot see that, so a host that cannot declines its turn
 * silently and the next candidate's turn comes after {@link RESUME_OFFER_MS}
 * (#1103). Once every candidate has had a turn, the winner fires regardless,
 * so a model no host can resolve fails with its resolution error instead of
 * leaving the task pending.
 *
 * Candidacy reads inbound freshness only, so an asymmetric stall (peer
 * heartbeats arriving, local outbound drain wedged) can name a remote winner
 * that has never received this host's write to the task row. When this host
 * authored a task change the winner's sync path has not confirmed past
 * `ackGraceMs`, the firing falls back to local dispatch
 * ({@link hasUnreplicatedLocalTaskChange}); firing-key idempotency bounds the
 * blast radius if sync recovers and the winner also fires.
 */
export function shouldDispatchHere(
	db: Database,
	task: Task,
	hostName: string,
	siteId: string,
	staleMs: number = FIRING_HOST_STALE_MS,
	ackGraceMs: number = FIRING_OUTBOUND_ACK_GRACE_MS,
	canResolveHere: () => boolean = () => true,
): boolean {
	if (!canRunHere(db, task, hostName, siteId)) {
		return false;
	}

	const firingKey = computeFiringKey(task.id, task.next_run_at);
	if (firingKey === null) {
		// No scheduled instant to key on (event firing) — rely on canRunHere +
		// intake affinity + the idempotency backstop, exactly as before HRW.
		return true;
	}

	const cutoff = Date.now() - staleMs;
	const rows = listHostsWithLiveness(db);

	const candidates: FiringCandidateHost[] = [];
	const seen = new Set<string>();
	for (const row of rows) {
		if (seen.has(row.site_id)) continue;
		const ts = row.modified_at ?? row.online_at;
		if (!ts || new Date(ts).getTime() < cutoff) continue;
		const peerHostName = row.host_name ?? row.site_id;
		// Only hosts that pass this task's own affinity/dependency gate contend.
		if (!canRunHere(db, task, peerHostName, row.site_id)) continue;
		seen.add(row.site_id);
		candidates.push({ siteId: row.site_id, hostName: peerHostName });
	}

	// This host knows it is live even if its hosts row lags or is missing.
	if (!seen.has(siteId)) {
		candidates.push({ siteId, hostName });
	}

	if (candidates.length <= 1) {
		return true;
	}

	const overdueMs = firingOverdueMs(db, task);
	const winner = selectResumeHost(firingKey, candidates, overdueMs);
	if (winner === null) return true;
	if (
		winner !== siteId &&
		!hasUnreplicatedLocalTaskChange(db, task.id, siteId, winner, ackGraceMs)
	) {
		return false;
	}
	return canResolveHere() || overdueMs >= candidates.length * RESUME_OFFER_MS;
}

// Cron expression parser - supports basic 5-field cron: minute hour day month weekday
// Returns the next execution time
function parseCron(cronExpr: string, from: Date = new Date()): Date {
	const fields = cronExpr.trim().split(/\s+/);
	if (fields.length !== 5) {
		throw new Error(`Invalid cron expression: expected 5 fields, got ${fields.length}`);
	}

	const [minuteStr, hourStr, dayStr, monthStr, weekdayStr] = fields;

	// Parse each field into a set of valid values
	const minute = parseCronField(minuteStr, 0, 59);
	const hour = parseCronField(hourStr, 0, 23);
	const day = parseCronField(dayStr, 1, 31);
	const month = parseCronField(monthStr, 1, 12);
	const weekday = parseCronField(weekdayStr, 0, 6);
	const dayWildcard = dayStr === "*";
	const weekdayWildcard = weekdayStr === "*";

	// Find the next matching time.
	//
	// Cron expressions are interpreted in UTC. We use UTC getters/setters throughout
	// so that a given cron spec fires at the same wall-clock UTC moment regardless of
	// host timezone — critical for multi-host cluster deployment and for consistency
	// with all other timestamps in the system (outcomes, messages, task metadata all
	// serialize as UTC via toISOString()).
	const next = new Date(from);
	next.setUTCSeconds(0);
	next.setUTCMilliseconds(0);
	next.setUTCMinutes(next.getUTCMinutes() + 1);

	// Try up to 4 years in the future to avoid infinite loops
	const maxDate = new Date(from);
	maxDate.setUTCFullYear(maxDate.getUTCFullYear() + 4);

	while (next <= maxDate) {
		const m = next.getUTCMinutes();
		const h = next.getUTCHours();
		const d = next.getUTCDate();
		const mon = next.getUTCMonth() + 1;
		const dow = next.getUTCDay();

		const minuteMatch = minute.has(m);
		const hourMatch = hour.has(h);
		const dayMatch = day.has(d);
		const monthMatch = month.has(mon);
		const weekdayMatch = weekday.has(dow);

		const calendarDayMatch = dayWildcard
			? weekdayMatch
			: weekdayWildcard
				? dayMatch
				: dayMatch || weekdayMatch;
		const dateMatch = calendarDayMatch && monthMatch;

		if (minuteMatch && hourMatch && dateMatch) {
			return next;
		}

		next.setUTCMinutes(next.getUTCMinutes() + 1);
	}

	throw new Error("Could not find next cron execution time");
}

function parseCronNumber(token: string): number {
	if (!/^\d+$/.test(token)) {
		throw new Error(`Invalid numeric value: ${token}`);
	}
	return Number(token);
}

function parseCronField(field: string, min: number, max: number): Set<number> {
	const result = new Set<number>();

	if (field === "*") {
		for (let i = min; i <= max; i++) {
			result.add(i);
		}
		return result;
	}

	if (field.includes(",")) {
		for (const part of field.split(",")) {
			const values = parseCronField(part, min, max);
			for (const v of values) {
				result.add(v);
			}
		}
		return result;
	}

	if (field.includes("/")) {
		const [range, step, extra] = field.split("/");
		if (extra !== undefined || !/^-?\d+$/.test(step)) {
			throw new Error(`Invalid step in cron field: ${field}`);
		}
		const stepNum = Number(step);
		if (stepNum <= 0) {
			throw new Error(`Invalid step value: ${step}`);
		}

		let start = min;
		let end = max;

		if (range !== "*") {
			const rangeParts = range.split("-");
			if (rangeParts.length > 2) {
				throw new Error(`Invalid range: ${range}`);
			}
			start = parseCronNumber(rangeParts[0]);
			end = rangeParts[1] ? parseCronNumber(rangeParts[1]) : end;
		}

		for (let i = start; i <= end; i += stepNum) {
			if (i >= min && i <= max) {
				result.add(i);
			}
		}
		return result;
	}

	if (field.includes("-")) {
		const rangeParts = field.split("-");
		if (rangeParts.length !== 2) {
			throw new Error(`Invalid range: ${field}`);
		}
		const [start, end] = rangeParts.map(parseCronNumber);
		for (let i = start; i <= end; i++) {
			if (i >= min && i <= max) {
				result.add(i);
			}
		}
		return result;
	}

	const num = parseCronNumber(field);
	if (num < min || num > max) {
		throw new Error(`Invalid cron field: ${field} (must be ${min}-${max})`);
	}
	result.add(num);
	return result;
}

export function computeNextRunAt(cronExpr: string, from: Date = new Date()): Date {
	try {
		return parseCron(cronExpr, from);
	} catch (error) {
		throw new Error(`Failed to parse cron expression "${cronExpr}": ${formatError(error)}`);
	}
}

/** The `depends_on` task ids (a JSON array or one bare id), `[]` without any, `null` when malformed. */
function parseDependencyIds(task: Task): string[] | null {
	if (!task.depends_on) return [];
	let dependencyIds: unknown;
	try {
		dependencyIds = JSON.parse(task.depends_on);
	} catch {
		// If it's not valid JSON, assume it's a single task ID
		dependencyIds = [task.depends_on];
	}
	return Array.isArray(dependencyIds) ? (dependencyIds as string[]) : null;
}

export function isDependencySatisfied(db: Database, task: Task): boolean {
	const dependencyIds = parseDependencyIds(task);
	if (dependencyIds === null) {
		return false;
	}

	for (const depId of dependencyIds) {
		const depTask = findTaskIdAndStatusById(db, depId);

		if (!depTask) {
			// Dependency not found - consider it failed
			return false;
		}

		// Check if dependency failed and require_success is set
		if (task.require_success && depTask.status === "failed") {
			return false;
		}

		if (depTask.status !== "completed") {
			// Dependency not yet complete
			return false;
		}
	}

	return true;
}

/**
 * Verify that the lease on `taskId` is still held by `(siteId, leaseId)`.
 *
 * The phase1 (`pending → claimed`) and phase3 (`claimed → running`) CAS updates
 * are local-only on each replica's SQLite. In a multi-master cluster, two hosts
 * polling concurrently can each see `status='pending'` in their local DB and
 * each succeed at their local CAS — both then proceed to `runTask`, both insert
 * `[Task wakeup]` developer rows, both launch agent loops on the same thread.
 *
 * This helper closes that window: after the local `claimed → running` CAS,
 * `runTask` waits for sync to settle and re-reads the row. If LWW resolution
 * has overwritten our claim with a peer's, we observe a mismatch here and bail
 * before any agent-loop side effects (developer message inserts, tool runs).
 *
 * NOT race-free: the settle wait is heuristic. A sync RTT exceeding the wait
 * still slips through. This is defense-in-depth, not consensus — the proper
 * fix is cluster-wide singleton coordination (tracked separately).
 */
export function verifyLeaseStillHeld(
	db: Database,
	taskId: string,
	expectedSiteId: string,
	expectedLeaseId: string,
):
	| { held: true }
	| {
			held: false;
			reason:
				| "row_missing"
				| "row_deleted"
				| "claimed_by_mismatch"
				| "lease_id_mismatch"
				| "status_not_running";
			actual: {
				claimed_by: string | null;
				lease_id: string | null;
				status: string;
				deleted: number;
			} | null;
	  } {
	const row = findTaskClaimById(db, taskId);
	if (!row) {
		return { held: false, reason: "row_missing", actual: null };
	}
	if (row.deleted) {
		return { held: false, reason: "row_deleted", actual: row };
	}
	if (row.claimed_by !== expectedSiteId) {
		return { held: false, reason: "claimed_by_mismatch", actual: row };
	}
	if (row.lease_id !== expectedLeaseId) {
		return { held: false, reason: "lease_id_mismatch", actual: row };
	}
	if (row.status !== "running") {
		return { held: false, reason: "status_not_running", actual: row };
	}
	return { held: true };
}

// Only '*' has special meaning. Match literal segments without backtracking.
function hostMatchesGlob(host: string, pattern: string): boolean {
	const [prefix, ...segments] = pattern.split("*");
	const suffix = segments.pop() ?? "";
	if (!host.startsWith(prefix) || !host.endsWith(suffix)) return false;
	const end = host.length - suffix.length;
	let offset = prefix.length;
	for (const segment of segments) {
		const match = host.indexOf(segment, offset);
		if (match === -1) return false;
		offset = match + segment.length;
	}
	return offset <= end;
}

export function canRunHere(db: Database, task: Task, hostName: string, siteId: string): boolean {
	// Check dependency satisfaction
	if (!isDependencySatisfied(db, task)) {
		return false;
	}

	// Check node affinity (requires field)
	if (task.requires) {
		try {
			const requires = JSON.parse(task.requires);
			if (typeof requires === "object" && requires !== null) {
				// Check if this host matches the requirements
				if (requires.host !== undefined) {
					const hostReq = requires.host;
					if (typeof hostReq === "string") {
						const matches = hostReq.includes("*")
							? hostMatchesGlob(hostName, hostReq)
							: hostName === hostReq;
						if (!matches) return false;
					} else if (Array.isArray(hostReq)) {
						// Array of hosts — match if hostName is in the array
						if (!hostReq.includes(hostName)) {
							return false;
						}
					}
				}

				// Check site_id requirement
				if (typeof requires.site_id === "string" && requires.site_id !== siteId) {
					return false;
				}
			}
		} catch {
			// If requires is not valid JSON, skip the check
		}
	}

	return true;
}

type SystemTaskType = "heartbeat" | "consolidation";

/**
 * The live task of a perpetual system type: not deleted, not cancelled (#1112).
 * Seeding, healing and the cancel refusal look it up by type, because a
 * cancelled row is never moved back to pending in place; it gets a successor.
 */
export function findLiveSystemTaskId(db: Database, type: SystemTaskType): string | null {
	const row = db
		.query(
			"SELECT id FROM tasks WHERE type = ? AND deleted = 0 AND status != 'cancelled' ORDER BY created_at, id LIMIT 1",
		)
		.get(type) as { id: string } | null;
	return row?.id ?? null;
}

/**
 * The first unused id in the successor chain starting at `id`. Each successor
 * id derives from its predecessor, so two hosts replacing the same cancelled
 * row name the same successor and sync converges on one row.
 */
function unusedSuccessorId(db: Database, id: string): string {
	let next = id;
	while (findTaskIdById(db, next)) next = deterministicUUID(BOUND_NAMESPACE, `successor:${next}`);
	return next;
}

function insertSystemTask(
	db: Database,
	siteId: string,
	type: SystemTaskType,
	id: string,
	intervalMs: number,
): void {
	const now = new Date();
	const nextBoundary = Math.ceil(now.getTime() / intervalMs) * intervalMs;
	insertRow(
		db,
		"tasks",
		{
			id,
			type,
			status: "pending",
			trigger_spec: JSON.stringify({ type, interval_ms: intervalMs }),
			payload: null,
			created_at: now.toISOString(),
			created_by: "system",
			thread_id: null,
			origin_thread_id: null,
			owner_user_id: SYSTEM_TASK_OWNER,
			claimed_by: null,
			claimed_at: null,
			lease_id: null,
			next_run_at: new Date(nextBoundary).toISOString(),
			last_run_at: null,
			run_count: 0,
			max_runs: null,
			requires: null,
			model_hint: null,
			no_history: 1,
			inject_mode: "status",
			depends_on: null,
			require_success: 0,
			alert_threshold: 5,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			allow_fallback: 0,
			system_prompt_addition: null,
			heartbeat_at: null,
			result: null,
			error: null,
			modified_at: now.toISOString(),
			deleted: 0,
		},
		siteId,
	);
}

const systemTaskInterval = (type: SystemTaskType): number =>
	type === "heartbeat" ? DEFAULT_HEARTBEAT_INTERVAL_MS : DEFAULT_CONSOLIDATION_INTERVAL_MS;

/**
 * Make sure a live task of `type` exists (#1112). With none, a new one is
 * inserted at the first unused id of the chain starting at `fromId`. Returns
 * the id inserted, or null when a live task already existed.
 */
export function ensureLiveSystemTask(
	db: Database,
	siteId: string,
	type: SystemTaskType,
	fromId: string = deterministicUUID(BOUND_NAMESPACE, type),
): string | null {
	if (findLiveSystemTaskId(db, type)) return null;
	const id = unusedSuccessorId(db, fromId);
	insertSystemTask(db, siteId, type, id, systemTaskInterval(type));
	return id;
}

/**
 * Cancel every live task of `type` but the one {@link findLiveSystemTaskId}
 * names, the first by (created_at, id) (#1112). Two hosts seeding or healing
 * before they sync can each start one; every host keeps the same keeper. The
 * cancel ends the run's claim and raises run_epoch and run_gen, as any cancel
 * does. Rows in `skip` (running here) are left for a later tick. Returns the
 * ids cancelled.
 */
export function cancelExtraSystemTasks(
	db: Database,
	siteId: string,
	type: SystemTaskType,
	skip?: ReadonlySet<string>,
): string[] {
	const live = db
		.query(
			"SELECT id FROM tasks WHERE type = ? AND deleted = 0 AND status != 'cancelled' ORDER BY created_at, id",
		)
		.all(type) as Array<{ id: string }>;
	const cancelled: string[] = [];
	for (const { id } of live.slice(1)) {
		if (skip?.has(id)) continue;
		updateRow(
			db,
			"tasks",
			id,
			{
				status: "cancelled",
				next_run_at: null,
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
			},
			siteId,
			{ supersede: true },
		);
		cancelled.push(id);
	}
	return cancelled;
}

/**
 * Default heartbeat cadence. The heartbeat is a system-managed, uncancellable
 * task seeded once per install. It has no operator config surface — the cadence
 * is fixed here, and per-host tuning is intentionally not supported.
 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 1_800_000; // 30 minutes

export function seedHeartbeat(db: Database, siteId: string): void {
	// Idempotent: nothing is inserted while a live heartbeat exists.
	ensureLiveSystemTask(db, siteId, "heartbeat");

	// Migrate existing heartbeat tasks: the heartbeat doesn't need conversation
	// history — it receives volatile enrichment (standing instructions, task digest,
	// thread activity) which provides all necessary context. Loading history on a
	// long-running heartbeat thread wastes tokens on stale self-referential output.
	dangerouslyExecuteRawWrite(db, {
		sql: "UPDATE tasks SET no_history = 1 WHERE type = 'heartbeat' AND no_history = 0",
		reason:
			"one-time startup migration of a per-host semantic flag (heartbeat tasks don't load history); idempotent and self-converging, no cross-host write needed",
	});
}

/**
 * Default consolidation cadence. Like the heartbeat, this is a system-managed,
 * uncancellable task seeded once per install. 4-hour interval.
 */
const DEFAULT_CONSOLIDATION_INTERVAL_MS = 14_400_000; // 4 hours

export function seedConsolidation(db: Database, siteId: string): void {
	ensureLiveSystemTask(db, siteId, "consolidation");

	dangerouslyExecuteRawWrite(db, {
		sql: "UPDATE tasks SET no_history = 1 WHERE type = 'consolidation' AND no_history = 0",
		reason:
			"one-time startup migration of a per-host semantic flag (consolidation tasks don't load history); idempotent and self-converging, no cross-host write needed",
	});
}

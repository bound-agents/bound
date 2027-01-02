import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { BOUND_NAMESPACE, deterministicUUID, isExternalNotifyWakeup } from "@bound/shared";
import { insertMessageRow, updateRowIf, withTx } from "./change-log";
import {
	emitDurableWorkWritten,
	emitThreadWake,
	insertDurableWork,
	LOCAL_WORK_TARGET,
} from "./durable-work";
import { findMessageById } from "./repositories/messages";

/**
 * Route-host link from an external wake to its turn (Antigravity piece 13, step 3;
 * R-ET72, R-ET81, R-ET82, R-ET145). Keyed by the `durable_work` id, which is the
 * same on every hop, so a repeated wake (boot recovery, a hub resend after the
 * consumed inbox row was pruned, an operator redrive) finds its link and never
 * starts a second turn. Host-local and unsynced.
 *
 * States: `claimed` (written in the claim's transaction, before anything else),
 * `open` (set inside openExternalTurn's transaction), `finished` (outcome fixed),
 * `refused` (refusal fixed), `voided` (#1085 R-ET180: a peer about to evict the wake's task
 * asked before the wake arrived or was claimed; it never starts). `claimed`/`open` move only
 * forward. `claimed` proves no turn was committed (the move to `open` shares the turn
 * record's transaction), so a repeat of a claimed link is handled as a first claim.
 */
type ExternalWakeTurnState = "claimed" | "open" | "finished" | "refused" | "voided";

const EXTERNAL_WAKE_TURNS_DDL = `CREATE TABLE IF NOT EXISTS external_wake_turns (
			wake_id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL,
			source_site TEXT,
			state TEXT NOT NULL CHECK (state IN ('claimed', 'open', 'finished', 'refused', 'voided')),
			turn_id TEXT,
			outcome TEXT,
			claimed_at TEXT NOT NULL,
			settled_at TEXT,
			task_id TEXT
		) STRICT`;

/**
 * #1085 R-ET180, R-ET214: a links table whose state CHECK predates `voided` is rebuilt in one
 * transaction, rows kept. The thread-deletion trigger names the table in its body, so it is
 * dropped first and written again after; the indexes are created by the caller.
 */
function migrateExternalWakeTurnsVoided(db: Database): void {
	// Raw read justification: schema introspection for the table rebuild.
	const table = db
		.query<{ sql: string }, []>(
			"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'external_wake_turns'",
		)
		.get();
	if (!table || !/\bstate\s+IN\s*\(/i.test(table.sql) || table.sql.includes("'voided'")) return;
	const hadTrigger = (name: string) =>
		db
			.query<{ n: number }, [string]>(
				"SELECT 1 AS n FROM sqlite_master WHERE type = 'trigger' AND name = ?",
			)
			.get(name) !== null;
	const threadTrigger = hadTrigger("external_wake_turns_thread_deleted");
	const taskTrigger = hadTrigger("external_wake_turns_task_deleted");
	// Raw read justification: schema introspection for the table rebuild.
	const info = db.query("PRAGMA table_info(external_wake_turns)").all() as Array<{ name: string }>;
	const columns = info.map((c) => c.name);
	const kept = [
		"wake_id",
		"thread_id",
		"source_site",
		"state",
		"turn_id",
		"outcome",
		"claimed_at",
		"settled_at",
		"task_id",
	].filter((c) => columns.includes(c));
	const list = kept.join(", ");
	db.transaction(() => {
		db.run("DROP TRIGGER IF EXISTS external_wake_turns_thread_deleted");
		db.run("DROP TRIGGER IF EXISTS external_wake_turns_task_deleted");
		db.run("ALTER TABLE external_wake_turns RENAME TO external_wake_turns_pre_void");
		db.run(EXTERNAL_WAKE_TURNS_DDL);
		db.run(
			`INSERT INTO external_wake_turns (${list}) SELECT ${list} FROM external_wake_turns_pre_void`,
		);
		db.run("DROP TABLE external_wake_turns_pre_void");
		if (threadTrigger) db.run(EXTERNAL_WAKE_TURNS_THREAD_TRIGGER);
		if (taskTrigger) db.run(EXTERNAL_WAKE_TURNS_TASK_TRIGGER);
	})();
}

export interface ExternalWakeTurnRow {
	wake_id: string;
	thread_id: string;
	source_site: string | null;
	state: ExternalWakeTurnState;
	turn_id: string | null;
	/** JSON `{kind: "result" | "error", body}`, the answer every repeat sends again. */
	outcome: string | null;
	claimed_at: string;
	settled_at: string | null;
	/** #1085 R-ET176: the task a task wake runs; null for any other wake. */
	task_id?: string | null;
}

export interface ExternalWakeOutcomeRecord {
	kind: "result" | "error";
	body: Record<string, unknown>;
}

export function applyExternalWakeTurnsSchema(db: Database): void {
	migrateExternalWakeTurnsVoided(db);
	db.run(EXTERNAL_WAKE_TURNS_DDL);
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_external_wake_turns_thread ON external_wake_turns(thread_id)",
	);
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_external_wake_turns_turn ON external_wake_turns(turn_id) WHERE turn_id IS NOT NULL",
	);
	// Piece 13: the hold check reads only links that may still hold a thread's notifications.
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_external_wake_turns_holding ON external_wake_turns(thread_id) WHERE state IN ('claimed', 'open')",
	);
	// #1085 R-ET176, R-ET177: the task a task wake runs, so a second wake of it is refused.
	// Raw read justification: schema introspection for the column migration.
	const columns = db.query("PRAGMA table_info(external_wake_turns)").all() as Array<{
		name: string;
	}>;
	if (!columns.some((c) => c.name === "task_id")) {
		db.run("ALTER TABLE external_wake_turns ADD COLUMN task_id TEXT");
	}
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_external_wake_turns_task ON external_wake_turns(task_id) WHERE task_id IS NOT NULL AND state IN ('claimed', 'open')",
	);
}

/**
 * Retention: a link lives until its thread is soft-deleted (the synced `deleted`
 * flag, applied locally or by sync), removed in that statement's transaction.
 * There is deliberately no trigger on a hard row delete: a reseed clears the
 * synced tables with plain DELETEs, and removing the links then would let a later
 * resend start a second turn. Wakes for a deleted thread are refused (step 5).
 * Needs `threads`.
 */
const EXTERNAL_WAKE_TURNS_THREAD_TRIGGER = `
		CREATE TRIGGER IF NOT EXISTS external_wake_turns_thread_deleted
		AFTER UPDATE OF deleted ON threads WHEN NEW.deleted = 1
		BEGIN DELETE FROM external_wake_turns WHERE thread_id = NEW.id; END
	`;
// #1085 R-ET215: a void row lives until its task is soft-deleted. Only `voided` rows go;
// a later copy of the wake is refused at claim because its task is deleted.
const EXTERNAL_WAKE_TURNS_TASK_TRIGGER = `
		CREATE TRIGGER IF NOT EXISTS external_wake_turns_task_deleted
		AFTER UPDATE OF deleted ON tasks WHEN NEW.deleted = 1
		BEGIN DELETE FROM external_wake_turns WHERE task_id = NEW.id AND state = 'voided'; END
	`;

export function applyExternalWakeTurnsRetention(db: Database): void {
	db.run(EXTERNAL_WAKE_TURNS_THREAD_TRIGGER);
	db.run(EXTERNAL_WAKE_TURNS_TASK_TRIGGER);
}

function externalWakeLink(payload: string): { threadId: string; taskId: string | null } | null {
	try {
		const raw = JSON.parse(payload) as unknown;
		if (!isExternalNotifyWakeup(raw)) return null;
		const { thread_id: threadId, task_id: taskId } = raw as {
			thread_id?: unknown;
			task_id?: unknown;
		};
		return {
			threadId: typeof threadId === "string" && threadId.length > 0 ? threadId : "",
			taskId: typeof taskId === "string" && taskId.length > 0 ? taskId : null,
		};
	} catch {
		return null;
	}
}

/**
 * Called inside every claim transaction for a `notify_wakeup` row. Writes the
 * link as `claimed` for the external form only; an existing link is left as it
 * is. Native wakes are untouched.
 */
export function recordExternalWakeClaim(
	db: Database,
	row: { id: string; kind: string; payload: string; source_site?: string | null },
	now: string,
): "claimed" | "seen" | "voided" | null {
	if (row.kind !== "notify_wakeup") return null;
	const link = externalWakeLink(row.payload);
	if (link === null) return null;
	const inserted = db.run(
		`INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at, task_id)
		 VALUES (?, ?, ?, 'claimed', ?, ?)
		 ON CONFLICT(wake_id) DO NOTHING`,
		[row.id, link.threadId, row.source_site ?? null, now, link.taskId],
	).changes;
	if (inserted === 1) return "claimed";
	// #1085 R-ET180, R-ET192: a voided wake keeps its link; the receiver refuses it from there.
	return readExternalWakeTurn(db, row.id)?.state === "voided" ? "voided" : "seen";
}

/** #1085 R-ET180: `reason` on the refusal of a wake voided by an eviction question. */
export const EXTERNAL_WAKE_VOIDED_REASON = "voided";
/** #1085 R-ET180: the refusal a voided wake keeps on its link and sends to any copy. */
export const EXTERNAL_WAKE_VOIDED_ERROR =
	"external wake refused: voided before it started, its task is being evicted";

/**
 * #1085 R-ET178 to R-ET181: the route host's answer to a host about to evict the task that
 * sent this wake. `running`: claimed or open here, left as it is (R-ET191). `ended`: the
 * turn's ID, status and final message (R-ET181). `refused`: refused at claim or stopped.
 * `voided`: it had never arrived (or was voided before), and now never starts (R-ET180).
 */
export type ExternalWakeProbeOutcome =
	| { status: "running" }
	| { status: "voided" }
	| { status: "refused" }
	| {
			status: "ended";
			turn_id: string | null;
			turn_status: string | null;
			final_message_id: string | null;
	  };

/**
 * #1085 R-ET180, R-ET192, R-ET214: one immediate transaction, so a claim racing it either
 * commits first (the probe answers `running`) or after (the claim finds the voided link and
 * the wake is refused). An unseen wake gets a durable `voided` link keyed by its wake ID,
 * which binds every later copy from any host. The caller decides whether to answer at all
 * (R-ET179).
 */
export function probeOrVoidExternalWake(
	db: Database,
	input: { wakeId: string; taskId?: string | null; threadId?: string | null; now: string },
): ExternalWakeProbeOutcome {
	const voidedOutcome = JSON.stringify({
		kind: "error",
		body: {
			error: EXTERNAL_WAKE_VOIDED_ERROR,
			retriable: false,
			code: "external_wake_refused",
			reason: EXTERNAL_WAKE_VOIDED_REASON,
		},
	});
	return withTx(
		db,
		(): ExternalWakeProbeOutcome => {
			const link = readExternalWakeTurn(db, input.wakeId);
			if (!link) {
				db.run(
					`INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, outcome, claimed_at, settled_at, task_id)
					 VALUES (?, ?, NULL, 'voided', ?, ?, ?, ?)`,
					[
						input.wakeId,
						input.threadId ?? "",
						voidedOutcome,
						input.now,
						input.now,
						input.taskId ?? null,
					],
				);
				return { status: "voided" };
			}
			if (link.state === "voided") return { status: "voided" };
			if (link.state === "claimed" || link.state === "open") return { status: "running" };
			// A stop recorded before arrival can still become a first claim when the starting host's
			// copy arrives (reclaimExternalWakeStoppedByOtherHost), so it is voided for good here.
			if (link.state === "refused" && unseenStopSenders(link) !== null) {
				const moved = db.run(
					"UPDATE external_wake_turns SET state = 'voided', outcome = ?, settled_at = ?, task_id = COALESCE(?, task_id) WHERE wake_id = ? AND state = 'refused'",
					[voidedOutcome, input.now, input.taskId ?? null, input.wakeId],
				).changes;
				if (moved !== 1) throw new Error("external wake link changed inside its transaction");
				return { status: "voided" };
			}
			if (link.state === "refused") return { status: "refused" };
			const body = (parseExternalWakeOutcome(link)?.body ?? {}) as Record<string, unknown>;
			const text = (v: unknown) => (typeof v === "string" ? v : null);
			return {
				status: "ended",
				turn_id: text(body.turn_id) ?? link.turn_id,
				turn_status: text(body.status),
				final_message_id: text(body.final_message_id),
			};
		},
		{ immediate: true },
	);
}

/**
 * #1085 R-ET177, R-ET193: another wake of `taskId` (a wake ID other than `wakeId`, from
 * any host) that is claimed or has an open turn here, or null. The route host refuses
 * a task wake while one is found.
 */
export function findOtherLiveTaskWake(db: Database, taskId: string, wakeId: string): string | null {
	const other = db
		.query<{ wake_id: string }, [string, string]>(
			`SELECT wake_id FROM external_wake_turns
			 WHERE task_id = ? AND wake_id <> ? AND state IN ('claimed', 'open')
			 ORDER BY claimed_at, wake_id LIMIT 1`,
		)
		.get(taskId, wakeId);
	return other?.wake_id ?? null;
}

export function readExternalWakeTurn(db: Database, wakeId: string): ExternalWakeTurnRow | null {
	return (
		db
			.query<ExternalWakeTurnRow, [string]>("SELECT * FROM external_wake_turns WHERE wake_id = ?")
			.get(wakeId) ?? null
	);
}

export function parseExternalWakeOutcome(
	row: ExternalWakeTurnRow | null,
): ExternalWakeOutcomeRecord | null {
	if (!row?.outcome) return null;
	try {
		return JSON.parse(row.outcome) as ExternalWakeOutcomeRecord;
	} catch {
		return null;
	}
}

/**
 * CAS with the answer: `refused` only from `claimed` (no turn was committed), `finished`
 * only from `open` (a turn was). False when the link is missing or in any other state,
 * so a refusal never overwrites a running turn's link.
 */
export function settleExternalWakeTurn(
	db: Database,
	wakeId: string,
	state: "finished" | "refused",
	outcome: string,
	now = new Date().toISOString(),
): boolean {
	const from = state === "refused" ? "claimed" : "open";
	const moved =
		db.run(
			"UPDATE external_wake_turns SET state = ?, outcome = ?, settled_at = ? WHERE wake_id = ? AND state = ?",
			[state, outcome, now, wakeId, from],
		).changes === 1;
	if (moved) wakeThreadsReleasedBy(db, wakeId);
	return moved;
}

/**
 * SQL condition on a link aliased `l`: it holds the thread's notifications (R-ET74). An
 * `open` link has a committed turn. A `claimed` link holds while its wake's inbox row is
 * still pending or being handled (its turn may start next); once that row is consumed,
 * dead-lettered or pruned without a turn, the link holds nothing. A restart returns the
 * row to pending and the wake is handled again, so it keeps holding until then. A missing
 * link holds nothing: a thread deletion removes its links and so releases its held rows,
 * and those rows need no wake because the deleted thread runs no turn.
 */
export const EXTERNAL_LINK_HOLDS = `(l.state = 'open' OR (l.state = 'claimed' AND EXISTS (
	SELECT 1 FROM durable_work w WHERE w.id = l.wake_id AND w.claim_state IN ('pending', 'processing'))))`;

/** Called after a link settles with the wake whose held notifications it released. */
export type ExternalTurnReleaseHook = (wakeId: string) => void;
const releaseHooks = new WeakMap<Database, ExternalTurnReleaseHook>();

/**
 * Piece 13: `@bound/agent` registers how released notifications are routed again (to the
 * thread's session host, or its loop host) for one database; null removes it. Without a
 * hook the released rows stay here and the thread is woken locally.
 */
export function setExternalTurnReleaseHook(
	db: Database,
	hook: ExternalTurnReleaseHook | null,
): void {
	if (hook) releaseHooks.set(db, hook);
	else releaseHooks.delete(db);
}

/** Pending notifications held for `wakeId` whose link no longer holds them. */
export function listReleasedHeldNotifications(
	db: Database,
	wakeId: string,
): Array<{ id: string; thread_id: string | null; payload: string; idempotency_key: string }> {
	return db
		.query<
			{ id: string; thread_id: string | null; payload: string; idempotency_key: string },
			[string]
		>(
			`SELECT id, json_extract(payload, '$.thread_id') AS thread_id, payload, idempotency_key FROM durable_work
			 WHERE kind = 'dispatch_message' AND claim_state = 'pending'
			   AND json_extract(payload, '$.after_external_turn') = ?1
			   AND NOT EXISTS (SELECT 1 FROM external_wake_turns l WHERE l.wake_id = ?1 AND ${EXTERNAL_LINK_HOLDS})
			 ORDER BY created_at, rowid`,
		)
		.all(wakeId);
}

/**
 * Piece 13: after a link settles, hand the notifications it released to the registered
 * hook, or wake each of their threads here, so they do not wait for an unrelated event.
 * Run in a microtask, after the settling transaction: a rolled-back settle still holds and
 * releases nothing, and a settle with no held rows emits nothing.
 */
function wakeThreadsReleasedBy(db: Database, wakeId: string): void {
	queueMicrotask(() => {
		try {
			const hook = releaseHooks.get(db);
			if (hook) {
				hook(wakeId);
				return;
			}
			const threads = new Set<string>();
			for (const row of listReleasedHeldNotifications(db, wakeId))
				if (row.thread_id) threads.add(row.thread_id);
			for (const threadId of threads) emitThreadWake(threadId);
		} catch (error) {
			// A database closed after the settle has nothing to wake.
			if (error instanceof Error && /closed/i.test(error.message)) return;
			console.warn("[external-wake] releasing held notifications failed", { wakeId, error });
		}
	});
}

/**
 * Piece 13: a wake whose inbox row ended without a turn (dead-lettered, or consumed after a
 * failure) settles its `claimed` link `refused` in the caller's transaction, so the link's
 * held notifications are released at once. Writes no answer. Other states are untouched.
 */
export function refuseClaimedExternalWakes(
	db: Database,
	wakeIds: readonly string[],
	reason: string,
	now = new Date().toISOString(),
): void {
	const outcome = JSON.stringify({
		kind: "error",
		body: {
			error: `external wake refused: ${reason}`,
			retriable: false,
			code: "external_wake_refused",
		},
	});
	for (const wakeId of wakeIds) settleExternalWakeTurn(db, wakeId, "refused", outcome, now);
}

/**
 * Inside openExternalTurn's transaction: every piece of acknowledged work that has a
 * link moves `claimed -> open` with the turn ID. False when any such link is not
 * `claimed`; the caller then rolls back. Work without a link is left alone.
 */
export function linkExternalWakeTurns(
	db: Database,
	wakeIds: readonly string[],
	turnId: string,
): boolean {
	for (const wakeId of wakeIds) {
		const link = db
			.query<{ state: string }, [string]>("SELECT state FROM external_wake_turns WHERE wake_id = ?")
			.get(wakeId);
		if (!link) continue;
		const moved =
			db.run(
				"UPDATE external_wake_turns SET state = 'open', turn_id = ? WHERE wake_id = ? AND state = 'claimed'",
				[turnId, wakeId],
			).changes === 1;
		if (!moved) return false;
	}
	return true;
}

/** The first `claimed` link among `wakeIds` by `claimed_at`, then `wake_id`; null when none. */
export function firstClaimedExternalWake(db: Database, wakeIds: readonly string[]): string | null {
	const ids = [...new Set(wakeIds)];
	if (ids.length === 0) return null;
	return (
		db
			.query<{ wake_id: string }, string[]>(
				`SELECT wake_id FROM external_wake_turns WHERE state = 'claimed' AND wake_id IN (${ids.map(() => "?").join(", ")})
				 ORDER BY claimed_at, wake_id LIMIT 1`,
			)
			.get(...ids)?.wake_id ?? null
	);
}

/**
 * Piece 13 (R-ET74): the wake of an external turn that holds this thread's notifications
 * on this host now ({@link EXTERNAL_LINK_HOLDS}: its turn runs, or is about to start from a
 * claimed wake), or null. One read on the links' thread index.
 */
export function findRunningExternalWakeForThread(db: Database, threadId: string): string | null {
	return (
		db
			.query<{ wake_id: string }, [string]>(
				`SELECT l.wake_id FROM external_wake_turns l WHERE l.thread_id = ? AND l.state IN ('claimed', 'open') AND ${EXTERNAL_LINK_HOLDS} LIMIT 1`,
			)
			.get(threadId)?.wake_id ?? null
	);
}

/** Open links (turn started, outcome not fixed), optionally for one turn. */
export function listOpenExternalWakeTurns(
	db: Database,
	turnId?: string,
): Array<{ wake_id: string; turn_id: string | null }> {
	return turnId === undefined
		? db
				.query<{ wake_id: string; turn_id: string | null }, []>(
					"SELECT wake_id, turn_id FROM external_wake_turns WHERE state = 'open' ORDER BY claimed_at, wake_id",
				)
				.all()
		: db
				.query<{ wake_id: string; turn_id: string | null }, [string]>(
					"SELECT wake_id, turn_id FROM external_wake_turns WHERE turn_id = ? AND state = 'open' ORDER BY claimed_at, wake_id",
				)
				.all(turnId);
}

/**
 * Inside endExternalTurn's transaction: the turn's link takes its outcome and the
 * single answer (R-ET72: turn ID, status, final message ID; never the text).
 */
export function finishExternalWakeTurnByTurn(
	db: Database,
	turnId: string,
	status: string,
	finalMessageId: string | null,
	siteId: string,
	now: string,
	replies: AnswerRow[],
): void {
	for (const link of listOpenExternalWakeTurns(db, turnId)) {
		const answered = answerExternalWake(db, {
			wakeId: link.wake_id,
			state: "finished",
			outcome: {
				kind: "result",
				body: { wake_id: link.wake_id, turn_id: turnId, status, final_message_id: finalMessageId },
			},
			siteId,
			now,
		});
		if (answered?.reply) replies.push(answered.reply);
	}
}

/** Optional `reason` on the `external_wake_refused` error payload for an erasure. */
export const EXTERNAL_WAKE_ERASED_REASON = "erased";
/**
 * Step 5: `reason` for a wake whose carried context no longer matches the rows on the
 * route host. Its stored text is dropped like an erased wake's (the starting host must
 * assemble again and never send the same content to another host).
 */
export const EXTERNAL_WAKE_STALE_REASON = "stale";
/**
 * #1085 R-ET177, R-ET193: `reason` for a task wake refused because another wake of the same
 * task is claimed or has an open turn on the route host. Another run holds the task, so the
 * starting host gives its run up and never redirects it (a native route would run it twice).
 */
export const EXTERNAL_WAKE_TASK_LIVE_REASON = "task_wake_live";

/**
 * #1085 R-ET215: `reason` for a task wake refused because its task is soft-deleted on the
 * route host. The task's void rows go with it, so this refusal keeps a late copy of a
 * voided wake from ever starting (R-ET192).
 */
export const EXTERNAL_WAKE_TASK_DELETED_REASON = "task_deleted";

/** #1085 R-ET215: true when `taskId` names a task row soft-deleted on this host. */
export function isExternalWakeTaskDeleted(db: Database, taskId: string): boolean {
	const row = db
		.query<{ deleted: number | null }, [string]>("SELECT deleted FROM tasks WHERE id = ?")
		.get(taskId);
	return row?.deleted === 1;
}

/**
 * Step 4 (D7), route host: an inbox wake that an erasure is about to delete is
 * refused first, in the caller's transaction. A `claimed` link becomes `refused`;
 * a missing link is created `refused`, so a later resend gets the same refusal.
 * The `external_wake_refused` reply (with `reason: "erased"`) is written to
 * `source_site`. Returns `false` when the link is `open`, `finished` or `refused`:
 * the caller must then leave the row alone. Otherwise returns the reply row to
 * announce after commit (null when there is no source or the fence held a copy).
 */
export function refuseErasedExternalWake(
	db: Database,
	row: { id: string; payload: string; source_site: string | null },
	siteId: string,
	now = new Date().toISOString(),
): { id: string; target_site_id: string } | null | false {
	const body = {
		error: "external wake refused: its text was erased",
		retriable: false,
		code: "external_wake_refused",
		reason: EXTERNAL_WAKE_ERASED_REASON,
	};
	const outcome = JSON.stringify({ kind: "error", body });
	const link = readExternalWakeTurn(db, row.id);
	if (link) {
		if (!settleExternalWakeTurn(db, row.id, "refused", outcome, now)) return false;
	} else {
		db.run(
			`INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, outcome, claimed_at, settled_at, task_id)
			 VALUES (?, ?, ?, 'refused', ?, ?, ?, ?)`,
			[
				row.id,
				externalWakeLink(row.payload)?.threadId ?? "",
				row.source_site,
				outcome,
				now,
				now,
				externalWakeLink(row.payload)?.taskId ?? null,
			],
		);
	}
	const reply = writeExternalWakeAnswer(db, row.id, row.source_site, siteId, "error", body, now);
	return reply ?? null;
}

/** Step 7 (R-ET73): the refusal a stopped wake keeps on its link and sends to any repeat. */
export const EXTERNAL_WAKE_STOPPED_ERROR = "external wake refused: stopped by its starting host";
/**
 * Step 7: the same refusal for a stop recorded before the wake arrived. Before arrival the
 * wake's real starting host is unknown, so the link keeps every sender in `stop_senders`
 * (beside the refusal, no duplicates); `source_site` stays the first sender's. See
 * {@link reclaimExternalWakeStoppedByOtherHost}.
 */
export const EXTERNAL_WAKE_STOPPED_UNSEEN_ERROR =
	"external wake refused: stopped by its starting host before it arrived";

/**
 * `wake` is set only for a stop with `onlyIfUnstarted`: `void` means the wake can never
 * start here (recorded stopped before arrival or at claim); `ended` means its turn ran and
 * ended (its answer was or will be written); `refused` means it was refused at claim for
 * another reason (that refusal is its answer).
 */
export type ExternalWakeStopResult =
	| { kind: "confirmed"; wake?: "void" | "ended" | "refused" }
	| { kind: "running"; turnId: string }
	| { kind: "wrong_sender" }
	| { kind: "thread_deleted" };

/** True for a `refused` link whose outcome is a stop (before or after arrival). */
function stoppedLink(link: ExternalWakeTurnRow): boolean {
	if (link.state !== "refused" || !link.outcome) return false;
	try {
		const error = (JSON.parse(link.outcome) as { body?: { error?: unknown } }).body?.error;
		return error === EXTERNAL_WAKE_STOPPED_ERROR || error === EXTERNAL_WAKE_STOPPED_UNSEEN_ERROR;
	} catch {
		return false;
	}
}

const stoppedOutcome = (error: string, stopSenders?: string[]) =>
	JSON.stringify({
		kind: "error",
		body: { error, retriable: false, code: "external_wake_refused" },
		...(stopSenders && { stop_senders: stopSenders }),
	});

/** The senders of a stop recorded before arrival, or null for any other link. */
function unseenStopSenders(link: ExternalWakeTurnRow): string[] | null {
	if (link.state !== "refused" || !link.outcome) return null;
	try {
		const parsed = JSON.parse(link.outcome) as {
			body?: { error?: unknown };
			stop_senders?: unknown;
		};
		if (parsed.body?.error !== EXTERNAL_WAKE_STOPPED_UNSEEN_ERROR) return null;
		// Only stopExternalWake writes this refusal, always with `stop_senders`.
		if (!Array.isArray(parsed.stop_senders)) return null;
		return parsed.stop_senders.filter((s): s is string => typeof s === "string");
	} catch {
		return null;
	}
}

/**
 * Step 7 (decision), route host, inside the claim of a wake: a link written by stops before
 * the wake arrived keeps every sender. When the wake's `source_site` is among them, the stop
 * holds: null, nothing changes, and the claim is refused from the link. When it is not, every
 * stop came from a host that did not start the wake, so they are void: the link becomes a
 * first claim (`claimed`, the wake's source, no outcome) and the senders are returned for the
 * caller to log. A stop recorded after the wake was seen, or a wake without a source: null.
 */
export function reclaimExternalWakeStoppedByOtherHost(
	db: Database,
	wakeId: string,
	source: string | null,
	now = new Date().toISOString(),
): { stopSenders: string[] } | null {
	if (!source) return null;
	return withTx(
		db,
		() => {
			const link = readExternalWakeTurn(db, wakeId);
			if (!link) return null;
			const stopSenders = unseenStopSenders(link);
			if (!stopSenders || stopSenders.includes(source)) return null;
			const moved = db.run(
				`UPDATE external_wake_turns SET state = 'claimed', source_site = ?, outcome = NULL, settled_at = NULL, claimed_at = ?
				 WHERE wake_id = ? AND state = 'refused'`,
				[source, now, wakeId],
			).changes;
			return moved === 1 ? { stopSenders } : null;
		},
		{ immediate: true },
	);
}

/**
 * Step 7 (R-ET73), route host: a stop for one external wake, never the rest of its thread.
 * One immediate transaction, so a claim or openExternalTurn racing it either commits
 * first (the stop then sees `claimed`/`open`) or after (the claim keeps the stopped link,
 * ON CONFLICT DO NOTHING, and openExternalTurn finds it not `claimed` and writes nothing).
 * - no link: written `refused` with the sender as `source_site` and in `stop_senders`, so
 *   the wake (still on the hub, or resent after a prune or restart) is refused at claim
 *   and never starts, unless it comes from a host that sent no stop.
 * - a link written by stops before arrival: the sender is added to `stop_senders` (once)
 *   and confirmed; `source_site` is never overwritten.
 * - `claimed`: settled `refused` (no turn was committed).
 * - `open` with an open turn record: `running`; only the provider can stop it.
 * - `open` with an ended or missing record, `finished`, `refused`: confirmed, unchanged.
 * Once the wake was seen, the sender must be the link's `source_site` (the wake's starting
 * host); otherwise `wrong_sender` and nothing changes. Writes no answer: the starting host
 * settles its record from the confirmed stop, and a later repeat's resent refusal is
 * dropped there as `settled` (no alert).
 */
export function stopExternalWake(
	db: Database,
	input: {
		wakeId: string;
		threadId: string;
		senderSite: string;
		siteId: string;
		now?: string;
		/**
		 * Message sweep: void the wake only if it has not started. A running turn is left
		 * alone (`running`, no provider call by the caller); the answer names what the wake is.
		 */
		onlyIfUnstarted?: boolean;
	},
): ExternalWakeStopResult {
	const now = input.now ?? new Date().toISOString();
	const outcome = stoppedOutcome(EXTERNAL_WAKE_STOPPED_ERROR);
	const probe = input.onlyIfUnstarted === true;
	const confirmed = (wake: "void" | "ended" | "refused"): ExternalWakeStopResult =>
		probe ? { kind: "confirmed", wake } : { kind: "confirmed" };
	return withTx(
		db,
		(): ExternalWakeStopResult => {
			const link = readExternalWakeTurn(db, input.wakeId);
			if (!link && probe) {
				// A question about a thread soft-deleted here inserts no link (nothing would remove
				// it) and is never answered void; the starting host's record goes with the deletion.
				const deleted = db
					.query<{ n: number }, [string]>("SELECT 1 AS n FROM threads WHERE id = ? AND deleted = 1")
					.get(input.threadId);
				if (deleted) return { kind: "thread_deleted" };
			}
			// #1085 R-ET192: a void binds every copy and every sender; it can never start.
			if (link?.state === "voided") return confirmed("void");
			if (!link) {
				db.run(
					`INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, outcome, claimed_at, settled_at)
					 VALUES (?, ?, ?, 'refused', ?, ?, ?)`,
					[
						input.wakeId,
						input.threadId,
						input.senderSite,
						stoppedOutcome(EXTERNAL_WAKE_STOPPED_UNSEEN_ERROR, [input.senderSite]),
						now,
						now,
					],
				);
				return confirmed("void");
			}
			const stopSenders = unseenStopSenders(link);
			if (stopSenders) {
				if (stopSenders.includes(input.senderSite)) return confirmed("void");
				const moved = db.run(
					"UPDATE external_wake_turns SET outcome = ? WHERE wake_id = ? AND state = 'refused' AND outcome = ?",
					[
						stoppedOutcome(EXTERNAL_WAKE_STOPPED_UNSEEN_ERROR, [...stopSenders, input.senderSite]),
						input.wakeId,
						link.outcome,
					],
				).changes;
				if (moved !== 1) throw new Error("external wake link changed inside its transaction");
				return confirmed("void");
			}
			// A link with no source (a wake queued without one) or with the loopback target can only
			// have been queued on this host, so only this host may stop it; never another sender.
			const owner =
				link.source_site === null || link.source_site === LOCAL_WORK_TARGET
					? input.siteId
					: link.source_site;
			if (owner !== input.senderSite) return { kind: "wrong_sender" };
			if (link.state === "claimed") {
				if (!settleExternalWakeTurn(db, input.wakeId, "refused", outcome, now))
					throw new Error("external wake link changed inside its transaction");
				return confirmed("void");
			}
			if (link.state === "open" && link.turn_id) {
				const status = db
					.query<{ status: string | null }, [string]>("SELECT status FROM turns WHERE id = ?")
					.get(link.turn_id)?.status;
				if (status === "open") return { kind: "running", turnId: link.turn_id };
			}
			if (link.state === "refused") return confirmed(stoppedLink(link) ? "void" : "refused");
			return confirmed("ended");
		},
		{ immediate: true },
	);
}

/** R-ET168: the fixed text of the interruption notice, the same on every host. */
export const EXTERNAL_TURN_INTERRUPTED_TEXT =
	"An external turn for this thread was interrupted: its outcome is unknown and it will not be started again.";

/**
 * R-ET168: the notice's message ID, derived from the wake ID (or, for a turn with
 * no wake, the turn ID). The starting host and the route host derive the same ID,
 * so their two writes are one synced row.
 */
export function externalTurnInterruptedNoticeId(key: string): string {
	return deterministicUUID(BOUND_NAMESPACE, `external-turn-interrupted:${key}`);
}

/**
 * R-ET168: the notice's `modified_at`, fixed and the same on every host. Both hosts
 * may write the notice, the second without having seen the first host's redaction or
 * soft deletion; every such erasure is stamped later than this, so last-writer-wins
 * keeps it. Equal versions from two writers are not applied over each other on
 * replay; the consistency pull (ties go to the peer) then makes them one row.
 * `created_at` stays the real time, which orders the thread.
 */
export const EXTERNAL_TURN_INTERRUPTED_MODIFIED_AT = "2000-01-01T00:00:00.000Z";

/**
 * R-ET168: the one notice that an external turn was interrupted (live threads
 * only). Runs in the caller's transaction. Writes nothing when a row with the
 * notice's ID exists in any state, so a second writer adds no row and a deleted
 * or redacted notice is never brought back.
 */
export function noteExternalTurnInterrupted(
	db: Database,
	threadId: string,
	key: string,
	siteId: string,
	now: string,
): void {
	const id = externalTurnInterruptedNoticeId(key);
	if (findMessageById(db, id)) return;
	const thread = db
		.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ? AND deleted = 0")
		.get(threadId);
	if (!thread) return;
	insertMessageRow(
		db,
		{
			id,
			thread_id: threadId,
			role: "alert",
			content: EXTERNAL_TURN_INTERRUPTED_TEXT,
			model_id: null,
			tool_name: null,
			created_at: now,
			modified_at: EXTERNAL_TURN_INTERRUPTED_MODIFIED_AT,
			host_origin: siteId,
			deleted: 0,
			exit_code: null,
			metadata: null,
		},
		siteId,
	);
}

/**
 * Expiry of a route host's answer to an external wake (step 6). A native response
 * lives 5 minutes because its caller waits in memory; the starting host of an
 * external wake reads its answer from the queue, possibly after being down for
 * hours (a laptop closed overnight or over a weekend). Seven days outlasts that;
 * past it the expiry sweep dead-letters the row and the starting host treats the
 * run as interrupted (R-ET72), which is also what it does without an answer.
 */
export const EXTERNAL_WAKE_ANSWER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type AnswerRow = { id: string; target_site_id: string };

/** The single answer row for a wake (`response:<wake id>` fences a second one). */
function writeExternalWakeAnswer(
	db: Database,
	wakeId: string,
	sourceSite: string | null,
	siteId: string,
	kind: "result" | "error",
	body: Record<string, unknown>,
	now: string,
): AnswerRow | null {
	if (!sourceSite) return null;
	const target = sourceSite === siteId ? LOCAL_WORK_TARGET : sourceSite;
	const id = randomUUID();
	const inserted = insertDurableWork(db, {
		id,
		target_site_id: target,
		kind,
		payload: JSON.stringify(body),
		idempotency_key: `response:${wakeId}`,
		expires_at: new Date(Date.parse(now) + EXTERNAL_WAKE_ANSWER_TTL_MS).toISOString(),
		ref_id: wakeId,
		source_site: siteId,
	});
	return inserted ? { id, target_site_id: target } : null;
}

export interface AnswerExternalWakeInput {
	wakeId: string;
	/** `refused` settles a `claimed` link, `finished` an `open` one. */
	state: "finished" | "refused";
	outcome: ExternalWakeOutcomeRecord;
	siteId: string;
	now?: string;
	/** Test seam: replaces the answer write. */
	write?: typeof writeExternalWakeAnswer;
}

/**
 * Step 6: settle a link and write its single answer in one immediate transaction
 * (R-ET72, R-ET82). The stored outcome and the answer carry the same fields. Null,
 * writing nothing, when the link is missing or cannot take the state, so a link is
 * answered once. The answer is announced after the commit; inside a caller's
 * transaction the caller announces the returned `reply` after its own commit.
 */
export function answerExternalWake(
	db: Database,
	input: AnswerExternalWakeInput,
): { outcome: ExternalWakeOutcomeRecord; reply: AnswerRow | null } | null {
	const now = input.now ?? new Date().toISOString();
	const write = input.write ?? writeExternalWakeAnswer;
	const outer = db.inTransaction;
	const result = withTx(
		db,
		() => {
			const link = readExternalWakeTurn(db, input.wakeId);
			if (!link) return null;
			const settled = settleExternalWakeTurn(
				db,
				input.wakeId,
				input.state,
				JSON.stringify(input.outcome),
				now,
			);
			if (!settled) return null;
			const reply = write(
				db,
				input.wakeId,
				link.source_site,
				input.siteId,
				input.outcome.kind,
				input.outcome.body,
				now,
			);
			return { outcome: input.outcome, reply };
		},
		{ immediate: true },
	);
	if (!outer && result?.reply) emitDurableWorkWritten([result.reply]);
	return result;
}

/**
 * R-ET82 settlement of an `open` link whose turn will never report (a turn record
 * that is missing, or that the R-ET165 startup step finds still open). No turn
 * starts. In one transaction an open turn record becomes `aborted`, the thread gets
 * one alert, and the link is fixed as `finished` with status `interrupted` together
 * with its single answer (answerExternalWake), so every later repeat sends that same
 * outcome. Null when the link is missing, only claimed, or settled. The answer is
 * pushed to `replies` when given (the caller announces it after its commit);
 * otherwise it is announced here after the commit when no outer transaction is open.
 */
export function interruptExternalWakeTurn(
	db: Database,
	wakeId: string,
	siteId: string,
	now = new Date().toISOString(),
	replies?: AnswerRow[],
): ExternalWakeOutcomeRecord | null {
	const outer = db.inTransaction;
	const collected: AnswerRow[] = [];
	const result = withTx(
		db,
		() => {
			const link = readExternalWakeTurn(db, wakeId);
			if (!link || link.state !== "open") return null;
			if (link.turn_id) {
				updateRowIf(db, "turns", link.turn_id, { status: "open" }, { status: "aborted" }, siteId);
			}
			noteExternalTurnInterrupted(db, link.thread_id, wakeId, siteId, now);
			const outcome: ExternalWakeOutcomeRecord = {
				kind: "result",
				body: { wake_id: wakeId, turn_id: link.turn_id, status: "interrupted" },
			};
			const answered = answerExternalWake(db, {
				wakeId,
				state: "finished",
				outcome,
				siteId,
				now,
			});
			if (!answered) throw new Error("external wake link settled concurrently");
			if (answered.reply) collected.push(answered.reply);
			return outcome;
		},
		{ immediate: true },
	);
	if (replies) replies.push(...collected);
	else if (!outer) emitDurableWorkWritten(collected);
	return result;
}

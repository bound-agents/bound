import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { isExternalNotifyWakeup } from "@bound/shared";
import { insertMessageRow, updateRowIf, withTx } from "./change-log";
import { insertDurableWork, LOCAL_WORK_TARGET } from "./durable-work";

/**
 * Route-host link from an external wake to its turn (Antigravity piece 13, step 3;
 * R-ET72, R-ET81, R-ET82, R-ET145). Keyed by the `durable_work` id, which is the
 * same on every hop, so a repeated wake (boot recovery, a hub resend after the
 * consumed inbox row was pruned, an operator redrive) finds its link and never
 * starts a second turn. Host-local and unsynced.
 *
 * States: `claimed` (written in the claim's transaction, before anything else),
 * `open` (set inside openExternalTurn's transaction), `finished` (outcome fixed),
 * `refused` (refusal fixed). `claimed`/`open` move only forward. `claimed` proves no
 * turn was committed (the move to `open` shares the turn record's transaction), so a
 * repeat of a claimed link is handled as a first claim.
 */
type ExternalWakeTurnState = "claimed" | "open" | "finished" | "refused";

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
}

export interface ExternalWakeOutcomeRecord {
	kind: "result" | "error";
	body: Record<string, unknown>;
}

export function applyExternalWakeTurnsSchema(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS external_wake_turns (
			wake_id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL,
			source_site TEXT,
			state TEXT NOT NULL CHECK (state IN ('claimed', 'open', 'finished', 'refused')),
			turn_id TEXT,
			outcome TEXT,
			claimed_at TEXT NOT NULL,
			settled_at TEXT
		) STRICT
	`);
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_external_wake_turns_thread ON external_wake_turns(thread_id)",
	);
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_external_wake_turns_turn ON external_wake_turns(turn_id) WHERE turn_id IS NOT NULL",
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
export function applyExternalWakeTurnsRetention(db: Database): void {
	db.run(`
		CREATE TRIGGER IF NOT EXISTS external_wake_turns_thread_deleted
		AFTER UPDATE OF deleted ON threads WHEN NEW.deleted = 1
		BEGIN DELETE FROM external_wake_turns WHERE thread_id = NEW.id; END
	`);
}

function externalThreadId(payload: string): string | null {
	try {
		const raw = JSON.parse(payload) as unknown;
		if (!isExternalNotifyWakeup(raw)) return null;
		const threadId = (raw as { thread_id?: unknown }).thread_id;
		return typeof threadId === "string" && threadId.length > 0 ? threadId : "";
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
): void {
	if (row.kind !== "notify_wakeup") return;
	const threadId = externalThreadId(row.payload);
	if (threadId === null) return;
	db.run(
		`INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at)
		 VALUES (?, ?, ?, 'claimed', ?)
		 ON CONFLICT(wake_id) DO NOTHING`,
		[row.id, threadId, row.source_site ?? null, now],
	);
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
	return (
		db.run(
			"UPDATE external_wake_turns SET state = ?, outcome = ?, settled_at = ? WHERE wake_id = ? AND state = ?",
			[state, outcome, now, wakeId, from],
		).changes === 1
	);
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

/** Inside endExternalTurn's transaction: the turn's link takes its outcome. */
export function finishExternalWakeTurnByTurn(
	db: Database,
	turnId: string,
	status: string,
	now: string,
): void {
	const link = db
		.query<{ wake_id: string }, [string]>(
			"SELECT wake_id FROM external_wake_turns WHERE turn_id = ? AND state = 'open'",
		)
		.get(turnId);
	if (!link) return;
	const outcome: ExternalWakeOutcomeRecord = {
		kind: "result",
		body: { wake_id: link.wake_id, turn_id: turnId, status },
	};
	settleExternalWakeTurn(db, link.wake_id, "finished", JSON.stringify(outcome), now);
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
			`INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, outcome, claimed_at, settled_at)
			 VALUES (?, ?, ?, 'refused', ?, ?, ?)`,
			[row.id, externalThreadId(row.payload) ?? "", row.source_site, outcome, now, now],
		);
	}
	if (!row.source_site) return null;
	const target = row.source_site === siteId ? LOCAL_WORK_TARGET : row.source_site;
	const inserted = insertDurableWork(db, {
		id: randomUUID(),
		target_site_id: target,
		kind: "error",
		payload: JSON.stringify(body),
		idempotency_key: `response:${row.id}`,
		expires_at: new Date(Date.parse(now) + 5 * 60 * 1000).toISOString(),
		ref_id: row.id,
		source_site: siteId,
	});
	if (!inserted) return null;
	const written = db
		.query<{ id: string }, [string, string]>(
			"SELECT id FROM durable_work WHERE kind = 'error' AND idempotency_key = ? AND ref_id = ?",
		)
		.get(`response:${row.id}`, row.id);
	return written ? { id: written.id, target_site_id: target } : null;
}

const EXTERNAL_WAKE_INTERRUPTED_TEXT =
	"The external turn for this wake was interrupted and will not be started again.";

/**
 * R-ET82 settlement of an `open` link whose turn will never report (the R-ET165
 * startup step, not yet built, for a turn a crash left open). No turn starts. In
 * one transaction an open turn record becomes `aborted`, the thread gets one alert,
 * and the link is fixed as `finished` with status `interrupted`, so every later
 * repeat sends that same outcome. The caller writes the reply in the same
 * transaction. Null when the link is missing, only claimed, or settled.
 */
export function interruptExternalWakeTurn(
	db: Database,
	wakeId: string,
	siteId: string,
	now = new Date().toISOString(),
): ExternalWakeOutcomeRecord | null {
	return withTx(
		db,
		() => {
			const link = readExternalWakeTurn(db, wakeId);
			if (!link || link.state !== "open") return null;
			if (link.turn_id) {
				updateRowIf(db, "turns", link.turn_id, { status: "open" }, { status: "aborted" }, siteId);
			}
			const thread = db
				.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ? AND deleted = 0")
				.get(link.thread_id);
			if (thread) {
				insertMessageRow(
					db,
					{
						id: randomUUID(),
						thread_id: link.thread_id,
						role: "alert",
						content: EXTERNAL_WAKE_INTERRUPTED_TEXT,
						model_id: null,
						tool_name: null,
						created_at: now,
						modified_at: now,
						host_origin: siteId,
						deleted: 0,
						exit_code: null,
						metadata: null,
					},
					siteId,
				);
			}
			const outcome: ExternalWakeOutcomeRecord = {
				kind: "result",
				body: { wake_id: wakeId, turn_id: link.turn_id, status: "interrupted" },
			};
			if (!settleExternalWakeTurn(db, wakeId, "finished", JSON.stringify(outcome), now)) {
				throw new Error("external wake link settled concurrently");
			}
			return outcome;
		},
		{ immediate: true },
	);
}

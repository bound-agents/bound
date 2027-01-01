import type { Database } from "bun:sqlite";
import { createLogger } from "@bound/shared";
import { withTx } from "./change-log";
import { EXTERNAL_WAKE_WITH_TEXT, eraseExternalWakes } from "./dispatch";
import { emitDurableWorkWritten } from "./durable-work";
import { settleErasedExternalWake, UNSETTLED_SEND_STATES } from "./external-wake-sends";
import { REDACTED_CONTENT } from "./repositories/messages";

/**
 * Piece 13 step 4 (R-ET113, D7): erasures that arrive by any path (sync replay,
 * snapshot, row pull, or a local write that does not call eraseExternalWakes) are
 * recorded by triggers in the writing transaction and acted on by
 * {@link drainExternalWakeErasures} after commit and at startup. Host-local, unsynced.
 *
 * Kinds: `message` (redacted or deleted), `memory` (tombstoned or redacted),
 * `thread_text` (summary or title cleared), `thread_deleted` (soft-deleted).
 * Triggers record only while an external wake is queued on this host, or while
 * an unsettled ledger entry lists this exact source among its erasure keys
 * (`external_wake_send_keys`, primary-key probe), so the cost when none is
 * queued is the erasure predicate plus two indexed probes, and only for writes
 * that are erasures. A hard DELETE (reseed) records nothing.
 */
const EXTERNAL_WAKE_QUEUED = `EXISTS (SELECT 1 FROM durable_work
	WHERE kind = 'notify_wakeup' AND claim_state != 'consumed' AND ${EXTERNAL_WAKE_WITH_TEXT})`;

const sentWakeNames = (kind: string) => `EXISTS (SELECT 1 FROM external_wake_send_keys k
	JOIN external_wake_sends s ON s.wake_id = k.wake_id
	WHERE k.kind = '${kind}' AND k.source_id = NEW.id AND s.state IN (${UNSETTLED_SEND_STATES}))`;

const R = `'${REDACTED_CONTENT}'`;

function trigger(name: string, on: string, when: string, kind: string): string[] {
	// Dropped first so a changed text reaches an existing database.
	return [
		`DROP TRIGGER IF EXISTS ${name}`,
		`CREATE TRIGGER ${name} ${on} WHEN (${when}) AND (${EXTERNAL_WAKE_QUEUED} OR ${sentWakeNames(kind)})
		BEGIN INSERT OR IGNORE INTO external_wake_erasures (kind, source_id) VALUES ('${kind}', NEW.id); END`,
	];
}

/** Needs `durable_work`, `messages`, `semantic_memory` and `threads`. */
export function applyExternalWakeErasuresSchema(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS external_wake_erasures (
			kind TEXT NOT NULL CHECK (kind IN ('message', 'memory', 'thread_text', 'thread_deleted')),
			source_id TEXT NOT NULL,
			PRIMARY KEY (kind, source_id)
		) STRICT
	`);
	const triggers = [
		trigger(
			"external_wake_erasures_message_update",
			"AFTER UPDATE OF content, deleted ON messages",
			`(NEW.content = ${R} AND OLD.content IS NOT ${R}) OR (NEW.deleted = 1 AND OLD.deleted IS NOT 1)`,
			"message",
		),
		trigger(
			"external_wake_erasures_message_insert",
			"AFTER INSERT ON messages",
			`NEW.content = ${R} OR NEW.deleted = 1`,
			"message",
		),
		trigger(
			"external_wake_erasures_memory_update",
			"AFTER UPDATE OF value, deleted ON semantic_memory",
			`(NEW.value = ${R} AND OLD.value IS NOT ${R}) OR (NEW.deleted = 1 AND OLD.deleted IS NOT 1)`,
			"memory",
		),
		trigger(
			"external_wake_erasures_memory_insert",
			"AFTER INSERT ON semantic_memory",
			`NEW.value = ${R} OR NEW.deleted = 1`,
			"memory",
		),
		trigger(
			"external_wake_erasures_thread_text",
			"AFTER UPDATE OF summary, title ON threads",
			"(OLD.summary IS NOT NULL AND NEW.summary IS NULL) OR (OLD.title IS NOT NULL AND NEW.title IS NULL)",
			"thread_text",
		),
		trigger(
			"external_wake_erasures_thread_deleted",
			"AFTER UPDATE OF deleted ON threads",
			"NEW.deleted = 1 AND OLD.deleted IS NOT 1",
			"thread_deleted",
		),
		trigger(
			"external_wake_erasures_thread_insert",
			"AFTER INSERT ON threads",
			"NEW.deleted = 1",
			"thread_deleted",
		),
	];
	for (const sql of triggers.flat()) db.run(sql);
}

/**
 * Act on every recorded erasure: delete the queued external wakes that name it and
 * settle their ledger entries, then forget the record, in one transaction. A crash
 * before commit leaves the records for the next drain (startup). A wake an earlier
 * eraseExternalWakes call already removed is not matched again, so nothing is
 * erased or alerted twice. Returns wakes deleted.
 */
export function drainExternalWakeErasures(db: Database, siteId: string): number {
	// A fixture schema without the table (sync harness) has nothing to drain.
	if (
		!db
			.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'external_wake_erasures'")
			.get()
	)
		return 0;
	// Raw read justification: external_wake_erasures is a host-local table, not a synced table.
	if (!db.query("SELECT 1 FROM external_wake_erasures LIMIT 1").get()) return 0;
	const replies: Array<{ id: string; target_site_id: string }> = [];
	const erased = withTx(
		db,
		() => {
			const records = db
				.query<{ kind: string; source_id: string }, []>(
					"SELECT kind, source_id FROM external_wake_erasures",
				)
				.all();
			let erased = 0;
			for (const { kind, source_id: id } of records) {
				const sources =
					kind === "message"
						? { messageIds: [id] }
						: kind === "memory"
							? { keys: [`memory:${id}`] }
							: kind === "thread_text"
								? { keys: [`thread:${id}`] }
								: { threadId: id };
				erased += eraseExternalWakes(db, sources, { siteId, replies });
				// Hub decision: an entry whose row already left (accepted, uncertain)
				// is settled from its stored keys; the hub never replies for it.
				const sent = db
					.query<{ wake_id: string }, [string, string]>(
						`SELECT k.wake_id FROM external_wake_send_keys k
						 JOIN external_wake_sends s ON s.wake_id = k.wake_id
						 WHERE k.kind = ? AND k.source_id = ? AND s.state IN (${UNSETTLED_SEND_STATES})`,
					)
					.all(kind, id);
				for (const { wake_id } of sent) {
					if (settleErasedExternalWake(db, wake_id, siteId)) erased++;
				}
			}
			db.run("DELETE FROM external_wake_erasures");
			return erased;
		},
		{ immediate: true },
	);
	// Route-host refusals leave only after the commit.
	emitDurableWorkWritten(replies);
	return erased;
}

const logger = createLogger("@bound/core", "external-wake-erasures");

/**
 * For a writer that has just committed an erasure (or any write that may have
 * recorded one). Inside an open transaction it does nothing: the records wait for
 * the caller's next drain after its commit, or the startup drain. A failing drain
 * is logged and never reported as the writer's failure; its records stay for the
 * next drain. Returns wakes deleted (0 when skipped or failed).
 */
export function drainExternalWakeErasuresAfterCommit(
	db: Database,
	siteId: string,
	log: { warn: (message: string, data?: Record<string, unknown>) => void } = logger,
): number {
	if (db.inTransaction) return 0;
	try {
		return drainExternalWakeErasures(db, siteId);
	} catch (error) {
		log.warn("External wake erasure drain failed; its records wait for the next drain", {
			error: error instanceof Error ? error.message : String(error),
		});
		return 0;
	}
}

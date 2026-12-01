/** Heartbeat-time cleanup passes: stale ephemeral VFS files and legacy outbox-audit memory rows. */

import type { Database } from "bun:sqlite";
import { listActiveMemoryIdsByKeyPrefix, softDelete } from "@bound/core";

/** Files older than this are considered stale. */
const STALE_FILE_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours

/** Ephemeral path prefixes that are safe to prune. */
const EPHEMERAL_PATH_PATTERNS = ["/tmp/%", "/home/user/.tool-results/%"] as const;

export function cleanupStaleFiles(db: Database, siteId: string): { pruned: number } {
	const cutoff = new Date(Date.now() - STALE_FILE_AGE_MS).toISOString();

	const likeClauses = EPHEMERAL_PATH_PATTERNS.map(() => "path LIKE ?").join(" OR ");
	const params = [cutoff, ...EPHEMERAL_PATH_PATTERNS];

	const rows = db
		.prepare(
			`SELECT id FROM files
			 WHERE deleted = 0 AND modified_at < ?
			 AND (${likeClauses})`,
		)
		.all(...params) as Array<{ id: string }>;

	for (const row of rows) {
		softDelete(db, "files", row.id, siteId);
	}

	return { pruned: rows.length };
}

/** Per-row outbox-audit findings formerly persisted to semantic_memory (#370). */
const OUTBOX_AUDIT_FINDING_PREFIX = "_validation:outbox-audit:";
const OUTBOX_AUDIT_LAST_RUN_KEY = "_validation:outbox-audit-last-run";
/** Bounds each heartbeat's changelog burst while the legacy flood drains. */
const OUTBOX_AUDIT_CLEANUP_BATCH = 500;

/**
 * Soft-delete legacy per-row `_validation:outbox-audit:<table>:<row_id>`
 * entries in bounded batches. The audit now logs findings instead of
 * persisting them; this drains the rows earlier builds wrote. The cadence
 * marker `_validation:outbox-audit-last-run` is never touched.
 */
export function cleanupOutboxAuditEntries(
	db: Database,
	siteId: string,
	limit: number = OUTBOX_AUDIT_CLEANUP_BATCH,
): { pruned: number } {
	const rows = listActiveMemoryIdsByKeyPrefix(db, OUTBOX_AUDIT_FINDING_PREFIX, limit).filter(
		(row) => row.key !== OUTBOX_AUDIT_LAST_RUN_KEY,
	);
	for (const row of rows) {
		softDelete(db, "semantic_memory", row.id, siteId);
	}
	return { pruned: rows.length };
}

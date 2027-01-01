/** Heartbeat-time cleanup passes: stale ephemeral VFS files and legacy outbox-audit memory rows. */

import type { Database } from "bun:sqlite";
import {
	drainExternalWakeErasures,
	listActiveMemoryIdsByKeyPrefix,
	listPrunableEmptyThreadIds,
	softDelete,
} from "@bound/core";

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
	drainExternalWakeErasures(db, siteId);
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
	drainExternalWakeErasures(db, siteId);
	return { pruned: rows.length };
}

/** Empty threads younger than this are left alone (a client may be about to write). */
const EMPTY_THREAD_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
/** Bounds each heartbeat's changelog burst while an existing backlog drains. */
const EMPTY_THREAD_CLEANUP_BATCH = 200;

export interface CleanupEmptyThreadsOptions {
	/** Epoch ms used as "now"; defaults to `Date.now()`. */
	now?: number;
	/** Minimum age (both `created_at` and `modified_at`); defaults to 24h. */
	maxAgeMs?: number;
	/** Maximum threads soft-deleted per call; defaults to 200. */
	limit?: number;
}

/**
 * Soft-delete live threads that never received a message and have sat idle
 * past the cutoff (#542). Only threads originated on THIS host (`host_origin
 * === siteId`) are candidates (#550): a peer's zero-message view of a remote
 * thread may just mean its messages have not replicated yet. Threads still
 * referenced by a live task, webhook, RSS feed, check, client session, or
 * child thread are skipped (see `listPrunableEmptyThreadIds`). Each delete
 * goes through `softDelete`, so tombstones replicate via the outbox.
 */
export function cleanupEmptyThreads(
	db: Database,
	siteId: string,
	options: CleanupEmptyThreadsOptions = {},
): { pruned: number } {
	const now = options.now ?? Date.now();
	const cutoff = new Date(now - (options.maxAgeMs ?? EMPTY_THREAD_MAX_AGE_MS)).toISOString();
	const rows = listPrunableEmptyThreadIds(
		db,
		cutoff,
		options.limit ?? EMPTY_THREAD_CLEANUP_BATCH,
		siteId,
	);
	for (const row of rows) {
		softDelete(db, "threads", row.id, siteId);
	}
	// R-ET113: a queued external wake for a deleted thread goes with it.
	drainExternalWakeErasures(db, siteId);
	return { pruned: rows.length };
}

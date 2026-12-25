import type { Database } from "bun:sqlite";
import {
	countSyncStatePeers,
	getChangeLogHlcAtOffset,
	hasSyncRecoveryObligation,
	pruneConsumedDurableWork,
	pruneExpiredDeadLetters,
	pruneMisfiledConsumedDeadLetters,
	pruneRelayCycles,
} from "@bound/core";
import type { Logger } from "@bound/shared";
import { HLC_ZERO } from "@bound/shared";
import { getMinConfirmedHlc } from "./peer-cursor.js";

export function determinePruningMode(db: Database): "multi-host" | "single-host" {
	return countSyncStatePeers(db) > 0 || hasSyncRecoveryObligation(db)
		? "multi-host"
		: "single-host";
}

const RETAINED_ENTRIES = 100_000;
const PRUNE_BATCH_SIZE = 1_000;

export function pruneChangeLog(
	db: Database,
	mode: "multi-host" | "single-host",
	logger?: Logger,
): { deleted: number } {
	const cutoff =
		mode === "single-host" && !hasSyncRecoveryObligation(db)
			? getChangeLogHlcAtOffset(db, RETAINED_ENTRIES)
			: getMinConfirmedHlc(db);
	if (!cutoff || cutoff === HLC_ZERO) return { deleted: 0 };

	const { changes: deleted } = db.run(
		"DELETE FROM change_log WHERE hlc IN (SELECT hlc FROM change_log WHERE hlc <= ? ORDER BY hlc LIMIT ?)",
		[cutoff, PRUNE_BATCH_SIZE],
	);
	if (deleted > 0) logger?.debug("Pruned change_log batch", { deleted, mode, cutoff });
	return { deleted };
}

/** Reclaim freed pages incrementally (default 8192 pages = 32MB per cycle at 4KB page size). */
export function runIncrementalVacuum(db: Database, pages = 8192): void {
	db.run(`PRAGMA incremental_vacuum(${pages})`);
}

/** Drain the entire freelist on startup so accumulated bloat is reclaimed immediately. */
export function drainFreelistOnStartup(db: Database, logger?: Logger): void {
	// Raw read justification: PRAGMA freelist_count reads SQLite file metadata.
	const row = db.query("PRAGMA freelist_count").get() as { freelist_count: number } | null;
	const freePages = row?.freelist_count ?? 0;
	if (freePages < 1000) return;

	const reclaimMb = ((freePages * 4096) / 1_048_576).toFixed(1);
	logger?.info(`[vacuum] Draining ${freePages} free pages (${reclaimMb} MB) on startup`);
	db.run(`PRAGMA incremental_vacuum(${freePages})`);
}

export function startPruningLoop(
	db: Database,
	intervalMs: number,
	logger?: Logger,
): { stop: () => void } {
	let continuation: Timer | null = null;
	const pruneBatch = () => {
		continuation = null;
		try {
			const { deleted } = pruneChangeLog(db, determinePruningMode(db), logger);
			if (deleted === PRUNE_BATCH_SIZE) continuation = setTimeout(pruneBatch, 0).unref();
		} catch (error) {
			logger?.warn("Change log pruning failed", { error });
		}
	};

	const timerId = setInterval(() => {
		if (!continuation) pruneBatch();

		const relayCyclesPruned = pruneRelayCycles(db, 30);
		if (relayCyclesPruned > 0) {
			logger?.debug("Pruned relay cycles", { count: relayCyclesPruned });
		}

		const dispatchCutoff = new Date(Date.now() - 3_600_000).toISOString();
		const durableDispatchPruned = pruneConsumedDurableWork(db, dispatchCutoff);
		if (durableDispatchPruned > 0) {
			logger?.debug("Pruned consumed durable_work", { count: durableDispatchPruned });
		}
		// #453: shed consumed rows the pre-fix expiry sweep mis-filed as 7-day dead letters.
		const misfiledPruned = pruneMisfiledConsumedDeadLetters(db);
		if (misfiledPruned > 0) {
			logger?.info("Pruned consumed durable_work rows mis-filed as dead letters", {
				count: misfiledPruned,
			});
		}
		// Dead-letter writers stamp expires_at = dead_lettered_at + 7d and nothing else
		// deletes past it. durable_work is local-only (invariant #3), so a hard DELETE
		// is correct. Live pending rows are left alone: age-based deletion of undrained
		// work would be silent data loss; pending residue is `workspool purge`'s job.
		const deadLettersPruned = pruneExpiredDeadLetters(db);
		if (deadLettersPruned > 0) {
			logger?.info("Pruned expired durable_work dead letters", { count: deadLettersPruned });
		}

		runIncrementalVacuum(db);
	}, intervalMs);

	return {
		stop: () => {
			clearInterval(timerId);
			if (continuation) clearTimeout(continuation);
		},
	};
}

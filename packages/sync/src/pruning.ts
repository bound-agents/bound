import type { Database } from "bun:sqlite";
import {
	countChangeLogEntries,
	countSyncStatePeers,
	getChangeLogHlcAtOffset,
	pruneConsumedDurableWork,
	pruneExpiredDeadLetters,
	pruneMisfiledConsumedDeadLetters,
	pruneRelayCycles,
} from "@bound/core";
import type { Logger } from "@bound/shared";
import { HLC_ZERO } from "@bound/shared";
import { getMinConfirmedHlc } from "./peer-cursor.js";

export function determinePruningMode(db: Database): "multi-host" | "single-host" {
	const peerCount = countSyncStatePeers(db);

	if (peerCount === 0) {
		return "single-host";
	}

	return "multi-host";
}

export function pruneChangeLog(
	db: Database,
	mode: "multi-host" | "single-host",
	logger?: Logger,
): { deleted: number } {
	if (mode === "single-host") {
		// Retain recent changelog entries in single-host mode so they are available
		// when multi-host sync is enabled later. Cap at 100k entries to bound growth.
		const MAX_SINGLE_HOST_ENTRIES = 100_000;
		const count = countChangeLogEntries(db);

		if (count <= MAX_SINGLE_HOST_ENTRIES) {
			return { deleted: 0 };
		}

		const cutoffHlc = getChangeLogHlcAtOffset(db, MAX_SINGLE_HOST_ENTRIES);
		if (!cutoffHlc) return { deleted: 0 };

		// Raw read justification: this call prunes the local change log; it is not a read.
		db.query("DELETE FROM change_log WHERE hlc <= ?").run(cutoffHlc);
		// Raw read justification: SELECT changes() reads SQLite connection metadata.
		const deletedRow = db.query("SELECT changes() as count").get() as { count: number } | undefined;
		const deleted = deletedRow?.count ?? 0;

		if (deleted > 0) {
			logger?.info(
				`Pruned ${deleted} old change_log entries in single-host mode (cap: ${MAX_SINGLE_HOST_ENTRIES})`,
			);
		}
		return { deleted };
	}

	const minHlc = getMinConfirmedHlc(db);

	if (minHlc === HLC_ZERO) {
		return { deleted: 0 };
	}

	// Raw read justification: this call prunes the local change log; it is not a read.
	db.query("DELETE FROM change_log WHERE hlc <= ?").run(minHlc);

	// Raw read justification: SELECT changes() reads SQLite connection metadata.
	const countResult = db.query("SELECT changes() as count").get() as { count: number } | undefined;
	const deleted = countResult?.count ?? 0;

	if (deleted > 0) {
		logger?.info(`Pruned ${deleted} change_log entries through hlc ${minHlc} in multi-host mode`);
	}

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
	let timerId: Timer | null = null;
	let stopped = false;

	const startLoop = () => {
		if (stopped) return;

		timerId = setInterval(() => {
			if (stopped) return;

			const mode = determinePruningMode(db);
			pruneChangeLog(db, mode, logger);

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
	};

	startLoop();

	return {
		stop: () => {
			stopped = true;
			if (timerId) clearInterval(timerId);
		},
	};
}

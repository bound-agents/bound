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

/** Pages in the first pass of a backlog: a small probe that measures this disk. */
export const RECLAIM_INITIAL_PASS_PAGES = 64;
export const RECLAIM_MIN_PASS_PAGES = 8;
/** Caps the frames one pass can append to the WAL before the next autocheckpoint. */
export const RECLAIM_MAX_PASS_PAGES = 1024;
const RECLAIM_PASS_BUDGET_MS = 50;
const RECLAIM_MIN_GAP_MS = 100;
/** Idle time between passes, as a multiple of the last pass: at most 20% duty cycle. */
const RECLAIM_GAP_FACTOR = 4;
const RECLAIM_START_DELAY_MS = 10_000;
const RECLAIM_PROGRESS_LOG_MS = 60_000;
/** Backlogs smaller than this are reclaimed without log lines. */
const RECLAIM_LOG_THRESHOLD_PAGES = 1000;

/**
 * Size the next pass from the last one. A single `incremental_vacuum` call
 * cannot be interrupted, so the time budget is enforced by predicting: scale
 * the page count by budget / measured time, never more than doubling per step.
 */
export function nextPassPages(pages: number, elapsedMs: number, budgetMs: number): number {
	const ceiling = Math.min(pages * 2, RECLAIM_MAX_PASS_PAGES);
	const target = elapsedMs <= 0 ? ceiling : Math.floor((pages * budgetMs) / elapsedMs);
	return Math.max(RECLAIM_MIN_PASS_PAGES, Math.min(ceiling, target));
}

export interface FreelistReclaimerOptions {
	logger?: Logger;
	/** Target wall time of one pass. */
	passBudgetMs?: number;
	/** Minimum clock time between progress lines. */
	progressLogMs?: number;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
}

export interface FreelistReclaimer {
	/** Schedule reclamation if free pages exist and no pass is pending. */
	kick(delayMs?: number): void;
	stop(): void;
	readonly running: boolean;
}

function readPragmaNumber(db: Database, pragma: string): number {
	// Raw read justification: PRAGMAs read SQLite file metadata.
	const row = db.query(`PRAGMA ${pragma}`).get() as Record<string, number> | null;
	return row?.[pragma] ?? 0;
}

function mb(pages: number, pageSize: number): string {
	return ((pages * pageSize) / 1_048_576).toFixed(1);
}

/**
 * Background freelist reclamation (#1039). Each pass is one short
 * `incremental_vacuum` write transaction sized to a time budget, followed by a
 * yield of several pass-lengths so health checks, heartbeats, sync and other
 * writers get the event loop and the write lock. Passes never overlap, a
 * drained freelist leaves no timer, and databases not in incremental
 * auto-vacuum mode are left alone.
 */
export function createFreelistReclaimer(
	db: Database,
	options: FreelistReclaimerOptions = {},
): FreelistReclaimer {
	const logger = options.logger;
	const budgetMs = options.passBudgetMs ?? RECLAIM_PASS_BUDGET_MS;
	const progressLogMs = options.progressLogMs ?? RECLAIM_PROGRESS_LOG_MS;
	const now = options.now ?? (() => performance.now());
	const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms).unref());
	const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as Timer));

	let timer: unknown = null;
	let stopped = false;
	let passPages = RECLAIM_INITIAL_PASS_PAGES;
	let backlog: {
		startPages: number;
		reclaimed: number;
		startedAt: number;
		lastLogAt: number;
		pageSize: number;
		logged: boolean;
	} | null = null;

	const finish = () => {
		if (backlog?.logged) {
			const seconds = ((now() - backlog.startedAt) / 1000).toFixed(1);
			logger?.info(
				`[vacuum] Reclaimed ${backlog.reclaimed} free pages (${mb(backlog.reclaimed, backlog.pageSize)} MB) in ${seconds}s`,
			);
		}
		backlog = null;
		passPages = RECLAIM_INITIAL_PASS_PAGES;
	};

	const pass = () => {
		timer = null;
		if (stopped) return;
		try {
			const before = readPragmaNumber(db, "freelist_count");
			if (before === 0) {
				finish();
				return;
			}
			if (!backlog) {
				const pageSize = readPragmaNumber(db, "page_size") || 4096;
				const logged = before >= RECLAIM_LOG_THRESHOLD_PAGES;
				const startedAt = now();
				backlog = {
					startPages: before,
					reclaimed: 0,
					startedAt,
					lastLogAt: startedAt,
					pageSize,
					logged,
				};
				if (logged) {
					logger?.info(
						`[vacuum] Reclaiming ${before} free pages (${mb(before, pageSize)} MB) in the background`,
					);
				}
			}
			const pages = Math.min(passPages, before);
			const startedAt = now();
			db.run(`PRAGMA incremental_vacuum(${pages})`);
			const elapsedMs = now() - startedAt;
			const after = readPragmaNumber(db, "freelist_count");
			backlog.reclaimed += Math.max(0, before - after);
			if (after === 0 || after >= before) {
				finish();
				return;
			}
			passPages = nextPassPages(pages, elapsedMs, budgetMs);
			const at = now();
			if (backlog.logged && at - backlog.lastLogAt >= progressLogMs) {
				backlog.lastLogAt = at;
				logger?.info(
					`[vacuum] Reclaim progress: ${backlog.reclaimed} of ${backlog.startPages} pages, ${after} free pages remaining`,
					{ pass_pages: pages, pass_ms: Math.round(elapsedMs) },
				);
			}
			timer = setTimer(pass, Math.max(RECLAIM_MIN_GAP_MS, elapsedMs * RECLAIM_GAP_FACTOR));
		} catch (error) {
			logger?.warn("[vacuum] Freelist reclamation pass failed", { error });
			backlog = null;
			passPages = RECLAIM_INITIAL_PASS_PAGES;
		}
	};

	return {
		kick(delayMs = RECLAIM_START_DELAY_MS) {
			if (stopped || timer !== null) return;
			try {
				// 2 = INCREMENTAL. NONE keeps its freelist; FULL reclaims at commit.
				if (readPragmaNumber(db, "auto_vacuum") !== 2) return;
				if (readPragmaNumber(db, "freelist_count") === 0) return;
			} catch (error) {
				logger?.warn("[vacuum] Could not read freelist state", { error });
				return;
			}
			timer = setTimer(pass, delayMs);
		},
		stop() {
			stopped = true;
			if (timer !== null) clearTimer(timer);
			timer = null;
		},
		get running() {
			return timer !== null;
		},
	};
}

export function startPruningLoop(
	db: Database,
	intervalMs: number,
	logger?: Logger,
	reclaimOptions: FreelistReclaimerOptions = {},
): { stop: () => void } {
	const reclaimer = createFreelistReclaimer(db, { logger, ...reclaimOptions });
	// Startup never waits for reclamation: the first pass runs on a timer.
	reclaimer.kick();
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

		reclaimer.kick(0);
	}, intervalMs);

	return {
		stop: () => {
			clearInterval(timerId);
			reclaimer.stop();
			if (continuation) clearTimeout(continuation);
		},
	};
}

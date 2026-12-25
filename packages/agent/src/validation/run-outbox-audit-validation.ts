/**
 * Outbox audit validator — runtime detector for direct writes to
 * synced tables that bypass the outbox.
 *
 * The static check at `scripts/validate-outbox-invariant.ts` greps
 * source for raw SQL mutations against synced-table names; this
 * validator is the **runtime** complement, catching:
 *
 *   - Dynamic SQL constructed via template literals where the table
 *     name isn't a literal (the regex misses these).
 *   - Future bypasses introduced via libraries / helpers we don't
 *     yet ban.
 *   - Local-only test setup that snuck into production paths.
 *
 * The audit checks visited rows in the evidence window for any retained
 * `(table_name, row_id)` outbox entry. It does not verify the logged image:
 * a direct update to a row with an older surviving entry can still go unnoticed.
 *
 * The hourly pass also seeks one recent page for messages, turns, and live
 * files. It starts at the previous completed seek pass's stability cutoff or
 * the evidence horizon, whichever is later. This closes gaps in the time
 * range, not in row coverage: the 32-row cap applies before residual filters,
 * so even filtered-out rows can crowd out eligible rows. The created_at seeks
 * miss old messages and turns, including rows whose modified_at was still too
 * new when their creation time was in range. The partial files index excludes
 * tombstones. Late-arriving or backdated writes can fall behind the seek, and
 * writes that leave modified_at unchanged may fall outside the evidence window
 * or retain a snapshot exemption. Rotation can still find eligible missed rows,
 * but evidence can expire before the cursor reaches them. Physical deletes
 * leave no row to inspect.
 *
 * Documented narrow exceptions:
 *
 *   - `semantic_memory.last_accessed_at` bumps via
 *     `bumpRenderedDetailEntries` write `last_accessed_at` only and
 *     do NOT advance `modified_at`. Audit keys on `modified_at` so
 *     these correctly fall outside the audit's claim space.
 *
 *   - Snapshot seeding / row-pull backfill: `applySnapshotRows` lands
 *     peer row images without a local change_log entry and records each
 *     written `(table, row_id, modified_at)` in the local-only
 *     `snapshot_applied_rows` table. A candidate whose current
 *     `modified_at` still matches that recorded image is exempt; a later
 *     raw write that moves `modified_at` without the outbox is flagged.
 *     Rows younger than 30 minutes are also skipped (stability threshold).
 *
 *   - Pruned change_log entries (the **evidence horizon**):
 *     `change_log` retention is finite. Multi-host pruning
 *     (`packages/sync/src/pruning.ts`) deletes entries below the
 *     minimum confirmed peer HLC; single-host mode caps at 100k
 *     entries. A row whose change_log entry has been legitimately
 *     pruned would, under a naive audit, be indistinguishable from
 *     a row that never went through the outbox.
 *
 *     The audit anchors against `MIN(change_log.timestamp)` — the
 *     wall-clock time of the oldest surviving entry — and only
 *     audits rows whose `modified_at` is at or after that point.
 *     Older rows fall outside the audit's evidence horizon and are
 *     skipped. When `change_log` is empty the audit has no claim
 *     space at all and skips this run entirely.
 *
 *     A pending recovery gap means prefix deletion can have removed evidence
 *     at or above the timestamp horizon (HLC order is not timestamp order).
 *     Skip the pass without moving its scan positions or publishing recent-seek
 *     coverage. Recheck after yielding, in case a gap appeared mid-pass.
 *
 * Findings are returned on the report's `violations` array and logged by
 * heartbeat maintenance; they are NOT persisted to `semantic_memory`. Only the
 * `_validation:outbox-audit-last-run` cadence marker is written after a pass
 * (including an empty-log skip). Only a locally completed pass that ran all
 * recent seeks supplies the next seek's lower bound.
 */

import type { Database } from "bun:sqlite";
import {
	findMemoryValueByKey,
	getChangeLogHorizon,
	hasSyncRecoveryObligation,
	prepareOutboxAuditEvidence,
	prepareOutboxAuditPages,
	readOutboxAuditCursors,
	readOutboxAuditRecentPass,
	readRecentOutboxAuditPage,
	SYNCED_TABLE_NAMES,
	saveOutboxAuditCursors,
	saveOutboxAuditRecentPass,
} from "@bound/core";
import type { SyncedTableName } from "@bound/shared";
import { drainValidation } from "./validation-batches";
import { isValidationDue, recordValidationRun } from "./validation-entries";

const VALIDATION_INTERVAL_MS = 60 * 60 * 1000;
const OUTBOX_AUDIT_LAST_RUN_KEY = "_validation:outbox-audit-last-run";
const FALLBACK_PAGE_BUDGET = 16;

/**
 * Stability threshold — rows whose `modified_at` is within this
 * window are skipped to avoid false positives during snapshot
 * seeding on new spokes (where the bulk-insert path lands rows
 * ahead of change_log replay).
 */
const STABILITY_THRESHOLD_MS = 30 * 60 * 1000;

function skippedForRecoveryGap(db: Database, siteId: string, nowMs: number): OutboxAuditReport {
	updateLastRun(db, siteId, nowMs);
	return {
		rowsExamined: 0,
		rowsVisited: 0,
		violationsFound: 0,
		tablesScanned: 0,
		evidenceHorizon: null,
		skipReason: "recovery-gap",
		violations: [],
	};
}

export interface OutboxAuditReport {
	rowsExamined: number;
	/** Source rows read by candidate pages, including filtered and overlapping visits. */
	rowsVisited: number;
	violationsFound: number;
	tablesScanned: number;
	/**
	 * `null` when the audit skipped for an empty log or a pending recovery gap.
	 * Otherwise the earliest retained `change_log.timestamp` at run start;
	 * rows older than that fall outside the audit's claim space.
	 */
	evidenceHorizon: string | null;
	skipReason?: "recovery-gap";
	/** Every flagged row, in scan order. Logged by the caller, never persisted. */
	violations: Array<{ table: string; row_id: string; modified_at: string }>;
}

/**
 * Returns the wall-clock timestamp of the oldest surviving
 * `change_log` entry, or `null` if the table is empty. Used as the
 * lower bound for audit eligibility — older rows have ambiguous
 * provenance (entry pruned vs entry never written) and are skipped.
 *
 * Sample the horizon before recording the cadence marker so the validator's
 * own bookkeeping cannot anchor an otherwise empty log.
 */
function getEvidenceHorizon(db: Database): string | null {
	return getChangeLogHorizon(db);
}

function getSeekLower(db: Database, evidenceHorizon: string, nowMs: number): string {
	const marker = findMemoryValueByKey(db, OUTBOX_AUDIT_LAST_RUN_KEY)?.value;
	// Older versions, empty-log skips, and remote passes can write the cadence
	// marker without running the local seeks. Don't treat those as coverage.
	if (!marker || marker !== readOutboxAuditRecentPass(db)) return evidenceHorizon;
	const previousRunMs = Date.parse(marker);
	if (
		!Number.isFinite(previousRunMs) ||
		previousRunMs > nowMs ||
		new Date(previousRunMs).toISOString() !== marker
	) {
		return evidenceHorizon;
	}
	const previousCutoff = new Date(previousRunMs - STABILITY_THRESHOLD_MS).toISOString();
	return previousCutoff > evidenceHorizon ? previousCutoff : evidenceHorizon;
}

export function runOutboxAuditValidation(
	db: Database,
	siteId: string,
	nowMs: number,
): OutboxAuditReport {
	return drainValidation(outboxAuditSteps(db, siteId, nowMs));
}

export function* outboxAuditSteps(
	db: Database,
	siteId: string,
	nowMs: number,
	logStep?: (step: string, startedAt: number) => void,
): Generator<void, OutboxAuditReport> {
	if (hasSyncRecoveryObligation(db)) return skippedForRecoveryGap(db, siteId, nowMs);
	let startedAt = performance.now();
	const evidenceHorizon = getEvidenceHorizon(db);

	logStep?.("outbox-audit-setup", startedAt);

	// No surviving change_log entries → the audit has no anchor
	// and cannot distinguish bypass from pruned-but-legitimate. Skip
	// cleanly rather than flag every row in the database.
	if (evidenceHorizon === null) {
		updateLastRun(db, siteId, nowMs);
		return {
			rowsExamined: 0,
			rowsVisited: 0,
			violationsFound: 0,
			tablesScanned: 0,
			evidenceHorizon: null,
			violations: [],
		};
	}

	const stableMs = nowMs - STABILITY_THRESHOLD_MS;
	const stabilityCutoff = new Date(stableMs).toISOString();
	const seekLower = getSeekLower(db, evidenceHorizon, nowMs);
	const pendingSeeks = new Set<SyncedTableName>(["messages", "turns", "files"]);

	let rowsExamined = 0;
	let rowsVisited = 0;
	const violations: OutboxAuditReport["violations"] = [];
	let tablesScanned = 0;

	const hasEntry = prepareOutboxAuditEvidence(db);
	const cursors = readOutboxAuditCursors(db);
	let progressChanged = false;
	for (const table of SYNCED_TABLE_NAMES) {
		// Yield before every table and page so the scheduler can recheck its lease.
		yield;
		if (hasSyncRecoveryObligation(db)) return skippedForRecoveryGap(db, siteId, nowMs);
		const pages = prepareOutboxAuditPages(
			db,
			table,
			evidenceHorizon,
			stabilityCutoff,
			cursors[table],
		);
		if (!pages) continue;
		tablesScanned++;
		const reported = new Set<string>();
		const examine = (
			{ rows, visited }: NonNullable<ReturnType<typeof readRecentOutboxAuditPage>>,
			remaining: number,
		): number => {
			rowsVisited += visited;
			// Between batches pruning may have removed evidence. Never call a
			// missing entry a violation against a stale lower bound.
			const horizon = rows.length > 0 ? getEvidenceHorizon(db) : null;
			for (const row of rows) {
				if (row.snapshot) continue;
				rowsExamined++;
				if (
					horizon !== null &&
					row.modified_at >= horizon &&
					!reported.has(row.row_id) &&
					hasEntry(table, row.row_id) === null
				) {
					reported.add(row.row_id);
					violations.push({ table, row_id: row.row_id, modified_at: row.modified_at });
				}
				if (--remaining === 0) break;
			}
			return remaining;
		};
		let remaining = 1000;
		let fallbackPages = 0;
		for (;;) {
			startedAt = performance.now();
			const page = pages.next();
			if (page.done) {
				if (cursors[table] !== undefined) {
					delete cursors[table];
					progressChanged = true;
				}
				break;
			}
			const { next } = page.value;
			remaining = examine(page.value, remaining);
			logStep?.(`outbox-audit-batch:${table}`, startedAt);
			if (next) {
				cursors[table] = next;
				progressChanged = true;
				fallbackPages++;
			}
			if (remaining === 0 || fallbackPages === FALLBACK_PAGE_BUDGET) break;
			yield;
			if (hasSyncRecoveryObligation(db)) return skippedForRecoveryGap(db, siteId, nowMs);
		}
		yield;
		if (hasSyncRecoveryObligation(db)) return skippedForRecoveryGap(db, siteId, nowMs);
		startedAt = performance.now();
		const recent = readRecentOutboxAuditPage(
			db,
			table,
			seekLower,
			evidenceHorizon,
			stabilityCutoff,
		);
		if (recent) {
			examine(recent, recent.visited);
			logStep?.(`outbox-audit-recent:${table}`, startedAt);
			pendingSeeks.delete(table);
		}
	}

	if (progressChanged) saveOutboxAuditCursors(db, cursors);
	if (pendingSeeks.size === 0) {
		// Publish proof only after every seek. If writing the cadence marker fails,
		// the mismatch falls back to the horizon on the next pass.
		saveOutboxAuditRecentPass(db, new Date(nowMs).toISOString());
	}
	updateLastRun(db, siteId, nowMs);
	return {
		rowsExamined,
		rowsVisited,
		violationsFound: violations.length,
		tablesScanned,
		evidenceHorizon,
		violations,
	};
}

/** True if the outbox-audit sweep has never run or its last run predates `VALIDATION_INTERVAL_MS`. */
export function shouldRunOutboxAuditValidation(db: Database, nowMs: number): boolean {
	return isValidationDue(db, OUTBOX_AUDIT_LAST_RUN_KEY, nowMs, VALIDATION_INTERVAL_MS);
}

function updateLastRun(db: Database, siteId: string, nowMs: number): void {
	recordValidationRun(db, siteId, OUTBOX_AUDIT_LAST_RUN_KEY, "validation:outbox-audit", nowMs);
}

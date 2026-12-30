import type { Database } from "bun:sqlite";
import { DEFERRED_INDEXES, listMissingDeferredIndexes } from "@bound/core";
import type { Logger } from "@bound/shared";
import { pruneResolvedAdvisories } from "./advisories";
import {
	cleanupEmptyThreads,
	cleanupOutboxAuditEntries,
	cleanupStaleFiles,
} from "./cleanup-stale-files";
import { buildDetectorSection } from "./heartbeat-detectors";
import { clearStaleSummaries } from "./redaction";
import { logSlowStep } from "./slow-step";
import { describeListedThreadAgent, threadReader, toOneLine } from "./thread-identity";
import {
	outboxAuditSteps,
	shouldRunOutboxAuditValidation,
} from "./validation/run-outbox-audit-validation";
import { runR_VC9Validation, shouldRunR_VC9Validation } from "./validation/run-r-vc9-validation";
import {
	shouldRunStablePrefixDriftValidation,
	stablePrefixDriftSteps,
} from "./validation/run-stable-prefix-drift-validation";
import { drainValidationInBatches } from "./validation/validation-batches";

const DEFAULT_INSTRUCTIONS =
	"Review system state. If advisories need attention, address them. If tasks have failed, investigate. Otherwise, note what you observed.";

type HeartbeatOptions = {
	siteId?: string;
	logger?: Logger;
	taskId?: string;
	/** The firing's execution thread; says whose threads the listing reads as its own. */
	threadId?: string;
};

/** Per-row outbox-audit violations logged per run; the rest are summarized. */
const OUTBOX_AUDIT_LOG_SAMPLE_CAP = 10;
const CHANGE_LOG_VALIDATION_INDEXES = new Set(
	DEFERRED_INDEXES.filter(({ table }) => table === "change_log").map(({ name }) => name),
);

export function buildHeartbeatContext(
	db: Database,
	lastRunAt: string | null,
	options?: HeartbeatOptions,
): string {
	const log = (step: string, startedAt: number) =>
		logSlowStep(options?.logger, "[heartbeat] Slow setup step", step, startedAt, {
			taskId: options?.taskId,
		});
	const timed = <T>(step: string, run: () => T): T => {
		const startedAt = performance.now();
		try {
			return run();
		} finally {
			log(step, startedAt);
		}
	};
	// Maintenance: prune stale resolved advisories
	const siteId = options?.siteId;
	if (siteId) {
		const { pruned } = timed("prune-advisories", () => pruneResolvedAdvisories(db, siteId));
		if (pruned > 0) {
			options.logger?.info(`[heartbeat] Pruned ${pruned} resolved advisories`);
		}

		// Cleanup: soft-delete stale ephemeral files (/tmp, .tool-results) older
		// than 48h. Purely mechanical — no agent involvement needed.
		const { pruned: filesPruned } = timed("cleanup-files", () => cleanupStaleFiles(db, siteId));
		if (filesPruned > 0) {
			options.logger?.info(`[heartbeat] Pruned ${filesPruned} stale files`);
		}

		// Cleanup: drain legacy per-row outbox-audit findings from
		// semantic_memory, 500 per heartbeat so the changelog burst stays
		// bounded. The audit no longer writes them (#370).
		const { pruned: auditPruned } = timed("cleanup-legacy-audit", () =>
			cleanupOutboxAuditEntries(db, siteId),
		);
		if (auditPruned > 0) {
			options.logger?.info(`[heartbeat] Pruned ${auditPruned} legacy outbox-audit entries`);
		}

		// Cleanup: soft-delete live threads with zero messages older than 24h
		// that nothing still references, 200 per heartbeat (#542).
		const { pruned: threadsPruned } = timed("cleanup-empty-threads", () =>
			cleanupEmptyThreads(db, siteId),
		);
		if (threadsPruned > 0) {
			options.logger?.info(`[heartbeat] Pruned ${threadsPruned} stale empty threads`);
		}

		// Cleanup: clear summaries a host that had not seen a redaction wrote
		// back (#909). Readers already ignore them; this removes the stored text.
		const { cleared } = timed("clear-stale-summaries", () => clearStaleSummaries(db, siteId));
		if (cleared > 0) {
			options.logger?.info(`[heartbeat] Cleared ${cleared} summaries of redacted messages`);
		}
	}

	// Run R-VC9 validation daily
	if (siteId && timed("memory-compliance-due", () => shouldRunR_VC9Validation(db, Date.now()))) {
		try {
			const report = timed("memory-compliance", () => runR_VC9Validation(db, siteId, Date.now()));
			if (report.rVc9NonCompliantCount > 0 || report.rVc9bNonCompliantCount > 0) {
				options.logger?.info(
					`[heartbeat] Memory compliance validation: ${report.rVc9NonCompliantCount} non-compliant entries, ${report.rVc9bNonCompliantCount} summary-gloss coverage issues detected`,
				);
			}
		} catch (validationError) {
			// Validation is advisory — errors do not break the heartbeat
			options.logger?.warn(
				"[heartbeat] Memory compliance validation error (advisory, non-blocking)",
				{
					error: String(validationError),
				},
			);
		}
	}

	const instructions = timed("standing-instructions", () => loadStandingInstructions(db));
	const advisorySection = timed("advisory-section", () => buildAdvisorySection(db, lastRunAt));
	const taskSection = timed("task-section", () => buildTaskSection(db, lastRunAt));
	const threadSection = timed("thread-section", () =>
		buildThreadSection(db, lastRunAt, options?.threadId),
	);
	const detectorSection = timed("detectors", () => buildDetectorSection(db));

	return `You are running a scheduled heartbeat check.

## Standing Instructions
These are your self-maintained response policies for heartbeat findings. You can update them via the memory tool (key: \`_heartbeat_instructions\`). Constraints: (1) each instruction must be a detection check or a response rule — never work generation. "Read N entries and synthesize" is a task, not a heartbeat instruction. (2) Each check must state a sunset condition: when can it be removed? (3) The total instruction set is capped at 2000 characters; additions require pruning. A healthy heartbeat trends towards fewer instructions, not more. If there's doubt about whether something belongs here, make it a new cron task instead.

${instructions}

## Advisories
${advisorySection}

## Anomaly Detection
${detectorSection ?? "No anomalies detected."}

## Recent Tasks
${taskSection}

## Thread Activity
${threadSection}

Review the above and take action on anything that needs attention.
If nothing needs attention, respond briefly with what you observed.`;
}

/** Advisory checks run alongside the loop, under its firing lease. */
export async function runHeartbeatValidations(
	db: Database,
	options: HeartbeatOptions & { siteId: string },
	keepGoing: () => boolean,
): Promise<void> {
	const { siteId, logger } = options;
	let nowMs: number;
	let auditDue: boolean;
	let driftDue: boolean;
	const log = (name: string, startedAt: number) =>
		logSlowStep(logger, "[heartbeat] Slow validation step", name, startedAt, {
			taskId: options.taskId,
		});
	try {
		if (!keepGoing()) return;
		nowMs = Date.now();
		auditDue = shouldRunOutboxAuditValidation(db, nowMs);
		driftDue = shouldRunStablePrefixDriftValidation(db, nowMs);
		if (!auditDue && !driftDue) return;
		// Check schema, not worker lifecycle: a failed build can leave indexes
		// missing. Leave both cadence markers untouched in that case.
		const missingIndexes = listMissingDeferredIndexes(db).filter((name) =>
			CHANGE_LOG_VALIDATION_INDEXES.has(name),
		);
		if (missingIndexes.length > 0) {
			logger?.info("[heartbeat] change_log validations skipped: required indexes missing", {
				indexes: missingIndexes,
			});
			return;
		}
	} catch (error) {
		logger?.warn("[heartbeat] Validation setup error (advisory, non-blocking)", {
			error: String(error),
		});
		return;
	}
	// Drift scans its recent lookback first; the outbox pass has a bounded
	// per-table fallback slice even when the retained corpus is much larger.
	try {
		if (driftDue) {
			const started = performance.now();
			const report = await drainValidationInBatches(
				stablePrefixDriftSteps(db, siteId, nowMs, log),
				keepGoing,
			);
			log("stable-prefix-drift-total", started);
			if (report && (report.composeDriftCount || report.collectDriftCount || report.unknownCount)) {
				logger?.info(
					`[heartbeat] Stable-prefix drift: ${report.composeDriftCount} compose, ${report.collectDriftCount} collect leaks detected over ${report.pairsExamined} pairs (${report.unknownCount} unclassifiable)`,
				);
				for (const leak of report.leaks)
					logger?.warn("[heartbeat] Stable-prefix drift leak", { ...leak });
			}
		}
	} catch (error) {
		logger?.warn("[heartbeat] Stable-prefix drift validation error (advisory, non-blocking)", {
			error: String(error),
		});
	}
	try {
		if (!auditDue || !keepGoing()) return;
		const started = performance.now();
		const report = await drainValidationInBatches(
			outboxAuditSteps(db, siteId, nowMs, log),
			keepGoing,
		);
		log("outbox-audit-total", started);
		if (!report) return;
		if (report.skipReason === "recovery-gap") {
			logger?.info("[heartbeat] Outbox audit skipped: local changelog recovery pending");
		} else if (report.evidenceHorizon === null) {
			logger?.info(
				"[heartbeat] Outbox audit: no surviving change_log entries — audit skipped (evidence horizon empty)",
			);
		} else if (report.violationsFound > 0) {
			logger?.info(
				`[heartbeat] Outbox audit: ${report.violationsFound} violations across ${report.tablesScanned} tables (${report.rowsExamined} rows examined, horizon ${report.evidenceHorizon})`,
			);
			const samples = report.violations.slice(0, OUTBOX_AUDIT_LOG_SAMPLE_CAP);
			for (const violation of samples)
				logger?.warn("[heartbeat] Outbox audit violation", { ...violation });
			if (report.violations.length > samples.length) {
				logger?.warn("[heartbeat] Outbox audit violations truncated", {
					logged: samples.length,
					total: report.violations.length,
				});
			}
		}
	} catch (error) {
		logger?.warn("[heartbeat] Outbox audit validation error (advisory, non-blocking)", {
			error: String(error),
		});
	}
}

function loadStandingInstructions(db: Database): string {
	const row = db
		.prepare("SELECT value FROM semantic_memory WHERE key = ? AND deleted = 0")
		.get("_heartbeat_instructions") as { value: string } | null;
	return row?.value ?? DEFAULT_INSTRUCTIONS;
}

interface AdvisoryRow {
	title: string;
	status: string;
	resolved_at: string | null;
}

function buildAdvisorySection(db: Database, lastRunAt: string | null): string {
	// Pending advisories
	const pending = db
		.prepare(
			"SELECT title FROM advisories WHERE deleted = 0 AND status = 'proposed' ORDER BY proposed_at ASC",
		)
		.all() as Array<{ title: string }>;

	const pendingText =
		pending.length > 0
			? `Pending (${pending.length}): ${pending.map((a) => toOneLine(a.title)).join(", ")}`
			: "Pending (0): None";

	// Status changes since last run
	let changesText = "";
	if (lastRunAt) {
		const changes = db
			.prepare(
				"SELECT title, status FROM advisories WHERE deleted = 0 AND resolved_at > ? ORDER BY resolved_at DESC",
			)
			.all(lastRunAt) as AdvisoryRow[];

		if (changes.length > 0) {
			changesText = changes
				.map((a) => `- ${toOneLine(a.title)}: ${toOneLine(a.status)}`)
				.join("\n");
		} else {
			changesText = "No changes since last check.";
		}
	} else {
		changesText = "First heartbeat run - no previous check to compare against.";
	}

	return `${pendingText}\n\nSince last check:\n${changesText}`;
}

interface TaskRow {
	trigger_spec: string;
	status: string;
	error: string | null;
	last_run_at: string;
}

function buildTaskSection(db: Database, lastRunAt: string | null): string {
	const cutoff = lastRunAt ?? new Date(0).toISOString();
	const tasks = db
		.prepare(
			`SELECT trigger_spec, status, error, last_run_at
			 FROM tasks
			 WHERE status IN ('completed', 'failed')
			   AND last_run_at > ?
			   AND deleted = 0
			 ORDER BY last_run_at DESC
			 LIMIT 5`,
		)
		.all(cutoff) as TaskRow[];

	if (tasks.length === 0) return "No recent task completions.";

	return tasks
		.map((t) => {
			let name: string;
			try {
				const spec = JSON.parse(t.trigger_spec);
				name = String(spec.type ?? t.trigger_spec);
			} catch (_error) {
				// Malformed trigger_spec JSON — use raw string
				name = t.trigger_spec;
			}
			// #898: stored strings stay on their line, so none can start a row or heading.
			const errorSnippet = t.error ? ` - Error: ${toOneLine(t.error.slice(0, 150))}` : "";
			return `- [${toOneLine(t.status)}] ${toOneLine(name)} (${toOneLine(t.last_run_at)})${errorSnippet}`;
		})
		.join("\n");
}

interface ThreadActivityRow {
	id: string;
	title: string | null;
	agent_id: string | null;
	user_id: string;
	msg_count: number;
}

function buildThreadSection(db: Database, lastRunAt: string | null, threadId?: string): string {
	if (!lastRunAt) return "First heartbeat run - no previous check to compare against.";

	const threads = db
		.prepare(
			`SELECT t.id, t.title, t.agent_id, t.user_id,
			        (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id AND m.created_at > ?) as msg_count
			 FROM threads t
			 WHERE t.deleted = 0
			   AND t.last_message_at > ?
			 ORDER BY t.last_message_at DESC
			 LIMIT 10`,
		)
		.all(lastRunAt, lastRunAt) as ThreadActivityRow[];

	if (threads.length === 0) return "No thread activity since last check.";

	const reader = threadReader(db, threadId);
	return threads
		.map((t) => {
			// The label leads in its own field and the title is quoted on one line, so
			// a title can neither claim a label nor start a row.
			const agent =
				describeListedThreadAgent(db, t, reader) ?? (reader.userId ? "another user" : "unknown");
			const title = JSON.stringify(toOneLine(t.title ?? "(untitled)"));
			return `- [${agent}] ${title}: ${t.msg_count} new message(s)`;
		})
		.join("\n");
}

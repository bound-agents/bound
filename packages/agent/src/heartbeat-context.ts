import type { Database } from "bun:sqlite";
import type { Logger } from "@bound/shared";
import { pruneResolvedAdvisories } from "./advisories";
import {
	cleanupEmptyThreads,
	cleanupOutboxAuditEntries,
	cleanupStaleFiles,
} from "./cleanup-stale-files";
import { buildDetectorSection } from "./heartbeat-detectors";
import {
	runOutboxAuditValidation,
	shouldRunOutboxAuditValidation,
} from "./validation/run-outbox-audit-validation";
import { runR_VC9Validation, shouldRunR_VC9Validation } from "./validation/run-r-vc9-validation";
import {
	runStablePrefixDriftValidation,
	shouldRunStablePrefixDriftValidation,
} from "./validation/run-stable-prefix-drift-validation";

const DEFAULT_INSTRUCTIONS =
	"Review system state. If advisories need attention, address them. If tasks have failed, investigate. Otherwise, note what you observed.";

/** Per-row outbox-audit violations logged per run; the rest are summarized. */
const OUTBOX_AUDIT_LOG_SAMPLE_CAP = 10;

export function buildHeartbeatContext(
	db: Database,
	lastRunAt: string | null,
	options?: { siteId?: string; logger?: Logger },
): string {
	// Maintenance: prune stale resolved advisories
	if (options?.siteId) {
		const { pruned } = pruneResolvedAdvisories(db, options.siteId);
		if (pruned > 0) {
			options.logger?.info(`[heartbeat] Pruned ${pruned} resolved advisories`);
		}

		// Cleanup: soft-delete stale ephemeral files (/tmp, .tool-results) older
		// than 48h. Purely mechanical — no agent involvement needed.
		const { pruned: filesPruned } = cleanupStaleFiles(db, options.siteId);
		if (filesPruned > 0) {
			options.logger?.info(`[heartbeat] Pruned ${filesPruned} stale files`);
		}

		// Cleanup: drain legacy per-row outbox-audit findings from
		// semantic_memory, 500 per heartbeat so the changelog burst stays
		// bounded. The audit no longer writes them (#370).
		const { pruned: auditPruned } = cleanupOutboxAuditEntries(db, options.siteId);
		if (auditPruned > 0) {
			options.logger?.info(`[heartbeat] Pruned ${auditPruned} legacy outbox-audit entries`);
		}

		// Cleanup: soft-delete live threads with zero messages older than 24h
		// that nothing still references, 200 per heartbeat (#542).
		const { pruned: threadsPruned } = cleanupEmptyThreads(db, options.siteId);
		if (threadsPruned > 0) {
			options.logger?.info(`[heartbeat] Pruned ${threadsPruned} stale empty threads`);
		}
	}

	// Run R-VC9 validation daily
	if (options?.siteId && shouldRunR_VC9Validation(db, Date.now())) {
		try {
			const report = runR_VC9Validation(db, options.siteId, Date.now());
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

	// Run outbox audit hourly. Surfaces synced-table rows whose
	// modified_at has no matching change_log entry — a runtime
	// detector for direct writes that bypass the
	// insertRow/updateRow/softDelete helpers. The static check at
	// `scripts/validate-outbox-invariant.ts` catches the common
	// raw-SQL-string case at commit time; this catches dynamic
	// constructions and library-introduced bypasses at runtime.
	if (options?.siteId && shouldRunOutboxAuditValidation(db, Date.now())) {
		try {
			const report = runOutboxAuditValidation(db, options.siteId, Date.now());
			if (report.evidenceHorizon === null) {
				options.logger?.info(
					"[heartbeat] Outbox audit: no surviving change_log entries — audit skipped (evidence horizon empty)",
				);
			} else if (report.violationsFound > 0) {
				options.logger?.info(
					`[heartbeat] Outbox audit: ${report.violationsFound} violations across ${report.tablesScanned} tables (${report.rowsExamined} rows examined, horizon ${report.evidenceHorizon})`,
				);
				// Logs are the durable home for findings (kept out of
				// semantic_memory, #370). Cap the per-row records so a broad
				// bypass cannot flood the log either.
				const samples = report.violations.slice(0, OUTBOX_AUDIT_LOG_SAMPLE_CAP);
				for (const violation of samples) {
					options.logger?.warn("[heartbeat] Outbox audit violation", { ...violation });
				}
				if (report.violations.length > samples.length) {
					options.logger?.warn("[heartbeat] Outbox audit violations truncated", {
						logged: samples.length,
						total: report.violations.length,
					});
				}
			}
		} catch (validationError) {
			options.logger?.warn("[heartbeat] Outbox audit validation error (advisory, non-blocking)", {
				error: String(validationError),
			});
		}
	}

	// Run stable-prefix drift validation hourly. Surfaces leaks where
	// two consecutive cold rebuilds within the same cache TTL window
	// produced different `stableSubsectionHash` values — i.e. the bytes
	// the provider's prefix cache locks on shifted without anything
	// the renderer declares as relevant having changed. See
	// `validation/run-stable-prefix-drift-validation.ts` for the
	// full diagnosis story (compose vs collect).
	if (options?.siteId && shouldRunStablePrefixDriftValidation(db, Date.now())) {
		try {
			const report = runStablePrefixDriftValidation(db, options.siteId, Date.now());
			if (report.composeDriftCount > 0 || report.collectDriftCount > 0 || report.unknownCount > 0) {
				// Unknown pairs (cross-host producers, pruned change_log history)
				// are counted, not warned: they carry no leak evidence (#304).
				options.logger?.info(
					`[heartbeat] Stable-prefix drift: ${report.composeDriftCount} compose, ${report.collectDriftCount} collect leaks detected over ${report.pairsExamined} pairs (${report.unknownCount} unclassifiable)`,
				);
				// One structured record per leak. Logs are the durable home for
				// drift findings: rare bug-signals queried when they fire, kept
				// out of semantic_memory so that namespace stays bounded.
				for (const leak of report.leaks) {
					options.logger?.warn("[heartbeat] Stable-prefix drift leak", {
						flavor: leak.flavor,
						thread_id: leak.thread_id,
						prev_turn_id: leak.prev_turn_id,
						curr_turn_id: leak.curr_turn_id,
						prev_created_at: leak.prev_created_at,
						curr_created_at: leak.curr_created_at,
						prev_hash: leak.prev_hash,
						curr_hash: leak.curr_hash,
						prev_input_fp: leak.prev_input_fp,
						curr_input_fp: leak.curr_input_fp,
					});
				}
			}
		} catch (validationError) {
			options.logger?.warn(
				"[heartbeat] Stable-prefix drift validation error (advisory, non-blocking)",
				{
					error: String(validationError),
				},
			);
		}
	}

	const instructions = loadStandingInstructions(db);
	const advisorySection = buildAdvisorySection(db, lastRunAt);
	const taskSection = buildTaskSection(db, lastRunAt);
	const threadSection = buildThreadSection(db, lastRunAt);
	const detectorSection = buildDetectorSection(db);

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
			? `Pending (${pending.length}): ${pending.map((a) => a.title).join(", ")}`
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
			changesText = changes.map((a) => `- ${a.title}: ${a.status}`).join("\n");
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
				name = spec.type ?? t.trigger_spec;
			} catch (_error) {
				// Malformed trigger_spec JSON — use raw string
				name = t.trigger_spec;
			}
			const errorSnippet = t.error ? ` - Error: ${t.error.slice(0, 150)}` : "";
			return `- [${t.status}] ${name} (${t.last_run_at})${errorSnippet}`;
		})
		.join("\n");
}

interface ThreadActivityRow {
	id: string;
	title: string | null;
	msg_count: number;
}

function buildThreadSection(db: Database, lastRunAt: string | null): string {
	if (!lastRunAt) return "First heartbeat run - no previous check to compare against.";

	const threads = db
		.prepare(
			`SELECT t.id, t.title,
			        (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id AND m.created_at > ?) as msg_count
			 FROM threads t
			 WHERE t.deleted = 0
			   AND t.last_message_at > ?
			 ORDER BY t.last_message_at DESC
			 LIMIT 10`,
		)
		.all(lastRunAt, lastRunAt) as ThreadActivityRow[];

	if (threads.length === 0) return "No thread activity since last check.";

	return threads
		.map((t) => `- ${t.title ?? "(untitled)"}: ${t.msg_count} new message(s)`)
		.join("\n");
}

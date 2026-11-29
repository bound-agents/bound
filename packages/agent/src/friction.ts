import type { Database } from "bun:sqlite";
import { findLiveAdvisoryByTitle, updateRow } from "@bound/core";
import {
	createLogger,
	formatError,
	getBuildInfo,
	type Logger,
	type TypedEventEmitter,
} from "@bound/shared";
import { createAdvisory } from "./advisories";
import { emitAdvisoryReopened } from "./advisory-events";

const fallbackLogger = createLogger("@bound/agent", "friction");

/** Upper bound on a normalized signature, before the `friction: ` prefix. */
const SIGNATURE_MAX_CHARS = 160;

/** Upper bound on the stored sample of the original message. */
const SAMPLE_MAX_CHARS = 2000;

/** Title prefix shared by every friction signature. */
const FRICTION_TITLE_PREFIX = "friction: ";

/**
 * Reduce an alert or warning message to a deterministic signature (#343), so
 * repeats of one defect across threads, tasks, ids and counts share a title:
 * quoted spans, UUIDs, hex ids of 8+ characters and numbers are replaced by
 * placeholders, whitespace collapses, and the result is capped.
 */
export function normalizeFrictionSignature(message: string): string {
	const normalized = message
		.replace(/"[^"\n]*"/g, '"…"')
		.replace(/'[^'\n]*'/g, "'…'")
		.replace(/`[^`\n]*`/g, "`…`")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
		.replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, "<id>")
		.replace(/\d+(?:\.\d+)?/g, "<n>")
		.replace(/\s+/g, " ")
		.trim();
	if (normalized.length <= SIGNATURE_MAX_CHARS) return normalized;
	return `${normalized.slice(0, SIGNATURE_MAX_CHARS - 1).trimEnd()}…`;
}

/** The deduplicating advisory title for a raw message. */
export function frictionTitle(message: string): string {
	return `${FRICTION_TITLE_PREFIX}${normalizeFrictionSignature(message)}`;
}

export interface ReportFrictionInput {
	/** Capture site, recorded in `evidence` (e.g. `task_failure_alert`). */
	source: string;
	/** The raw alert or warning text. */
	message: string;
	siteId: string;
	threadId?: string | null;
	eventBus?: TypedEventEmitter;
	/** Why the occurrence was not a blocker. */
	impact?: string | null;
	logger?: Pick<Logger, "warn">;
}

/** What {@link reportFriction} did with the occurrence. */
type ReportFrictionOutcome = "created" | "reopened" | "unchanged" | "failed";

/**
 * Record one friction occurrence against its signature (#343). A new signature
 * files an untriaged (`action: ""`) friction advisory, which wakes any
 * `advisory:created:friction` triager. A repeat of an open (`proposed`,
 * `approved`, `deferred`) or `dismissed` signature writes nothing: occurrence
 * counts are deliberately not stored, since a hot error would otherwise churn
 * the synced row. A repeat of an `applied` signature reopens it to
 * `proposed` with a note naming the build that saw it.
 *
 * Never throws: a failure is logged and the caller's alert path continues.
 */
export function reportFriction(db: Database, input: ReportFrictionInput): ReportFrictionOutcome {
	try {
		const title = frictionTitle(input.message);
		const existing = findLiveAdvisoryByTitle(db, title);
		if (!existing) {
			createAdvisory(
				db,
				{
					type: "friction",
					status: "proposed",
					title,
					detail: input.message,
					action: "",
					impact: input.impact ?? null,
					evidence: JSON.stringify({
						source: input.source,
						sample: input.message.slice(0, SAMPLE_MAX_CHARS),
					}),
				},
				input.siteId,
				input.threadId ?? null,
				input.eventBus,
			);
			return "created";
		}
		if (existing.status !== "applied") return "unchanged";

		const build = getBuildInfo();
		updateRow(
			db,
			"advisories",
			existing.id,
			{
				status: "proposed",
				resolved_at: null,
				resolved_by: null,
				resolution_note: `recurred on build ${build.version} (${build.commitHash})`,
			},
			input.siteId,
		);
		emitAdvisoryReopened(db, input.eventBus, existing.id);
		return "reopened";
	} catch (error) {
		(input.logger ?? fallbackLogger).warn("[friction] Failed to record friction", {
			source: input.source,
			error: formatError(error),
		});
		return "failed";
	}
}

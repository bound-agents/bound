import {
	DURABLE_WORK_MAX_ATTEMPTS,
	type DurableWorkInspectionRow,
	type DurableWorkRow,
	findMessageById,
	getDurableWork,
	INTAKE_MAX_AGE_MS,
	listDeadLetterDurableWork,
	listDurableWorkForInspection,
	purgeDurableWork,
	redriveDeadLetterDurableWork,
	redriveTransferringDurableWork,
	summarizeDurableWork,
} from "@bound/core";
import type { CommandDefinition, CommandResult } from "@bound/sandbox";
import { intakePayloadSchema } from "@bound/shared";
import { DURABLE_WORK_REGISTRY } from "./durable-work-registry";

const DEFAULT_STALE_MS = 60 * 60 * 1000;
const MAX_PREVIEW_CHARS = 512;

function result(stdout: string, exitCode = 0): CommandResult {
	return { stdout: `${stdout}\n`, stderr: "", exitCode };
}

function preview(payload: string): string {
	return payload.length > MAX_PREVIEW_CHARS
		? `${payload.slice(0, MAX_PREVIEW_CHARS - 1)}…`
		: payload;
}

function formatRow(row: DurableWorkInspectionRow): Record<string, unknown> {
	return {
		id: row.id,
		kind: row.kind,
		age_ms: row.age_ms,
		idempotency_key: row.idempotency_key,
		claim_state: row.claim_state,
		attempt_count: row.attempt_count,
		last_error: row.last_error,
		payload_preview: preview(row.payload),
	};
}

function ttlForKind(kind: string): number | null | undefined {
	return DURABLE_WORK_REGISTRY.find((entry) => entry.kind === kind)?.ttlMs;
}

function expiration(kind: string): string | null {
	const ttlMs = ttlForKind(kind);
	return ttlMs === undefined || ttlMs === null ? null : new Date(Date.now() + ttlMs).toISOString();
}

/** The relay and recovery both skip a platform message this old, so a redrive would do nothing. */
function isIntakeTooOld(db: Parameters<typeof getDurableWork>[0], row: DurableWorkRow): boolean {
	if (row.kind !== "intake") return false;
	const messageId = intakePayloadSchema.shape.message_id.safeParse(
		(JSON.parse(row.payload) as { message_id?: unknown } | null)?.message_id,
	).data;
	const sentAt = (messageId && findMessageById(db, messageId)?.created_at) || row.created_at;
	return Date.parse(sentAt) < Date.now() - INTAKE_MAX_AGE_MS;
}

function parseStaleMs(value: string | undefined): number | null {
	if (value === undefined) return DEFAULT_STALE_MS;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parseOlderThanMs(value: string | undefined): number | undefined | null {
	if (value === undefined) return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function purge(
	args: Record<string, string>,
	ctx: { db: Parameters<typeof purgeDurableWork>[0] },
): CommandResult {
	const olderThanMs = parseOlderThanMs(args["older-than"]);
	if (olderThanMs === null) return result("--older-than must be a non-negative number", 1);
	const kind = args.kind;
	if (args["dead-lettered"] === "true") {
		const deleted = purgeDurableWork(ctx.db, { mode: "dead-lettered", kind, olderThanMs });
		return result(
			JSON.stringify({ purged: deleted, mode: "dead-lettered", kind: kind ?? null }, null, 2),
		);
	}
	if (args["all-unclaimed"] === "true") {
		const deleted = purgeDurableWork(ctx.db, {
			mode: "all-unclaimed",
			kind,
			olderThanMs,
			force: args.force === "true",
		});
		return result(
			JSON.stringify({ purged: deleted, mode: "all-unclaimed", kind: kind ?? null }, null, 2),
		);
	}
	return result("pass --dead-lettered or --all-unclaimed", 1);
}

export function createWorkspoolStatusCommand(): CommandDefinition {
	return {
		name: "workspool",
		description: "Summarize local durable work (status only)",
		args: [{ name: "action", required: true, description: "status" }],
		handler: async (args, { db }) => {
			if (args.action !== "status") {
				return result(
					"Use workspool status here; list, redrive and purge require boundctl on the owning host.",
					1,
				);
			}
			return result(
				JSON.stringify(
					summarizeDurableWork(
						db,
						DURABLE_WORK_REGISTRY.map(({ kind }) => kind),
					),
					null,
					2,
				),
			);
		},
	};
}

/** Host CLI only. This handler is not a guest command definition. */
export function runWorkspoolOperator(
	args: Record<string, string>,
	ctx: { db: Parameters<typeof purgeDurableWork>[0] },
): CommandResult {
	const staleMs = parseStaleMs(args["stale-ms"]);
	if (staleMs === null || staleMs > 8.64e15)
		return result("--stale-ms must be a non-negative duration within the Date range", 1);
	if (args.action === "list") {
		const staleBefore = new Date(Date.now() - staleMs).toISOString();
		return result(
			JSON.stringify(listDurableWorkForInspection(ctx.db, staleBefore).map(formatRow), null, 2),
		);
	}
	if (args.action === "purge") return purge(args, ctx);
	if (args.action !== "redrive") return result("action must be list, redrive, or purge", 1);
	const allDeadLettered = args["all-dead-lettered"] === "true";
	if (!args.id && !allDeadLettered)
		return result("pass exactly one --id, or --kind with --all-dead-lettered", 1);
	const ids = args.id ? [args.id] : [];
	if (allDeadLettered) {
		if (!args.kind) return result("--kind is required with --all-dead-lettered", 1);
		const rows = listDeadLetterDurableWork(ctx.db, args.kind);
		ids.push(...rows.map((row) => row.id));
	}
	const outcomes = ids.map((id) => ({ id, outcome: redriveOne(ctx.db, id) }));
	const json = JSON.stringify(outcomes, null, 2);
	const failed = outcomes.filter(({ outcome }) => outcome !== REDRIVEN).length;
	if (failed === 0) return result(json);
	return {
		stdout: `${json}\n`,
		stderr: `${failed} of ${outcomes.length} rows were not redriven\n`,
		exitCode: 1,
	};
}

const REDRIVEN = "redriven";

/**
 * One row's redrive outcome: {@link REDRIVEN} when the row is back in `pending`,
 * `dead-lettered: …` when a transfer hit its attempt cap instead, and
 * `rejected: …` when the row was left untouched.
 */
function redriveOne(db: Parameters<typeof getDurableWork>[0], id: string): string {
	const row = getDurableWork(db, id);
	if (!row || row.claim_state === "consumed") return "rejected: not found or already consumed";
	if (
		(row.claim_state === "dead_letter" || row.claim_state === "transferring") &&
		isIntakeTooOld(db, row)
	)
		return "rejected: message is more than 15 minutes old and gets no turn";
	// A wedged spool transfer (ack never returned) is reclaimed to pending so
	// the sender re-sends it; charging an attempt lets a poisoned row cap and,
	// at the cap, dead-letter instead of looping. No registered-TTL gate: a
	// transferring row already carries the RPC TTL its producer set, and an
	// operator naming it has judged it stuck.
	if (row.claim_state === "transferring") {
		const outcome = redriveTransferringDurableWork(db, id, DURABLE_WORK_MAX_ATTEMPTS);
		if (outcome === "requeued") return REDRIVEN;
		if (outcome === "dead_lettered") return "dead-lettered: transfer attempts exhausted";
		return "rejected: no longer transferring";
	}
	if (ttlForKind(row.kind) === undefined) return "rejected: unknown kind has no registered TTL";
	return redriveDeadLetterDurableWork(db, id, expiration(row.kind))
		? REDRIVEN
		: "rejected: not dead-lettered";
}

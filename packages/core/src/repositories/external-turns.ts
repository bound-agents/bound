import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { ContextDebugInfo, Turn } from "@bound/shared";
import { insertRow, updateRowIf, withTx } from "../change-log";
import { finishExternalWakeTurnByTurn, linkExternalWakeTurns } from "../external-wake-turns";
import type { TurnRecord } from "../metrics-schema";
import { getOne, queryBuilder } from "../query-builder";

/**
 * The turn record of an external turn (2026-12-29-antigravity-external-turns.md
 * §3.8, §4.1). The leader writes it with status `open` before the first prompt
 * and updates it once when every prompt has resolved.
 */

/** A piece of queued work the caller holds, under its active claim token. */
export interface HeldWork {
	id: string;
	claimToken: string;
}

export interface OpenExternalTurnInput {
	thread_id: string;
	task_id?: string | null;
	dag_root_id?: string | null;
	model_id: string;
	route_id: string | null;
	/** Harness session ID, held from the moment the record is written (R-ET105). */
	session_id: string;
	created_at?: string;
}

/**
 * Acknowledge the queued work that triggered an external turn and write its
 * `open` turn record, in one transaction (R-ET143). Returns null, writing
 * nothing, unless the caller still holds every piece of that work under the
 * given claim token (R-ET144), and every acknowledged external wake's link
 * (`external_wake_turns`) is still `claimed`; those links take the turn ID in the
 * same transaction, so a crash leaves either no start or a link that prevents
 * one. The record has zero usage and no `context_debug`: the context inflation
 * ratio reads that column, so it stays empty until the turn ends.
 */
export function openExternalTurn(
	db: Database,
	work: readonly HeldWork[],
	turn: OpenExternalTurnInput,
	siteId: string,
): string | null {
	if (work.length === 0) {
		throw new Error("openExternalTurn: an external turn needs the queued work that triggered it");
	}
	if (!turn.session_id) throw new Error("openExternalTurn: session_id is required (R-ET105)");

	const id = randomUUID();
	const createdAt = turn.created_at ?? new Date().toISOString();
	const lost = new Error("held work lost");
	try {
		withTx(
			db,
			() => {
				const consumedAt = new Date().toISOString();
				const seen = new Set<string>();
				for (const piece of work) {
					if (seen.has(piece.id)) continue;
					seen.add(piece.id);
					const acked =
						db.run(
							"UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, claim_token = NULL, claimed_at = NULL WHERE id = ? AND claim_state = 'processing' AND claim_token = ?",
							[consumedAt, piece.id, piece.claimToken],
						).changes === 1;
					if (!acked) throw lost;
				}
				const row: Turn = {
					id,
					thread_id: turn.thread_id,
					task_id: turn.task_id ?? null,
					dag_root_id: turn.dag_root_id ?? null,
					model_id: turn.model_id,
					tokens_in: 0,
					tokens_out: 0,
					tokens_cache_write: null,
					tokens_cache_read: null,
					cost_usd: null,
					created_at: createdAt,
					modified_at: createdAt,
					status: "open",
					host_origin: siteId,
					relay_target: null,
					relay_latency_ms: null,
					context_debug: null,
					cost_breakdown: null,
					route_id: turn.route_id,
					substituted_from: null,
					session_id: turn.session_id,
					deleted: 0,
				};
				insertRow(db, "turns", row, siteId);
				if (!linkExternalWakeTurns(db, [...seen], id)) throw lost;
			},
			{ immediate: true },
		);
	} catch (error) {
		if (error === lost) return null;
		throw error;
	}
	return id;
}

/** How one prompt of an external turn ended. */
export type ExternalPromptOutcome = "resolved" | "cancelled" | "unresolved";

export interface ExternalPromptUsage {
	tokens_in: number;
	tokens_out: number;
	tokens_cache_read?: number | null;
	tokens_cache_write?: number | null;
}

export interface ExternalPromptResult {
	outcome: ExternalPromptOutcome;
	/** Usage in the prompt's final response only; updates sent during the prompt are not added (R-ET147). */
	usage?: ExternalPromptUsage | null;
}

export interface EndExternalTurnInput {
	status: "ok" | "error" | "aborted";
	prompts: readonly ExternalPromptResult[];
	cost_usd?: number | null;
	cost_breakdown?: TurnRecord["cost_breakdown"];
	context_debug?: ContextDebugInfo | null;
}

/**
 * Usage summed over a turn's prompts (R-ET147) and whether it is estimated
 * (R-ET148): estimated when a prompt was cancelled, did not resolve, or
 * resolved without reporting usage.
 */
export function sumExternalTurnUsage(prompts: readonly ExternalPromptResult[]): {
	tokens_in: number;
	tokens_out: number;
	tokens_cache_read: number | null;
	tokens_cache_write: number | null;
	estimated: boolean;
} {
	let tokensIn = 0;
	let tokensOut = 0;
	let cacheRead: number | null = null;
	let cacheWrite: number | null = null;
	let estimated = false;
	for (const prompt of prompts) {
		if (prompt.outcome !== "resolved" || !prompt.usage) estimated = true;
		const usage = prompt.usage;
		if (!usage) continue;
		tokensIn += usage.tokens_in;
		tokensOut += usage.tokens_out;
		if (usage.tokens_cache_read != null) cacheRead = (cacheRead ?? 0) + usage.tokens_cache_read;
		if (usage.tokens_cache_write != null) cacheWrite = (cacheWrite ?? 0) + usage.tokens_cache_write;
	}
	return {
		tokens_in: tokensIn,
		tokens_out: tokensOut,
		tokens_cache_read: cacheRead,
		tokens_cache_write: cacheWrite,
		estimated,
	};
}

/**
 * End an open external turn with its status and summed usage (R-ET146–R-ET148).
 * The estimated mark rides in `cost_breakdown.estimated` (§4.1). Returns false,
 * writing nothing, when the record is missing or no longer `open`, so a turn
 * ends once. The day's `daily_summary` counts the turn when it ends.
 */
export function endExternalTurn(
	db: Database,
	turnId: string,
	end: EndExternalTurnInput,
	siteId: string,
): boolean {
	const usage = sumExternalTurnUsage(end.prompts);
	const breakdown = usage.estimated
		? { ...(end.cost_breakdown ?? {}), estimated: true }
		: (end.cost_breakdown ?? null);
	return withTx(
		db,
		() => {
			const openRow = queryBuilder
				.selectFrom("turns")
				.select("created_at")
				.where("id", "=", turnId)
				.where("status", "=", "open");
			const row = getOne(db, openRow);
			if (!row) return false;
			const ended = updateRowIf(
				db,
				"turns",
				turnId,
				{ status: "open" },
				{
					status: end.status,
					tokens_in: usage.tokens_in,
					tokens_out: usage.tokens_out,
					tokens_cache_read: usage.tokens_cache_read,
					tokens_cache_write: usage.tokens_cache_write,
					cost_usd: end.cost_usd ?? null,
					cost_breakdown: breakdown ? JSON.stringify(breakdown) : null,
					context_debug: end.context_debug ? JSON.stringify(end.context_debug) : null,
				},
				siteId,
			);
			if (!ended) return false;
			finishExternalWakeTurnByTurn(db, turnId, end.status, new Date().toISOString());
			const date = row.created_at.split("T")[0];
			const cost = end.cost_usd ?? 0;
			const updated = db.run(
				`UPDATE daily_summary SET total_tokens_in = total_tokens_in + ?, total_tokens_out = total_tokens_out + ?,
				 total_cost_usd = total_cost_usd + ?, turn_count = turn_count + 1 WHERE date = ?`,
				[usage.tokens_in, usage.tokens_out, cost, date],
			);
			if (updated.changes === 0) {
				db.run(
					"INSERT INTO daily_summary (date, total_tokens_in, total_tokens_out, total_cost_usd, turn_count) VALUES (?, ?, ?, ?, 1)",
					[date, usage.tokens_in, usage.tokens_out, cost],
				);
			}
			return true;
		},
		{ immediate: true },
	);
}

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { ContextDebugInfo, Turn } from "@bound/shared";
import { insertRow, updateRowIf, withTx } from "../change-log";
import { emitDurableWorkWritten } from "../durable-work";
import {
	type AnswerRow,
	answerExternalWake,
	finishExternalWakeTurnByTurn,
	interruptExternalWakeTurn,
	linkExternalWakeTurns,
	listOpenExternalWakeTurns,
	noteExternalTurnInterrupted,
} from "../external-wake-turns";
import type { TurnRecord } from "../metrics-schema";
import { getAll, getOne, queryBuilder } from "../query-builder";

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
	/** R-ET72: ID of the turn's final message; the answer never carries its text. */
	final_message_id?: string | null;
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
 * ends once. The day's `daily_summary` counts the turn when it ends. The wake's
 * answer is pushed to `replies` when given (the caller announces it after its own
 * commit); otherwise it is announced here after the commit when no outer
 * transaction is open.
 */
export function endExternalTurn(
	db: Database,
	turnId: string,
	end: EndExternalTurnInput,
	siteId: string,
	replies?: AnswerRow[],
): boolean {
	const usage = sumExternalTurnUsage(end.prompts);
	const breakdown = usage.estimated
		? { ...(end.cost_breakdown ?? {}), estimated: true }
		: (end.cost_breakdown ?? null);
	const outer = db.inTransaction;
	const collected: AnswerRow[] = [];
	const ended = withTx(
		db,
		() => {
			const openRow = queryBuilder
				.selectFrom("turns")
				.select("created_at")
				.where("id", "=", turnId)
				.where("status", "=", "open");
			const row = getOne(db, openRow);
			if (!row) {
				// Step 6: the turn ends once, but an open link is still settled and answered.
				settleLinksOfEndedTurn(db, turnId, siteId, collected);
				return false;
			}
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
			finishExternalWakeTurnByTurn(
				db,
				turnId,
				end.status,
				end.final_message_id ?? null,
				siteId,
				new Date().toISOString(),
				collected,
			);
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
	if (replies) replies.push(...collected);
	else if (!outer) emitDurableWorkWritten(collected);
	return ended;
}

function readTurnState(
	db: Database,
	turnId: string,
): { status: string | null; host_origin: string | null } | null {
	return getOne(
		db,
		queryBuilder.selectFrom("turns").select(["status", "host_origin"]).where("id", "=", turnId),
	);
}

/**
 * Open links of a turn that did not end here: a missing record is interrupted
 * (R-ET82); a record already ended elsewhere (R-ET166 abort arriving by sync) is
 * answered with its status. A record still open is left to its turn.
 */
function settleLinksOfEndedTurn(
	db: Database,
	turnId: string,
	siteId: string,
	replies: AnswerRow[],
): number {
	const now = new Date().toISOString();
	let settled = 0;
	for (const link of listOpenExternalWakeTurns(db, turnId)) {
		if (settleOpenLink(db, link.wake_id, link.turn_id, siteId, now, replies)) settled++;
	}
	return settled;
}

function settleOpenLink(
	db: Database,
	wakeId: string,
	turnId: string | null,
	siteId: string,
	now: string,
	replies: AnswerRow[],
): boolean {
	const turn = turnId ? readTurnState(db, turnId) : null;
	if (!turn) return interruptExternalWakeTurn(db, wakeId, siteId, now, replies) !== null;
	if (turn.status === "open") return false;
	const answered = answerExternalWake(db, {
		wakeId,
		state: "finished",
		outcome: {
			kind: "result",
			body: { wake_id: wakeId, turn_id: turnId, status: turn.status, final_message_id: null },
		},
		siteId,
		now,
	});
	if (answered?.reply) replies.push(answered.reply);
	return answered !== null;
}

/**
 * R-ET165 startup step, before any work is claimed. In one transaction: every open
 * link is settled (an open turn record of this host, or a missing one, is aborted and
 * interrupted with one notice and one answer; a record ended elsewhere is answered
 * with its status), and every other open turn of this host is aborted with one
 * notice and no answer. Turns of other hosts are left alone. Answers are pushed to
 * `replies` when given, otherwise announced after the commit when no outer
 * transaction is open. Returns how many turns this host aborted and how many wakes
 * it answered; a second run finds none.
 */
export function recoverOpenExternalTurns(
	db: Database,
	siteId: string,
	replies?: AnswerRow[],
): { aborted: number; answered: number } {
	const outer = db.inTransaction;
	const collected: AnswerRow[] = [];
	const now = new Date().toISOString();
	const changed = withTx(
		db,
		() => {
			let aborted = 0;
			let answered = 0;
			for (const link of listOpenExternalWakeTurns(db)) {
				const turn = link.turn_id ? readTurnState(db, link.turn_id) : null;
				if (turn?.status === "open" && turn.host_origin !== siteId) continue;
				if (turn?.status === "open") {
					if (interruptExternalWakeTurn(db, link.wake_id, siteId, now, collected)) {
						aborted++;
						answered++;
					}
				} else if (settleOpenLink(db, link.wake_id, link.turn_id, siteId, now, collected)) {
					// A missing record is interrupted, one ended elsewhere answered: no turn aborted here.
					answered++;
				}
			}
			const orphans = getAll(
				db,
				queryBuilder
					.selectFrom("turns")
					.select(["id", "thread_id"])
					.where("status", "=", "open")
					.where("host_origin", "=", siteId)
					.where("deleted", "=", 0),
			);
			for (const turn of orphans) {
				if (!updateRowIf(db, "turns", turn.id, { status: "open" }, { status: "aborted" }, siteId))
					continue;
				if (turn.thread_id) noteExternalTurnInterrupted(db, turn.thread_id, turn.id, siteId, now);
				aborted++;
			}
			return { aborted, answered };
		},
		{ immediate: true },
	);
	if (replies) replies.push(...collected);
	else if (!outer) emitDurableWorkWritten(collected);
	return changed;
}

import type { Database } from "bun:sqlite";
import { findAgentById, findMemoryValueById, findThreadById } from "@bound/core";
import type { ExternalNotifyWakeupPayload, Logger } from "@bound/shared";
import { hashStoredRow } from "./context-assembly";
import { resolveRangeRows } from "./delegation-segments";
import { hashSystemPromptString } from "./stable-prefix/hash";

/**
 * Why the route host refused an external wake, on the `external_wake_refused` error.
 * `stale`: the carried context no longer matches the rows here (a history row or a
 * repeated summary, title or memory missing or changed); the starting host must
 * assemble again and never send the same content to another host. No reason:
 * known not accepted.
 */
export type ExternalWakeCheckRefusal = { error: string; reason?: "stale" };

/**
 * Step 5: the hash a wake carries for repeated text (`repeated.hashes`). It covers
 * exactly the stored column: `threads.summary`, `threads.title` or
 * `semantic_memory.value`, so an edit to another column of the row never refuses.
 */
export function hashRepeatedText(text: string): string {
	return hashSystemPromptString(text);
}

const STALE = (what: string): ExternalWakeCheckRefusal => ({
	error: `external wake refused: ${what} changed or missing since the wake was built`,
	reason: "stale",
});

function checkRepeated(
	db: Database,
	wake: ExternalNotifyWakeupPayload,
): ExternalWakeCheckRefusal | null {
	// The schema guarantees an entry per key with only the fields its kind allows.
	for (const key of wake.repeated.keys) {
		const h = wake.repeated.hashes[key] ?? {};
		const id = key.slice(key.indexOf(":") + 1);
		if (key.startsWith("thread:")) {
			const t = findThreadById(db, id);
			if (!t || t.deleted === 1) return STALE("repeated thread text");
			if (h.summary && (t.summary === null || hashRepeatedText(t.summary) !== h.summary))
				return STALE("repeated summary");
			if (h.title && (t.title === null || hashRepeatedText(t.title) !== h.title))
				return STALE("repeated title");
		} else {
			const m = findMemoryValueById(db, id);
			if (!m || m.deleted === 1 || hashRepeatedText(m.value) !== h.value)
				return STALE("repeated memory");
		}
	}
	return null;
}

/**
 * Piece 13 step 5: the route host's checks before it accepts an external wake
 * (D1, D2; R-ET76, R-ET79, R-ET106). Runs after the erasure check and before the
 * "unsupported" refusal. Error text and log lines name no context values.
 */
export function checkExternalWake(
	db: Database,
	wake: ExternalNotifyWakeupPayload,
	logger?: Pick<Logger, "warn">,
): ExternalWakeCheckRefusal | null {
	// D2: an aux agent must exist here and not be retired; never fall back to main.
	if (wake.agent.kind === "aux") {
		const agent = findAgentById(db, wake.agent.id);
		if (!agent) return { error: "external wake refused: unknown agent" };
		if (agent.retired_at) return { error: "external wake refused: retired agent" };
	}
	// A missing thread is usually sync that has not caught up (a soft-deleted one was
	// refused as erased before this). The link fixes this wake ID as refused, so a
	// resend of it is refused again; the starting host may send a new wake later.
	// This plain refusal (no reason) is safe only because a link is removed solely by
	// its thread's soft deletion (external_wake_turns_thread_deleted), never by a hard
	// delete such as a reseed: a thread missing here still has its link, so a resend
	// is answered from it and can never start a turn. Pinned by the test "external
	// wake links are removed only by their thread's soft deletion".
	if (!findThreadById(db, wake.thread_id)) {
		return { error: "external wake refused: thread not present on this host" };
	}
	const repeated = checkRepeated(db, wake);
	if (repeated) return repeated;
	// D1: every row a range resolves to must match its carried content hash, in the
	// order history_sources lists them (the schema rejects duplicate ids there).
	// Rows with the same created_at are ordered by rowid, which is local insert order
	// and may differ between hosts, so only the order between different created_at
	// values is compared: each row must come after every row listed for an earlier
	// created_at.
	const sources = wake.context.history_sources;
	const hashes = new Map(sources.map((s) => [s.id, s.content_hash]));
	const position = new Map(sources.map((s, i) => [s.id, i]));
	let earlierMax = -1;
	let groupMax = -1;
	let groupAt: string | null = null;
	for (const segment of wake.context.history) {
		if (segment.kind !== "range") continue;
		let rows: ReturnType<typeof resolveRangeRows>;
		try {
			rows = resolveRangeRows(segment, db);
		} catch (error) {
			// The message names the thread, anchor and counts only, never row text.
			logger?.warn("[relay] External wake history range could not be resolved", {
				threadId: segment.thread_id,
				error: error instanceof Error ? error.message : String(error),
			});
			return STALE("history range");
		}
		for (const row of rows) {
			if (hashes.get(row.id) !== hashStoredRow(row)) return STALE("history row");
			if (row.created_at !== groupAt) {
				earlierMax = Math.max(earlierMax, groupMax);
				groupAt = row.created_at;
			}
			const at = position.get(row.id) ?? -1;
			if (at <= earlierMax) return STALE("history order");
			groupMax = Math.max(groupMax, at);
		}
	}
	return null;
}

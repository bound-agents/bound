/**
 * #480 regression + contract tests: summary cursors, coverage metadata,
 * retries and concurrent-result ordering.
 *
 * Source-derived failure cases reproduced here before the fix:
 *   - `summary_through` was the wall clock AFTER inference, so a row persisted
 *     while the summarizer ran fell behind the watermark and was never
 *     summarized;
 *   - the delta query had no deleted-row filter and a strict timestamp cursor;
 *   - `{ok:false}` / empty responses were invisible to callers and, with an
 *     existing summary, an assistant/tool-only delta never retried.
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, findThreadSummaryStateById, insertRow, softDelete } from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import {
	describeSummaryState,
	extractSummaryAndMemories,
	formatDeltaMessages,
	MAX_SUMMARY_RETRIES,
	parseSummaryCoverage,
} from "../summary-extraction";

const SITE = "site-test";
const THREAD = "thread-coverage";

type Responder = (params: ChatParams) => Promise<string> | string;

/** Scriptable summarizer: each summary call consults `respond`; fact calls return a fixed list. */
class ScriptedLLM implements LLMBackend {
	summaryCalls = 0;
	prompts: string[] = [];
	constructor(public respond: Responder) {}

	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		const first = params.messages[0]?.content;
		const prompt = typeof first === "string" ? first : "";
		if (prompt.includes("up to 3 key things")) {
			yield { type: "text" as const, content: "- fact one" };
		} else {
			this.summaryCalls++;
			this.prompts.push(prompt);
			const text = await this.respond(params);
			if (text) yield { type: "text" as const, content: text };
		}
		yield {
			type: "done" as const,
			usage: {
				input_tokens: 1,
				output_tokens: 1,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
	}

	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		};
	}
}

let db: Database;

function ts(sec: number): string {
	return new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString();
}

function addMessage(id: string, role: string, content: string, createdAt: string): void {
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: THREAD,
			role,
			content,
			model_id: null,
			tool_name: null,
			created_at: createdAt,
			modified_at: createdAt,
			host_origin: "local",
			deleted: 0,
		},
		SITE,
	);
}

function coverage() {
	return parseSummaryCoverage(findThreadSummaryStateById(db, THREAD)?.summary_coverage);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	const now = ts(0);
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
		["u1", "Kara", null, now, now, 0],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, summary, summary_through, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		[THREAD, "u1", "web", "local", 0, now, now, now, null, null, 0],
	);
});

describe("#480 summary cursor", () => {
	it("a row persisted while inference is paused stays eligible (cursor is input-derived, not wall-clock)", async () => {
		addMessage("m1", "user", "start the work", ts(1));
		addMessage("m2", "assistant", "on it", ts(2));
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const llm = new ScriptedLLM(async () => {
			await gate;
			return "summary v1";
		});
		const pending = extractSummaryAndMemories(db, THREAD, llm, SITE);
		// Appended mid-inference, timestamped after the input rows but well
		// before the extraction completes.
		addMessage("m3", "user", "late arrival during inference", ts(3));
		release();
		expect((await pending).ok).toBe(true);

		const state = findThreadSummaryStateById(db, THREAD);
		expect(state?.summary_through).toBe(ts(2));
		expect(coverage()).toMatchObject({ status: "ok", throughId: "m2", inputRows: 2 });

		const second = new ScriptedLLM(() => "summary v2");
		await extractSummaryAndMemories(db, THREAD, second, SITE);
		expect(second.prompts[0]).toContain("late arrival during inference");
		expect(coverage()?.throughId).toBe("m3");
	});

	it("equal-timestamp rows are distinguished by id: a same-instant row sorting later is still summarized", async () => {
		addMessage("a", "user", "first at T", ts(5));
		await extractSummaryAndMemories(db, THREAD, new ScriptedLLM(() => "s1"), SITE);
		expect(coverage()).toMatchObject({ throughCreatedAt: ts(5), throughId: "a" });

		addMessage("b", "user", "second at the same T", ts(5));
		const llm = new ScriptedLLM(() => "s2");
		await extractSummaryAndMemories(db, THREAD, llm, SITE);
		expect(llm.prompts[0]).toContain("second at the same T");
		expect(llm.prompts[0]).not.toContain("first at T\n");
		expect(coverage()?.throughId).toBe("b");
	});

	it("late cross-host arrival BELOW the cursor is outside coverage and never rewinds it", async () => {
		addMessage("m5", "user", "newer", ts(5));
		await extractSummaryAndMemories(db, THREAD, new ScriptedLLM(() => "s1"), SITE);
		addMessage("m1", "user", "synced late, older timestamp", ts(1));
		const llm = new ScriptedLLM(() => "s2");
		await extractSummaryAndMemories(db, THREAD, llm, SITE);
		expect(llm.summaryCalls).toBe(0);
		expect(coverage()?.throughCreatedAt).toBe(ts(5));
	});

	it("deleted rows are excluded from summary input", async () => {
		addMessage("m1", "user", "keep me", ts(1));
		addMessage("m2", "assistant", "SECRET-DELETED", ts(2));
		softDelete(db, "messages", "m2", SITE);
		const llm = new ScriptedLLM(() => "s");
		await extractSummaryAndMemories(db, THREAD, llm, SITE);
		expect(llm.prompts[0]).toContain("keep me");
		expect(llm.prompts[0]).not.toContain("SECRET-DELETED");
		expect(coverage()?.inputRows).toBe(1);
	});
});

describe("#480 partial-input metadata", () => {
	it("filtering and tool previews are recorded; developer wakeups trigger extraction but their content is excluded", async () => {
		addMessage("m1", "user", "hi", ts(1));
		await extractSummaryAndMemories(db, THREAD, new ScriptedLLM(() => "s1"), SITE);
		addMessage("d1", "developer", "WAKEUP-PAYLOAD", ts(2));
		addMessage("t1", "tool_result", "x".repeat(500), ts(3));
		const llm = new ScriptedLLM(() => "s2");
		const r = await extractSummaryAndMemories(db, THREAD, llm, SITE);
		expect(r.ok).toBe(true);
		// The developer row IS an input boundary (event-task threads) …
		expect(llm.summaryCalls).toBe(1);
		// … but its content is plumbing and is recorded as filtered.
		expect(llm.prompts[0]).not.toContain("WAKEUP-PAYLOAD");
		expect(coverage()).toMatchObject({
			inputRows: 2,
			includedRows: 1,
			filteredRows: 1,
			toolPreviewRows: 1,
			cappedRows: 0,
		});
		const described = describeSummaryState(db, THREAD);
		expect(described.state).toBe("partial");
		expect(described.label).toContain("1 developer/system rows excluded");
	});

	it("the 15,000-char cap drops whole oldest messages and reports how many", () => {
		const rows = Array.from({ length: 10 }, (_, i) => ({
			role: "user",
			content: `${i}:${"y".repeat(3_000)}`,
		}));
		const out = formatDeltaMessages(rows);
		expect(out.cappedRows).toBeGreaterThan(0);
		expect(out.includedRows + out.cappedRows).toBe(10);
		expect(out.text.startsWith(`[${out.cappedRows} earlier messages omitted]`)).toBe(true);
		expect(out.text).toContain("9:");
		expect(out.text.length).toBeLessThanOrEqual(15_000 + 64);
	});
});

describe("#480 failures, retries and ordering", () => {
	it("an empty response preserves summary + cursor, is observable, and retries on an assistant-only delta", async () => {
		addMessage("m1", "user", "go", ts(1));
		await extractSummaryAndMemories(db, THREAD, new ScriptedLLM(() => "good summary"), SITE);
		const before = findThreadSummaryStateById(db, THREAD);

		addMessage("m2", "user", "more", ts(2));
		const empty = await extractSummaryAndMemories(db, THREAD, new ScriptedLLM(() => ""), SITE);
		expect(empty.ok).toBe(false);
		const after = findThreadSummaryStateById(db, THREAD);
		expect(after?.summary).toBe("good summary");
		expect(after?.summary_through).toBe(before?.summary_through);
		expect(coverage()).toMatchObject({ status: "failed", failures: 1, throughId: "m1" });
		expect(describeSummaryState(db, THREAD).state).toBe("failed");

		// Assistant-only delta: the throttle would skip, but a failed state retries.
		addMessage("m3", "assistant", "done", ts(3));
		const llm = new ScriptedLLM(() => "recovered summary");
		const retried = await extractSummaryAndMemories(db, THREAD, llm, SITE);
		expect(retried.ok).toBe(true);
		expect(llm.summaryCalls).toBe(1);
		expect(coverage()).toMatchObject({ status: "ok", failures: 0, throughId: "m3" });
	});

	it("a thrown backend error returns {ok:false} and records a retryable failure", async () => {
		addMessage("m1", "user", "go", ts(1));
		const r = await extractSummaryAndMemories(
			db,
			THREAD,
			new ScriptedLLM(() => {
				throw new Error("relay down");
			}),
			SITE,
		);
		expect(r.ok).toBe(false);
		expect(coverage()).toMatchObject({ status: "failed", failures: 1, lastError: "relay down" });
		expect(findThreadSummaryStateById(db, THREAD)?.summary).toBeNull();
	});

	it("retries are bounded: past MAX_SUMMARY_RETRIES an assistant-only delta no longer re-runs extraction", async () => {
		addMessage("m1", "user", "go", ts(1));
		await extractSummaryAndMemories(db, THREAD, new ScriptedLLM(() => "s"), SITE);
		addMessage("m2", "user", "next", ts(2));
		for (let i = 0; i < MAX_SUMMARY_RETRIES; i++) {
			addMessage(`a${i}`, "assistant", `noise ${i}`, ts(10 + i));
			await extractSummaryAndMemories(db, THREAD, new ScriptedLLM(() => ""), SITE);
		}
		expect(coverage()?.failures).toBe(MAX_SUMMARY_RETRIES);
		addMessage("a-final", "assistant", "more noise", ts(30));
		const llm = new ScriptedLLM(() => "would-run");
		await extractSummaryAndMemories(db, THREAD, llm, SITE);
		// The delta still contains the unsummarized user row m2, so the
		// boundary throttle admits it; cap only removes the throttle BYPASS.
		expect(llm.summaryCalls).toBe(1);
		const tail = new ScriptedLLM(() => "x");
		await extractSummaryAndMemories(db, THREAD, tail, SITE);
		expect(tail.summaryCalls).toBe(0);
	});

	it("overlapping extractions: an older completion cannot regress newer coverage", async () => {
		addMessage("m1", "user", "one", ts(1));
		let releaseOld: () => void = () => {};
		const oldGate = new Promise<void>((r) => {
			releaseOld = r;
		});
		const oldRun = extractSummaryAndMemories(
			db,
			THREAD,
			new ScriptedLLM(async () => {
				await oldGate;
				return "OLD summary";
			}),
			SITE,
		);
		addMessage("m2", "user", "two", ts(2));
		const newRun = await extractSummaryAndMemories(
			db,
			THREAD,
			new ScriptedLLM(() => "NEW summary"),
			SITE,
		);
		expect(newRun.ok).toBe(true);
		releaseOld();
		const old = await oldRun;
		expect(old.ok).toBe(true);
		if (old.ok) expect(old.value.summaryGenerated).toBe(false);
		expect(findThreadSummaryStateById(db, THREAD)?.summary).toBe("NEW summary");
		expect(coverage()?.throughId).toBe("m2");
	});
});

describe("#480 summary state for assembly consumers", () => {
	it("distinguishes absent, current, stale and legacy-unrecorded coverage without claiming completeness", async () => {
		expect(describeSummaryState(db, THREAD).state).toBe("absent");
		addMessage("m1", "user", "x", ts(1));
		await extractSummaryAndMemories(db, THREAD, new ScriptedLLM(() => "s"), SITE);
		const current = describeSummaryState(db, THREAD);
		expect(current.state).toBe("current");
		expect(current.label).toContain(`input through ${ts(1)}`);
		addMessage("m2", "assistant", "y", ts(2));
		expect(describeSummaryState(db, THREAD).state).toBe("stale");

		db.run("UPDATE threads SET summary_coverage = NULL WHERE id = ?", [THREAD]);
		expect(describeSummaryState(db, THREAD).label).toContain("legacy summary");
	});
});

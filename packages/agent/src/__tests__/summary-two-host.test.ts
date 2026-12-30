/** #1074: two hosts that summarize one thread before syncing. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
// The path a received batch takes, including the redaction merge (#914).
import { replayEvents } from "../../../sync/src/reducers";
import { redactMessage } from "../redaction";
import { extractSummaryAndMemories } from "../summary-extraction";

const T0 = Date.UTC(2026, 0, 1);
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString();

/** Answers the summary call with `summary` and the fact call with `facts`. */
function fakeLLM(summary: string, facts: string[]): LLMBackend {
	return {
		async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
			const prompt = String(params.messages[0]?.content ?? "");
			const text = prompt.startsWith("What are up to 3 key things")
				? facts.map((fact) => `- ${fact}`).join("\n")
				: summary;
			yield { type: "text", content: text };
		},
		capabilities: () => ({ max_context: 8000 }),
	} as unknown as LLMBackend;
}

function makeDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

/** Replays every change `from` logged into `to` through the real reducer. */
function sync(from: Database, to: Database): void {
	replayEvents(to, from.query("SELECT * FROM change_log ORDER BY hlc").all() as never);
}

function addThread(db: Database): void {
	insertRow(
		db,
		"threads",
		{
			id: "t1",
			user_id: "u1",
			interface: "web",
			host_origin: "A",
			color: 0,
			created_at: at(0),
			last_message_at: at(0),
			modified_at: at(0),
			deleted: 0,
		} as never,
		"A",
	);
}

function addMessage(db: Database, id: string, role: string, sec: number): void {
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: "t1",
			role,
			content: `text of ${id}`,
			created_at: at(sec),
			modified_at: at(sec),
			host_origin: "A",
			deleted: 0,
		} as never,
		"A",
	);
}

const liveFacts = (db: Database) =>
	db
		.query(
			"SELECT id, key, value FROM semantic_memory WHERE deleted = 0 AND key LIKE 'thread_t1_fact_%' ORDER BY key",
		)
		.all() as Array<{ id: string; key: string; value: string }>;

const summaryOf = (db: Database) =>
	db.query("SELECT summary, summary_through FROM threads WHERE id = 't1'").get() as {
		summary: string | null;
		summary_through: string | null;
	};

let a: Database;
let b: Database;

beforeEach(() => {
	a = makeDb();
	b = makeDb();
	addThread(a);
	addMessage(a, "m1", "user", 1);
	addMessage(a, "m2", "assistant", 2);
	sync(a, b);
});

afterEach(() => {
	a.close();
	b.close();
});

describe("two hosts that extract one thread before syncing (#1074)", () => {
	it("end up with one live row per fact key", async () => {
		expect(
			(await extractSummaryAndMemories(a, "t1", fakeLLM("summary A", ["a0", "a1", "a2"]), "A")).ok,
		).toBe(true);
		// Writes in the same millisecond tie, and each host then keeps its own text.
		await Bun.sleep(5);
		expect(
			(await extractSummaryAndMemories(b, "t1", fakeLLM("summary B", ["b0", "b1", "b2"]), "B")).ok,
		).toBe(true);
		sync(a, b);
		sync(b, a);

		for (const db of [a, b]) {
			expect(liveFacts(db).map((fact) => fact.key)).toEqual([
				"thread_t1_fact_0",
				"thread_t1_fact_1",
				"thread_t1_fact_2",
			]);
		}
		expect(liveFacts(a)).toEqual(liveFacts(b));
	});

	it("let a later summary from an older cursor win, and the next extraction covers the gap again", async () => {
		// A has seen two more messages than B and summarizes through them first.
		addMessage(a, "m3", "user", 3);
		addMessage(a, "m4", "assistant", 4);
		await extractSummaryAndMemories(a, "t1", fakeLLM("summary A through m4", ["a0"]), "A");
		await Bun.sleep(5);
		await extractSummaryAndMemories(b, "t1", fakeLLM("summary B through m2", ["b0"]), "B");
		sync(a, b);
		sync(b, a);

		// Documented limit: the threads row is last-writer-wins, so B's later write of
		// an older cursor replaces A's newer summary on both hosts.
		for (const db of [a, b])
			expect(summaryOf(db)).toEqual({ summary: "summary B through m2", summary_through: at(2) });

		// The cursor moved back with it, so the next extraction reads m3 and m4 again.
		const llm = fakeLLM("summary through m4 again", []);
		const result = await extractSummaryAndMemories(a, "t1", llm, "A");
		expect(result).toMatchObject({ ok: true, value: { summaryGenerated: true } });
		expect(summaryOf(a)).toEqual({ summary: "summary through m4 again", summary_through: at(4) });
	});

	it("keep a redaction when the other host writes the same fact before receiving it", async () => {
		await extractSummaryAndMemories(a, "t1", fakeLLM("summary A", ["a0"]), "A");
		expect(redactMessage(a, "m1", "A").ok).toBe(true);
		await Bun.sleep(5);
		await extractSummaryAndMemories(b, "t1", fakeLLM("summary B", ["b0"]), "B");
		sync(a, b);
		sync(b, a);
		for (const db of [a, b]) {
			expect(liveFacts(db)).toEqual([]);
			expect(
				db.query("SELECT value, deleted FROM semantic_memory WHERE key = 'thread_t1_fact_0'").all(),
			).toEqual([{ value: "[redacted]", deleted: 1 }]);
		}
	});
});

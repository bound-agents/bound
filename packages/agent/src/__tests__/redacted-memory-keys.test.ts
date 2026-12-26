/** #914: a redacted memory key takes no new text. #932: a stored key is updated whatever its row ID. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow, softDelete, updateRow } from "@bound/core";
import type { LLMBackend } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { trackFilePath } from "../file-thread-tracker";
import { setCuratedMemory } from "../memory-curation";
import { redactMessage } from "../redaction";
import { extractSummaryAndMemories } from "../summary-extraction";
import { createMemoryTool } from "../tools/memory";
import type { ToolContext } from "../types";
import { writeValidationEntry } from "../validation/validation-entries";

const T0 = "2026-01-01T00:00:00.000Z";
const FILE_KEY = "_internal.file_thread./work/a.ts";
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});
afterEach(() => db.close());

interface Stored {
	id: string;
	key: string;
	value: string;
	deleted: number;
	agent_id: string | null;
	source: string | null;
}

const rows = (key: string) =>
	db
		.query("SELECT id, key, value, deleted, agent_id, source FROM semantic_memory WHERE key = ?")
		.all(key) as Stored[];
const writes = () => (db.query("SELECT COUNT(*) AS n FROM change_log").get() as { n: number }).n;

function add(id: string, key: string, agent: string | null = null): void {
	insertRow(
		db,
		"semantic_memory",
		{
			id,
			key,
			value: "old text",
			source: "t1",
			agent_id: agent,
			created_at: T0,
			modified_at: T0,
			last_accessed_at: T0,
			tier: "default",
			deleted: 0,
		} as never,
		"A",
	);
}

const erase = (id: string) =>
	updateRow(db, "semantic_memory", id, { value: "[redacted]", deleted: 1 }, "A");

function store(key: string, value: string, agentId: string | null = null): Promise<unknown> {
	const quiet = () => {};
	const tool = createMemoryTool({
		db,
		siteId: "A",
		eventBus: new TypedEventEmitter(),
		logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
		threadId: "t1",
		agentId,
	} as ToolContext);
	if (!tool.execute) throw new Error("Tool execute is required");
	return Promise.resolve(tool.execute({ action: "store", key, value }));
}

const llm = {
	async *chat() {
		yield { type: "text", content: "- one\n- two\n- three" };
	},
	capabilities: () => ({ max_context: 8000 }),
} as unknown as LLMBackend;

function addThread(): void {
	insertRow(
		db,
		"threads",
		{
			id: "t1",
			user_id: "u",
			interface: "web",
			host_origin: "A",
			color: 0,
			created_at: T0,
			last_message_at: T0,
			modified_at: T0,
			deleted: 0,
		} as never,
		"A",
	);
	addMessage("m1", "user", 1);
	addMessage("m2", "assistant", 2);
}

function addMessage(id: string, role: string, second: number): void {
	const time = `2026-01-01T00:00:0${second}.000Z`;
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: "t1",
			role,
			content: `text of ${id}`,
			created_at: time,
			modified_at: time,
			host_origin: "A",
			deleted: 0,
		} as never,
		"A",
	);
}

const facts = () =>
	db.query("SELECT key, value FROM semantic_memory WHERE deleted = 0 ORDER BY key").all() as Array<{
		key: string;
		value: string;
	}>;

describe("a redacted memory key", () => {
	beforeEach(() => {
		add("random", "k");
		erase("random");
	});

	it("is refused by the memory tool, which writes nothing", async () => {
		const before = writes();
		const result = String(await store("k", "new"));
		expect(result).toStartWith("Error:");
		expect(result).toContain("redacted");
		expect(result).not.toContain("Memory saved");
		expect(writes()).toBe(before);
		expect(rows("k")).toMatchObject([{ id: "random", value: "[redacted]", deleted: 1 }]);
	});

	it("is refused for an operator with a conflict", () => {
		const before = writes();
		const result = setCuratedMemory(db, "A", { key: "k", value: "new" });
		expect(result).toMatchObject({ ok: false, error: { status: 409 } });
		expect(!result.ok && result.error.message).toContain("redacted");
		expect(writes()).toBe(before);
	});

	it("is still free in another agent's namespace", async () => {
		expect(String(await store("k", "theirs", "aux"))).toContain("Memory saved");
		expect(rows("k").map((row) => [row.agent_id, row.value, row.deleted])).toEqual([
			[null, "[redacted]", 1],
			["aux", "theirs", 0],
		]);
	});

	it("does not block a live or a forgotten row under the same key", async () => {
		add("other", "k");
		expect(String(await store("k", "live"))).toContain("Memory saved");
		softDelete(db, "semantic_memory", "other", "A");
		expect(setCuratedMemory(db, "A", { key: "k", value: "again" }).ok).toBe(true);
		expect(rows("k").find((row) => row.id === "other")).toMatchObject({
			value: "again",
			deleted: 0,
		});
		expect(rows("k")).toHaveLength(2);
	});

	it("is skipped by the file tracker and the validators", () => {
		add("file", FILE_KEY);
		erase("file");
		const before = writes();
		trackFilePath(db, "/work/a.ts", "t2", "A");
		writeValidationEntry(db, "A", { key: "k", value: "v", source: "s", nowMs: Date.parse(T0) });
		expect(writes()).toBe(before);
	});
});

describe("a key first stored with a random row ID (#932)", () => {
	it("is updated in place after the file tracker wrote it", async () => {
		trackFilePath(db, "/work/a.ts", "t1", "A");
		const [first] = rows(FILE_KEY);
		expect(String(await store(FILE_KEY, "new"))).toContain("Memory saved");
		expect(rows(FILE_KEY)).toMatchObject([{ id: first?.id, value: "new", deleted: 0 }]);
	});

	it("is updated in place after summary extraction wrote it", async () => {
		addThread();
		expect((await extractSummaryAndMemories(db, "t1", llm, "A")).ok).toBe(true);
		const [first] = rows("thread_t1_fact_0");
		expect(String(await store("thread_t1_fact_0", "new"))).toContain("Memory saved");
		expect(rows("thread_t1_fact_0")).toMatchObject([{ id: first?.id, value: "new" }]);
	});

	it("can be stored again once forgotten", async () => {
		add("random", "k");
		softDelete(db, "semantic_memory", "random", "A");
		expect(String(await store("k", "again"))).toContain("Memory saved");
		expect(rows("k")).toMatchObject([{ id: "random", value: "again", deleted: 0 }]);
	});

	it("leaves the same key of another agent alone, for the file tracker too", async () => {
		add("theirs", FILE_KEY, "aux");
		trackFilePath(db, "/work/a.ts", "t2", "A");
		await store(FILE_KEY, "mine");
		expect(rows(FILE_KEY)).toMatchObject([
			{ id: "theirs", agent_id: "aux", value: "old text" },
			{ agent_id: null, value: "mine" },
		]);
	});
});

it("writes later facts of a thread under numbers that are not redacted (#917)", async () => {
	addThread();
	await extractSummaryAndMemories(db, "t1", llm, "A");
	expect(facts().map((fact) => fact.key)).toEqual([0, 1, 2].map((n) => `thread_t1_fact_${n}`));
	expect(redactMessage(db, "m1", "A").ok).toBe(true);
	expect(facts()).toEqual([]);

	addMessage("m3", "user", 3);
	const result = await extractSummaryAndMemories(db, "t1", llm, "A");
	expect(result).toMatchObject({ ok: true, value: { memoriesExtracted: 3 } });
	expect(facts()).toEqual([
		{ key: "thread_t1_fact_3", value: "one" },
		{ key: "thread_t1_fact_4", value: "two" },
		{ key: "thread_t1_fact_5", value: "three" },
	]);
	expect(rows("thread_t1_fact_0")).toMatchObject([{ value: "[redacted]", deleted: 1 }]);

	// They are erased with the thread's others the next time.
	expect(redactMessage(db, "m3", "A").ok).toBe(true);
	expect(facts()).toEqual([]);
});

/**
 * #909: copies of redacted text outside the thread row. Erased memories in a
 * frozen prompt prefix, their edges, offloaded files, and summaries from a host
 * that has seen more redactions than this one.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	findThreadSummaryById,
	insertRow,
	setChangelogEventBus,
	softDelete,
	updateRow,
} from "@bound/core";
import type { LLMBackend } from "@bound/llm";
import { buildOffloadMessage, offloadToolResultPath, TypedEventEmitter } from "@bound/shared";
import { applyLWWReducer } from "@bound/sync";
import { assembleContext, frozenClock } from "../context-assembly";
import { upsertEdge } from "../graph-queries";
import { redactMessage, redactThread } from "../redaction";
import { arePromptSourcesCurrent, StableSubsectionCache } from "../stable-prefix/cache";
import { extractSummaryAndMemories } from "../summary-extraction";

const SECRET = "hunter2-swordfish";
const T0 = Date.UTC(2026, 0, 1);
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString();

const open: Database[] = [];
function makeDb(): Database {
	const db = new Database(":memory:");
	open.push(db);
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function addThread(db: Database, id: string): void {
	insertRow(
		db,
		"threads",
		{
			id,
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

function addMessage(db: Database, id: string, content: string, sec: number, extra = {}): void {
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: "t1",
			role: "user",
			content,
			model_id: null,
			tool_name: null,
			created_at: at(sec),
			modified_at: at(sec),
			host_origin: "A",
			deleted: 0,
			...extra,
		} as never,
		"A",
	);
}

function addMemory(db: Database, id: string, extra: Record<string, unknown> = {}): void {
	insertRow(
		db,
		"semantic_memory",
		{
			id,
			key: id,
			value: `note ${SECRET}`,
			source: "t1",
			created_at: at(3),
			modified_at: at(3),
			tier: "pinned",
			deleted: 0,
			...extra,
		} as never,
		"A",
	);
}

/** Ship `from`'s changes for `tables` (default all); reducers ignore what `to` already holds. */
function sync(from: Database, to: Database, tables?: string[]): void {
	for (const entry of from.query("SELECT * FROM change_log ORDER BY hlc").all() as Array<{
		table_name: string;
	}>)
		if (!tables || tables.includes(entry.table_name)) applyLWWReducer(to, entry as never);
}

let db: Database;
beforeEach(() => {
	db = makeDb();
	addThread(db, "t1");
	addThread(db, "other");
	addMessage(db, "m1", `the password is ${SECRET}`, 1);
});
afterEach(() => {
	setChangelogEventBus(null);
	for (const each of open.splice(0)) each.close();
});

describe("an erased memory in a frozen prompt prefix", () => {
	const reader = () => {
		const cache = new StableSubsectionCache();
		return () =>
			assembleContext({
				db,
				threadId: "other",
				userId: "u1",
				clock: frozenClock(T0 + 60_000),
				stableSubsectionCache: cache,
			}).systemPrompt;
	};

	for (const tier of ["pinned", "summary"]) {
		it(`is dropped after a local redaction (${tier})`, () => {
			addMemory(db, "mem", { tier });
			const view = reader();
			expect(view()).toContain(SECRET);
			redactThread(db, "t1", "A");
			expect(view()).not.toContain(SECRET);
		});

		it(`is dropped when the redaction arrives by sync (${tier})`, () => {
			addMemory(db, "mem", { tier });
			const peer = makeDb();
			sync(db, peer);
			const view = reader();
			expect(view()).toContain(SECRET);
			redactThread(peer, "t1", "B");
			sync(peer, db);
			expect(view()).not.toContain(SECRET);
		});
	}

	it("is dropped when promoted under a summary as a stale child", () => {
		addMemory(db, "parent", { tier: "summary", value: "overview", source: null });
		addMemory(db, "child", { tier: "detail", modified_at: at(9) });
		upsertEdge(db, "parent", "child", "summarizes", 1, "A");
		const view = reader();
		expect(view()).toContain(SECRET);
		redactThread(db, "t1", "A");
		expect(view()).not.toContain(SECRET);
	});

	it("is dropped even if the key was written again before the next turn", () => {
		addMemory(db, "mem");
		const view = reader();
		expect(view()).toContain(SECRET);
		redactThread(db, "t1", "A");
		// Only a host without the permanent-row rule (#914) still stores this.
		db.run(
			"UPDATE semantic_memory SET value = 'clean', deleted = 0, modified_at = '2099-01-01T00:00:00.000Z' WHERE id = 'mem'",
		);
		expect(view()).not.toContain(SECRET);
	});

	it("leaves the prefix frozen across ordinary edits and deletions", () => {
		addMemory(db, "mem", { value: "first wording" });
		addMemory(db, "gone", { value: "short lived" });
		const view = reader();
		const before = view();
		updateRow(db, "semantic_memory", "mem", { value: "second wording" }, "A");
		updateRow(db, "semantic_memory", "gone", { deleted: 1 }, "A");
		expect(view()).toBe(before);
	});

	for (const [name, id, redact] of [
		["a memory, then its thread redacted", "mem", (on: Database) => redactThread(on, "t1", "A")],
		[
			"a seed fact, then its message redacted",
			"thread_t1_fact_0",
			(on: Database) => redactMessage(on, "m1", "A"),
		],
	] as const) {
		it(`is dropped after being forgotten first: ${name}`, () => {
			addMemory(db, id);
			const peer = makeDb();
			const view = reader();
			expect(view()).toContain(SECRET);
			softDelete(db, "semantic_memory", id, "A");
			sync(db, peer);
			// Forgetting alone leaves the frozen prompt as it was.
			expect(view()).toContain(SECRET);

			expect(redact(db).ok).toBe(true);
			sync(db, peer);

			for (const host of [db, peer])
				expect(
					host.query("SELECT value, deleted FROM semantic_memory WHERE id = ?").get(id),
				).toEqual({ value: "[redacted]", deleted: 1 });
			expect(view()).not.toContain(SECRET);

			// An erased row is not written again.
			const writes = () =>
				db.query("SELECT count(*) AS n FROM change_log WHERE table_name = 'semantic_memory'").get();
			const before = writes();
			expect(redact(db).ok).toBe(true);
			expect(writes()).toEqual(before);
		});
	}
});

it("keeps the edges of a live memory that reuses a forgotten one's key", () => {
	addMemory(db, "old-row", { key: "shared", deleted: 1 });
	addMemory(db, "new-row", { key: "shared", source: "elsewhere" });
	const edge = upsertEdge(db, "shared", "x", "related_to", 1, "A");
	expect(redactThread(db, "t1", "A").ok).toBe(true);
	expect(db.query("SELECT value FROM semantic_memory WHERE id = 'old-row'").get()).toEqual({
		value: "[redacted]",
	});
	expect(db.query("SELECT deleted FROM memory_edges WHERE id = ?").get(edge)).toEqual({
		deleted: 0,
	});
});

it("reports the title of a thread named only by a file notice in the tail", () => {
	addThread(db, "theirs");
	updateRow(db, "threads", "theirs", { user_id: "u2", title: `About ${SECRET}` }, "A");
	addMemory(db, "notice", {
		key: "_internal.file_thread./work/a.ts",
		value: "theirs",
		source: null,
		tier: "default",
	});
	const { tailMessage, tailSources } = assembleContext({
		db,
		threadId: "other",
		userId: "u1",
		clock: frozenClock(T0 + 60_000),
	});
	expect(String(tailMessage.content)).toContain(SECRET);
	expect(arePromptSourcesCurrent(db, tailSources)).toBe(true);
	redactThread(db, "theirs", "A");
	expect(arePromptSourcesCurrent(db, tailSources)).toBe(false);
});

it("reports stale-child text shown in a heartbeat's tail, for callers that resend it", () => {
	addMemory(db, "parent", { tier: "summary", value: "overview", source: null });
	addMemory(db, "child", { tier: "detail", modified_at: at(9) });
	upsertEdge(db, "parent", "child", "summarizes", 1, "A");
	const assemble = (taskType?: string) =>
		assembleContext({
			db,
			threadId: "other",
			userId: "u1",
			clock: frozenClock(T0 + 60_000),
			taskType,
		} as Parameters<typeof assembleContext>[0]);
	const { tailMessage, tailSources } = assemble("heartbeat");
	expect(String(tailMessage.content)).toContain(SECRET);
	expect(tailSources.memories.map((memory) => memory.id)).toEqual(["child"]);
	expect(assemble().tailSources.memories).toEqual([]);
	expect(arePromptSourcesCurrent(db, tailSources)).toBe(true);
	redactThread(db, "t1", "A");
	expect(arePromptSourcesCurrent(db, tailSources)).toBe(false);
});

it("removes the erased memory's own edges and no other agent's", () => {
	addMemory(db, "aux-row", { key: "shared", agent_id: "agent-1" });
	addMemory(db, "main-row", { key: "shared", source: "elsewhere" });
	const auxEdge = upsertEdge(db, "shared", "x", "related_to", 1, "A", undefined, "agent-1");
	const mainEdge = upsertEdge(db, "shared", "x", "related_to", 1, "A");
	const result = redactThread(db, "t1", "A");
	expect(result.ok && result.value.edgesAffected).toBe(1);
	const deleted = (id: string) =>
		(db.query("SELECT deleted FROM memory_edges WHERE id = ?").get(id) as { deleted: number })
			.deleted;
	expect([deleted(auxEdge), deleted(mainEdge)]).toEqual([1, 0]);
});

describe("an offloaded file", () => {
	for (const [owner, erased] of [
		["u1", true],
		[null, true],
		["u2", false],
	] as const) {
		it(`owned by ${owner ?? "nobody"} is ${erased ? "erased" : "kept"}`, () => {
			const path = offloadToolResultPath("t1", "call-1");
			insertRow(
				db,
				"files",
				{
					id: path,
					path,
					content: SECRET,
					is_binary: 0,
					size_bytes: SECRET.length,
					created_at: at(1),
					modified_at: at(1),
					deleted: 0,
					created_by: owner,
					host_origin: "A",
				} as never,
				"A",
			);
			addMessage(db, "r1", buildOffloadMessage(path, 60_000, "read"), 3, {
				role: "tool_result",
				tool_name: "call-1",
			});
			expect(redactMessage(db, "r1", "A").ok).toBe(true);
			expect(db.query("SELECT content, deleted FROM files").get()).toEqual(
				erased ? { content: "[redacted]", deleted: 1 } : { content: SECRET, deleted: 0 },
			);
		});
	}
});

describe("a summary from a host that has seen more redactions", () => {
	const llm = {
		async *chat() {
			yield { type: "text", content: "- clean recap" };
			yield {
				type: "done",
				usage: {
					input_tokens: 1,
					output_tokens: 1,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		},
		capabilities: () => ({
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		}),
	} as unknown as LLMBackend;
	const summary = () => findThreadSummaryById(db, "t1")?.summary;

	it("stays usable, extends, and is still rejected by a redaction it lacks", async () => {
		addMessage(db, "m2", "another secret", 2);
		const peer = makeDb();
		sync(db, peer);
		redactMessage(peer, "m1", "B");
		await extractSummaryAndMemories(peer, "t1", llm, "B");
		sync(peer, db, ["threads"]);
		expect(summary()).toBe("- clean recap");

		addMessage(db, "m3", "carry on", 3);
		await extractSummaryAndMemories(db, "t1", llm, "A");
		sync(peer, db, ["messages"]);
		expect(summary()).toBe("- clean recap");

		updateRow(db, "messages", "m2", { content: "[redacted]" }, "B");
		expect(summary()).toBeNull();
	});
});

it("reports success when a listener throws after the redaction committed", () => {
	const bus = new TypedEventEmitter();
	bus.on("changelog:written", () => {
		throw new Error("listener broke");
	});
	setChangelogEventBus(bus);
	expect(redactMessage(db, "m1", "A").ok).toBe(true);
	expect(redactThread(db, "t1", "A").ok).toBe(true);
	expect(db.query("SELECT content FROM messages WHERE id = 'm1'").get()).toEqual({
		content: "[redacted]",
	});
});

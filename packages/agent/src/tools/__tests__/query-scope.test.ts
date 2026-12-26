/**
 * #843: a user-scoped `query` caller reads only its own conversations, through
 * any SQL shape, while the system/operator principal keeps cluster-wide reads.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { SYSTEM_TASK_OWNER } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { ToolContext } from "../../types.js";
import { createQueryTool } from "../query.js";
import { QueryWorkerPool } from "../query-pool.js";

const OPERATOR = "user-operator";
const ALICE = "user-alice";
const BOB = "user-bob";
const NOW = "2026-01-01T00:00:00.000Z";

let dir: string;
let db: Database;
let pool: QueryWorkerPool;

function seedThread(id: string, userId: string, title: string, deleted = 0): void {
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'h', ?, ?, ?, ?, ?)",
		[id, userId, title, NOW, NOW, NOW, deleted],
	);
}

function seedMessage(id: string, threadId: string, content: string): void {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted) VALUES (?, ?, 'user', ?, ?, 'h', 0)",
		[id, threadId, content, NOW],
	);
}

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "query-scope-test-"));
	db = new Database(join(dir, "scope.db"));
	db.exec("PRAGMA journal_mode = WAL");
	applySchema(db);
	applyMetricsSchema(db);
	for (const id of [OPERATOR, ALICE, BOB]) {
		db.run(
			"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
			[id, id, NOW, NOW],
		);
	}
	seedThread("t-alice", ALICE, "alice title");
	seedThread("t-alice-old", ALICE, "alice archived", 1);
	seedThread("t-bob", BOB, "bob title");
	seedThread("t-op", OPERATOR, "operator title");
	seedThread("t-system", SYSTEM_TASK_OWNER, "webhook delivery");
	seedMessage("m-a1", "t-alice", "alice one");
	seedMessage("m-a2", "t-alice-old", "alice two");
	seedMessage("m-b1", "t-bob", "BOB-SECRET");
	seedMessage("m-o1", "t-op", "operator note");
	seedMessage("m-s1", "t-system", "webhook body");
	db.run(
		"INSERT INTO tasks (id, type, status, trigger_spec, payload, created_at, modified_at, owner_user_id, thread_id) VALUES ('task-a', 'deferred', 'pending', '{}', 'alice task', ?, ?, ?, 't-alice'), ('task-b', 'deferred', 'pending', '{}', 'BOB-SECRET', ?, ?, ?, 't-bob'), ('task-hb', 'heartbeat', 'pending', '{}', 'hb', ?, ?, ?, NULL)",
		[NOW, NOW, ALICE, NOW, NOW, BOB, NOW, NOW, SYSTEM_TASK_OWNER],
	);
	db.run(
		"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, context_debug) VALUES ('turn-a', 't-alice', 'm', 1, 1, ?, 'alice ctx'), ('turn-b', 't-bob', 'm', 1, 1, ?, 'BOB-SECRET')",
		[NOW, NOW],
	);
	db.run(
		"INSERT INTO advisories (id, type, status, title, detail, proposed_at, modified_at, thread_id) VALUES ('adv-a', 'general', 'proposed', 'a', 'alice adv', ?, ?, 't-alice'), ('adv-b', 'general', 'proposed', 'b', 'BOB-SECRET', ?, ?, 't-bob')",
		[NOW, NOW, NOW, NOW],
	);
	db.run(
		"INSERT INTO semantic_memory (id, key, value, created_at, modified_at, deleted) VALUES ('mem-1', 'shared:fact', 'shared memory value', ?, ?, 0)",
		[NOW, NOW],
	);
	// One worker, so every statement reuses the same cached connection.
	pool = new QueryWorkerPool({ size: 1, budgetMs: 30_000 });
});

afterAll(() => {
	pool.close();
	db.close();
	cleanupTmpDirSync(dir);
});

function ctxFor(threadId: string | undefined, extra: Partial<ToolContext> = {}): ToolContext {
	return {
		db,
		siteId: "site",
		eventBus: { on: () => {}, off: () => {}, emit: () => {} },
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		threadId,
		operatorUserId: OPERATOR,
		...extra,
	} as unknown as ToolContext;
}

async function run(ctx: ToolContext, sql: string): Promise<string> {
	const out = await createQueryTool(ctx, { pool }).execute?.({ sql });
	return typeof out === "string" ? out : String((out as { content?: unknown }).content);
}

const alice = (sql: string) => run(ctxFor("t-alice"), sql);

describe("query conversation scope (#843)", () => {
	it("limits threads and messages to the caller's own, including deleted threads", async () => {
		expect(await alice("SELECT id FROM threads ORDER BY id")).toBe("id\nt-alice\nt-alice-old\n");
		expect(await alice("SELECT id FROM messages ORDER BY id")).toBe("id\nm-a1\nm-a2\n");
	});

	it.each([
		"SELECT content FROM messages",
		"SELECT m.content FROM messages m JOIN threads t ON t.id = m.thread_id",
		"SELECT content FROM messages WHERE thread_id IN (SELECT id FROM threads WHERE user_id = 'user-bob')",
		"WITH x AS (SELECT * FROM messages) SELECT content FROM x",
		"WITH RECURSIVE r(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM r WHERE n < 2) SELECT content FROM messages, r",
		"SELECT (SELECT group_concat(content) FROM messages) AS c",
		"SELECT content FROM temp.messages",
		"SELECT payload FROM tasks",
		"SELECT context_debug FROM turns",
		"SELECT detail FROM advisories",
		"SELECT title FROM threads WHERE user_id = 'user-bob'",
		"SELECT content FROM messages WHERE id = 'm-b1'",
	])("never returns another user's rows: %s", async (sql) => {
		const out = await alice(sql);
		expect(out).not.toStartWith("Error");
		expect(out).not.toContain("BOB-SECRET");
		expect(out).not.toContain("bob title");
	});

	it.each([
		"SELECT content FROM main.messages",
		"SELECT * FROM main.threads",
		"SELECT count(*) FROM main.messages",
		"SELECT m.id FROM messages m JOIN main.messages n ON n.id = m.id",
		"SELECT payload FROM main.tasks",
		"SELECT context_debug FROM main.turns",
		"SELECT detail FROM main.advisories",
	])("refuses the unfiltered main tables: %s", async (sql) => {
		const out = await alice(sql);
		expect(out).toStartWith("Error: permission denied: main.");
		expect(out).not.toContain("BOB-SECRET");
	});

	it("scopes tasks, turns, and advisories to the caller", async () => {
		expect(await alice("SELECT id FROM tasks ORDER BY id")).toBe("id\ntask-a\n");
		expect(await alice("SELECT id FROM turns")).toBe("id\nturn-a\n");
		expect(await alice("SELECT id FROM advisories")).toBe("id\nadv-a\n");
	});

	it("keeps shared memory, its FTS index, schema, and PRAGMAs readable", async () => {
		expect(await alice("SELECT value FROM semantic_memory")).toBe("value\nshared memory value\n");
		expect(
			await alice("SELECT key FROM semantic_memory_fts WHERE semantic_memory_fts MATCH 'shared'"),
		).toBe("key\nshared:fact\n");
		expect(await alice("SELECT count(*) AS n FROM users")).toBe("n\n3\n");
		expect(await alice("PRAGMA table_info(messages)")).toContain("content");
		expect(await alice("SELECT name FROM sqlite_master WHERE name = 'messages'")).toBe(
			"name\nmessages\n",
		);
	});

	it("mirrors the indexes the statement can use and fetches other columns by rowid", async () => {
		const plan = await alice(
			"EXPLAIN QUERY PLAN SELECT content FROM messages WHERE thread_id = 't-alice' AND deleted = 0 ORDER BY created_at",
		);
		expect(plan).toMatch(
			/SEARCH store USING COVERING INDEX idx_messages_(live_thread_created|thread) \(thread_id=\?\)/,
		);
		expect(plan).toContain("SEARCH source USING INTEGER PRIMARY KEY (rowid=?)");
		expect(plan).not.toMatch(/SCAN|TEMP B-TREE/);
	});

	it("cancels a scoped statement at the budget and serves the next one", async () => {
		const short = new QueryWorkerPool({ size: 1, budgetMs: 1_000 });
		try {
			const tool = createQueryTool(ctxFor("t-alice"), { pool: short });
			const out = await tool.execute?.({
				sql: "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT count(*) FROM r, messages",
			});
			expect(String(out)).toStartWith("Error: query cancelled after exceeding the 1s");
			expect(short.stats().replaced).toBe(1);
		} finally {
			short.close();
		}
		expect(await alice("SELECT count(*) AS n FROM messages")).toBe("n\n2\n");
	});

	it("reads everything for the operator, system threads, and system-owned tasks", async () => {
		const all = "id\nm-a1\nm-a2\nm-b1\nm-o1\nm-s1\n";
		const sql = "SELECT id FROM messages ORDER BY id";
		expect(await run(ctxFor("t-op"), sql)).toBe(all);
		expect(await run(ctxFor("t-system"), sql)).toBe(all);
		// A non-operator thread running a system-owned task acts for the system.
		expect(await run(ctxFor("t-bob", { taskId: "task-hb" }), sql)).toBe(all);
		expect(await run(ctxFor("t-op"), "SELECT content FROM main.messages WHERE id = 'm-b1'")).toBe(
			"content\nBOB-SECRET\n",
		);
	});

	it("does not leave the scope on a reused connection", async () => {
		expect(await alice("SELECT count(*) AS n FROM messages")).toBe("n\n2\n");
		expect(await run(ctxFor("t-op"), "SELECT count(*) AS n FROM messages")).toBe("n\n5\n");
		expect(await alice("SELECT count(*) AS n FROM messages")).toBe("n\n2\n");
		expect(
			await run(
				ctxFor("t-op"),
				"SELECT count(*) AS n FROM pragma_database_list WHERE name NOT IN ('main', 'temp')",
			),
		).toBe("n\n0\n");
		expect(
			await run(ctxFor("t-op"), "SELECT count(*) AS n FROM sqlite_temp_master WHERE type = 'view'"),
		).toBe("n\n0\n");
	});

	it("fails closed when the caller has no identity", async () => {
		const denied = "Error: permission denied: query needs a calling thread owned by a known user";
		expect(await run(ctxFor(undefined), "SELECT 1 AS one")).toBe(denied);
		expect(await run(ctxFor("t-missing"), "SELECT 1 AS one")).toBe(denied);
	});

	it("without a configured operator, an operator-owned thread reads only its own", async () => {
		expect(
			await run(ctxFor("t-op", { operatorUserId: undefined }), "SELECT id FROM messages"),
		).toBe("id\nm-o1\n");
	});

	it("refuses a scoped read of an in-memory database instead of reading it unfiltered", async () => {
		using mem = new Database(":memory:");
		applySchema(mem);
		mem.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at) VALUES ('t', ?, 'web', 'h', ?, ?, ?)",
			[ALICE, NOW, NOW, NOW],
		);
		const out = await run(ctxFor("t", { db: mem }), "SELECT 1 AS one");
		expect(out).toBe(
			"Error: a query limited to your own conversations needs a file-backed database",
		);
	});

	it("scopes connector_handles through the owning task; ownerless handles count as system-owned", async () => {
		db.run(
			"INSERT INTO tasks (id, type, status, trigger_spec, created_at, modified_at, owner_user_id, thread_id) VALUES ('task-legacy', 'event', 'pending', 'x', ?, ?, NULL, 't-alice')",
			[NOW, NOW],
		);
		const handle = (id: string, task: string | null) =>
			db.run(
				"INSERT INTO connector_handles (id, server_name, event_name, event_args, delivery_mode, task_id, created_at, deleted, modified_at) VALUES (?, 'discord', 'message.received', '{}', 'push', ?, ?, 0, ?)",
				[id, task, NOW, NOW],
			);
		handle("h-alice", "task-a");
		handle("h-bob", "task-b");
		handle("h-system", "task-hb");
		handle("h-orphan", null);
		handle("h-legacy", "task-legacy");
		try {
			expect(await alice("SELECT id FROM connector_handles ORDER BY id")).toBe("id\nh-alice\n");
			expect(await alice("SELECT id FROM main.connector_handles")).toStartWith(
				"Error: permission denied: main.connector_handles",
			);
			expect(await run(ctxFor("t-op"), "SELECT id FROM connector_handles ORDER BY id")).toBe(
				"id\nh-alice\nh-bob\nh-legacy\nh-orphan\nh-system\n",
			);
		} finally {
			db.run("DELETE FROM connector_handles");
			db.run("DELETE FROM tasks WHERE id = 'task-legacy'");
		}
	});

	describe("files (#865)", () => {
		const all = [
			["f-alice", "/home/user/.tool-results/a.txt", ALICE],
			["f-bob", "/home/user/.tool-results/b.txt", BOB],
			["f-bob-att", "connector-attachment/x/b.png", BOB],
			["f-bob-media", "shown-media/x/b.png", BOB],
			["f-bob-res", "mcp-resource/x", BOB],
			["f-bob-up", "/home/user/uploads/b.pdf", BOB],
			["f-bob-wake", "/home/user/.wakeup-payloads/b.txt", BOB],
			["f-capture", "/home/user/.refusal-captures/site/0000000000001-a.body", null],
			// What a workspace save stores when it takes a loaded media file for a new one.
			["f-flushed", "/shown-media/x/b.png", null],
			["f-old", "/home/user/.tool-results/old.txt", null],
			["f-shared", "/home/user/notes.md", null],
			["f-shared-bob", "/home/user/uploads-notes.md", BOB],
		] as const;

		beforeAll(() => {
			for (const [id, path, owner] of all) {
				db.run(
					"INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, created_by) VALUES (?, ?, ?, 1, ?, ?, ?)",
					[id, path, `BOB-SECRET ${id}`, NOW, NOW, owner],
				);
			}
		});

		const sql = "SELECT id FROM files ORDER BY id";

		it("shows a user their own results and the shared workspace, not another user's or unowned ones", async () => {
			expect(await alice(sql)).toBe("id\nf-alice\nf-shared\nf-shared-bob\n");
			expect(await run(ctxFor("t-bob"), sql)).toBe(
				"id\nf-bob\nf-bob-att\nf-bob-media\nf-bob-res\nf-bob-up\nf-bob-wake\nf-shared\nf-shared-bob\n",
			);
		});

		it("keeps refusal captures from every user but the operator, by path, content and count (#802)", async () => {
			const path = "/home/user/.refusal-captures/site/0000000000001-a.body";
			const byPath = `SELECT id FROM files WHERE path = '${path}'`;
			const byContent = "SELECT content FROM files WHERE content LIKE '%f-capture%'";
			const count = "SELECT count(*) AS n FROM files WHERE path LIKE '%refusal-captures%'";
			for (const thread of ["t-alice", "t-bob"]) {
				const read = (statement: string) => run(ctxFor(thread), statement);
				expect(await read(byPath)).not.toContain("f-capture");
				expect(await read(byContent)).not.toContain("BOB-SECRET");
				expect(await read(count)).toBe("n\n0\n");
			}
			const operator = (statement: string) => run(ctxFor("t-op"), statement);
			expect(await operator(byPath)).toBe("id\nf-capture\n");
			expect(await operator(byContent)).toBe("content\nBOB-SECRET f-capture\n");
			expect(await operator(count)).toBe("n\n1\n");
		});

		it("refuses main.files for a user", async () => {
			expect(await alice("SELECT content FROM main.files")).toStartWith(
				"Error: permission denied: main.files",
			);
		});

		it("shows the operator and system work every file, unowned ones included", async () => {
			const expected = `id\n${all.map(([id]) => id).join("\n")}\n`;
			expect(await run(ctxFor("t-op"), sql)).toBe(expected);
			expect(await run(ctxFor("t-system"), sql)).toBe(expected);
		});

		it("still finds a path through its index", async () => {
			expect(
				await alice(
					"EXPLAIN QUERY PLAN SELECT content FROM files WHERE path = '/home/user/notes.md' AND deleted = 0",
				),
			).toContain("idx_files_path");
		});
	});
});

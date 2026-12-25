import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "@bound/core";
import { attachEventLoopLabel, eventLoopOperations } from "@bound/shared";
import { parseFramedQueryResult, readQueryResultMetadata } from "@bound/shared/query-result";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { isToolResultWithMetadata, type ToolContext } from "../../types.js";
import { createQueryTool } from "../query.js";

function makeCtx(db: Database): ToolContext {
	return {
		db,
		siteId: "test-site",
		eventBus: {
			on: () => {},
			off: () => {},
			emit: () => {},
		} as any,
		logger: {
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: () => {},
		},
		threadId: "test-thread",
		taskId: "test-task",
	};
}

/** The query tool with its result unwrapped to the TSV text the model reads. */
function queryTool(db: Database) {
	const tool = createQueryTool(makeCtx(db), { authorization: "operator" });
	return {
		execute: async (input: Record<string, unknown>) => {
			const out = await tool.execute?.(input);
			return out !== null && typeof out === "object" && "content" in out ? out.content : out;
		},
	};
}

function seedScratch(db: Database): void {
	db.exec("CREATE TABLE scratch (a INTEGER NOT NULL)");
	db.exec("INSERT INTO scratch (a) VALUES (1), (2), (3)");
}

function lines(result: unknown): string[] {
	return (result as string).split("\n").filter((line) => line);
}

let tmpDir: string;
let fileDb: Database;
let memDb: Database;

beforeAll(() => {
	tmpDir = mkdtempSync(join(tmpdir(), `query-test-${randomBytes(4).toString("hex")}-`));
	fileDb = new Database(join(tmpDir, "query.db"));
	fileDb.exec("PRAGMA journal_mode = WAL");
	applySchema(fileDb);
	seedScratch(fileDb);

	memDb = new Database(":memory:");
	applySchema(memDb);
	seedScratch(memDb);
});

afterAll(() => {
	fileDb.close();
	memDb.close();
	cleanupTmpDirSync(tmpDir);
});

describe("Query Tool", () => {
	it("should reject missing sql parameter", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({});

		expect(result).toContain("Error");
		expect(result).toContain("sql");
	});

	it("should handle SQL with = character (AC2.2)", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({
			sql: "SELECT type FROM sqlite_master WHERE type = 'table' LIMIT 1",
		});

		expect(result).not.toContain("Error");
		expect(typeof result).toBe("string");
		const out = lines(result);
		expect(out.length).toBeGreaterThan(0);
		expect(out[0]).toBe("type");
	});

	it("should reject INSERT queries", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({
			sql: "INSERT INTO hosts (id, site_id) VALUES ('x', 'y')",
		});

		expect(result).toContain("Error");
	});

	it("should reject PRAGMA assignment form", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({
			sql: "PRAGMA journal_mode = WAL",
		});

		expect(result).toContain("Error");
		expect(result).toContain("assignment");
	});

	it("should accept read-only PRAGMA", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({
			sql: "PRAGMA table_info(hosts)",
		});

		expect(result).not.toContain("Error");
		expect(typeof result).toBe("string");
	});

	it("should return TSV format for SELECT results", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({
			sql: "SELECT name FROM sqlite_master WHERE type='table' LIMIT 5",
		});

		expect(result).not.toContain("Error");
		const out = lines(result);
		expect(out.length).toBeGreaterThan(0);
		expect(out[0]).toBe("name");
	});

	it("should reject unknown PRAGMA", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({
			sql: "PRAGMA unknown_pragma_xyz",
		});

		expect(result).toStartWith("Error:");
	});

	it("should run SELECT without LIMIT", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({
			sql: "SELECT name FROM sqlite_master WHERE type='table'",
		});

		expect(result).not.toContain("Error");
		expect(lines(result)[0]).toBe("name");
	});

	it("should handle empty query string", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({ sql: "" });

		expect(result).toContain("Error");
	});

	it("should handle whitespace-only query", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({ sql: "   \n\t  " });

		expect(result).toContain("Error");
	});

	it("should reject comment-only query", async () => {
		const tool = queryTool(fileDb);
		const result = await tool.execute({ sql: "-- nothing\n/* here */" });

		expect(result).toBe("Error: no SQL query provided");
	});

	it("should see rows committed on the writable connection after a previous call", async () => {
		const tool = queryTool(fileDb);
		fileDb.exec("CREATE TABLE live_view (v INTEGER)");
		try {
			fileDb.exec("INSERT INTO live_view (v) VALUES (7)");
			expect(await tool.execute({ sql: "SELECT v FROM live_view" })).toBe("v\n7\n");
			fileDb.exec("INSERT INTO live_view (v) VALUES (8)");
			expect(await tool.execute({ sql: "SELECT v FROM live_view ORDER BY v" })).toBe("v\n7\n8\n");
		} finally {
			fileDb.exec("DROP TABLE live_view");
		}
	});

	it("labels in-memory serialization with the query thread prefix", async () => {
		using db = new Database(":memory:");
		seedScratch(db);
		const label = new BigInt64Array(new SharedArrayBuffer(8));
		const serialize = db.serialize.bind(db);
		let duringSerialize: bigint | undefined;
		db.serialize = (...args: Parameters<Database["serialize"]>) => {
			duringSerialize = Atomics.load(label, 0);
			return serialize(...args);
		};
		const tool = createQueryTool(
			{
				...makeCtx(db),
				threadId: "abcdef01-0000-4000-8000-000000000000",
			},
			{ authorization: "operator" },
		);
		const detach = attachEventLoopLabel(label);
		const pending = (() => {
			try {
				return tool.execute?.({ sql: "SELECT sum(a) AS total FROM scratch" });
			} finally {
				detach();
			}
		})();
		expect(await pending).toMatchObject({ content: "total\n6\n" });
		expect(duringSerialize).toBe(
			(BigInt(eventLoopOperations["query.snapshot"]) << 33n) | 0xabcdef02n,
		);
		expect(Atomics.load(label, 0)).toBe(0n);
	});

	it("stores a typed sidecar that frames NULL, numbers, and multiline text (#666)", async () => {
		const out = await createQueryTool(makeCtx(memDb), { authorization: "operator" }).execute?.({
			sql: "SELECT 7 AS n, '7' AS s, NULL AS z, 'a' || char(10) || 'b' || char(9) || 'c' AS body",
		});
		expect(isToolResultWithMetadata(out)).toBe(true);
		const { content, metadata } = out as { content: string; metadata: Record<string, unknown> };
		expect(content).toBe("n\ts\tz\tbody\n7\t7\t\ta\nb\tc\n");
		const meta = readQueryResultMetadata(JSON.stringify(metadata));
		expect(meta?.column_types).toBe("ntzt");
		expect(meta?.row_cap).toBeUndefined();
		const framed = parseFramedQueryResult(content, meta as NonNullable<typeof meta>);
		expect(framed?.rows[0].map((c) => c.type)).toEqual(["number", "text", "null", "text"]);
		expect(framed?.rows[0][3].value).toBe("a\nb\tc");
	});

	it("marks a result the 1000-row limit stopped (#666)", async () => {
		const out = await createQueryTool(makeCtx(memDb), { authorization: "operator" }).execute?.({
			sql: "WITH RECURSIVE inf(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM inf) SELECT x FROM inf",
		});
		const meta = readQueryResultMetadata(
			JSON.stringify((out as { metadata: Record<string, unknown> }).metadata),
		);
		expect(meta?.row_cap).toBe(1000);
		expect(meta?.rows).toBe(1000);
	});
});

const variants: Array<[string, () => Database]> = [
	["file-backed WAL database", () => fileDb],
	["in-memory database", () => memDb],
];

describe.each(variants)("Query Tool on %s", (_label, getDb) => {
	const run = (sql: string) => queryTool(getDb()).execute({ sql });

	it("returns TSV rows for WITH ... SELECT", async () => {
		const result = await run(
			"WITH cte AS (SELECT a FROM scratch WHERE a > 1) SELECT a FROM cte ORDER BY a",
		);
		expect(result).toBe("a\n2\n3\n");
	});

	it("returns bounded WITH RECURSIVE rows", async () => {
		const result = await run(
			"WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM cnt WHERE x < 5) SELECT x FROM cnt",
		);
		expect(result).toBe("x\n1\n2\n3\n4\n5\n");
	});

	it("stops an unbounded WITH RECURSIVE generator at 1000 rows", async () => {
		const result = await run(
			"WITH RECURSIVE inf(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM inf) SELECT x FROM inf",
		);
		const out = lines(result);
		expect(out[0]).toBe("x");
		expect(out.length).toBe(1001);
		expect(out[1000]).toBe("1000");
	});

	it.each([
		"-- leading comment\nSELECT a FROM scratch ORDER BY a",
		"/* block */ SELECT a FROM scratch ORDER BY a",
		"SELECT a FROM scratch ORDER BY a -- trailing comment",
		"SELECT a FROM scratch ORDER BY a;",
		"SELECT a FROM scratch ORDER BY a; -- trailing comment",
		"-- lead\n/* lead */ WITH c AS (SELECT a FROM scratch) SELECT a FROM c ORDER BY a;",
		"WITH c AS (SELECT a FROM scratch) SELECT a FROM c ORDER BY a -- trailing",
	])("accepts comments and a trailing semicolon: %s", async (sql) => {
		expect(await run(sql)).toBe("a\n1\n2\n3\n");
	});

	it("applies the row cap independently of an inner CTE LIMIT", async () => {
		const result = await run("WITH c AS (SELECT 1 AS one LIMIT 1) SELECT one FROM c");
		expect(result).toBe("one\n1\n");
	});

	it("accepts VALUES", async () => {
		expect(await run("VALUES (1), (2)")).toBe("column1\n1\n2\n");
	});

	it("accepts EXPLAIN QUERY PLAN", async () => {
		const result = await run("EXPLAIN QUERY PLAN SELECT a FROM scratch");
		expect(result).not.toStartWith("Error");
		expect(lines(result)[0]).toContain("detail");
	});

	it("accepts PRAGMA journal_mode inspection", async () => {
		const result = await run("PRAGMA journal_mode");
		expect(result).not.toStartWith("Error");
		expect(lines(result)[0]).toBe("journal_mode");
	});

	it("accepts PRAGMA user_version inspection", async () => {
		expect(lines(await run("PRAGMA user_version"))[0]).toBe("user_version");
	});

	it.each([
		"INSERT INTO scratch (a) VALUES (99)",
		"INSERT INTO scratch (a) VALUES (99) RETURNING *",
		"WITH c AS (SELECT 1) DELETE FROM scratch",
		"WITH c AS (SELECT 1) DELETE FROM scratch RETURNING *",
		"WITH c AS (SELECT 1) INSERT INTO scratch (a) SELECT 99 FROM c",
		"WITH c AS (SELECT 1) UPDATE scratch SET a = a + 100",
		"UPDATE scratch SET a = 0 RETURNING a",
		"DELETE FROM scratch RETURNING *",
		"CREATE TEMP TABLE tmp_x (a INTEGER)",
		"CREATE TABLE created_x (a INTEGER)",
		"DROP TABLE scratch",
		"ATTACH DATABASE ':memory:' AS aux",
		"BEGIN",
		"PRAGMA user_version = 42",
		"PRAGMA journal_mode = DELETE",
		"PRAGMA locking_mode(EXCLUSIVE)",
		"PRAGMA wal_autocheckpoint(10)",
		"PRAGMA query_only(OFF)",
		"PRAGMA wal_checkpoint",
		"SELECT 1; DELETE FROM scratch",
		"SELECT 1; SELECT 2",
		"SELECT 1;;",
	])("rejects %s and leaves the database unmutated", async (sql) => {
		const db = getDb();
		const before = {
			rows: db.query("SELECT a FROM scratch ORDER BY a").all(),
			userVersion: db.query("PRAGMA user_version").get(),
			journalMode: db.query("PRAGMA journal_mode").get(),
		};

		const result = await run(sql);
		expect(result).toStartWith("Error:");

		expect(db.query("SELECT a FROM scratch ORDER BY a").all()).toEqual(before.rows);
		expect(db.query("PRAGMA user_version").get()).toEqual(before.userVersion);
		expect(db.query("PRAGMA journal_mode").get()).toEqual(before.journalMode);
		expect(
			db.query("SELECT name FROM sqlite_master WHERE name IN ('created_x', 'tmp_x')").all(),
		).toEqual([]);

		// The writable connection is still writable afterward.
		db.exec("INSERT INTO scratch (a) VALUES (500)");
		db.exec("DELETE FROM scratch WHERE a = 500");
	});

	it("reports specific rejection reasons", async () => {
		expect(await run("SELECT 1; SELECT 2")).toBe("Error: multiple SQL statements are not allowed");
		expect(await run("INSERT INTO scratch (a) VALUES (1)")).toBe(
			"Error: only read-only queries and read-only PRAGMAs that return rows are allowed",
		);
		expect(await run("DELETE FROM scratch RETURNING *")).toBe("Error: statement is not read-only");
		expect(await run("PRAGMA user_version = 42")).toBe(
			"Error: PRAGMA assignment (=) is not permitted; read-only form only",
		);
	});
});

describe("query tool R-CS4 secret-read guard", () => {
	let db: Database;
	const run = async (sql: string) => queryTool(db).execute({ sql });
	const META =
		"id, kind, scope_type, scope_id, key_id, generation, updated_by, refresh_owner, expires_at, status, last_refreshed_at, last_error, created_at, modified_at, deleted";

	beforeAll(() => {
		db = new Database(":memory:");
		applySchema(db);
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO credentials (id, kind, scope_type, scope_id, ciphertext, nonce, key_id, generation, updated_by, status, created_at, modified_at, deleted)
			 VALUES ('c1', 'secret', 'custom', 'x', 'CIPHERTEXT', 'NONCE', 'vk_00000000000000000000000000000000', 1, 'site', 'active', ?, ?, 0)`,
			[now, now],
		);
		db.run(
			`INSERT INTO webhooks (id, name, secret, signature_format, task_id, thread_id, created_at, deleted, modified_at)
			 VALUES ('w1', 'gh', 'WEBHOOK-SECRET', 'github', 't', 'th', ?, 0, ?)`,
			[now, now],
		);
	});

	afterAll(() => db.close());

	it.each([
		"SELECT * FROM credentials",
		"SELECT ciphertext FROM credentials",
		"SELECT c.nonce AS n FROM credentials c",
		"SELECT id FROM credentials WHERE ciphertext LIKE 'C%'",
		"SELECT length(ciphertext) FROM credentials",
		"WITH x AS (SELECT * FROM credentials) SELECT * FROM x",
		"SELECT id FROM threads WHERE id IN (SELECT nonce FROM credentials)",
		"SELECT * FROM webhooks",
		"SELECT secret FROM webhooks",
		"SELECT (SELECT w.secret FROM webhooks w LIMIT 1)",
		"SELECT * FROM change_log",
		"SELECT count(*) FROM change_log",
		"SELECT * FROM durable_work",
		"SELECT id FROM durable_work",
		"SELECT * FROM sqlite_dbpage",
		"SELECT * FROM dbstat",
	])("rejects %s with a permission error", async (sql) => {
		const result = (await run(sql)) as string;
		expect(result).toStartWith("Error: permission denied");
		expect(result).not.toContain("CIPHERTEXT");
		expect(result).not.toContain("WEBHOOK-SECRET");
	});

	it("allows explicit non-secret credential metadata columns", async () => {
		const out = lines(await run(`SELECT ${META} FROM credentials`));
		expect(out[0]).toBe(META.split(", ").join("\t"));
		expect(out[1]).toStartWith("c1\tsecret\tcustom\tx\t");
		expect(out.join("\n")).not.toContain("CIPHERTEXT");
	});

	it("allows aggregates and non-secret webhook columns", async () => {
		expect(lines(await run("SELECT count(*) AS n FROM credentials"))).toEqual(["n", "1"]);
		expect(
			lines(
				await run(
					"SELECT id, name, signature_format, description, task_id, thread_id, created_at, deleted, modified_at FROM webhooks",
				),
			)[1],
		).toStartWith("w1\tgh\tgithub");
	});

	it("still allows schema inspection and EXPLAIN of guarded tables", async () => {
		expect(await run("PRAGMA table_info(credentials)")).toContain("ciphertext");
		expect(await run("EXPLAIN SELECT * FROM credentials")).toContain("OpenRead");
		expect(await run("SELECT name FROM sqlite_master WHERE name = 'change_log'")).toContain(
			"change_log",
		);
	});
});

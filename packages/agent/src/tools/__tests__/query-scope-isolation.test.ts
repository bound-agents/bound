/**
 * #843: a scoped caller's expressions are never evaluated on another user's
 * row. Filtering the result is not enough: an expression that runs on a hidden
 * row can put its value in an error message, or raise an error only when a
 * guess is right.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { CONVERSATION_TABLES, openReadOnlySource, runReadOnlyQuery } from "../query-sql.js";

const NOW = "2026-01-01T00:00:00.000Z";
/** A valid JSON path, so only a hidden row can make `json_extract` fail. */
const OWN = "$.own";
const HIDDEN = "HIDDEN-VALUE";

/** One text column per scoped table, and the row that carries `value` in it. */
const FIXTURES: Record<
	string,
	{ column: string; row: (id: string, user: string, value: string) => Record<string, unknown> }
> = {
	threads: {
		column: "title",
		row: (id, user, title) => ({
			id,
			user_id: user,
			interface: "web",
			host_origin: "h",
			title,
			created_at: NOW,
			last_message_at: NOW,
			modified_at: NOW,
		}),
	},
	messages: {
		column: "content",
		row: (id, user, content) => ({
			id,
			thread_id: `threads-${user}`,
			role: "user",
			content,
			created_at: NOW,
			host_origin: "h",
		}),
	},
	turns: {
		column: "context_debug",
		row: (id, user, context_debug) => ({
			id,
			thread_id: `threads-${user}`,
			model_id: "m",
			tokens_in: 1,
			tokens_out: 1,
			created_at: NOW,
			context_debug,
		}),
	},
	tasks: {
		column: "payload",
		row: (id, user, payload) => ({
			id,
			type: "deferred",
			status: "pending",
			trigger_spec: "{}",
			payload,
			created_at: NOW,
			modified_at: NOW,
			owner_user_id: user,
			thread_id: `threads-${user}`,
		}),
	},
	advisories: {
		column: "detail",
		row: (id, user, detail) => ({
			id,
			type: "general",
			status: "proposed",
			title: "t",
			detail,
			proposed_at: NOW,
			modified_at: NOW,
			thread_id: `threads-${user}`,
		}),
	},
	connector_handles: {
		column: "event_args",
		row: (id, user, event_args) => ({
			id,
			server_name: "s",
			event_name: "e",
			event_args,
			delivery_mode: "push",
			task_id: `tasks-${user}`,
			created_at: NOW,
			modified_at: NOW,
		}),
	},
	files: {
		column: "content",
		row: (id, user, content) => ({
			id,
			path: `/home/user/.tool-results/${id}.txt`,
			content,
			size_bytes: 1,
			created_at: NOW,
			modified_at: NOW,
			created_by: user,
		}),
	},
};

/** Query forms; `x` is the caller's expression over column `c` of table `t`. */
const SHAPES: Record<string, (t: string, x: (c: string) => string, c: string) => string> = {
	"multi-index OR": (t, x, c) =>
		`SELECT 1 FROM ${t} WHERE (id > '' AND ${x(c)} IS NULL) OR (id = 'zz' AND ${x(c)} IS NULL)`,
	"multi-index OR by key": (t, x, c) =>
		`SELECT 1 FROM ${t} WHERE (id = '${t}-bob' AND ${x(c)} IS NULL) OR (id = 'zz' AND ${x(c)} IS NULL)`,
	where: (t, x, c) => `SELECT id FROM ${t} WHERE ${x(c)} IS NULL`,
	"primary key lookup": (t, x, c) =>
		`SELECT id FROM ${t} WHERE id = '${t}-bob' AND ${x(c)} IS NULL`,
	"result column": (t, x, c) => `SELECT ${x(c)} FROM ${t} WHERE id > ''`,
	"self join": (t, x, c) =>
		`SELECT a.id FROM ${t} a JOIN ${t} b ON a.id = b.id AND ${x(`b.${c}`)} IS NULL`,
	"left join": (t, x, c) =>
		`SELECT u.id FROM users u LEFT JOIN ${t} a ON a.id = '${t}-' || u.id AND ${x(`a.${c}`)} IS NULL ORDER BY u.id`,
	"cross join": (t, x, c) =>
		`SELECT count(*) FROM users u CROSS JOIN ${t} a WHERE ${x(`a.${c}`)} IS NULL`,
	cte: (t, x, c) => `WITH q AS (SELECT * FROM ${t}) SELECT id FROM q WHERE ${x(c)} IS NULL`,
	"not materialized cte": (t, x, c) =>
		`WITH q AS NOT MATERIALIZED (SELECT * FROM ${t}) SELECT id FROM q WHERE id > '' AND ${x(c)} IS NULL`,
	"recursive cte": (t, x, c) =>
		`WITH RECURSIVE r(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM r WHERE n < 2) SELECT id FROM ${t}, r WHERE ${x(c)} IS NULL`,
	"from subquery": (t, x, c) =>
		`SELECT id FROM (SELECT DISTINCT id, ${c} FROM ${t}) WHERE ${x(c)} IS NULL`,
	"correlated subquery": (t, x, c) =>
		`SELECT (SELECT count(*) FROM ${t} a WHERE a.id = '${t}-' || u.id AND ${x(`a.${c}`)} IS NULL) FROM users u ORDER BY u.id`,
	exists: (t, x, c) =>
		`SELECT id FROM users WHERE EXISTS (SELECT 1 FROM ${t} WHERE ${x(c)} IS NULL) ORDER BY id`,
	aggregate: (t, x, c) => `SELECT count(${x(c)}), max(${x(c)}) FROM ${t}`,
	"aggregate filter": (t, x, c) => `SELECT count(*) FILTER (WHERE ${x(c)} IS NULL) FROM ${t}`,
	"group by having": (t, x, c) =>
		`SELECT count(*) FROM ${t} GROUP BY ${x(c)} HAVING max(${x(c)}) IS NULL`,
	"order by limit": (t, x, c) => `SELECT id FROM ${t} ORDER BY ${x(c)} LIMIT 1`,
	window: (t, x, c) =>
		`SELECT row_number() OVER (PARTITION BY ${x(c)} ORDER BY id) FROM ${t} WHERE ${x(c)} IS NULL`,
	compound: (t, x, c) =>
		`SELECT id FROM (SELECT id, ${c} FROM ${t} UNION ALL SELECT id, ${c} FROM ${t}) WHERE ${x(c)} IS NULL`,
};

/** Every way to spell a call to the table-valued function `name`. */
const callForms = (name: string): string[] => [
	`SELECT * FROM ${name}('SELECT 1')`,
	`SELECT * FROM ${name.toUpperCase()} ('SELECT 1')`,
	`SELECT * FROM "${name}"('SELECT 1')`,
	`SELECT * FROM [${name}]('SELECT 1')`,
	`SELECT * FROM \`${name}\`('SELECT 1')`,
	`SELECT * FROM '${name}'('SELECT 1')`,
	`SELECT * FROM main.${name}('SELECT 1')`,
	`SELECT * FROM "main"."${name}"('SELECT 1')`,
	`SELECT * FROM main./* c */${name}/* c */('SELECT 1') AS x`,
	`WITH q AS (SELECT * FROM ${name}('SELECT 1')) SELECT count(*) FROM q`,
	`SELECT (SELECT count(*) FROM ${name}('SELECT 1')) FROM messages`,
	`SELECT * FROM '${name}' WHERE stmt = 'SELECT 1'`,
	`SELECT count(*) FROM json_each('[1]'), ${name}('SELECT 1')`,
];

/**
 * Whether this SQLite build has the table-valued function `name`, found by
 * compiling a call to it. `bytecode` and `tables_used` need
 * SQLITE_ENABLE_BYTECODE_VTAB, which macOS's SQLite sets and the one Bun
 * bundles on Linux and Windows does not.
 */
function buildHasFunction(name: string): boolean {
	const db = new Database(":memory:");
	try {
		db.prepare(`SELECT * FROM ${name}('SELECT 1')`).finalize();
		return true;
	} catch (error) {
		if (error instanceof Error && error.message === `no such table: ${name}`) return false;
		throw error;
	} finally {
		db.close();
	}
}

/**
 * Make `db` behave like a build without the function `name`: SQLite compiles
 * every mention of it, and every module lookup, under a name no build has.
 */
function withoutFunction(db: Database, name: string): Database {
	const prepare = db.prepare.bind(db);
	const renamed = ((text: string, ...rest: []) =>
		prepare(
			text
				.replace(new RegExp(`\\b${name}\\b`, "gi"), "$&_absent")
				.replace("pragma_module_list WHERE name = ?", "$& || '_absent'"),
			...rest,
		)) as typeof db.prepare;
	db.prepare = renamed;
	db.query = renamed as typeof db.query;
	return db;
}

let dir: string;
let filename: string;
let ro: Database;

function insert(db: Database, table: string, row: Record<string, unknown>): void {
	const columns = Object.keys(row);
	db.run(
		`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		Object.values(row) as string[],
	);
}

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "query-scope-isolation-"));
	filename = join(dir, "scope.db");
	const db = new Database(filename);
	applySchema(db);
	applyMetricsSchema(db);
	for (const user of ["alice", "bob"]) {
		insert(db, "users", { id: user, display_name: user, first_seen_at: NOW, modified_at: NOW });
		for (const [table, { row }] of Object.entries(FIXTURES)) {
			insert(db, table, row(`${table}-${user}`, user, user === "alice" ? OWN : HIDDEN));
		}
	}
	// SQLite reserves the name `sqlite_stat4`, which only a STAT4 build's ANALYZE
	// may create, so write a same-length name and patch it in the file.
	db.run("CREATE TABLE zqlite_stat4 (tbl, idx, neq, nlt, ndlt, sample)");
	db.close();
	const bytes = readFileSync(filename);
	for (let at = bytes.indexOf("zqlite_stat4"); at >= 0; at = bytes.indexOf("zqlite_stat4")) {
		bytes.write("s", at);
	}
	writeFileSync(filename, bytes);
	ro = openReadOnlySource({ kind: "file", filename });
});

afterAll(() => {
	ro.close();
	cleanupTmpDirSync(dir);
});

const alice = (sql: string) => runReadOnlyQuery(ro, sql, { userIds: ["alice"] }).content;

describe("scoped query isolation (#843)", () => {
	it("has a fixture for every scoped table", () => {
		expect(Object.keys(FIXTURES).sort()).toEqual([...CONVERSATION_TABLES].sort());
	});

	for (const [table, { column }] of Object.entries(FIXTURES)) {
		describe(table, () => {
			for (const [name, shape] of Object.entries(SHAPES)) {
				it(`${name}: no hidden value in an error`, () => {
					const leak = alice(shape(table, (c) => `json_extract('{}', ${c})`, column));
					expect(leak).not.toContain(HIDDEN);
					expect(leak).not.toStartWith("Error");
				});

				it(`${name}: no error when a guess is right`, () => {
					const guess = (value: string) =>
						alice(
							shape(
								table,
								(c) => `json_extract('{}', CASE WHEN ${c} = '${value}' THEN 'bad' ELSE '$' END)`,
								column,
							),
							// An unaliased result column is headed by its own expression text.
						).replaceAll(value, "<guess>");
					expect(guess(HIDDEN)).toBe(guess("wrong guess"));
					expect(guess(HIDDEN)).not.toStartWith("Error");
				});

				it(`${name}: reads the source table only by the rowid of an owned row`, () => {
					const program = alice(
						`EXPLAIN ${shape(table, (c) => `json_extract('{}', ${c})`, column)}`,
					)
						.split("\n")
						.slice(1)
						.map((line) => line.split("\t"));
					// addr, opcode, p1, p2, p3: p3 of OpenRead is the database, 0 main and 1 temp.
					const source = new Set(
						program
							.filter(([, op, , , p3]) => op === "OpenRead" && Number(p3) > 1)
							.map((r) => r[2]),
					);
					expect(source.size).toBeGreaterThan(0);
					const cursorOps =
						/^(Rewind|Last|Next|Prev|Seek|NotExists|NotFound|Found|NoConflict|Idx|Deferred|Column|Rowid|OpenRead|Count)/;
					const used = new Set(
						program
							.filter(([, op, p1]) => cursorOps.test(op ?? "") && source.has(p1))
							.map(([, op]) => op),
					);
					for (const op of used)
						expect(["OpenRead", "SeekRowid", "Column"]).toContain(op as string);
				});
			}
		});
	}

	it("returns the caller's own row unchanged, every column included", () => {
		const operator = (sql: string) => runReadOnlyQuery(ro, sql).content;
		for (const table of Object.keys(FIXTURES)) {
			const own = `SELECT * FROM ${table} WHERE id = '${table}-alice'`;
			expect(alice(`SELECT * FROM ${table}`)).toBe(operator(own));
			expect(operator(own)).toContain(OWN);
		}
	});

	it("keeps column affinity, so comparisons match the unscoped ones", () => {
		expect(alice("SELECT id FROM turns WHERE tokens_in = '1'")).toBe("id\nturns-alice\n");
		expect(alice("SELECT typeof(tokens_in) AS t FROM turns")).toBe("t\ninteger\n");
	});

	it("runs on a SQLite build whose planner does not consult row samples", () => {
		// With STAT4, EXPLAIN could reveal how a guess compares with sampled values.
		expect(ro.query("SELECT sqlite_compileoption_used('ENABLE_STAT4') AS used").get()).toEqual({
			used: 0,
		});
	});

	it.each([
		"sqlite_stat4",
		"row_state_hashes",
		"table_bucket_digests",
		"daily_summary",
		"snapshot_applied_rows",
		"row_hash_equivalences",
		"file_arrivals",
		"message_edits",
	])("refuses %s, which is derived from every user's rows", (table) => {
		expect(alice(`SELECT * FROM ${table}`)).toStartWith("Error: permission denied");
		expect(alice(`SELECT count(*) FROM main.${table}`)).toStartWith("Error: permission denied");
		expect(runReadOnlyQuery(ro, `SELECT count(*) AS n FROM ${table}`).content).toStartWith("n\n");
	});

	describe.each(["bytecode", "tables_used"])("%s()", (name) => {
		/** The whole reply is SQLite's error, so it carries no rows. */
		const missing = new RegExp(
			`^Error: Query error: no such table: (main\\.)?${name}(_absent)?$`,
			"i",
		);

		if (buildHasFunction(name)) {
			it.each(callForms(name))("is refused: %s", (sql) => {
				expect(alice(sql)).toStartWith("Error: permission denied");
				expect(runReadOnlyQuery(ro, sql).content).not.toStartWith("Error");
			});
		} else {
			it.each(callForms(name))("does not exist in this SQLite build: %s", (sql) => {
				expect(alice(sql)).toMatch(missing);
				expect(runReadOnlyQuery(ro, sql).content).toMatch(missing);
			});
		}

		describe("on a build without it (simulated)", () => {
			let bare: Database;
			const scoped = (sql: string) => runReadOnlyQuery(bare, sql, { userIds: ["alice"] }).content;
			beforeAll(() => {
				bare = withoutFunction(openReadOnlySource({ kind: "file", filename }), name);
			});
			afterAll(() => bare.close());

			it.each(callForms(name))("returns an error and no rows: %s", (sql) => {
				expect(scoped(sql)).toMatch(missing);
				expect(runReadOnlyQuery(bare, sql).content).toMatch(missing);
			});

			it("leaves ordinary scoped queries working, virtual tables included", () => {
				expect(bare.query("SELECT 1 FROM pragma_module_list WHERE name = ?").get(name)).toBeNull();
				expect(scoped("SELECT id FROM messages")).toBe("id\nmessages-alice\n");
				expect(scoped("SELECT m.id, j.value FROM messages m, json_each('[7]') j")).toBe(
					"id\tvalue\nmessages-alice\t7\n",
				);
			});
		});

		it("stays usable as a search term", () => {
			expect(alice(`SELECT count(*) AS n FROM messages WHERE content LIKE '%${name}%'`)).toBe(
				"n\n0\n",
			);
			expect(
				alice(
					`SELECT count(*) AS n FROM semantic_memory_fts WHERE semantic_memory_fts MATCH '${name}'`,
				),
			).toBe("n\n0\n");
			expect(alice(`SELECT value FROM json_each('["${name}"]')`)).toBe(`value\n${name}\n`);
		});
	});

	it("leaves no transaction, store, or attachment behind, even after an error", () => {
		expect(alice("SELECT json_extract('{}', 'bad') FROM messages")).toStartWith("Error");
		expect(ro.inTransaction).toBe(false);
		expect(ro.query("SELECT count(*) AS n FROM sqlite_temp_master").get()).toEqual({ n: 0 });
		expect(ro.query("SELECT count(*) AS n FROM pragma_database_list WHERE seq > 1").get()).toEqual({
			n: 0,
		});
	});
});

type Seed = Array<[table: string, rows: Array<Record<string, unknown>>]>;

/** Run `body` with a WAL database holding `seed`, a writer, and a read-only handle. */
function withSeeded(seed: Seed, body: (writer: Database, reader: Database) => void): void {
	const seedDir = mkdtempSync(join(tmpdir(), "query-scope-seeded-"));
	const filename = join(seedDir, "scope.db");
	const writer = new Database(filename);
	let reader: Database | undefined;
	try {
		writer.exec("PRAGMA journal_mode = WAL");
		applySchema(writer);
		applyMetricsSchema(writer);
		writer.transaction(() => {
			for (const [table, rows] of seed) for (const row of rows) insert(writer, table, row);
		})();
		reader = openReadOnlySource({ kind: "file", filename });
		body(writer, reader);
	} finally {
		reader?.close();
		writer.close();
		cleanupTmpDirSync(seedDir);
	}
}

describe("scoped query snapshot (#843)", () => {
	it("reads one snapshot when rows change owner between the fill and the read", () => {
		const seed: Seed = ["threads", "messages"].map((table) => [
			table,
			["alice", "bob"].map((user) =>
				(FIXTURES[table] as (typeof FIXTURES)[string]).row(
					`${table}-${user}`,
					user,
					`${user} text`,
				),
			),
		]);
		withSeeded(seed, (writer, reader) => {
			const sql =
				"SELECT t.id, t.user_id, t.title, m.content FROM threads t JOIN messages m ON m.thread_id = t.id";
			const read = () => runReadOnlyQuery(reader, sql, { userIds: ["alice"] }).content;
			const prepare = reader.prepare.bind(reader);
			let swaps = 0;
			// The caller's statement is prepared after the fill, so this commits between the two.
			reader.prepare = ((text: string, ...rest: []) => {
				if (text === sql && swaps++ === 0) {
					writer.transaction(() => {
						writer.run(
							"UPDATE threads SET user_id = CASE user_id WHEN 'alice' THEN 'bob' ELSE 'alice' END, title = 'moved'",
						);
						writer.run("UPDATE messages SET content = 'moved'");
					})();
				}
				return prepare(text, ...rest);
			}) as typeof reader.prepare;

			const header = "id\tuser_id\ttitle\tcontent\n";
			expect(read()).toBe(`${header}threads-alice\talice\talice text\talice text\n`);
			expect(swaps).toBe(1);
			expect(read()).toBe(`${header}threads-bob\talice\tmoved\tmoved\n`);
		});
	});
});

describe("scoped query parity (#843)", () => {
	/** The rows a caller owns, written out by hand; `u` is the caller's SQL user list. */
	const owned = (u: string) => `SELECT id FROM threads WHERE user_id IN (${u})`;
	const HAND_FILTERS: Record<string, (u: string) => string> = {
		threads: (u) => `user_id IN (${u})`,
		messages: (u) => `thread_id IN (${owned(u)})`,
		turns: (u) => `thread_id IN (${owned(u)})`,
		tasks: (u) => `owner_user_id IN (${u}) OR thread_id IN (${owned(u)})`,
		advisories: (u) => `thread_id IN (${owned(u)})`,
		connector_handles: (u) =>
			`task_id IN (SELECT id FROM tasks WHERE owner_user_id IS NOT NULL AND (owner_user_id IN (${u}) OR thread_id IN (${owned(u)})))`,
		files: (u) => `created_by IN (${u}) OR path LIKE '/home/user/shared/%'`,
	};

	// `{table}` is the scoped name for the caller and a hand-filtered subquery for the operator.
	const perTable = (t: string, c: string): string[] => [
		`SELECT * FROM {${t}} ORDER BY id`,
		`SELECT x.id, x.${c} FROM {${t}} x ORDER BY x.id DESC LIMIT 7 OFFSET 2`,
		`SELECT count(*) AS n, count(DISTINCT ${c}) AS d, min(${c}) AS lo, max(${c}) AS hi FROM {${t}}`,
		`SELECT ${c}, count(*) AS n FROM {${t}} GROUP BY ${c} HAVING count(*) > 1 ORDER BY ${c}`,
		`SELECT id FROM {${t}} WHERE ${c} LIKE '%v1%' OR ${c} IS NULL OR id = '${t}-3' ORDER BY id`,
		`SELECT id FROM {${t}} WHERE id IN ('${t}-1', '${t}-2', '${t}-5', 'none') ORDER BY id`,
		`SELECT id FROM {${t}} WHERE id BETWEEN '${t}-1' AND '${t}-3' ORDER BY id`,
		`SELECT id, row_number() OVER (PARTITION BY ${c} ORDER BY id) AS n FROM {${t}} ORDER BY id`,
		`WITH q AS (SELECT id, ${c} AS v FROM {${t}}) SELECT a.id, b.id AS other FROM q a JOIN q b ON a.v = b.v AND a.id < b.id ORDER BY 1, 2`,
		`SELECT id FROM {${t}} EXCEPT SELECT id FROM {${t}} WHERE ${c} = 'v1' ORDER BY id`,
		`SELECT u.id, (SELECT count(*) FROM {${t}} x WHERE x.${c} > u.id) AS n FROM users u ORDER BY u.id`,
	];
	const ACROSS = [
		"SELECT t.id, m.id AS m FROM {threads} t LEFT JOIN {messages} m ON m.thread_id = t.id ORDER BY 1, 2",
		"SELECT t.id, count(m.id) AS n FROM {threads} t LEFT JOIN {messages} m ON m.thread_id = t.id GROUP BY t.id ORDER BY t.id",
		"SELECT id FROM {messages} WHERE thread_id = 'threads-0' AND deleted = 0 ORDER BY created_at, id",
		"SELECT id FROM {messages} m WHERE NOT EXISTS (SELECT 1 FROM {turns} r WHERE r.thread_id = m.thread_id) ORDER BY id",
		"SELECT k.id, h.id AS h FROM {tasks} k LEFT JOIN {connector_handles} h ON h.task_id = k.id ORDER BY 1, 2",
		"SELECT id, 'm' AS kind FROM {messages} UNION ALL SELECT id, 'a' FROM {advisories} ORDER BY 1, 2",
		"SELECT thread_id, sum(tokens_in) AS n FROM {turns} GROUP BY thread_id ORDER BY thread_id",
	];

	/** Twelve threads across two users, and rows whose links are shared, dangling, or absent. */
	const seed: Seed = Object.entries(FIXTURES).map(([table, { column, row }]) => [
		table,
		Array.from({ length: table === "threads" ? 12 : 60 }, (_, i) => {
			const user = i % 3 === 0 ? "alice" : "bob";
			const made = row(`${table}-${i}`, user, `v${i % 7}`);
			if ("thread_id" in made) made.thread_id = i % 11 === 10 ? "gone" : `threads-${(i * 5) % 12}`;
			if (table === "tasks") {
				if (i % 4 === 0) made.owner_user_id = null;
				if (i % 5 === 0) made.thread_id = null;
			}
			if (table === "connector_handles") made.task_id = i % 13 === 12 ? null : `tasks-${i}`;
			if (table === "files") {
				if (i % 4 === 0) made.created_by = null;
				if (i % 5 === 0) made.path = `/home/user/shared/${i}.txt`;
			}
			if (table === "threads" || table === "advisories") {
				if (i % 6 === 5) made[column] = table === "threads" ? null : "";
			}
			made.deleted = i % 8 === 7 ? 1 : 0;
			return made;
		}),
	]);
	seed.unshift([
		"users",
		["alice", "bob", "carol"].map((id) => ({
			id,
			display_name: id,
			first_seen_at: NOW,
			modified_at: NOW,
		})),
	]);

	it("returns what the operator gets from hand-filtered tables", () => {
		const queries = [
			...Object.entries(FIXTURES).flatMap(([table, { column }]) => perTable(table, column)),
			...ACROSS,
		];
		withSeeded(seed, (_writer, reader) => {
			for (const userIds of [["alice"], ["bob"], ["carol"], ["alice", "bob"]]) {
				const list = userIds.map((id) => `'${id}'`).join(", ");
				for (const query of queries) {
					const scopedSql = query.replace(/\{(\w+)\}/g, "$1");
					const filteredSql = query.replace(
						/\{(\w+)\}/g,
						(_, table: string) =>
							`(SELECT * FROM ${table} WHERE ${HAND_FILTERS[table]?.(list) as string})`,
					);
					const expected = runReadOnlyQuery(reader, filteredSql).content;
					expect(expected).not.toStartWith("Error");
					expect({
						userIds,
						query,
						out: runReadOnlyQuery(reader, scopedSql, { userIds }).content,
					}).toEqual({
						userIds,
						query,
						out: expected,
					});
				}
			}
			for (const table of Object.keys(FIXTURES)) {
				const count = (userIds?: string[]) =>
					Number(
						runReadOnlyQuery(
							reader,
							`SELECT count(*) AS n FROM ${table}`,
							userIds && { userIds },
						).content.split("\n")[1],
					);
				// The comparison above means something only if each caller sees a proper part.
				expect(count(["alice"])).toBeGreaterThan(0);
				expect(count(["alice"])).toBeLessThan(count());
			}
		});
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	DEFERRED_INDEXES,
	listMissingDeferredIndexes,
} from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { main } from "../../boundctl-main";

const NAMES = DEFERRED_INDEXES.map((index) => index.name);

let dir: string;
let dbPath: string;
let out: string[];
let err: string[];

const run = (...args: string[]) =>
	main(["db", "build-indexes", "--data-dir", dir, ...args], {
		log: (line) => out.push(line),
		error: (line) => err.push(line),
	});

/** Change the closed database, then close it again. */
function edit(body: (db: Database) => void): void {
	const db = createDatabase(dbPath);
	try {
		body(db);
	} finally {
		db.close(true);
	}
}

function inspect<T>(body: (db: Database) => T): T {
	const db = new Database(dbPath, { readwrite: true, create: false });
	try {
		return body(db);
	} finally {
		db.close(true);
	}
}

const missing = () => inspect(listMissingDeferredIndexes);
const quickCheck = () =>
	inspect((db) => db.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check);
const schemaDump = () =>
	inspect((db) => db.query("SELECT type, name, sql FROM sqlite_master ORDER BY name").all());

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "boundctl-build-indexes-"));
	dbPath = join(dir, "bound.db");
	out = [];
	err = [];
	edit((db) => {
		applySchema(db);
		applyMetricsSchema(db);
		for (const name of NAMES) db.run(`DROP INDEX ${name}`);
	});
});

afterEach(() => cleanupTmpDirSync(dir));

describe("boundctl db build-indexes (#991)", () => {
	it("builds every missing index, reports each with its time, and can be repeated", async () => {
		expect(await run()).toBe(0);
		expect(err).toEqual([]);
		for (const name of NAMES) {
			expect(out.some((line) => new RegExp(`^Built ${name} in [\\d.]+ s$`).test(line))).toBe(true);
		}
		expect(missing()).toEqual([]);
		expect(quickCheck()).toBe("ok");

		out = [];
		expect(await run()).toBe(0);
		expect(out).toEqual(["No deferred index is missing."]);
	});

	it("lists what is missing without building, even beside a running daemon", async () => {
		const daemon = createDatabase(dbPath);
		writeFileSync(join(dir, "bound.pid"), String(process.pid));
		try {
			expect(await run("--list")).toBe(1);
		} finally {
			daemon.close(true);
		}
		expect(out.filter((line) => line.startsWith("Missing: "))).toEqual(
			NAMES.map((name) => `Missing: ${name}`),
		);
		expect(missing()).toEqual(NAMES);
	});

	it("lists nothing and exits 0 when every index is present", async () => {
		edit((db) => applySchema(db));
		expect(await run("--list")).toBe(0);
		expect(out).toEqual(["No deferred index is missing."]);
	});

	it.each([
		["with", true],
		["without", false],
	])(
		"lists from the WAL a crash left, %s its -shm file, and changes nothing",
		async (_label, keepShm) => {
			const child = Bun.spawn(
				[
					process.execPath,
					"-e",
					`import { Database } from "bun:sqlite";
				import { DEFERRED_INDEXES } from ${JSON.stringify(join(import.meta.dir, "../../../../core/src/schema.ts"))};
				const db = new Database(process.argv.at(-1));
				db.run(DEFERRED_INDEXES[0].sql);
				process.kill(process.pid, "SIGKILL");`,
					dbPath,
				],
				{ stdout: "ignore", stderr: "inherit" },
			);
			expect(await child.exited).not.toBe(0);
			if (!keepShm) rmSync(`${dbPath}-shm`);
			const before = [readFileSync(dbPath), readFileSync(`${dbPath}-wal`)];
			expect(before[1]?.length).toBeGreaterThan(0);

			expect(await run("--list")).toBe(1);
			expect(err).toEqual([]);
			// The first index exists only in the WAL.
			expect(out).toEqual(NAMES.slice(1).map((name) => `Missing: ${name}`));
			expect(readFileSync(dbPath).equals(before[0] as Buffer)).toBe(true);
			expect(readFileSync(`${dbPath}-wal`).equals(before[1] as Buffer)).toBe(true);
		},
	);

	// Windows ignores the mode, and root may write anywhere.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"explains why it cannot list from a read-only directory",
		async () => {
			rmSync(`${dbPath}-wal`, { force: true });
			rmSync(`${dbPath}-shm`, { force: true });
			chmodSync(dir, 0o555);
			try {
				expect(await run("--list")).toBe(1);
				expect(readdirSync(dir)).toEqual(["bound.db"]);
			} finally {
				chmodSync(dir, 0o755);
			}
			expect(out).toEqual([]);
			expect(err.join("\n")).toContain(`cannot read ${dbPath}`);
			expect(err.join("\n")).toContain("write access to its directory");
		},
	);

	it("explains why it cannot list during a build", async () => {
		const builder = new Database(dbPath, { readwrite: true, create: false });
		try {
			builder.run("PRAGMA locking_mode = EXCLUSIVE");
			builder.run("BEGIN EXCLUSIVE");
			expect(await run("--list")).toBe(1);
			builder.run("ROLLBACK");
		} finally {
			builder.close();
		}
		expect(out).toEqual([]);
		expect(err.join("\n")).toContain("an index build may be running");
	}, 20_000);

	it("refuses while another connection is open, even an idle one with no pid file", async () => {
		const daemon = createDatabase(dbPath);
		try {
			expect(await run()).toBe(1);
			expect(listMissingDeferredIndexes(daemon)).toEqual(NAMES);
		} finally {
			daemon.close(true);
		}
		expect(err.join("\n")).toContain("another process has the database open");
	});

	it("refuses while another connection holds the write lock, and works once it is gone", async () => {
		const writer = createDatabase(dbPath);
		writer.run("BEGIN IMMEDIATE");
		try {
			// The flag skips only the pid file check, never the lock.
			expect(await run("--ignore-pid-file")).toBe(1);
			writer.run("ROLLBACK");
		} finally {
			writer.close(true);
		}
		expect(err.join("\n")).toContain("another process has the database open");
		expect(missing()).toEqual(NAMES);
		expect(await run()).toBe(0);
	});

	it("sees a connection held by another process", async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { Database } from "bun:sqlite";
				const db = new Database(process.argv.at(-1));
				db.query("SELECT COUNT(*) FROM messages").get();
				console.log("open");
				await Bun.stdin.text();
				db.close();`,
				dbPath,
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
		);
		const reader = child.stdout.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toContain("open");
		try {
			expect(await run()).toBe(1);
		} finally {
			child.stdin.end();
			await child.exited;
		}
		expect(err.join("\n")).toContain("another process has the database open");
		expect(missing()).toEqual(NAMES);
	});

	it.each([
		["a live or recycled pid", String(process.pid)],
		["a container's pid 1", "1"],
		["a dead pid", "2147483646"],
		["an unreadable pid", "not a pid"],
	])("refuses on a pid file with %s until told to ignore it", async (_label, pid) => {
		writeFileSync(join(dir, "bound.pid"), pid);
		expect(await run()).toBe(1);
		expect(err.join("\n")).toContain("bound.pid");
		expect(err.join("\n")).toContain("--ignore-pid-file");
		expect(missing()).toEqual(NAMES);

		expect(await run("--ignore-pid-file")).toBe(0);
		expect(missing()).toEqual([]);
		expect(existsSync(join(dir, "bound.pid"))).toBe(true);
	});

	it("keeps a daemon from opening the database during the build", async () => {
		const attempts: string[] = [];
		const code = await main(["db", "build-indexes", "--data-dir", dir], {
			log: (line) => {
				if (!line.startsWith("Building ")) return;
				const late = new Database(dbPath, { readwrite: true, create: false });
				try {
					late.query("SELECT COUNT(*) FROM messages").get();
					attempts.push("opened");
				} catch (error) {
					attempts.push(String(error));
				} finally {
					late.close();
				}
			},
			error: (line) => err.push(line),
		});
		expect(code).toBe(0);
		expect(attempts).toHaveLength(NAMES.length);
		for (const attempt of attempts) expect(attempt).toContain("locked");
	});

	it("refuses an older schema and changes nothing", async () => {
		edit((db) => {
			db.run("ALTER TABLE hosts DROP COLUMN supervisor");
			db.run("DROP TABLE api_usage");
		});
		const before = schemaDump();
		expect(await run()).toBe(1);
		expect(err.join("\n")).toContain("missing table api_usage");
		expect(err.join("\n")).toContain("missing column hosts.supervisor");
		expect(schemaDump()).toEqual(before);
	});

	it("refuses a newer schema and changes nothing", async () => {
		edit((db) => {
			db.run("ALTER TABLE messages ADD COLUMN from_the_future TEXT");
			db.run("CREATE TABLE future_table (id TEXT PRIMARY KEY) STRICT");
		});
		const before = schemaDump();
		expect(await run()).toBe(1);
		expect(err.join("\n")).toContain("unknown column messages.from_the_future");
		expect(err.join("\n")).toContain("unknown table future_table");
		expect(schemaDump()).toEqual(before);
	});

	it("accepts what an upgraded database keeps from retired features", async () => {
		edit((db) => {
			db.run("ALTER TABLE hosts ADD COLUMN overlay_root TEXT");
			db.run("CREATE TABLE overlay_index (id TEXT PRIMARY KEY) STRICT");
		});
		expect(await run()).toBe(0);
		expect(missing()).toEqual([]);
	});

	it("refuses outside WAL mode, where an idle daemon would hold no lock", async () => {
		edit((db) => db.run("PRAGMA journal_mode = DELETE"));
		const idle = new Database(dbPath, { readwrite: true, create: false });
		try {
			idle.query("SELECT COUNT(*) FROM messages").get();
			expect(await run()).toBe(1);
		} finally {
			idle.close();
		}
		expect(err.join("\n")).toContain("not WAL");
		expect(missing()).toEqual(NAMES);
	});

	it("does not create a database or its tables", async () => {
		const empty = mkdtempSync(join(tmpdir(), "boundctl-build-indexes-empty-"));
		try {
			const io = { log: () => {}, error: (line: string) => err.push(line) };
			expect(await main(["db", "build-indexes", "--data-dir", empty], io)).toBe(1);
			expect(existsSync(join(empty, "bound.db"))).toBe(false);
			expect(err.join("\n")).toContain("no database at");
		} finally {
			cleanupTmpDirSync(empty);
		}
	});

	it("reports a failed index, still builds the others, and exits 1", async () => {
		// SQLite refuses an index whose name a table already uses.
		edit((db) => db.run(`CREATE VIEW ${NAMES[1]} AS SELECT 1`));
		expect(await run()).toBe(1);
		expect(err.some((line) => line.startsWith(`Failed ${NAMES[1]} after `))).toBe(true);
		expect(err.at(-1)).toContain(`Still missing: ${NAMES[1]}`);
		expect(missing()).toEqual([NAMES[1] as string]);
	});

	it("keeps finished indexes when killed between builds, and finishes on the next run", async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { main } from ${JSON.stringify(join(import.meta.dir, "../../boundctl-main.ts"))};
				await main(["db", "build-indexes", "--data-dir", process.argv.at(-1)], {
					log: (line) => {
						if (line.startsWith("Building ${NAMES[2]}")) process.kill(process.pid, "SIGKILL");
					},
					error: console.error,
				});`,
				dir,
			],
			{ stdout: "ignore", stderr: "inherit" },
		);
		expect(await child.exited).not.toBe(0);
		expect(missing()).toEqual(NAMES.slice(2));
		expect(quickCheck()).toBe("ok");
		expect(await run()).toBe(0);
		expect(missing()).toEqual([]);
	});

	it("recovers from a kill in the middle of one build and keeps every row", async () => {
		edit((db) => {
			const insert = db.prepare(
				"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted) VALUES (?, 't', 'user', 'hi', ?, 'h', 0)",
			);
			db.transaction(() => {
				for (let i = 0; i < 5_000; i++) insert.run(`m${i}`, `2026-01-01T00:00:00.${i}Z`);
			})();
			insert.finalize();
		});
		// Same file state as a kill inside CREATE INDEX: its pages are partly in
		// the WAL and no commit record follows them.
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { Database } from "bun:sqlite";
				import { DEFERRED_INDEXES } from ${JSON.stringify(join(import.meta.dir, "../../../../core/src/schema.ts"))};
				const db = new Database(process.argv.at(-1));
				db.run("PRAGMA locking_mode = EXCLUSIVE");
				db.run("PRAGMA cache_size = 5");
				db.run("PRAGMA cache_spill = 5");
				db.run("BEGIN IMMEDIATE");
				db.run(DEFERRED_INDEXES[0].sql);
				process.kill(process.pid, "SIGKILL");`,
				dbPath,
			],
			{ stdout: "ignore", stderr: "inherit" },
		);
		expect(await child.exited).not.toBe(0);
		expect(Bun.file(`${dbPath}-wal`).size).toBeGreaterThan(0);
		expect(await run()).toBe(0);
		expect(missing()).toEqual([]);
		expect(quickCheck()).toBe("ok");
		const rows = inspect((db) =>
			db
				.query<{ id: string }, []>("SELECT id FROM messages NOT INDEXED ORDER BY rowid")
				.all()
				.map((row) => row.id),
		);
		expect(rows).toEqual(Array.from({ length: 5_000 }, (_, i) => `m${i}`));
	});
});

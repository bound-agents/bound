/**
 * Round-2 coverage for `initBootstrap`'s branches the round-1 real-boot tests
 * never drove. Exercised by calling `initBootstrap` directly against a real
 * `runInit`-created config dir (fast — no servers, no scheduler, no MCP), then
 * asserting observable side-effects on the returned AppContext's own DB:
 *
 *   - `--reseed`: backs up committed WAL data, preserves earlier backups and
 *     host keys, and refuses startup after an interrupted wipe;
 *   - PID lockfile: a live foreign PID throws (installSignalHandlers: false
 *     path), a stale PID is cleaned up and boot proceeds;
 *   - crash recovery: stale own-claimed running task → pending, processing
 *     dispatch rows → pending, orphaned client_tool_call rows → pending,
 *     pending client_tool_call logging, interruption-notice insertion failure
 *     is caught and the boot still completes.
 *
 * No global mutation, no `process.exit`: `installSignalHandlers` defaults to
 * false, so a conflicting live PID throws a catchable error instead of killing
 * the test process. Each case uses its own os.tmpdir() config dir and closes
 * its DB; the PID lockfile is removed via the returned `removePidFile`.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as agent from "@bound/agent";
import type { AppContext } from "@bound/core";
import * as core from "@bound/core";
import { insertRow } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { runInit } from "../commands/init.js";
import { initBootstrap } from "../commands/start/bootstrap.js";
import { StepTimer } from "./step-timer";

const cleanups: Array<() => void> = [];
let timer: StepTimer | undefined;

afterEach(() => {
	// Before the cleanups, which may be slow too.
	timer?.report();
	timer = undefined;
	for (const fn of cleanups.splice(0).reverse()) {
		try {
			fn();
		} catch {
			// best-effort teardown
		}
	}
});

/** A throwaway config dir with a single valid openai-compatible backend. */
async function makeConfigDir(prefix: string): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-${randomBytes(4).toString("hex")}-`));
	const configDir = join(dir, "config");
	await runInit({ ollama: true, name: `${prefix}-op`, configDir });
	cleanups.push(() => cleanupTmpDirSync(dir));
	return configDir;
}

/** The data dir `initBootstrap` derives from a config dir (sibling `data/`). */
function dataDirFor(configDir: string): string {
	return join(dirname(resolve(configDir)), "data");
}

type BootResult = Awaited<ReturnType<typeof initBootstrap>>;

function closeBoot(result: BootResult): void {
	// Match NodeHandle.stop(): cached Bun statements can retain the underlying
	// SQLite handle and its WAL/SHM mappings even after Database.close().
	result.appContext.db.close(false);
	Bun.gc(true);
	result.removePidFile();
}

/** Boot once, register cleanup of the DB + PID file, return the result. */
async function boot(
	configDir: string,
	args: { reseed?: boolean; reseedWithoutBackup?: boolean } = {},
) {
	const result = await initBootstrap({ configDir, ...args }, {});
	cleanups.push(() => closeBoot(result));
	return result;
}

function seedRunningTask(ctx: AppContext, claimedBy: string): string {
	const taskId = randomUUID();
	const now = new Date().toISOString();
	insertRow(
		ctx.db,
		"tasks",
		{
			id: taskId,
			type: "cron",
			status: "running",
			trigger_spec: "0 * * * *",
			payload: null,
			created_at: now,
			created_by: ctx.siteId,
			thread_id: null,
			origin_thread_id: null,
			claimed_by: claimedBy,
			claimed_at: now,
			lease_id: randomUUID(),
			next_run_at: now,
			last_run_at: now,
			run_count: 0,
			max_runs: null,
			requires: null,
			model_hint: null,
			no_history: 0,
			inject_mode: "results",
			depends_on: null,
			require_success: 0,
			alert_threshold: 3,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			heartbeat_at: now,
			result: null,
			error: null,
			system_prompt_addition: null,
			modified_at: now,
			deleted: 0,
		},
		ctx.siteId,
	);
	return taskId;
}

/** Copy a quiescent writer's main file and WAL before closing it, as after a crash. */
function writeWalFixture(dbPath: string): void {
	const writerPath = `${dbPath}.writer`;
	using writer = new Database(writerPath);
	writer.run("PRAGMA journal_mode = WAL");
	writer.run("PRAGMA wal_autocheckpoint = 0");
	writer.run("CREATE TABLE reseed_probe (value TEXT NOT NULL)");
	writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
	writer.run("INSERT INTO reseed_probe VALUES ('committed in WAL')");
	copyFileSync(writerPath, dbPath);
	copyFileSync(`${writerPath}-wal`, `${dbPath}-wal`);
	// Reading a separate copy without its WAL proves the fixture needs the WAL.
	copyFileSync(dbPath, `${dbPath}.main-only`);
	using checkpoint = new Database(`${dbPath}.main-only`, { create: false });
	expect(checkpoint.query("SELECT value FROM reseed_probe").all()).toEqual([]);
}

describe("initBootstrap — --reseed database backup and wipe", () => {
	it("backs up a committed WAL row and wipes db/wal/shm before reboot", async () => {
		const steps = new StepTimer("reseed backup test", 10_000);
		timer = steps;
		steps.step("config setup");
		const configDir = await makeConfigDir("reseed");
		steps.step("first boot");
		const first = await boot(configDir);
		const dataDir = dataDirFor(configDir);
		const dbPath = join(dataDir, "bound.db");
		steps.step("close");
		closeBoot(first);
		steps.step("WAL fixture");
		writeWalFixture(dbPath);
		expect(existsSync(`${dbPath}-wal`)).toBe(true);

		// Inspect the files before SQLite can create replacement sidecars.
		const realCreateAppContext = core.createAppContext;
		const createAppContext = spyOn(core, "createAppContext").mockImplementation((...args) => {
			steps.step("second boot: open the new database and start");
			for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
				expect(existsSync(path)).toBe(false);
			}
			return realCreateAppContext(...args);
		});
		try {
			steps.step("second boot: PID claim, backup and wipe");
			const second = await boot(configDir, { reseed: true });
			steps.step("checks");
			expect(createAppContext).toHaveBeenCalledTimes(1);
			const backups = await Array.fromAsync(
				new Bun.Glob("bound.db.backup.*").scan({ cwd: dataDir }),
			);
			expect(backups).toHaveLength(1);
			using backup = new Database(join(dataDir, backups[0]!), { readonly: true });
			expect(backup.query("SELECT value FROM reseed_probe").all()).toEqual([
				{ value: "committed in WAL" },
			]);
			expect(second.appContext.db.query("SELECT 1 as one").get()).toEqual({ one: 1 });
			expect(
				second.appContext.db
					.query("SELECT name FROM sqlite_schema WHERE name = 'reseed_probe'")
					.get(),
			).toBeNull();
			const keyFile = "host.ml-dsa-87.pub";
			expect(second.keypair.siteId).toBe(first.keypair.siteId);
			expect(existsSync(join(dataDir, keyFile))).toBe(true);
			steps.finish();
		} finally {
			createAppContext.mockRestore();
		}
	});

	it("preserves both legacy and timestamped backups", async () => {
		const configDir = await makeConfigDir("reseed-flat");
		const first = await boot(configDir);
		const dbPath = join(dataDirFor(configDir), "bound.db");
		closeBoot(first);
		writeFileSync(`${dbPath}.backup`, "legacy backup");
		writeFileSync(`${dbPath}.backup.previous`, "previous backup");

		await boot(configDir, { reseed: true });
		expect(readFileSync(`${dbPath}.backup`, "utf8")).toBe("legacy backup");
		expect(readFileSync(`${dbPath}.backup.previous`, "utf8")).toBe("previous backup");
	});

	it("reseed with no pre-existing DB skips the backup and still boots", async () => {
		const configDir = await makeConfigDir("reseed-fresh");
		const result = await boot(configDir, { reseed: true });
		expect(result.appContext.db.query("SELECT 1 as one").get()).toEqual({ one: 1 });
		const dataDir = dataDirFor(configDir);
		const backups = (await Array.fromAsync(
			new Bun.Glob("bound.db.backup.*").scan({ cwd: dataDir }),
		)) as string[];
		expect(backups.length).toBe(0);
	});

	for (const [code, attempts] of [
		["EBUSY", 4],
		["EPERM", 4],
		["EACCES", 4],
		["EISDIR", 1],
	] as const) {
		it(`stops startup when unlinking the WAL fails with ${code}`, async () => {
			const configDir = await makeConfigDir("reseed-unlinkfail");
			const first = await boot(configDir);
			closeBoot(first);
			const dataDir = dataDirFor(configDir);
			const dbPath = join(dataDir, "bound.db");
			writeWalFixture(dbPath);
			const realUnlink = fs.unlinkSync;
			const unlink = spyOn(fs, "unlinkSync").mockImplementation((path) => {
				if (path === `${dbPath}-wal`) {
					throw Object.assign(new Error("simulated unlink failure"), { code });
				}
				realUnlink(path);
			});
			try {
				await expect(boot(configDir, { reseed: true })).rejects.toThrow(
					new RegExp(`--reseed:.*bound\\.db-wal.*${code}`),
				);
				expect(unlink.mock.calls.filter(([path]) => path === `${dbPath}-wal`)).toHaveLength(
					attempts,
				);
			} finally {
				unlink.mockRestore();
			}
			// SQLite folds the WAL into the main file before the wipe, so only the
			// main file has to survive a failed removal.
			expect(existsSync(dbPath)).toBe(true); // Never remove the main file first.
			expect(existsSync(join(dataDir, "bound.pid"))).toBe(false);
			await expect(boot(configDir)).rejects.toThrow(/interrupted reseed/i);
			expect(existsSync(join(dataDir, "bound.pid"))).toBe(false);
			const backups = await Array.fromAsync(
				new Bun.Glob("bound.db.backup.*").scan({ cwd: dataDir }),
			);
			expect(backups).toHaveLength(1);
			{
				using backup = new Database(join(dataDir, backups[0]!), { readonly: true });
				const probe = backup.prepare("SELECT value FROM reseed_probe");
				try {
					expect(probe.get()).toEqual({ value: "committed in WAL" });
				} finally {
					probe.finalize();
				}
			}
			const second = await boot(configDir, { reseed: true });
			expect(
				second.appContext.db
					.query("SELECT name FROM sqlite_schema WHERE name = 'reseed_probe'")
					.get(),
			).toBeNull();
			closeBoot(second);
			await boot(configDir);
		});
	}

	it("blocks ordinary startup after sidecars were removed but unlinking the main database failed", async () => {
		const configDir = await makeConfigDir("reseed-main-unlinkfail");
		const dataDir = dataDirFor(configDir);
		const dbPath = join(dataDir, "bound.db");
		fs.mkdirSync(dataDir, { recursive: true });
		writeWalFixture(dbPath);
		const realUnlink = fs.unlinkSync;
		const unlink = spyOn(fs, "unlinkSync").mockImplementation((path) => {
			if (path === dbPath)
				throw Object.assign(new Error("simulated main unlink failure"), { code: "EBUSY" });
			realUnlink(path);
		});
		try {
			await expect(boot(configDir, { reseed: true })).rejects.toThrow(
				/simulated main unlink failure/,
			);
		} finally {
			unlink.mockRestore();
		}
		expect(existsSync(dbPath)).toBe(true);
		expect(existsSync(`${dbPath}-wal`)).toBe(false);
		await expect(boot(configDir)).rejects.toThrow(/interrupted reseed/i);
		await boot(configDir, { reseed: true });
	});

	it("retries a temporarily locked sidecar before opening the replacement DB", async () => {
		const configDir = await makeConfigDir("reseed-unlinkretry");
		const dataDir = dataDirFor(configDir);
		const walPath = join(dataDir, "bound.db-wal");
		fs.mkdirSync(dataDir, { recursive: true });
		writeFileSync(walPath, "stale wal");
		const realUnlink = fs.unlinkSync;
		let attempts = 0;
		const unlink = spyOn(fs, "unlinkSync").mockImplementation((path) => {
			if (path === walPath && ++attempts === 1) {
				throw Object.assign(new Error("simulated sharing violation"), { code: "EBUSY" });
			}
			realUnlink(path);
		});
		// Verify the retry actually removed the file before SQLite opens the DB.
		const realCreateAppContext = core.createAppContext;
		const createAppContext = spyOn(core, "createAppContext").mockImplementation((...args) => {
			expect(existsSync(walPath)).toBe(false);
			return realCreateAppContext(...args);
		});
		try {
			const result = await boot(configDir, { reseed: true, reseedWithoutBackup: true });
			expect(attempts).toBe(2);
			expect(createAppContext).toHaveBeenCalledTimes(1);
			expect(result.appContext.db.query("SELECT 1 as one").get()).toEqual({ one: 1 });
		} finally {
			createAppContext.mockRestore();
			unlink.mockRestore();
		}
	});

	it("refuses an ordinary start with a WAL but no main DB, even after an older interrupted wipe", async () => {
		const configDir = await makeConfigDir("reseed-orphan");
		const dbPath = join(dataDirFor(configDir), "bound.db");
		fs.mkdirSync(dataDirFor(configDir), { recursive: true });
		writeWalFixture(dbPath);
		fs.unlinkSync(dbPath);
		await expect(boot(configDir)).rejects.toThrow(/without.*bound\.db/i);
		await expect(boot(configDir, { reseed: true })).rejects.toThrow(/--reseed-without-backup/);
		expect(existsSync(dbPath)).toBe(false);
		expect(existsSync(`${dbPath}-wal`)).toBe(true);
		const second = await boot(configDir, { reseed: true, reseedWithoutBackup: true });
		expect(
			second.appContext.db
				.query("SELECT name FROM sqlite_schema WHERE name = 'reseed_probe'")
				.get(),
		).toBeNull();
	});

	for (const failure of ["disk full", "unreadable output"] as const) {
		it(`leaves the source and no published backup after ${failure}`, async () => {
			const configDir = await makeConfigDir("reseed-backupfail");
			const dataDir = dataDirFor(configDir);
			const dbPath = join(dataDir, "bound.db");
			fs.mkdirSync(dataDir, { recursive: true });
			writeWalFixture(dbPath);
			const original = readFileSync(dbPath);
			const wal = readFileSync(`${dbPath}-wal`);
			const prepare = Database.prototype.prepare;
			const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
				this: Database,
				sql,
				...params
			) {
				const statement = prepare.call(this, sql, ...params);
				if (sql === "VACUUM INTO ?") {
					spyOn(statement, "run").mockImplementation((output) => {
						writeFileSync(String(output), "incomplete backup");
						if (failure === "disk full") {
							throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
						}
						return { changes: 0, lastInsertRowid: 0 };
					});
				}
				return statement;
			});
			try {
				const error = failure === "disk full" ? /simulated disk full/ : /not a database/;
				await expect(boot(configDir, { reseed: true })).rejects.toThrow(error);
			} finally {
				spy.mockRestore();
			}
			expect(readFileSync(dbPath)).toEqual(original);
			expect(readFileSync(`${dbPath}-wal`)).toEqual(wal);
			expect(
				fs.readdirSync(dataDir).filter((name) => /^bound\.db\.(backup|reseed)/.test(name)),
			).toEqual([]);
			expect(existsSync(join(dataDir, "bound.pid"))).toBe(false);
		});
	}

	it("requires explicit consent to discard a corrupt database", async () => {
		const configDir = await makeConfigDir("reseed-corrupt");
		const dataDir = dataDirFor(configDir);
		const dbPath = join(dataDir, "bound.db");
		fs.mkdirSync(dataDir, { recursive: true });
		writeFileSync(dbPath, "not a SQLite database");

		await expect(boot(configDir, { reseedWithoutBackup: true })).rejects.toThrow(
			/requires --reseed/,
		);
		await expect(boot(configDir, { reseed: true })).rejects.toThrow(/--reseed-without-backup/);
		expect(readFileSync(dbPath, "utf8")).toBe("not a SQLite database");
		const second = await boot(configDir, { reseed: true, reseedWithoutBackup: true });
		expect(second.appContext.db.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
		expect(await Array.fromAsync(new Bun.Glob("bound.db.backup.*").scan({ cwd: dataDir }))).toEqual(
			[],
		);
	});

	// Bun's bundled SQLite (Linux, Windows) does not enable URI filenames, so a
	// `file:` source opens a literal relative path and fails SQLITE_CANTOPEN.
	// macOS links Apple's SQLite, which accepts URIs, so assert the open target
	// directly rather than relying on the platform to reject it.
	for (const sidecars of ["with its WAL", "without sidecars"] as const) {
		it(`opens the backup source by plain path ${sidecars}, including # % and spaces`, async () => {
			const special = process.platform === "win32" ? "reseed path #%" : "reseed path #?%";
			const configDir = await makeConfigDir(special);
			const dataDir = dataDirFor(configDir);
			const dbPath = join(dataDir, "bound.db");
			fs.mkdirSync(dataDir, { recursive: true });
			writeWalFixture(dbPath);
			if (sidecars === "without sidecars") {
				// A WAL-mode main file whose WAL was checkpointed and removed.
				{
					using writer = new Database(dbPath);
					writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
				}
				for (const path of [`${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(path, { force: true });
				expect(readFileSync(dbPath)[18]).toBe(2); // WAL read version in the header
			}
			const sources: string[] = [];
			const prepare = Database.prototype.prepare;
			const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
				this: Database,
				sql,
				...params
			) {
				if (sql === "VACUUM INTO ?") sources.push(this.filename);
				return prepare.call(this, sql, ...params);
			});
			try {
				await boot(configDir, { reseed: true });
			} finally {
				spy.mockRestore();
			}
			expect(sources).toHaveLength(1);
			expect(sources[0]).not.toMatch(/^file:/);
			expect(sources[0]).not.toContain("immutable");
			if (sidecars === "with its WAL") expect(sources[0]).toBe(dbPath);
			const backups = await Array.fromAsync(
				new Bun.Glob("bound.db.backup.*").scan({ cwd: dataDir }),
			);
			expect(backups).toHaveLength(1);
			using backup = new Database(join(dataDir, backups[0]!), { readonly: true });
			expect(backup.query("SELECT value FROM reseed_probe").all()).toEqual([
				{ value: "committed in WAL" },
			]);
		});
	}

	/** A quiescent database with one committed row and no sidecars. */
	function writeFlatFixture(dbPath: string, journalMode: "WAL" | "DELETE"): void {
		fs.mkdirSync(dirname(dbPath), { recursive: true });
		{
			using writer = new Database(dbPath);
			writer.run(`PRAGMA journal_mode = ${journalMode}`);
			writer.run("CREATE TABLE reseed_probe (value TEXT NOT NULL)");
			writer.run("INSERT INTO reseed_probe VALUES ('before')");
			if (journalMode === "WAL") writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
		}
		for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${dbPath}${suffix}`, { force: true });
	}

	/** Commit a row the way boundctl or sqlite3 would; false when SQLite refuses. */
	function tryDirectWrite(dbPath: string): boolean {
		try {
			using writer = new Database(dbPath, { readwrite: true, create: false });
			writer.run("PRAGMA busy_timeout = 0");
			writer.run("INSERT INTO reseed_probe VALUES ('direct write')");
			return true;
		} catch {
			return false;
		}
	}

	function backedUpValues(dataDir: string): string[] {
		return fs
			.readdirSync(dataDir)
			.filter((name) => name.startsWith("bound.db.backup."))
			.flatMap((name) => {
				using backup = new Database(join(dataDir, name), { readonly: true });
				const rows = backup.prepare<{ value: string }, []>("SELECT value FROM reseed_probe");
				try {
					return rows.all().map((row) => row.value);
				} finally {
					rows.finalize();
				}
			});
	}

	for (const source of ["WAL", "DELETE", "WAL with frames"] as const) {
		it(`never loses a direct write that arrives during the backup (${source})`, async () => {
			const configDir = await makeConfigDir("reseed-race-backup");
			const dataDir = dataDirFor(configDir);
			const dbPath = join(dataDir, "bound.db");
			if (source === "WAL with frames") {
				fs.mkdirSync(dataDir, { recursive: true });
				writeWalFixture(dbPath);
			} else writeFlatFixture(dbPath, source);
			const prepare = Database.prototype.prepare;
			let committed: boolean | undefined;
			const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
				this: Database,
				sql,
				...params
			) {
				const statement = prepare.call(this, sql, ...params);
				if (sql === "VACUUM INTO ?") {
					const run = statement.run.bind(statement);
					spyOn(statement, "run").mockImplementation((...args) => {
						const result = run(...args);
						committed = tryDirectWrite(dbPath);
						return result;
					});
				}
				return statement;
			});
			try {
				await boot(configDir, { reseed: true });
			} finally {
				spy.mockRestore();
			}
			expect(committed).toBeDefined();
			expect(backedUpValues(dataDir).includes("direct write")).toBe(committed === true);
		});
	}

	for (const mode of ["WAL", "DELETE"] as const) {
		it(`stops if a write commits while the backup changes locks (${mode})`, async () => {
			const configDir = await makeConfigDir("reseed-race-handover");
			const dbPath = join(dataDirFor(configDir), "bound.db");
			writeFlatFixture(dbPath, mode);
			const run = Database.prototype.run;
			let committed: boolean | undefined;
			const spy = spyOn(Database.prototype, "run").mockImplementation(function (
				this: Database,
				sql,
				...params
			) {
				const result = run.call(this, sql, ...params);
				if (sql === "COMMIT" && this.filename === dbPath && committed === undefined) {
					committed = tryDirectWrite(dbPath);
				}
				return result;
			});
			try {
				await expect(boot(configDir, { reseed: true })).rejects.toThrow(
					/changed the database during the backup/,
				);
			} finally {
				spy.mockRestore();
			}
			expect(committed).toBe(true);
			expect(backedUpValues(dataDirFor(configDir))).toEqual([]);
			await boot(configDir, { reseed: true });
			expect(backedUpValues(dataDirFor(configDir))).toEqual(["before", "direct write"]);
		});

		it(`refuses writes between releasing the lock and deleting the files (${mode})`, async () => {
			const configDir = await makeConfigDir("reseed-race-wipe");
			const dbPath = join(dataDirFor(configDir), "bound.db");
			writeFlatFixture(dbPath, mode);
			const unlink = fs.unlinkSync;
			let committed: boolean | undefined;
			const spy = spyOn(fs, "unlinkSync").mockImplementation((path) => {
				if (path === `${dbPath}-wal`) committed = tryDirectWrite(dbPath);
				unlink(path);
			});
			try {
				await boot(configDir, { reseed: true });
			} finally {
				spy.mockRestore();
			}
			expect(committed).toBe(false);
		});

		it(`refuses writes between publishing the backup and sealing the source (${mode})`, async () => {
			const configDir = await makeConfigDir("reseed-race-seal");
			const dbPath = join(dataDirFor(configDir), "bound.db");
			writeFlatFixture(dbPath, mode);
			const write = fs.writeFileSync;
			let committed: boolean | undefined;
			// The in-progress marker is written after publishing and before sealing.
			const spy = spyOn(fs, "writeFileSync").mockImplementation((path, ...rest) => {
				if (path === `${dbPath}.reseed-in-progress`) committed = tryDirectWrite(dbPath);
				write(path, ...rest);
			});
			try {
				await boot(configDir, { reseed: true });
			} finally {
				spy.mockRestore();
			}
			expect(committed).toBe(false);
			expect(backedUpValues(dataDirFor(configDir))).toEqual(["before"]);
		});
	}

	it("backs up the committed state when a crash left a hot rollback journal", async () => {
		const configDir = await makeConfigDir("reseed-hot-journal");
		const dataDir = dataDirFor(configDir);
		const dbPath = join(dataDir, "bound.db");
		fs.mkdirSync(dataDir, { recursive: true });
		const writerPath = `${dbPath}.writer`;
		const committed = Array<string>(2000).fill("c".repeat(500));
		{
			using writer = new Database(writerPath);
			writer.run("PRAGMA journal_mode = DELETE");
			writer.run("CREATE TABLE reseed_probe (value TEXT NOT NULL)");
			for (const value of committed) writer.run("INSERT INTO reseed_probe VALUES (?)", [value]);
		}
		{
			// A new connection starts with an empty page cache, so a tiny one spills
			// uncommitted changes over committed pages in the main file.
			using writer = new Database(writerPath);
			writer.run("PRAGMA cache_size = 1");
			writer.run("PRAGMA cache_spill = 1");
			writer.run("BEGIN");
			writer.run("UPDATE reseed_probe SET value = ?", ["u".repeat(500)]);
			copyFileSync(writerPath, dbPath);
			copyFileSync(`${writerPath}-journal`, `${dbPath}-journal`);
			writer.run("ROLLBACK");
		}
		// Without its journal the main file holds uncommitted rows.
		copyFileSync(dbPath, `${dbPath}.main-only`);
		expect(readFileSync(`${dbPath}.main-only`).includes("u".repeat(100))).toBe(true);

		await boot(configDir, { reseed: true });
		expect(backedUpValues(dataDir)).toEqual(committed);
	});

	// Creating a file symlink needs extra privileges on Windows.
	for (const reseedWithoutBackup of [false, true]) {
		it.skipIf(process.platform === "win32")(
			`refuses a symlinked database without touching it${reseedWithoutBackup ? " (without backup)" : ""}`,
			async () => {
				const configDir = await makeConfigDir("reseed-symlink");
				const dataDir = dataDirFor(configDir);
				const dbPath = join(dataDir, "bound.db");
				const target = join(dirname(dataDir), "elsewhere", "real.db");
				writeFlatFixture(target, "WAL");
				fs.mkdirSync(dataDir, { recursive: true });
				fs.symlinkSync(target, dbPath);
				const before = readFileSync(target);
				const mode = fs.statSync(target).mode;

				await expect(boot(configDir, { reseed: true, reseedWithoutBackup })).rejects.toThrow(
					/symbolic link/,
				);
				expect(fs.lstatSync(dbPath).isSymbolicLink()).toBe(true);
				expect(readFileSync(target).equals(before)).toBe(true);
				expect(fs.statSync(target).mode).toBe(mode);
				expect(fs.readdirSync(dirname(target))).toEqual(["real.db"]);
				// The startup lock file stays behind; no backup, marker or staging appears.
				expect(fs.readdirSync(dataDir).sort()).toEqual(["bound.db", "bound.pid.lock"]);
			},
		);
	}

	it("refuses a late write from a connection that had already read the database", async () => {
		const configDir = await makeConfigDir("reseed-race-idle");
		const dbPath = join(dataDirFor(configDir), "bound.db");
		writeFlatFixture(dbPath, "DELETE");
		const unlink = fs.unlinkSync;
		let lateWrite: unknown = "not attempted";
		{
			using idle = new Database(dbPath, { readwrite: true, create: false });
			idle.run("INSERT INTO reseed_probe VALUES ('early')");
			const spy = spyOn(fs, "unlinkSync").mockImplementation((path) => {
				if (path === `${dbPath}-wal`) {
					try {
						idle.run("INSERT INTO reseed_probe VALUES ('late')");
						lateWrite = "committed";
					} catch (error) {
						lateWrite = (error as { code?: string }).code;
					}
					idle.close(); // Windows cannot delete the file while it is open.
				}
				unlink(path);
			});
			try {
				await boot(configDir, { reseed: true });
			} finally {
				spy.mockRestore();
			}
		}
		expect(String(lateWrite)).toStartWith("SQLITE_READONLY");
		expect(backedUpValues(dataDirFor(configDir))).toEqual(["before", "early"]);
	});

	it("does not claim a backup exists when the wipe cannot start without one", async () => {
		const configDir = await makeConfigDir("reseed-nobackup-marker");
		const dataDir = dataDirFor(configDir);
		const dbPath = join(dataDir, "bound.db");
		fs.mkdirSync(dataDir, { recursive: true });
		writeFileSync(dbPath, "not a SQLite database");
		const write = fs.writeFileSync;
		const spy = spyOn(fs, "writeFileSync").mockImplementation((path, ...rest) => {
			if (path === `${dbPath}.reseed-in-progress`) throw new Error("simulated marker failure");
			write(path, ...rest);
		});
		let message = "";
		try {
			await boot(configDir, { reseed: true, reseedWithoutBackup: true });
		} catch (error) {
			message = (error as Error).message;
		} finally {
			spy.mockRestore();
		}
		expect(message).toContain("simulated marker failure");
		expect(message).not.toContain("backup is complete");
		expect(readFileSync(dbPath, "utf8")).toBe("not a SQLite database");
	});

	it("refuses to wipe while another connection has the database open", async () => {
		const configDir = await makeConfigDir("reseed-in-use");
		const dbPath = join(dataDirFor(configDir), "bound.db");
		writeFlatFixture(dbPath, "WAL");
		{
			using other = new Database(dbPath);
			other.run("INSERT INTO reseed_probe VALUES ('still open')");
			await expect(boot(configDir, { reseed: true })).rejects.toThrow(/in use|has .*open/i);
		}
		using source = new Database(dbPath, { readwrite: true, create: false });
		const rows = source.prepare("SELECT value FROM reseed_probe");
		try {
			expect(rows.all()).toEqual([{ value: "before" }, { value: "still open" }]);
		} finally {
			rows.finalize();
		}
	});

	// Windows refuses to move an open file, so reseed stops there instead.
	it.skipIf(process.platform === "win32")(
		"makes a connection opened before the wipe fail instead of committing to the deleted file",
		async () => {
			const configDir = await makeConfigDir("reseed-early-open");
			const dbPath = join(dataDirFor(configDir), "bound.db");
			writeFlatFixture(dbPath, "WAL");
			using early = new Database(dbPath, { readwrite: true, create: false });
			await boot(configDir, { reseed: true });
			expect(() => early.run("INSERT INTO reseed_probe VALUES ('too late')")).toThrow();
		},
	);

	it("removes stale staging directories without following links or touching backups", async () => {
		const configDir = await makeConfigDir("reseed-stale-staging");
		const dataDir = dataDirFor(configDir);
		const dbPath = join(dataDir, "bound.db");
		writeFlatFixture(dbPath, "WAL");
		const outside = join(dirname(dataDir), "outside");
		fs.mkdirSync(outside);
		writeFileSync(join(outside, "keep.txt"), "keep");
		const linkType = process.platform === "win32" ? "junction" : "dir";

		const stale = `${dbPath}.reseed-staging.AbC123`;
		fs.mkdirSync(stale);
		writeFileSync(join(stale, "snapshot.db"), "private data");
		fs.symlinkSync(outside, join(stale, "link"), linkType);
		// Killed after publishing: the backup shares its inode with the staged file.
		fs.linkSync(join(stale, "snapshot.db"), `${dbPath}.backup.published`);
		const linkedStaging = `${dbPath}.reseed-staging.Link01`;
		fs.symlinkSync(outside, linkedStaging, linkType);
		const file = `${dbPath}.reseed-staging.File01`;
		writeFileSync(file, "not a staging directory");

		await boot(configDir, { reseed: true });
		expect(existsSync(stale)).toBe(false);
		expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
		expect(readFileSync(`${dbPath}.backup.published`, "utf8")).toBe("private data");
		expect(fs.lstatSync(linkedStaging).isSymbolicLink()).toBe(true);
		expect(existsSync(file)).toBe(true);
	});

	for (const withWal of [false, true]) {
		it(`stops on source damage the copy would hide${withWal ? ", leaving the WAL as it was" : ""}`, async () => {
			const configDir = await makeConfigDir("reseed-damaged");
			const dataDir = dataDirFor(configDir);
			const dbPath = join(dataDir, "bound.db");
			fs.mkdirSync(dataDir, { recursive: true });
			if (withWal) writeWalFixture(dbPath);
			else writeFlatFixture(dbPath, "DELETE");
			// Claim one more page than the b-trees reach. The database opens and
			// VACUUM INTO silently drops the page, so only the source check sees it.
			if (withWal) {
				using writer = new Database(`${dbPath}.writer`);
				writer.run("PRAGMA journal_mode = DELETE");
				writer.run("PRAGMA journal_mode = WAL");
			}
			const target = withWal ? `${dbPath}.writer` : dbPath;
			const bytes = readFileSync(target);
			const pageSize = bytes.readUInt16BE(16);
			bytes.writeUInt32BE(bytes.length / pageSize + 1, 28);
			writeFileSync(target, Buffer.concat([bytes, Buffer.alloc(pageSize, 0x5a)]));
			if (withWal) {
				using writer = new Database(target);
				writer.run("PRAGMA wal_autocheckpoint = 0");
				writer.run("INSERT INTO reseed_probe VALUES ('in WAL')");
				copyFileSync(target, dbPath);
				copyFileSync(`${target}-wal`, `${dbPath}-wal`);
			}
			const before = readFileSync(dbPath);
			const walBefore = withWal ? readFileSync(`${dbPath}-wal`) : undefined;

			await expect(boot(configDir, { reseed: true })).rejects.toThrow(
				/damaged[\s\S]*copy[\s\S]*--reseed-without-backup/i,
			);
			expect(readFileSync(dbPath).equals(before)).toBe(true);
			if (walBefore) expect(readFileSync(`${dbPath}-wal`).equals(walBefore)).toBe(true);
			expect(backedUpValues(dataDir)).toEqual([]);
			await boot(configDir, { reseed: true, reseedWithoutBackup: true });
		});
	}
});

describe("initBootstrap — PID lockfile handling", () => {
	// NOTE: the "another process is already running" throw branch (a live foreign
	// PID in the lockfile) is not reachable from a test in this sandbox:
	// process.kill(pid, 0) returns EPERM for every foreign PID (confirmed by
	// probe), so bootstrap always reads a foreign lockfile as stale and never
	// reaches the alive=true throw. It is covered by the real-boot path's
	// single-owner guarantee instead.

	it("cleans up a stale lockfile (dead PID) and boots", async () => {
		const configDir = await makeConfigDir("pid-stale");
		const dataDir = dataDirFor(configDir);
		const { mkdirSync } = await import("node:fs");
		mkdirSync(dataDir, { recursive: true });
		// A PID that is almost certainly dead. process.kill(pid, 0) throws ESRCH,
		// so the stale-cleanup branch runs and boot proceeds.
		writeFileSync(join(dataDir, "bound.pid"), "999999", "utf-8");

		await boot(configDir);
		// Our own PID now owns the lockfile.
		const owner = readFileSync(join(dataDir, "bound.pid"), "utf-8").trim();
		expect(owner).toBe(String(process.pid));
	});

	it("ignores a lockfile with a non-numeric PID and boots", async () => {
		const configDir = await makeConfigDir("pid-nan");
		const dataDir = dataDirFor(configDir);
		const { mkdirSync } = await import("node:fs");
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(dataDir, "bound.pid"), "not-a-number", "utf-8");

		await boot(configDir);
		expect(readFileSync(join(dataDir, "bound.pid"), "utf-8").trim()).toBe(String(process.pid));
	});
});

describe("initBootstrap — crash recovery branches", () => {
	it("resets this host's stale running task, processing dispatch rows, and orphaned client tool calls", async () => {
		const configDir = await makeConfigDir("recovery");
		// First boot establishes the data dir + this host's stable siteId.
		const first = await boot(configDir);
		const siteId = first.appContext.siteId;
		const now = new Date().toISOString();

		// Seed crash conditions into the first boot's DB, then close it.
		const taskId = seedRunningTask(first.appContext, siteId);

		// A processing dispatch row (generic inference dispatch).
		const threadId = randomUUID();
		first.appContext.db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', ?, ?, ?, ?, 0)",
			[threadId, "system", siteId, now, now, now],
		);
		const userMsgId = randomUUID();
		first.appContext.db.run(
			"INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at) VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', ?3, 'event_payload', NULL, 'connection_id', ?4), ?5, ?6, 0, ?7)",
			[userMsgId, threadId, "user_message", null, userMsgId, "processing", now],
		);
		// An orphaned client_tool_call stuck in processing.
		const orphanId = randomUUID();
		first.appContext.db.run(
			"INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at) VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', ?3, 'event_payload', NULL, 'connection_id', ?4), ?5, ?6, 0, ?7)",
			[
				orphanId,
				threadId,
				"client_tool_call",
				"dead-conn",
				`client-tool-call:${orphanId}`,
				"processing",
				now,
			],
		);
		// A pending client_tool_call so the "found pending" logging branch runs.
		const pendingCallId = randomUUID();
		first.appContext.db.run(
			"INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at) VALUES (?1, 'local', 'dispatch_message', json_object('message_id', ?1, 'thread_id', ?2, 'event_type', ?3, 'event_payload', NULL, 'connection_id', ?4), ?5, ?6, 0, ?7)",
			[
				pendingCallId,
				threadId,
				"client_tool_call",
				null,
				`client-tool-call:${pendingCallId}`,
				"pending",
				now,
			],
		);
		// R-ET165: an external turn of this host left open by the crash.
		const openTurnId = randomUUID();
		first.appContext.db.run(
			"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, modified_at, status, host_origin, deleted) VALUES (?, ?, 'm', 0, 0, ?, ?, 'open', ?, 0)",
			[openTurnId, threadId, now, now, siteId],
		);
		first.removePidFile();
		first.appContext.db.close();

		// Second boot on the SAME data dir runs the recovery scan.
		const second = await boot(configDir);
		const db = second.appContext.db;

		const task = db
			.query("SELECT status, claimed_by, lease_id FROM tasks WHERE id = ?")
			.get(taskId) as {
			status: string;
			claimed_by: string | null;
			lease_id: string | null;
		} | null;
		expect(task?.status).toBe("pending");
		expect(task?.claimed_by).toBeNull();
		expect(task?.lease_id).toBeNull();

		// No dispatch rows remain in 'processing' after recovery, and the
		// orphaned client tool call is unbound from its dead connection.
		const stillProcessing = db
			.query(
				"SELECT COUNT(*) as c FROM durable_work WHERE kind = 'dispatch_message' AND claim_state = 'processing'",
			)
			.get() as { c: number };
		expect(stillProcessing.c).toBe(0);
		const orphan = db
			.query(
				"SELECT json_extract(payload, '$.connection_id') AS conn FROM durable_work WHERE id = ?",
			)
			.get(orphanId) as { conn: string | null } | null;
		expect(orphan?.conn).toBeNull();
		const turn = db.query("SELECT status FROM turns WHERE id = ?").get(openTurnId) as {
			status: string;
		} | null;
		expect(turn?.status).toBe("aborted");
	});

	it("logs 'no crashed tasks' and completes when there is nothing to recover", async () => {
		const configDir = await makeConfigDir("recovery-clean");
		// A single clean boot: no seeded stale rows, so the else branch
		// ("No crashed tasks found") and the zero-count paths all run.
		const result = await boot(configDir);
		const count = result.appContext.db
			.query("SELECT COUNT(*) as c FROM tasks WHERE status = 'running'")
			.get() as { c: number };
		expect(count.c).toBe(0);
	});

	it("inserts interruption notices for interrupted threads, surviving a per-thread insert failure", async () => {
		const configDir = await makeConfigDir("recovery-interrupt");
		const first = await boot(configDir);
		const siteId = first.appContext.siteId;
		const now = new Date().toISOString();

		// An interrupted thread per listInterruptedToolUseThreadIds: a local tool_call
		// (host_origin = this site) with no later assistant OR interrupt message, no
		// agent_id, and no pending/processing client_tool_call. On the next boot the
		// recovery scan inserts a 'developer'-role interruption notice for it.
		const threadId = randomUUID();
		first.appContext.db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', ?, ?, ?, ?, 0)",
			[threadId, "system", siteId, now, now, now],
		);
		first.appContext.db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted) VALUES (?, ?, 'tool_call', 'ran a tool', ?, ?, 0)",
			[randomUUID(), threadId, now, siteId],
		);
		first.removePidFile();
		first.appContext.db.close();

		// Force the interruption-notice insert to throw on this boot. The recovery
		// loop catches it per-thread (bootstrap.ts 531-534, "Failed to insert
		// interrupted tool message") and the boot still completes. The spy targets the
		// @bound/core namespace object bootstrap's named `insertRow` import resolves
		// against; it is restored before the test returns so the whole-suite process
		// keeps the real implementation.
		const spy = spyOn(core, "insertRow").mockImplementation(() => {
			throw new Error("simulated insert failure");
		});
		try {
			const second = await boot(configDir);
			// Boot completed despite the throw: AppContext is live and the notice was
			// NOT written (the insert was intercepted).
			expect(second.appContext.db.query("SELECT 1 as one").get()).toEqual({ one: 1 });
			const notices = second.appContext.db
				.query(
					"SELECT COUNT(*) as c FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '%interrupted%'",
				)
				.get(threadId) as { c: number };
			expect(notices.c).toBe(0);
		} finally {
			spy.mockRestore();
		}
	});

	it("writes an interruption notice when the insert succeeds", async () => {
		const configDir = await makeConfigDir("recovery-interrupt-ok");
		const first = await boot(configDir);
		const siteId = first.appContext.siteId;
		const now = new Date().toISOString();
		const threadId = randomUUID();
		first.appContext.db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', ?, ?, ?, ?, 0)",
			[threadId, "system", siteId, now, now, now],
		);
		first.appContext.db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted) VALUES (?, ?, 'tool_call', 'ran a tool', ?, ?, 0)",
			[randomUUID(), threadId, now, siteId],
		);
		first.removePidFile();
		first.appContext.db.close();

		const second = await boot(configDir);
		const notices = second.appContext.db
			.query(
				"SELECT COUNT(*) as c FROM messages WHERE thread_id = ? AND role = 'developer' AND content LIKE '%interrupted%'",
			)
			.get(threadId) as { c: number };
		expect(notices.c).toBeGreaterThan(0);
	});

	it("resets durable_work rows stranded in 'processing' and 'transferring' for this host", async () => {
		const configDir = await makeConfigDir("recovery-durable");
		// First boot establishes the data dir + this host's stable siteId, and runs
		// schema init so durable_work exists.
		const first = await boot(configDir);
		const now = new Date().toISOString();

		// Seed two local-targeted durable_work rows the crash-recovery scan must
		// release: one left mid-claim in 'processing', one hijacked into
		// 'transferring' (which can never legitimately hold a LOCAL_WORK_TARGET row).
		// target_site_id = 'local' is the LOCAL_WORK_TARGET sentinel the reset
		// selectors match. These are local-only rows written with raw SQL (the
		// durable_work spool is deliberately NOT outbox-routed, invariant #3).
		const processingId = randomUUID();
		const transferringId = randomUUID();
		for (const [id, claimState] of [
			[processingId, "processing"],
			[transferringId, "transferring"],
		] as const) {
			first.appContext.db.run(
				"INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, claim_token, claimed_at, attempt_count, created_at) VALUES (?, 'local', 'inference_request', '{}', ?, ?, ?, ?, 0, ?)",
				[id, `idem-${id}`, claimState, `tok-${id}`, now, now],
			);
		}
		first.removePidFile();
		first.appContext.db.close();

		// Second boot on the SAME data dir runs the durable-work recovery branches
		// (bootstrap.ts resetProcessingDurableWork + resetTransferringLocalDurableWork,
		// whose >0 log/warn branches only fire when rows are actually reset).
		const second = await boot(configDir);
		const db = second.appContext.db;
		const rows = db
			.query("SELECT id, claim_state, claim_token, claimed_at FROM durable_work WHERE id IN (?, ?)")
			.all(processingId, transferringId) as Array<{
			id: string;
			claim_state: string;
			claim_token: string | null;
			claimed_at: string | null;
		}>;
		expect(rows.length).toBe(2);
		for (const row of rows) {
			// Both rows reset to pending with the claim released.
			expect(row.claim_state).toBe("pending");
			expect(row.claim_token).toBeNull();
			expect(row.claimed_at).toBeNull();
		}
	});
});

describe("initBootstrap — seed/normalize failure tolerance", () => {
	it("catches a seedBundledSkills failure and still boots", async () => {
		const configDir = await makeConfigDir("seed-skills-fail");
		// seedBundledSkills is imported from @bound/agent; spying the namespace member
		// bootstrap's named import resolves against drives the catch at bootstrap.ts
		// 338-340. Restored in finally so the whole-suite process keeps the real impl.
		const spy = spyOn(agent, "seedBundledSkills").mockImplementation(() => {
			throw new Error("simulated skill seed failure");
		});
		try {
			const result = await boot(configDir);
			// Boot completed despite the throw: AppContext is live.
			expect(result.appContext.db.query("SELECT 1 as one").get()).toEqual({ one: 1 });
		} finally {
			spy.mockRestore();
		}
	});

	it("catches a normalizeEdgeRelations failure and still boots", async () => {
		const configDir = await makeConfigDir("normalize-edges-fail");
		// normalizeEdgeRelations is imported from @bound/core; spying the namespace
		// member drives the catch at bootstrap.ts 351-353.
		const spy = spyOn(core, "normalizeEdgeRelations").mockImplementation(() => {
			throw new Error("simulated edge normalization failure");
		});
		try {
			const result = await boot(configDir);
			expect(result.appContext.db.query("SELECT 1 as one").get()).toEqual({ one: 1 });
		} finally {
			spy.mockRestore();
		}
	});
});

describe("initBootstrap — host-row reread guard", () => {
	it("throws when the updated host row cannot be reread after the UPDATE", async () => {
		const configDir = await makeConfigDir("host-reread-null");
		// First boot inserts this host's row so the SECOND boot takes the
		// existing-host UPDATE branch (bootstrap.ts 367-382), which rereads the row
		// via findHostRowForChangeLog and throws if it comes back null (line 377).
		const first = await boot(configDir);
		first.removePidFile();
		first.appContext.db.close();

		// Force the post-UPDATE reread to return null. findHostRowForChangeLog is
		// called twice on the existing-host path: once to detect the existing row
		// (must return truthy so we take the UPDATE branch) and once to reread it
		// (must return null to hit the throw). Return the real row first, null after.
		const real = core.findHostRowForChangeLog;
		let calls = 0;
		const spy = spyOn(core, "findHostRowForChangeLog").mockImplementation(
			(db: Parameters<typeof real>[0], siteId: Parameters<typeof real>[1]) => {
				calls += 1;
				// Odd call = existence probe (real row); even call = reread (null).
				return calls % 2 === 1 ? real(db, siteId) : null;
			},
		);
		try {
			await expect(boot(configDir)).rejects.toThrow(
				"Failed to read updated host row for changelog",
			);
		} finally {
			spy.mockRestore();
		}
	});
});

describe("initBootstrap — installSignalHandlers wiring", () => {
	it("registers only the exit handler, leaving SIGINT/SIGTERM to runStart's graceful teardown", async () => {
		const configDir = await makeConfigDir("sig-handlers");
		const dataDir = dataDirFor(configDir);
		const pidFile = join(dataDir, "bound.pid");

		// Capture the listeners initBootstrap registers so we can invoke them
		// directly (never by sending a real signal) and remove them afterward.
		const registered: Array<{ event: string; fn: (...a: unknown[]) => unknown }> = [];
		const realOn = process.on.bind(process);
		const onSpy = spyOn(process, "on").mockImplementation(
			(event: string | symbol, fn: (...a: unknown[]) => unknown) => {
				if (event === "exit" || event === "SIGINT" || event === "SIGTERM") {
					registered.push({ event: String(event), fn });
				}
				return realOn(event as string, fn);
			},
		);
		const exitSpy = spyOn(process, "exit").mockImplementation((() => {
			throw new Error("bootstrap must not call process.exit");
		}) as typeof process.exit);

		let result: Awaited<ReturnType<typeof initBootstrap>> | undefined;
		try {
			result = await initBootstrap({ configDir }, { installSignalHandlers: true });
			cleanups.push(() => result?.appContext.db.close());

			// No signal listener: a bootstrap SIGINT/SIGTERM handler would run
			// before runStart's and exit before the graceful teardown.
			expect(registered.map((r) => r.event)).toEqual(["exit"]);
			// The lockfile is owned by us after boot.
			expect(readFileSync(pidFile, "utf-8").trim()).toBe(String(process.pid));

			// The exit closure removes our PID file.
			registered[0]?.fn();
			expect(existsSync(pidFile)).toBe(false);
			expect(exitSpy).not.toHaveBeenCalled();
		} finally {
			// Remove every listener this test added before restoring the spy.
			for (const { event, fn } of registered) {
				process.removeListener(event, fn);
			}
			onSpy.mockRestore();
			exitSpy.mockRestore();
		}
	});
});

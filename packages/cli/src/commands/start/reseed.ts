/**
 * Backup and wipe for `bound start --reseed`.
 *
 * Guarantee: without `--reseed-without-backup`, the database is deleted only
 * after a checked, published backup holds every committed write. The order is:
 *
 * 1. A `writer` connection takes SQLite's write lock, so nothing can commit.
 * 2. A read-only connection checks the source and writes the backup copy.
 * 3. `writer` upgrades to an exclusive lock and confirms through `data_version`
 *    that nothing committed while the locks changed hands.
 * 4. The backup is published and the in-progress marker is written.
 * 5. The database is sealed: SQLite refuses to write a file whose header names
 *    an unknown write version. The seal outlives the lock, which matters because
 *    Windows cannot delete a file this process still has open.
 * 6. `writer` closes and the files are removed.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createLogger, formatError } from "@bound/shared";

const logger = createLogger("@bound/cli", "start-reseed");

/** How long to wait for a direct writer before reporting the database in use. */
const LOCK_TIMEOUT_MS = 1000;

// SQLite header fields: https://www.sqlite.org/fileformat.html#the_database_header
const WRITE_VERSION_OFFSET = 18;
const CHANGE_COUNTER_OFFSET = 24;
const ROLLBACK_WRITE_VERSION = 1;
/** Any value above 2 makes every SQLite connection treat the file as read-only. */
const SEALED_WRITE_VERSION = 3;

export interface ReseedArgs {
	reseed?: boolean;
	reseedWithoutBackup?: boolean;
}

class SourceDamagedError extends Error {}

function errorCode(error: unknown): string {
	return String((error as { code?: unknown } | null | undefined)?.code ?? "");
}

async function unlinkReseedFile(path: string): Promise<void> {
	// Windows sharing violations can surface as any of these filesystem errors.
	// Limit the wait to three short retries per file; other failures are terminal.
	for (let attempt = 0; ; attempt++) {
		try {
			unlinkSync(path);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
			if (code === "ENOENT") return;
			if (attempt < 3 && (code === "EBUSY" || code === "EPERM" || code === "EACCES")) {
				await Bun.sleep(50);
				continue;
			}
			throw new Error(
				`--reseed: could not remove ${path} (${code ?? "unknown error"}): ${formatError(error)}. Startup stopped; the replica may be partially wiped. Stop any process using the file or correct its permissions, then retry with --reseed.`,
				{ cause: error },
			);
		}
	}
}

function pathExists(path: string): boolean {
	// Unlike existsSync, this propagates errors such as EACCES instead of
	// treating an inaccessible database or sidecar as absent.
	return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function syncPath(path: string, flags: "r" | "r+"): void {
	const fd = openSync(path, flags);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function syncReseedDirectory(dbPath: string): void {
	// Node cannot open a directory for fsync on Windows. File flushes and the
	// sidecar-first removal order still apply there.
	if (process.platform !== "win32") syncPath(dirname(dbPath), "r");
}

/**
 * Remove staging directories left by a killed reseed. The caller owns the PID
 * file, so none is in use. Only real directories with mkdtemp's name shape
 * qualify; removal unlinks what is inside without following links, and a
 * published backup survives because it is its own hard link.
 */
function removeStaleStaging(dbPath: string): void {
	const dir = dirname(dbPath);
	const prefix = `${basename(dbPath)}.reseed-staging.`;
	for (const name of readdirSync(dir)) {
		if (!name.startsWith(prefix) || !/^[A-Za-z0-9]{6}$/.test(name.slice(prefix.length))) continue;
		const path = join(dir, name);
		try {
			if (!lstatSync(path).isDirectory()) continue;
			rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
			logger.info(`--reseed: removed stale backup staging directory ${path}`);
		} catch (error) {
			logger.warn(
				"--reseed: could not remove a stale staging directory; it may hold a database copy",
				{
					path,
					error: formatError(error),
				},
			);
		}
	}
}

function readPragma(db: Database, pragma: string): unknown {
	const statement = db.prepare<Record<string, unknown>, []>(`PRAGMA ${pragma}`);
	try {
		const row = statement.get();
		return row ? Object.values(row)[0] : undefined;
	} finally {
		statement.finalize();
	}
}

/** Run a step that reads the source, reporting SQLite corruption as damage. */
function readingSource<T>(step: () => T): T {
	try {
		return step();
	} catch (error) {
		if (/^SQLITE_(CORRUPT|NOTADB)/.test(errorCode(error))) {
			throw new SourceDamagedError(`the database is damaged: ${formatError(error)}`, {
				cause: error,
			});
		}
		throw error;
	}
}

function lockingSource(step: () => void): void {
	try {
		readingSource(step);
	} catch (error) {
		if (!/^SQLITE_(BUSY|LOCKED)/.test(errorCode(error))) throw error;
		throw new Error(
			`the database is in use by another process (${formatError(error)}). Stop Bound and close boundctl, sqlite3 and other database tools`,
			{ cause: error },
		);
	}
}

/**
 * Publish a checked backup. Returns its path and the connection that still
 * holds an exclusive lock on the source; the caller must close it.
 */
function backupReseedDatabase(dbPath: string): { backupPath: string; writer: Database } {
	const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
	const backupPath = `${dbPath}.backup.${timestamp}.${randomUUID()}`;
	const hadWal = pathExists(`${dbPath}-wal`);
	const stagingDir = mkdtempSync(`${dbPath}.reseed-staging.`);
	let writer: Database | undefined;
	let reader: Database | undefined;
	try {
		const stagedDb = join(stagingDir, "snapshot.db");
		// Open by plain path: Bun's bundled SQLite (Linux, Windows) does not enable
		// URI filenames, so a `file:` URL fails there with SQLITE_CANTOPEN.
		//
		// Until `writer` is sealed, never open the database file with node:fs. On
		// POSIX, closing any descriptor for a file drops this process's locks on it.
		const lock = new Database(dbPath, { readwrite: true, create: false });
		writer = lock;
		lockingSource(() => {
			lock.run(`PRAGMA busy_timeout = ${LOCK_TIMEOUT_MS}`);
			lock.run("BEGIN IMMEDIATE");
		});
		const dataVersion = readPragma(lock, "data_version");

		// `writer` created any missing WAL files, so a read-only open works here
		// even for a WAL-mode database that had no sidecars.
		const source = new Database(dbPath, { readonly: true });
		reader = source;
		// Check the source too: VACUUM INTO can drop damaged content and still
		// produce a copy that passes.
		const sourceCheck = readingSource(() => readPragma(source, "quick_check(1)"));
		if (sourceCheck !== "ok") {
			throw new SourceDamagedError(
				`the database is damaged: quick_check reported ${sourceCheck ?? "no result"}`,
			);
		}
		// SQLite reads the database and committed WAL frames as one snapshot.
		const vacuum = source.prepare("VACUUM INTO ?");
		try {
			readingSource(() => vacuum.run(stagedDb));
		} finally {
			vacuum.finalize();
		}
		chmodSync(stagedDb, 0o600);
		{
			using backup = new Database(stagedDb, { readonly: true });
			const check = readPragma(backup, "quick_check(1)");
			if (check !== "ok") {
				throw new Error(`SQLite backup failed quick_check: ${check ?? "no result"}`);
			}
		}
		// VACUUM INTO need not flush its output. Publish only after validation and
		// fsync; link fails on an existing destination instead of replacing it.
		syncPath(stagedDb, "r+");

		// Shut out every other connection. The write lock is released for a moment,
		// so confirm afterwards that nobody committed in between.
		source.close(true);
		reader = undefined;
		lock.run("COMMIT");
		lockingSource(() => {
			readPragma(lock, "locking_mode = EXCLUSIVE");
			lock.run("BEGIN EXCLUSIVE");
		});
		if (readPragma(lock, "data_version") !== dataVersion) {
			throw new Error("another process changed the database during the backup");
		}
		lock.run("COMMIT"); // Exclusive locking mode keeps the lock.

		linkSync(stagedDb, backupPath);
		syncReseedDirectory(dbPath);
		return { backupPath, writer: lock };
	} catch (error) {
		// The last connection to close checkpoints and removes the WAL. Leave an
		// existing WAL as it was by closing the read-only connection last; remove
		// one created here by closing it first.
		if (hadWal) writer?.close();
		reader?.close();
		if (!hadWal) writer?.close();
		throw error;
	} finally {
		try {
			rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch (error) {
			logger.warn("--reseed: could not remove backup staging directory", {
				stagingDir,
				error: formatError(error),
			});
		}
	}
}

/** Set the header's write version, and make open connections reread the header. */
function setWriteVersion(dbPath: string, from: number, to: number): boolean {
	const fd = openSync(dbPath, "r+");
	try {
		const header = Buffer.alloc(CHANGE_COUNTER_OFFSET + 4);
		if (readSync(fd, header, 0, header.length, 0) !== header.length) return false;
		if (!header.toString("latin1").startsWith("SQLite format 3\0")) return false;
		if (header[WRITE_VERSION_OFFSET] !== from) return false;
		header[WRITE_VERSION_OFFSET] = to;
		// A connection that keeps no lock between transactions trusts its cached
		// header until the change counter moves.
		const counter = header.readUInt32BE(CHANGE_COUNTER_OFFSET);
		header.writeUInt32BE((counter + 1) >>> 0, CHANGE_COUNTER_OFFSET);
		writeSync(fd, header, WRITE_VERSION_OFFSET, 1, WRITE_VERSION_OFFSET);
		writeSync(fd, header, CHANGE_COUNTER_OFFSET, 4, CHANGE_COUNTER_OFFSET);
		fsyncSync(fd);
		return true;
	} finally {
		closeSync(fd);
	}
}

/** Make the database read-only to every connection, then release the lock. */
function sealReseedSource(writer: Database, dbPath: string): void {
	// Fold the WAL in first; otherwise SQLite could read the header from there.
	const mode = readPragma(writer, "journal_mode = DELETE");
	if (mode !== "delete" || !setWriteVersion(dbPath, ROLLBACK_WRITE_VERSION, SEALED_WRITE_VERSION)) {
		throw new Error(`could not block further writes (journal mode ${mode})`);
	}
}

export async function prepareReseed(dbPath: string, args: ReseedArgs): Promise<void> {
	const marker = `${dbPath}.reseed-in-progress`;
	const sidecars = [`${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`];
	const dbExists = pathExists(dbPath);
	const interrupted = pathExists(marker);
	const orphaned = !dbExists && sidecars.some(pathExists);
	if (!args.reseed) {
		if (interrupted || orphaned) {
			const reason = interrupted ? "Interrupted reseed" : "Found SQLite sidecars without bound.db";
			throw new Error(
				`${reason}. Startup stopped; retry with --reseed before opening a new database.`,
			);
		}
		return;
	}

	// SQLite and the seal follow a link, but the wipe would remove only the link.
	if (lstatSync(dbPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error(
			`--reseed: ${dbPath} is a symbolic link. Nothing was changed. Move the database it points to, with any -wal, -shm and -journal files beside it, to that path, then retry.`,
		);
	}

	removeStaleStaging(dbPath);
	let writer: Database | undefined;
	try {
		if (orphaned) throw new Error("Found SQLite sidecars without bound.db; cannot back them up");
		if (dbExists) {
			// An interrupted wipe may have sealed the database; it must be writable
			// again to be locked and backed up.
			if (interrupted) setWriteVersion(dbPath, SEALED_WRITE_VERSION, ROLLBACK_WRITE_VERSION);
			const backup = backupReseedDatabase(dbPath);
			writer = backup.writer;
			logger.info(`--reseed: backed up local database to ${backup.backupPath}`);
		}
	} catch (error) {
		const reason = `--reseed: could not verify a backup: ${formatError(error)}`;
		if (!args.reseedWithoutBackup) {
			const guidance =
				error instanceof SourceDamagedError
					? "Retrying will not repair it. To keep the chance of recovering local data, copy bound.db and any bound.db-wal, bound.db-shm and bound.db-journal files to another volume. Then pass --reseed --reseed-without-backup to replace the database from the hub and accept local data loss."
					: "Free disk space or fix the backup error and retry, or pass --reseed --reseed-without-backup to accept local data loss.";
			throw new Error(`${reason}. No database files were removed. ${guidance}`, { cause: error });
		}
		logger.warn(`${reason}. Proceeding because --reseed-without-backup was supplied.`);
	}

	try {
		// Write the intent before changing anything. A retry must be explicit even
		// if the main DB survives, because the wipe may already have removed sidecars.
		if (!interrupted) writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
		syncPath(marker, "r+");
		syncReseedDirectory(dbPath);
		if (writer) sealReseedSource(writer, dbPath);
	} catch (error) {
		const state = writer
			? "The backup is complete and no committed data was lost"
			: "No database files were removed";
		throw new Error(
			`--reseed: could not start the wipe: ${formatError(error)}. ${state}. Fix the error, then retry with the same options.`,
			{ cause: error },
		);
	} finally {
		writer?.close();
	}
	for (const path of [...sidecars, dbPath]) await unlinkReseedFile(path);
	syncReseedDirectory(dbPath);
	await unlinkReseedFile(marker);
	logger.info("--reseed: wiped local database, will request full hub snapshot");
}

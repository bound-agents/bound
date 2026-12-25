import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startRecoveryVerificationWorker } from "../../recovery-verification-worker.js";

export const PARENT_DEATH_PROBE = "--recovery-parent-death-probe";

export function runRecoveryParentDeathFixture(args: string[], command: string[]) {
	const [role, path, mode] = args;
	if (role === "parent") {
		const child = Bun.spawn([...command, "reader", path, mode], {
			stdin: "pipe",
			stdout: "ignore",
			stderr: "inherit",
			ipc: (reply: unknown, child) => {
				if (reply === '{"kind":"ready"}' && mode !== "startup") {
					child.send({ path, options: {}, timeoutMs: mode === "deadline" ? 2_000 : undefined });
				}
			},
		});
		process.send?.(child.pid);
		// Keep the parent alive even after the child exits so the deadline test
		// can distinguish a self-kill from an EOF-triggered kill.
		setInterval(() => {}, 1_000);
		return;
	}
	if (role !== "reader") throw new Error("Unknown recovery parent-death fixture role");
	if (mode === "startup") {
		// The outer harness kills the parent before allowing watchdog startup.
		void waitFor(() => existsSync(`${path}.start`), 20_000).then((start) => {
			if (!start) process.exit(1);
			startRecoveryVerificationWorker();
		});
		return;
	}
	startRecoveryVerificationWorker((path) => {
		using db = new Database(path, { readonly: true });
		db.exec("BEGIN");
		db.query("SELECT value FROM probe LIMIT 1").get();
		writeFileSync(`${path}.ready`, "ready");
		// A single SQLite step, long enough that a normal return cannot pass the test.
		db.query(
			`WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL
			SELECT x+1 FROM c WHERE x<2000000000) SELECT count(*) FROM c`,
		).get();
		throw new Error("SQLite step finished without a kill");
	});
}

function running(pid: number) {
	try {
		process.kill(pid, 0);
		// An orphan may briefly remain as a zombie waiting for the host's reaper.
		if (process.platform === "linux") {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			return stat[stat.lastIndexOf(")") + 2] !== "Z";
		}
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH" || code === "ENOENT") return false;
		throw error;
	}
}

async function waitFor(check: () => boolean, ms: number) {
	const until = performance.now() + ms;
	while (performance.now() < until) {
		if (check()) return true;
		await Bun.sleep(10);
	}
	return false;
}

async function stopReader(pid: number | undefined) {
	if (pid === undefined || !running(pid)) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
	if (!(await waitFor(() => !running(pid), 5_000)))
		throw new Error("Could not stop fixture reader");
}

export async function verifyParentDeath(
	db: Database,
	command = sourceCommand,
	mode: "parent-death" | "deadline" | "startup" = "parent-death",
) {
	const path = db.filename;
	db.exec("CREATE TABLE probe (value TEXT); INSERT INTO probe VALUES ('before')");
	let reader: number | undefined;
	const parent = Bun.spawn([...command, "parent", path, mode], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "inherit",
		ipc: (pid: number) => {
			reader = pid;
		},
	});
	const checkpoint = () =>
		db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy;
	try {
		if (
			!(await waitFor(
				() => reader !== undefined && (mode === "startup" || existsSync(`${path}.ready`)),
				15_000,
			))
		) {
			throw new Error("Reader never entered SQLite");
		}
		if (mode !== "startup") {
			db.exec("INSERT INTO probe VALUES ('after')");
			if (checkpoint() !== 1) throw new Error("Reader did not pin the WAL");
		}
		const started = performance.now();
		if (mode !== "deadline") {
			parent.kill("SIGKILL");
			await parent.exited;
			if (mode === "startup") writeFileSync(`${path}.start`, "start");
		}
		const released = await waitFor(
			() => reader !== undefined && !running(reader) && checkpoint() === 0,
			mode === "deadline" ? 4_000 : 2_000,
		);
		if (mode === "deadline" && (parent.exitCode !== null || parent.signalCode !== null)) {
			throw new Error("Parent died before the watchdog deadline could fire");
		}
		return { released, elapsedMs: performance.now() - started };
	} finally {
		if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
		await parent.exited;
		await stopReader(reader);
	}
}

const sourceCommand = [process.execPath, fileURLToPath(import.meta.url)];
if (import.meta.main) runRecoveryParentDeathFixture(process.argv.slice(2), sourceCommand);

/**
 * Query worker probe for compiled-binary smoke tests (#713, #826). Compiled
 * with `bun build --compile` (exactly as `dist/bound` is), it proves the
 * binary re-runs itself as a query worker process with NO node_modules on
 * disk, and that the pool behaves there as it does from source:
 *
 * 1. a read on a file-backed WAL database returns TSV plus the typed sidecar;
 * 2. a write is rejected and leaves the database unchanged;
 * 3. the main thread's timers keep firing while a multi-second scan runs;
 * 4. a statement over budget returns the budget error, the worker is
 *    replaced, and the next statement runs on the fresh worker;
 * 5. a statement killed inside one native step releases its WAL read
 *    snapshot within seconds, so the writer can truncate the WAL again.
 * 6. the recovery verifier's bundled watchdog releases the WAL on parent death;
 * 7. that watchdog itself reports deadline-exceeded for a verifier stuck in SQLite;
 * 8. a recovery page read returns the expected row and releases its WAL view.
 *
 * Exit 0 = worker path works; non-zero = a load, enforcement, latency, or
 * replacement failure. This file is NOT a test and NOT imported by the product.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueryWorkerPool, queryWorkerCommand } from "../packages/agent/src/tools/query-pool";
import { isQueryWorkerProcess, startQueryWorker } from "../packages/agent/src/tools/query-worker";
import { applyMetricsSchema, applySchema } from "../packages/core/src/index";
import {
	PARENT_DEATH_PROBE,
	runRecoveryParentDeathFixture,
	verifyParentDeath,
} from "../packages/sync/src/__tests__/fixtures/recovery-parent-death";
import { firstRecoveryPage } from "../packages/sync/src/recovery-page";
import { readRecoveryPageOffThread } from "../packages/sync/src/recovery-page-reader";
import { verifyRecoverySnapshot } from "../packages/sync/src/recovery-state";
import {
	RecoveryVerificationError,
	verifyRecoveryState,
} from "../packages/sync/src/recovery-verification";
import {
	isRecoveryVerificationWorker,
	startRecoveryVerificationWorker,
} from "../packages/sync/src/recovery-verification-worker";

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

/** Seconds of work inside one aggregate step (no return to JS until done). */
const LONG_SCAN =
	"WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM c WHERE x < 30000000) SELECT count(*) AS n FROM c";
/** Several times the probe's 2s budget on any runner; finite so its worker drains. */
const OVER_BUDGET =
	"WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM c WHERE x < 80000000) SELECT count(*) AS n FROM c";
/** Minutes inside one aggregate step that reads `t`, so it holds a WAL read snapshot. */
const SNAPSHOT_SCAN =
	"WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM c WHERE x < 2000000000) SELECT count(*) AS n FROM c, t WHERE t.a = 1";

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (check()) return true;
		await Bun.sleep(50);
	}
	return check();
}

const parentDeathCommand = [process.execPath, PARENT_DEATH_PROBE];

async function probeRecoveryWorker(dir: string) {
	const path = join(dir, "recovery.db");
	using db = new Database(path);
	db.exec("PRAGMA journal_mode = WAL");
	applySchema(db);
	applyMetricsSchema(db);
	const expected = verifyRecoverySnapshot(path, {});
	const result = await verifyRecoveryState(path);
	assert(
		result.digest === expected.digest,
		"compiled recovery worker did not produce the snapshot digest",
	);
	assert(
		result.history.latestRetainedHlc === null && result.history.gap === null,
		"unexpected recovery history",
	);
	const checkpoint = db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get();
	assert(checkpoint?.busy === 0, "recovery worker held the WAL after returning a proof");
	console.log("compiled recovery worker digest and WAL release: OK");
	const { released, elapsedMs } = await verifyParentDeath(db, parentDeathCommand);
	assert(released, "compiled recovery reader survived the death of its parent");
	console.log(
		`compiled recovery watchdog released WAL ${elapsedMs.toFixed(1)} ms after parent kill`,
	);

	// The reader never returns from its native step or reports page metadata, so
	// only the watchdog thread can write this result.
	const stuckAt = performance.now();
	const stuck = await verifyRecoveryState(
		path,
		{ timeoutMs: 2_000 },
		{ cmd: [...parentDeathCommand, "reader", path, "deadline"], env: process.env },
	).then(
		() => "proof",
		(error) => (error instanceof RecoveryVerificationError ? error.code : String(error)),
	);
	assert(stuck === "deadline-exceeded", `compiled stuck verifier reported ${stuck}`);
	assert(
		db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy === 0,
		"stuck recovery verifier held the WAL after its deadline",
	);
	console.log(
		`compiled recovery watchdog reported its deadline after ${Math.round(performance.now() - stuckAt)} ms`,
	);

	const peer = "probe-peer";
	const hlc = "2026-01-01T00:00:00.000Z_0000_hub";
	const gap = { first_missed_hlc: hlc, pruned_through_hlc: hlc };
	db.run("INSERT INTO sync_recovery_obligations VALUES (?, ?, ?)", [peer, hlc, hlc]);
	db.run(
		"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, 1)",
		["probe-user", "Probe User", "2026-01-01", "2026-01-01"],
	);
	const position = firstRecoveryPage();
	const page = await readRecoveryPageOffThread(
		{ path, peer, gap, position },
		new AbortController().signal,
	);
	assert(page.status === "page", `compiled recovery page worker returned ${page.status}`);
	assert(
		page.page.table === "users" &&
			page.page.phase === "deleted" &&
			page.page.rows.length === 1 &&
			page.page.rows[0]?.id === "probe-user",
		"compiled recovery page worker did not return the probe row",
	);
	assert(
		db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy === 0,
		"recovery page worker held the WAL after replying",
	);
	console.log("compiled recovery page read and WAL release: OK");
}

async function main(): Promise<void> {
	console.log("Bun.main:", Bun.main);
	console.log("worker command:", queryWorkerCommand().cmd.join(" "));
	const dir = mkdtempSync(join(tmpdir(), "query-worker-probe-"));
	const filename = join(dir, "probe.db");
	const db = new Database(filename);
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("CREATE TABLE t (a INTEGER NOT NULL, b TEXT)");
	db.exec("INSERT INTO t (a, b) VALUES (1, 'one'), (2, NULL)");
	db.exec("CREATE TABLE pad (b INTEGER NOT NULL)");
	const replaced: string[] = [];
	const pool = new QueryWorkerPool({
		size: 2,
		budgetMs: 2_000,
		onReplace: (reason) => replaced.push(reason),
	});
	const source = { kind: "file" as const, filename };
	try {
		// 1. Read through the bundled worker.
		const read = await pool.run(source, "SELECT a, b FROM t ORDER BY a");
		assert(read.content === "a\tb\n1\tone\n2\t\n", `unexpected read: ${JSON.stringify(read)}`);
		assert(read.metadata?.query_result, "read lost the typed sidecar");
		console.log("read through bundled worker: OK");

		// 2. Read-only enforcement in the worker.
		const write = await pool.run(source, "DELETE FROM t RETURNING a");
		assert(
			write.content === "Error: statement is not read-only",
			`write not rejected: ${write.content}`,
		);
		const count = db.query("SELECT count(*) AS n FROM t").get() as { n: number };
		assert(count.n === 2, "rejected write mutated the database");
		console.log("read-only enforcement: OK");

		// 3. Timer latency while a long scan runs on a worker.
		let last = performance.now();
		let maxLag = 0;
		const tick = setInterval(() => {
			const now = performance.now();
			maxLag = Math.max(maxLag, now - last - 20);
			last = now;
		}, 20);
		const started = performance.now();
		const scanPool = new QueryWorkerPool({ size: 1, budgetMs: 120_000 });
		const scan = await scanPool.run(source, LONG_SCAN);
		scanPool.close();
		const scanMs = performance.now() - started;
		clearInterval(tick);
		assert(scan.content === "n\n30000000\n", `long scan failed: ${scan.content}`);
		console.log(`long scan ${Math.round(scanMs)}ms, worst timer lag ${Math.round(maxLag)}ms`);
		assert(scanMs > 500, "long scan finished too fast to prove anything");
		assert(maxLag < Math.max(250, scanMs / 4), "main-thread timers stalled during the scan");
		console.log("timer latency during long scan: OK");

		// 4. Over budget: budget error, worker replaced, next statement served.
		const over = await pool.run(source, OVER_BUDGET);
		assert(
			over.content.startsWith("Error: query cancelled after exceeding the 2s wall-clock budget"),
			`expected budget error, got: ${over.content.slice(0, 200)}`,
		);
		assert(replaced.includes("budget"), "over-budget worker was not replaced");
		const after = await pool.run(source, "SELECT count(*) AS n FROM t");
		assert(after.content === "n\n2\n", `post-replacement read failed: ${after.content}`);
		console.log("over-budget replacement: OK");

		// 5. A kill inside one native step releases the WAL read snapshot.
		const checkpointBusy = () => {
			db.exec("INSERT INTO pad (b) VALUES (1)");
			const row = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
			return row.busy !== 0;
		};
		const held = pool.run(source, SNAPSHOT_SCAN);
		assert(await waitFor(checkpointBusy, 1_800), "scan never held a WAL read snapshot");
		const killed = await held;
		assert(
			killed.content.startsWith("Error: query cancelled after exceeding the 2s wall-clock budget"),
			`expected budget error, got: ${killed.content.slice(0, 200)}`,
		);
		const cancelled = performance.now();
		assert(
			await waitFor(() => pool.stats().draining === 0 && !checkpointBusy(), 5_000),
			"killed statement kept its WAL read snapshot",
		);
		console.log(`snapshot released ${Math.round(performance.now() - cancelled)}ms after the kill`);
		console.log("native-step cancellation: OK");
		await probeRecoveryWorker(dir);
	} finally {
		const drainDeadline = performance.now() + 10_000;
		while (pool.stats().draining > 0 && performance.now() < drainDeadline) await Bun.sleep(50);
		pool.close();
		db.close();
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
		} catch (err) {
			// Leftover scratch is not a worker failure, and must not mask a real one.
			console.warn("probe scratch cleanup skipped:", err instanceof Error ? err.message : err);
		}
	}
	console.log("query worker ran from the compiled binary (self re-exec as a worker process)");
}

if (process.argv[2] === PARENT_DEATH_PROBE) {
	runRecoveryParentDeathFixture(process.argv.slice(3), parentDeathCommand);
} else if (isRecoveryVerificationWorker()) {
	startRecoveryVerificationWorker();
} else if (isQueryWorkerProcess()) {
	startQueryWorker();
} else {
	main().then(
		() => process.exit(0),
		(err) => {
			console.error("query-worker-probe FAILED:", err instanceof Error ? err.message : String(err));
			process.exit(1);
		},
	);
}

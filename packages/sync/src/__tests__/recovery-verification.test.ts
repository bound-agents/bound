import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { clearSyncRecoveryPeer, insertRow, updateRow } from "@bound/core";
import { updatePeerCursor } from "../peer-cursor.js";
import { readRecoveryState, verifyRecoverySnapshot } from "../recovery-state.js";
import { verifyRecoveryState } from "../recovery-verification.js";
import { verifyParentDeath } from "./fixtures/recovery-parent-death.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";

const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-01T00:00:00.001Z";

async function withDatabase(run: (db: Database, path: string) => Promise<void>) {
	using wal = recoveryWalFixture();
	using db = wal.open("state");
	await run(db, db.filename);
}

function putUser(db: Database, id: string, displayName = id) {
	insertRow(
		db,
		"users",
		{ id, display_name: displayName, first_seen_at: OLD, modified_at: OLD },
		"hub",
	);
	const latest = db
		.query<{ hlc: string }, []>("SELECT hlc FROM change_log ORDER BY hlc DESC LIMIT 1")
		.get();
	if (!latest) throw new Error("Expected an outbox entry");
	return latest.hlc;
}

const localPeer = { peerSiteId: "spoke", isPeerCurrent: () => true };

function prepareGap(db: Database) {
	updatePeerCursor(db, "spoke", { last_confirmed: OLD });
	const through = putUser(db, "missed");
	pruneWithRecoveryForTest(db, through, () => true);
}

function checkpoint(db: Database) {
	return db.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
}

const fixtureWorker = fileURLToPath(new URL("./fixtures/recovery-worker.ts", import.meta.url));
function command(mode: string, ready?: string) {
	return {
		cmd: [process.execPath, fixtureWorker, mode, ...(ready ? [ready] : [])],
		env: process.env,
	};
}

async function waitUntilReady(ready: string, pending: Promise<unknown>) {
	// Race startup against the attempt, not a sleep that guesses when SQLite began.
	const deadline = performance.now() + 12_000;
	const polling = async () => {
		while (performance.now() < deadline) {
			if (existsSync(ready)) return;
			await Bun.sleep(5);
		}
		throw new Error("fixture worker never held the WAL snapshot");
	};
	await Promise.race([
		polling(),
		pending.then(() => {
			throw new Error("worker returned a proof");
		}),
	]);
}

for (const mode of ["deadline-exceeded", "cancelled", "shutdown"] as const) {
	test(`${mode} reaps a worker inside SQLite before returning and permits WAL truncate`, async () => {
		await withDatabase(async (db, path) => {
			putUser(db, "first");
			const ready = `${path}.ready`;
			const caller = new AbortController();
			const shutdown = new AbortController();
			const pending = verifyRecoveryState(
				path,
				{
					signal: caller.signal,
					shutdownSignal: shutdown.signal,
					timeoutMs: 15_000,
				},
				mode === "deadline-exceeded"
					? {
							cmd: [
								process.execPath,
								fileURLToPath(new URL("./fixtures/recovery-deadline-worker.ts", import.meta.url)),
								"sqlite",
								ready,
							],
							env: process.env,
						}
					: command("block", ready),
			);
			const outcome = pending.catch((error: unknown) => error);
			try {
				await waitUntilReady(ready, pending);
				putUser(db, "second");
				expect(checkpoint(db)).toMatchObject({ busy: 1 });
				await expect(verifyRecoveryState(path)).rejects.toMatchObject({ code: "busy" });
				if (mode === "cancelled") caller.abort();
				if (mode === "shutdown") shutdown.abort();
				const started = performance.now();
				expect(await outcome).toMatchObject({ code: mode });
				expect(performance.now() - started).toBeLessThan(
					mode === "deadline-exceeded" ? 17_000 : 2_000,
				);
				expect(checkpoint(db)).toEqual(WAL_RELEASED);
			} finally {
				shutdown.abort();
				await outcome;
			}
		});
	}, 24_000);
}

test.each([
	["crash", "worker-crashed"],
	["malformed", "malformed-reply"],
	["oversized", "malformed-reply"],
	["duplicate-ready", "malformed-reply"],
	["invalid-json", "malformed-reply"],
	["invalid-budget", "malformed-reply"],
	["encoding", "read-failed"],
	["invalid-row", "invalid-row-image"],
	["read-failed", "read-failed"],
])(
	"%s produces no proof, reaps the child and permits a new attempt",
	async (mode, code) => {
		await withDatabase(async (db, path) => {
			prepareGap(db);
			await expect(verifyRecoveryState(path, localPeer, command(mode))).rejects.toMatchObject({
				code,
			});
			expect(checkpoint(db)).toEqual(WAL_RELEASED);
			expect(db.query("SELECT reason FROM sync_recovery_verification_failures").get()).toEqual({
				reason: code === "invalid-row-image" ? code : "read-failed",
			});
			const started = performance.now();
			expect(await verifyRecoveryState(path, localPeer)).toEqual(
				verifyRecoverySnapshot(path, localPeer),
			);
			expect(performance.now() - started).toBeGreaterThanOrEqual(240);
		});
	},
	15_000,
);

const WAL_RELEASED = { busy: 0, log: 0, checkpointed: 0 };

async function expectWorkerFailureAndRetry(db: Database, path: string, pending: Promise<unknown>) {
	await expect(pending).rejects.toMatchObject({
		name: "RecoveryVerificationError",
		code: "worker-crashed",
	});
	expect(checkpoint(db)).toEqual(WAL_RELEASED);
	const reasons = db.query("SELECT reason FROM sync_recovery_verification_failures");
	expect(reasons.get()).toEqual({ reason: "read-failed" });
	expect(await verifyRecoveryState(path, localPeer)).toEqual(
		verifyRecoverySnapshot(path, localPeer),
	);
	expect(reasons.get()).toBeNull();
}

test("an executable that cannot start gives a typed failure and frees the database slot", async () => {
	await withDatabase(async (db, path) => {
		prepareGap(db);
		const pending = verifyRecoveryState(path, localPeer, {
			cmd: [`${path}.missing-executable`],
			env: process.env,
		});
		await expect(pending).rejects.toMatchObject({
			message: "Could not start recovery verification worker",
		});
		await expectWorkerFailureAndRetry(db, path, pending);
	});
});

test("a send that throws after ready gives a typed failure, reaps the worker and frees the slot", async () => {
	await withDatabase(async (db, path) => {
		// Reuse the same inode so a retry can defer spawn for the checkpoint window.
		prepareGap(db);
		await verifyRecoveryState(path);
		const worker = command("block");
		const originalSpawn = Bun.spawn;
		let child: ReturnType<typeof Bun.spawn> | undefined;
		let failSend: ReturnType<typeof spyOn> | undefined;
		const spawn = spyOn(Bun, "spawn").mockImplementation(
			(options: Parameters<typeof Bun.spawn>[0]) => {
				const proc = originalSpawn(options);
				if (options.cmd !== worker.cmd) return proc;
				child = proc;
				failSend = spyOn(proc, "send").mockImplementation(() => {
					throw new Error("fixture send failed");
				});
				return proc;
			},
		);
		const pending = verifyRecoveryState(path, localPeer, worker);
		try {
			// Keep the hook installed across the cooldown and the child's ready reply.
			await expect(pending).rejects.toMatchObject({ code: "worker-crashed" });
			expect(failSend).toHaveBeenCalledTimes(1);
			expect(child && (child.exitCode !== null || child.signalCode !== null)).toBe(true);
		} finally {
			spawn.mockRestore();
			failSend?.mockRestore();
			if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await child?.exited;
		}
		await expectWorkerFailureAndRetry(db, path, pending);
	});
}, 15_000);

test("a missing database path gives a typed failure and can be retried once it exists", async () => {
	using wal = recoveryWalFixture();
	using db = wal.open("state");
	const missing = join(dirname(db.filename), "retry.sqlite");
	await expect(verifyRecoveryState(missing)).rejects.toMatchObject({
		name: "RecoveryVerificationError",
		code: "read-failed",
		message: "Could not open recovery verification database",
	});
	using retry = wal.open("retry");
	expect(retry.filename).toBe(missing);
	putUser(retry, "first");
	expect(await verifyRecoveryState(missing)).toEqual(verifyRecoverySnapshot(missing, {}));
});

test("SIGKILL of the verifier's parent stops the native step and releases the WAL", async () => {
	await withDatabase(async (db) => {
		const { released, elapsedMs } = await verifyParentDeath(db);
		console.log(`Verifier parent death: released=${released} after ${elapsedMs.toFixed(1)} ms`);
		expect(released).toBe(true);
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
	});
}, 25_000);

test.each([
	["deadline", "the watchdog stops the native step at its deadline while the parent stays alive"],
	["startup", "the verifier exits when its parent dies before watchdog startup"],
] as const)(
	"%s: %s",
	async (mode) => {
		await withDatabase(async (db) => {
			const { released, elapsedMs } = await verifyParentDeath(db, undefined, mode);
			console.log(
				`Verifier watchdog ${mode}: released=${released} after ${elapsedMs.toFixed(1)} ms`,
			);
			expect(released).toBe(true);
			expect(checkpoint(db)).toEqual(WAL_RELEASED);
		});
	},
	26_000,
);

test("unrelated commits do not invalidate the pinned snapshot; checkpoint advances after release", async () => {
	await withDatabase(async (db, path) => {
		const through = putUser(db, "a");
		const before = await verifyRecoveryState(path);
		const pending = verifyRecoverySnapshot(path, { pageSize: 1 }, () => {
			db.run("INSERT INTO host_meta (key, value) VALUES ('local-test', 'unrelated')");
			expect(checkpoint(db)).toMatchObject({ busy: 1 });
		});
		expect(pending).toEqual(before);
		expect(before.history.latestRetainedHlc).toBe(through);
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
	});
});

test("commits in a scanned table, on both sides of the keyset, are excluded from the snapshot and retained for later replay", async () => {
	await withDatabase(async (db, path) => {
		putUser(db, "b");
		const through = putUser(db, "d");
		const before = await verifyRecoveryState(path);
		let newer: string | undefined;
		const snapshot = verifyRecoverySnapshot(path, { pageSize: 1 }, () => {
			updateRow(db, "users", "b", { display_name: "new" }, "hub", { modifiedAt: NEW });
			putUser(db, "a");
			newer = putUser(db, "e");
		});
		expect(snapshot).toEqual(before);
		expect(snapshot.history.latestRetainedHlc).toBe(through);
		const fresh = await verifyRecoveryState(path);
		expect(fresh.digest).not.toBe(snapshot.digest);
		expect(fresh.history.latestRetainedHlc).toBe(newer);
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
	});
});

test("an empty retained log does not erase the gap or invent a replay cursor", async () => {
	await withDatabase(async (db, path) => {
		const confirmed = putUser(db, "a");
		updatePeerCursor(db, "spoke", { last_confirmed: confirmed, last_sent: confirmed });
		const through = putUser(db, "b");
		expect(pruneWithRecoveryForTest(db, through, () => true).deleted).toBe(2);
		const proof = await verifyRecoveryState(path, { peerSiteId: "spoke" });
		expect(proof.history).toEqual({
			latestRetainedHlc: null,
			hlcFloor: through,
			gap: { peerSiteId: "spoke", first_missed_hlc: through, pruned_through_hlc: through },
		});
		expect(db.query("SELECT last_confirmed FROM sync_state").get()).toEqual({
			last_confirmed: confirmed,
		});
	});
});

test("caller cancellation is typed and preserves the local cause", async () => {
	await withDatabase(async (db, path) => {
		putUser(db, "a");
		const controller = new AbortController();
		const pending = verifyRecoveryState(path, { signal: controller.signal, pageSize: 1 });
		const reason = new Error("cancelled recovery");
		controller.abort(reason);
		await expect(pending).rejects.toMatchObject({ code: "cancelled", cause: reason });
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
	});
});

test("multi-byte values hash identically as rows or ranges, including NUL and quotes", async () => {
	await withDatabase(async (db, path) => {
		putUser(db, "a", "é".repeat(256));
		putUser(db, "b", '😀\u0000"\\'.repeat(128));
		putUser(db, "c", "é".repeat(400));
		const baseline = verifyRecoverySnapshot(path, {});
		expect(await verifyRecoveryState(path)).toEqual(baseline);
		expect(baseline.digest).toMatch(/^recovery-v2:[0-9a-f]{64}$/);
		expect(await verifyRecoveryState(path, { pageBytes: 800 })).toEqual(baseline);
		expect(await verifyRecoveryState(path, { pageBytes: 137, rangeBytes: 7, pageSize: 1 })).toEqual(
			baseline,
		);
		updateRow(db, "users", "c", { display_name: `${"é".repeat(399)}ê` }, "hub");
		expect((await verifyRecoveryState(path, { pageBytes: 137 })).digest).not.toBe(baseline.digest);
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
	});
});

test("non-ASCII primary keys page once in SQLite order and verify across databases", async () => {
	using wal = recoveryWalFixture();
	using left = wal.open("left");
	using right = wal.open("right");
	// SQLite's UTF-8 binary order differs from JS UTF-16 order for the last two keys.
	const keys = ["e\u0301", "é", "東京", "\uFEFF終", "😀"];
	const name = (key: string) => (key === "東京" ? key.repeat(128) : key);
	for (const key of keys.toReversed()) putUser(left, key, name(key));
	for (const key of keys) putUser(right, key, name(key));

	const visited: unknown[] = [];
	for await (const page of readRecoveryState(left, { pageSize: 1, pageBytes: 256 })) {
		if (page.table === "users") visited.push(...page.rows.map((row) => row.id));
	}
	expect(visited).toEqual(keys);

	const whole = await verifyRecoveryState(right.filename);
	const paged = await verifyRecoveryState(left.filename, {
		pageSize: 1,
		pageBytes: 256,
		rangeBytes: 7,
	});
	expect(paged.digest).toBe(whole.digest);
});

test("a 50 MB file hashes completely, including the last byte", async () => {
	await withDatabase(async (db, path) => {
		db.run(
			`INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, created_by, host_origin)
			VALUES ('file', '/fixture', CAST(zeroblob(50000000) AS TEXT), 50000000, ?, ?, 'hub', 'hub')`,
			[OLD, OLD],
		);
		const before = await verifyRecoveryState(path);
		db.run("UPDATE files SET content = CAST(zeroblob(49999999) AS TEXT) || 'x' WHERE id = 'file'");
		expect((await verifyRecoveryState(path)).digest).not.toBe(before.digest);
	});
}, 30_000);

test("an extended timeout is accepted; concurrent verifiers on one database are rejected", async () => {
	await withDatabase(async (_db, path) => {
		const pending = verifyRecoveryState(path, { timeoutMs: 60_000 });
		await expect(verifyRecoveryState(path)).rejects.toThrow("already running");
		await pending;
		await expect(verifyRecoveryState(path, { timeoutMs: 120_001 })).rejects.toThrow(
			"Invalid recovery verification timeout",
		);
	});
});

test("verification records a safe reason for the affected peer and clears only that peer on success", async () => {
	await withDatabase(async (db, path) => {
		const hlc = putUser(db, "first");
		updatePeerCursor(db, "spoke", { last_confirmed: hlc });
		const through = putUser(db, "missed");
		pruneWithRecoveryForTest(db, through, () => true);
		const controller = new AbortController();
		controller.abort(new Error("private diagnostic input"));
		await expect(
			verifyRecoveryState(path, { ...localPeer, peerSiteId: "other", signal: controller.signal }),
		).rejects.toMatchObject({ code: "cancelled" });
		await expect(
			verifyRecoveryState(path, {
				...localPeer,
				peerSiteId: "old-peer",
				digestVersion: "recovery-v1",
			}),
		).rejects.toThrow("Unsupported recovery digest version");
		db.run("DROP TABLE files");
		await expect(verifyRecoveryState(path, localPeer)).rejects.toThrow("files");
		const reasons = () =>
			db.query("SELECT * FROM sync_recovery_verification_failures ORDER BY peer_site_id").all();
		expect(reasons()).toEqual([{ peer_site_id: "spoke", reason: "schema-mismatch" }]);
		db.run("CREATE TABLE files (id TEXT PRIMARY KEY, deleted INTEGER, modified_at TEXT)");
		expect((await verifyRecoveryState(path, localPeer)).history.gap?.pruned_through_hlc).toBe(
			through,
		);
		expect(reasons()).toEqual([]);
		expect(
			db.query("SELECT last_confirmed FROM sync_state WHERE peer_site_id = 'spoke'").get(),
		).toEqual({ last_confirmed: hlc });
	});
});

test("schema is included in the digest, and an incompatible schema releases the snapshot", async () => {
	await withDatabase(async (db, path) => {
		const before = await verifyRecoveryState(path);
		db.exec("ALTER TABLE client_sessions ADD COLUMN future_column TEXT");
		expect((await verifyRecoveryState(path)).digest).not.toBe(before.digest);
		db.exec("DROP TABLE client_sessions");
		await expect(verifyRecoveryState(path)).rejects.toThrow("client_sessions");
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
		db.exec("PRAGMA journal_mode = DELETE");
		await expect(verifyRecoveryState(path)).rejects.toThrow("WAL database");
	});
});

// Four subprocess starts plus checkpoint windows can exceed 5s under CPU contention.
test("tombstones and resurrected versions remain part of verification", async () => {
	await withDatabase(async (db, path) => {
		putUser(db, "a");
		const initial = await verifyRecoveryState(path);
		db.run("UPDATE users SET modified_at = ?, deleted = 1", [NEW]);
		const tombstone = await verifyRecoveryState(path);
		expect(tombstone.digest).not.toBe(initial.digest);
		db.run("UPDATE users SET deleted = 0");
		expect((await verifyRecoveryState(path)).digest).not.toBe(initial.digest);
		db.run("DELETE FROM users");
		expect((await verifyRecoveryState(path)).digest).not.toBe(tombstone.digest);
	});
}, 15_000);

test("a widened gap written mid-scan is not represented by the old snapshot", async () => {
	await withDatabase(async (db, path) => {
		const confirmed = putUser(db, "a");
		updatePeerCursor(db, "spoke", { last_confirmed: confirmed });
		const through = putUser(db, "b");
		const newer = putUser(db, "c");
		pruneWithRecoveryForTest(db, through, () => true);
		const snapshot = verifyRecoverySnapshot(path, { peerSiteId: "spoke", pageSize: 1 }, () => {
			expect(pruneWithRecoveryForTest(db, newer, () => true).deleted).toBe(1);
		});
		expect(snapshot.history).toEqual({
			latestRetainedHlc: newer,
			hlcFloor: through,
			gap: { peerSiteId: "spoke", first_missed_hlc: through, pruned_through_hlc: through },
		});
		expect((await verifyRecoveryState(path, { peerSiteId: "spoke" })).history).toEqual({
			latestRetainedHlc: null,
			hlcFloor: newer,
			gap: { peerSiteId: "spoke", first_missed_hlc: through, pruned_through_hlc: newer },
		});
	});
});

test("an expired Worker attempt produces a typed failure, releases the slot and never clears the gap", async () => {
	await withDatabase(async (db, path) => {
		const hlc = putUser(db, "first");
		updatePeerCursor(db, "spoke", { last_confirmed: hlc });
		const through = putUser(db, "missed");
		pruneWithRecoveryForTest(db, through, () => true);
		await expect(verifyRecoveryState(path, { ...localPeer, timeoutMs: 1 })).rejects.toMatchObject({
			code: "deadline-exceeded",
		});
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
		expect(db.query("SELECT reason FROM sync_recovery_verification_failures").get()).toEqual({
			reason: "deadline-exceeded",
		});
		const proof = await verifyRecoveryState(path, localPeer);
		expect(proof.history.gap?.pruned_through_hlc).toBe(through);
		expect(db.query("SELECT last_confirmed FROM sync_state").get()).toEqual({
			last_confirmed: hlc,
		});
	});
});

test("shutdown interrupts a pending verification and leaves no read view", async () => {
	await withDatabase(async (db, path) => {
		putUser(db, "first");
		await verifyRecoveryState(path);
		const shutdown = new AbortController();
		const pending = verifyRecoveryState(path, { shutdownSignal: shutdown.signal });
		shutdown.abort(new Error("private shutdown input"));
		await expect(pending).rejects.toMatchObject({ code: "shutdown" });
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
	});
});

for (const invalidation of [
	"cleared",
	"widened",
	"removed",
	"timeout-reset",
	"removed-and-readded",
] as const) {
	test(`a late worker failure does not record a diagnostic for a ${invalidation} attempt`, async () => {
		await withDatabase(async (db, path) => {
			const through = putUser(db, "missed");
			updatePeerCursor(db, "spoke", { last_confirmed: OLD });
			pruneWithRecoveryForTest(db, through, () => true);
			let trusted = true;
			const controller = new AbortController();
			const ready = `${path}.ready`;
			const pending = verifyRecoveryState(
				path,
				{
					peerSiteId: "spoke",
					isPeerCurrent: () => trusted,
					signal: controller.signal,
				},
				command("block", ready),
			);
			const outcome = pending.catch((error: unknown) => error);
			try {
				await waitUntilReady(ready, pending);
				if (invalidation === "cleared") db.run("DELETE FROM sync_recovery_obligations");
				if (invalidation === "widened") {
					const newer = putUser(db, "newer");
					pruneWithRecoveryForTest(db, newer, () => true);
				}
				if (invalidation === "removed") trusted = false;
				if (invalidation === "removed-and-readded") {
					using operator = new Database(path, { readwrite: true });
					clearSyncRecoveryPeer(operator, "spoke");
					// The keyring may already trust the same site ID again; the old result remains fenced.
					trusted = true;
				}
				if (invalidation === "timeout-reset") {
					// A separate operator connection clears the timeout while this worker
					// still owns a read view. The gap and trust remain current.
					using operator = new Database(path, { readwrite: true });
					operator.run(
						"INSERT INTO sync_recovery_verification_failures VALUES ('spoke', 'deadline-exceeded')",
					);
					operator.run(
						"DELETE FROM sync_recovery_verification_failures WHERE peer_site_id = 'spoke' AND reason = 'deadline-exceeded'",
					);
				}
			} finally {
				controller.abort();
				await outcome;
			}
			expect(await outcome).toMatchObject({ code: "cancelled" });
			expect(db.query("SELECT reason FROM sync_recovery_verification_failures").get()).toBeNull();
		});
	}, 15_000);
}

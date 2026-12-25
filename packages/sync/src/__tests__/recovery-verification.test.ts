import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { insertRow, updateRow } from "@bound/core";
import { updatePeerCursor } from "../peer-cursor.js";
import { readRecoveryState, verifyRecoveryState } from "../recovery-state.js";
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

function checkpoint(db: Database) {
	return db.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
}

const WAL_RELEASED = { busy: 0, log: 0, checkpointed: 0 };

function nextTurn() {
	return new Promise<void>((resolve) => setImmediate(resolve));
}

test("unrelated commits do not invalidate the pinned snapshot; checkpoint advances after release", async () => {
	await withDatabase(async (db, path) => {
		const through = putUser(db, "a");
		const before = await verifyRecoveryState(path);
		await Bun.sleep(270); // Let the previous read view's checkpoint window elapse.
		const pending = verifyRecoveryState(path, { pageSize: 1 });
		await nextTurn();
		db.run("INSERT INTO host_meta (key, value) VALUES ('local-test', 'unrelated')");
		expect(checkpoint(db)).toMatchObject({ busy: 1 });
		expect(await pending).toEqual(before);
		expect(before.history.latestRetainedHlc).toBe(through);
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
	});
});

test("commits in a scanned table, on both sides of the keyset, are excluded from the snapshot and retained for later replay", async () => {
	await withDatabase(async (db, path) => {
		putUser(db, "b");
		const through = putUser(db, "d");
		const before = await verifyRecoveryState(path);
		await Bun.sleep(270);
		const pending = verifyRecoveryState(path, { pageSize: 1 });
		await nextTurn();
		updateRow(db, "users", "b", { display_name: "new" }, "hub", { modifiedAt: NEW });
		putUser(db, "a");
		const newer = putUser(db, "e");
		const snapshot = await pending;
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
			gap: { peerSiteId: "spoke", first_missed_hlc: through, pruned_through_hlc: through },
		});
		expect(db.query("SELECT last_confirmed FROM sync_state").get()).toEqual({
			last_confirmed: confirmed,
		});
	});
});

test("deadline rejects instead of returning a proof and releases the read transaction", async () => {
	await withDatabase(async (db, path) => {
		putUser(db, "a");
		const pending = verifyRecoveryState(path, { timeoutMs: 20, pageSize: 1 });
		const rejected = expect(pending).rejects.toThrow("Recovery verification timed out");
		// Run between pages, holding the clock past the monotonic deadline without
		// assuming a particular timeout/immediate ordering on this platform.
		await nextTurn();
		putUser(db, "b");
		Bun.sleepSync(25);
		await rejected;
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
	});
});

test("abort between pages releases the read transaction and preserves the reason", async () => {
	await withDatabase(async (db, path) => {
		putUser(db, "a");
		const controller = new AbortController();
		const pending = verifyRecoveryState(path, { signal: controller.signal, pageSize: 1 });
		const reason = new Error("cancelled recovery");
		const rejected = expect(pending).rejects.toBe(reason);
		await nextTurn();
		putUser(db, "b");
		expect(checkpoint(db)).toMatchObject({ busy: 1 });
		controller.abort(reason);
		await rejected;
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
	});
});

test("multi-byte values hash identically as rows or ranges, including NUL and quotes", async () => {
	await withDatabase(async (db, path) => {
		putUser(db, "a", "é".repeat(256));
		putUser(db, "b", '😀\u0000"\\'.repeat(128));
		putUser(db, "c", "é".repeat(400));
		const baseline = await verifyRecoveryState(path);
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
			verifyRecoveryState(path, { peerSiteId: "other", signal: controller.signal }),
		).rejects.toThrow("private diagnostic input");
		await expect(
			verifyRecoveryState(path, { peerSiteId: "old-peer", digestVersion: "recovery-v1" }),
		).rejects.toThrow("Unsupported recovery digest version");
		db.run("DROP TABLE files");
		await expect(verifyRecoveryState(path, { peerSiteId: "spoke" })).rejects.toThrow("files");
		const reasons = () =>
			db.query("SELECT * FROM sync_recovery_verification_failures ORDER BY peer_site_id").all();
		expect(reasons()).toEqual([
			{ peer_site_id: "old-peer", reason: "unsupported-digest-version" },
			{ peer_site_id: "other", reason: "cancelled" },
			{ peer_site_id: "spoke", reason: "schema-mismatch" },
		]);
		db.run("CREATE TABLE files (id TEXT PRIMARY KEY, deleted INTEGER, modified_at TEXT)");
		expect(
			(await verifyRecoveryState(path, { peerSiteId: "spoke", digestVersion: "recovery-v2" }))
				.history.gap?.pruned_through_hlc,
		).toBe(through);
		expect(reasons()).toEqual([
			{ peer_site_id: "old-peer", reason: "unsupported-digest-version" },
			{ peer_site_id: "other", reason: "cancelled" },
		]);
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
});

test("a widened gap written mid-scan is not represented by the old snapshot", async () => {
	await withDatabase(async (db, path) => {
		const confirmed = putUser(db, "a");
		updatePeerCursor(db, "spoke", { last_confirmed: confirmed });
		const through = putUser(db, "b");
		const newer = putUser(db, "c");
		pruneWithRecoveryForTest(db, through, () => true);
		const pending = verifyRecoveryState(path, { peerSiteId: "spoke", pageSize: 1 });
		await nextTurn();
		expect(pruneWithRecoveryForTest(db, newer, () => true).deleted).toBe(1);
		expect((await pending).history).toEqual({
			latestRetainedHlc: newer,
			gap: { peerSiteId: "spoke", first_missed_hlc: through, pruned_through_hlc: through },
		});
		expect((await verifyRecoveryState(path, { peerSiteId: "spoke" })).history).toEqual({
			latestRetainedHlc: null,
			gap: { peerSiteId: "spoke", first_missed_hlc: through, pruned_through_hlc: newer },
		});
	});
});

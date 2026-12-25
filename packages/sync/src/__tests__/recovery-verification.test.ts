import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { insertRow, updateRow } from "@bound/core";
import { updatePeerCursor } from "../peer-cursor.js";
import { verifyRecoveryState } from "../recovery-state.js";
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

test("multi-byte rows split pages without changing the digest; a single oversized row fails closed", async () => {
	await withDatabase(async (db, path) => {
		putUser(db, "a", "é".repeat(256));
		putUser(db, "b", "😀".repeat(128));
		const baseline = await verifyRecoveryState(path);
		expect(await verifyRecoveryState(path, { pageBytes: 800 })).toEqual(baseline);
		putUser(db, "c", "é".repeat(400));
		await expect(verifyRecoveryState(path, { pageBytes: 800 })).rejects.toThrow(
			"Recovery row exceeds verification page byte budget",
		);
		expect(checkpoint(db)).toEqual(WAL_RELEASED);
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

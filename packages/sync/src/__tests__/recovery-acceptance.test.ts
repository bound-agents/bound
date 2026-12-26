import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	clearSyncRecoveryPeer,
	createChangeLogEntry,
	getChangeLogHlcFloor,
	insertRow,
	raiseChangeLogHlcFloor,
	resetSyncRecoveryTimeout,
	setSyncRecoveryVerificationFailure,
} from "@bound/core";
import { getPeerCursor, updatePeerCursor } from "../peer-cursor.js";
import { createRecoveryAcceptance } from "../recovery-acceptance.js";
import { getRecoveryObligation } from "../recovery-obligation.js";
import { DIGEST_VERSION, verifyRecoverySnapshot } from "../recovery-state.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";

const PEER = "spoke";
const OLD = "2026-01-01T00:00:00.000Z_0000_hub";
// Ahead of the actual wall clock; the counter also forces a timestamp carry.
const THROUGH = "2099-01-01T00:00:00.000Z_ffff_hub";

function gap(db: Database) {
	updatePeerCursor(db, PEER, { last_sent: OLD, last_confirmed: OLD, last_received: OLD });
	db.run("INSERT INTO change_log VALUES (?, 'users', 'missed', 'hub', ?, '{}')", [THROUGH, OLD]);
	expect(pruneWithRecoveryForTest(db, THROUGH, () => true).deleted).toBe(1);
	db.run("INSERT INTO sync_recovery_verification_failures VALUES (?, 'read-failed')", [PEER]);
}

function proof(db: Database) {
	return verifyRecoverySnapshot(db.filename, { peerSiteId: PEER });
}

function attempt(
	db: Database,
	snapshot = proof(db),
	options?: { ttlMs?: number; signal?: AbortSignal },
) {
	const local = createRecoveryAcceptance(db, PEER);
	const attemptId = local.issue(snapshot, options);
	const ack = {
		...snapshot.history.gap!,
		attemptId,
		digestVersion: DIGEST_VERSION,
		digest: snapshot.digest,
	};
	return { local, ack };
}

function expectPending(db: Database, through = THROUGH) {
	expect(getRecoveryObligation(db, PEER)?.pruned_through_hlc).toBe(through);
	expect(getPeerCursor(db, PEER)).toMatchObject({
		last_sent: OLD,
		last_confirmed: OLD,
		last_received: OLD,
	});
	expect(db.query("SELECT reason FROM sync_recovery_verification_failures").get()).toEqual({
		reason: "read-failed",
	});
}

function durableState(db: Database) {
	return {
		cursor: getPeerCursor(db, PEER),
		obligation: getRecoveryObligation(db, PEER),
		diagnostics: db.query("SELECT * FROM sync_recovery_verification_failures").all(),
		floor: getChangeLogHlcFloor(db),
		log: db.query("SELECT * FROM change_log ORDER BY hlc").all(),
	};
}

test("competing acceptors on separate connections can clear the exact gap only once", async () => {
	using wal = recoveryWalFixture();
	using db = wal.open("accept");
	using other = new Database(db.filename, { readwrite: true });
	gap(db);
	const a = attempt(db);
	const b = attempt(other);
	const results = await Promise.all([
		Promise.resolve().then(() => a.local.accept(a.ack)),
		Promise.resolve().then(() => b.local.accept(b.ack)),
	]);
	expect(results).toEqual(["accepted", "missing-obligation"]);
	expect(a.local.accept(a.ack)).toBe("stale-attempt");
	expect(b.local.accept(b.ack)).toBe("stale-attempt");
	expect(getRecoveryObligation(db, PEER)).toBeNull();
	expect(db.query("SELECT reason FROM sync_recovery_verification_failures").get()).toBeNull();
	expect(getPeerCursor(db, PEER)).toMatchObject({
		last_sent: THROUGH,
		last_confirmed: THROUGH,
		last_received: OLD,
	});
});

test("the receipt binds the peer, digest version, digest, and both endpoints", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("binding");
	gap(db);
	const { local, ack } = attempt(db);
	expect(local.accept({ ...ack, peerSiteId: "other" })).toBe("stale-attempt");
	expect(local.accept({ ...ack, digestVersion: "recovery-v1" })).toBe("digest-mismatch");
	expect(local.accept(ack)).toBe("stale-attempt");
	const b = attempt(db);
	expect(b.local.accept({ ...b.ack, digest: `${DIGEST_VERSION}:${"f".repeat(64)}` })).toBe(
		"digest-mismatch",
	);
	const c = attempt(db);
	expect(c.local.accept({ ...c.ack, first_missed_hlc: OLD })).toBe("gap-mismatch");
	const d = attempt(db);
	expect(d.local.accept({ ...d.ack, pruned_through_hlc: OLD })).toBe("gap-mismatch");
	expectPending(db);
});

test("an expired, cancelled or restarted attempt cannot clear the gap", async () => {
	using wal = recoveryWalFixture();
	const db = wal.open("restart");
	const filename = db.filename;
	let oldAck: ReturnType<typeof attempt>["ack"];
	try {
		gap(db);
		const expired = attempt(db, proof(db), { ttlMs: 1 });
		await Bun.sleep(10);
		expect(expired.local.accept(expired.ack)).toBe("stale-attempt");
		const controller = new AbortController();
		const cancelled = attempt(db, proof(db), { signal: controller.signal });
		controller.abort();
		expect(cancelled.local.accept(cancelled.ack)).toBe("stale-attempt");
		oldAck = attempt(db).ack;
	} finally {
		db.close();
	}
	using reopened = new Database(filename, { readwrite: true });
	expect(createRecoveryAcceptance(reopened, PEER).accept(oldAck)).toBe("stale-attempt");
	expectPending(reopened);
});

test("an operator reset invalidates an issued recovery receipt", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("receipt-reset");
	using operator = new Database(db.filename, { readwrite: true });
	gap(db);
	const { local, ack } = attempt(db);
	setSyncRecoveryVerificationFailure(operator, PEER, "deadline-exceeded");
	resetSyncRecoveryTimeout(operator, PEER, () => {});
	const before = durableState(db);
	const cursors = db.query("SELECT * FROM sync_state").all();
	expect(local.accept(ack)).toBe("stale-attempt");
	expect(durableState(db)).toEqual(before);
	expect(db.query("SELECT * FROM sync_state").all()).toEqual(cursors);
});

for (const epoch of [0, 3]) {
	test(`removal and re-add cannot revive a receipt from epoch ${epoch}`, () => {
		using wal = recoveryWalFixture();
		using db = wal.open("receipt-readd");
		gap(db);
		if (epoch) db.run("INSERT INTO sync_recovery_timeout_epochs VALUES (?, ?)", [PEER, epoch]);
		const { local, ack } = attempt(db);
		clearSyncRecoveryPeer(db, PEER);
		// Re-add the same identity and exact gap, with no timeout yet: the epoch is absent again.
		const before = durableState(db);
		expect(local.accept(ack)).toBe("stale-attempt");
		expect(durableState(db)).toEqual(before);
		expect(db.query("SELECT * FROM sync_recovery_timeout_epochs").all()).toEqual([]);
		const fresh = attempt(db);
		expect(fresh.local.accept(fresh.ack)).toBe("accepted");
	});
}

test("a gap widened after the snapshot invalidates the receipt", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("widened");
	gap(db);
	const { local, ack } = attempt(db);
	const newer = createChangeLogEntry(db, "users", "newer", "hub", {});
	expect(pruneWithRecoveryForTest(db, newer, () => true).deleted).toBe(1);
	expect(local.accept(ack)).toBe("gap-mismatch");
	expectPending(db, newer);
});

test("a write failure after obligation deletion rolls back every durable effect and consumes the receipt", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("rollback");
	gap(db);
	const { local, ack } = attempt(db);
	db.run(`CREATE TRIGGER fault BEFORE UPDATE OF last_confirmed ON sync_state BEGIN
		SELECT CASE WHEN EXISTS(SELECT 1 FROM sync_recovery_obligations) THEN RAISE(ABORT, 'order')
			ELSE RAISE(ABORT, 'injected cursor failure') END;
	END`);
	expect(() => local.accept(ack)).toThrow("injected cursor failure");
	expectPending(db);
	db.run("DROP TRIGGER fault");
	expect(local.accept(ack)).toBe("stale-attempt");
});

test("writes outside the proof stay above the checkpoint, including replayed remote writes and restart with an empty log", () => {
	using wal = recoveryWalFixture();
	const db = wal.open("floor");
	const filename = db.filename;
	try {
		gap(db);
		const snapshot = proof(db);
		expect(snapshot.history.latestRetainedHlc).toBeNull();
		const { local, ack } = attempt(db, snapshot);
		insertRow(
			db,
			"users",
			{ id: "late", display_name: "late", first_seen_at: OLD, modified_at: OLD },
			"hub",
		);
		const remote = createChangeLogEntry(db, "users", "remote", "third-peer", {}, OLD);
		expect(local.accept(ack)).toBe("accepted");
		const after = db
			.query("SELECT row_id FROM change_log WHERE hlc > ? AND site_id != ? ORDER BY hlc")
			.all(THROUGH, PEER);
		expect(after).toEqual([{ row_id: "late" }, { row_id: "remote" }]);
		expect(remote > THROUGH).toBe(true);
		db.run("DELETE FROM change_log");
	} finally {
		db.close();
	}
	using reopened = new Database(filename, { readwrite: true });
	expect(createChangeLogEntry(reopened, "users", "after-restart", "hub", {}) > THROUGH).toBe(true);
});

test("a floor installed after verification cannot retroactively cover unverified writes", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("late-floor");
	gap(db);
	const floor = db
		.query("DELETE FROM host_meta WHERE key = 'recovery_hlc_floor' RETURNING value")
		.get();
	expect(floor).toEqual({ value: THROUGH });
	const { local, ack } = attempt(db);
	const late = createChangeLogEntry(db, "users", "late", "hub", {});
	expect(late < THROUGH).toBe(true);
	db.run("INSERT INTO host_meta VALUES ('recovery_hlc_floor', ?)", [THROUGH]);
	expect(local.accept(ack)).toBe("unfenced-history");
	expectPending(db);
});

test("a floor present in the proof but missing at acceptance leaves durable state unchanged", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("missing-current-floor");
	gap(db);
	const snapshot = proof(db);
	expect(snapshot.history.hlcFloor).toBe(THROUGH);
	const { local, ack } = attempt(db, snapshot);
	expect(db.run("DELETE FROM host_meta WHERE key = 'recovery_hlc_floor'").changes).toBe(1);
	const before = durableState(db);
	expect(before.floor).toBeNull();
	expect(local.accept(ack)).toBe("unfenced-history");
	expect(durableState(db)).toEqual(before);
});

test("a cursor already ahead is neither rewound nor allowed to skip the retained suffix", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("ahead");
	gap(db);
	const { local, ack } = attempt(db);
	const ahead = createChangeLogEntry(db, "users", "late", "hub", {});
	db.run("UPDATE sync_state SET last_sent = ?", [ahead]);
	expect(local.accept(ack)).toBe("cursor-ahead");
	expect(getPeerCursor(db, PEER)).toMatchObject({ last_sent: ahead, last_confirmed: OLD });
	expect(getRecoveryObligation(db, PEER)?.pruned_through_hlc).toBe(THROUGH);
});

test("last_confirmed alone ahead of the proof refuses acceptance without changing durable state", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("confirmed-ahead");
	gap(db);
	const { local, ack } = attempt(db);
	const ahead = createChangeLogEntry(db, "users", "late", "hub", {});
	expect(ahead > THROUGH).toBe(true);
	db.run("UPDATE sync_state SET last_confirmed = ? WHERE peer_site_id = ?", [ahead, PEER]);
	const before = durableState(db);
	expect(before.cursor).toMatchObject({ last_sent: OLD, last_confirmed: ahead });
	expect(local.accept(ack)).toBe("cursor-ahead");
	expect(durableState(db)).toEqual(before);
});

test("the acceptance transaction cannot run under another writer's uncommitted obligation change", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("contended");
	using writer = new Database(db.filename, { readwrite: true });
	gap(db);
	const { local, ack } = attempt(db);
	db.exec("PRAGMA busy_timeout = 0");
	writer.exec("BEGIN IMMEDIATE");
	try {
		writer.run("DELETE FROM sync_recovery_obligations");
		expect(() => local.accept(ack)).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }));
	} finally {
		writer.exec("ROLLBACK");
	}
	expectPending(db);
	expect(local.accept(ack)).toBe("stale-attempt");
});

test("a malformed HLC cannot become a durable recovery floor", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("invalid-floor");
	gap(db);
	for (const invalid of [
		"not-an-hlc",
		"zzzz_0001_hub",
		"2099-01-01T00:00:00.000Z_gggg_hub",
		"2099-01-01T00:00:00.000Z_0001_",
	]) {
		expect(() => db.transaction(() => raiseChangeLogHlcFloor(db, invalid)).immediate()).toThrow(
			"Invalid recovery HLC floor",
		);
		expect(getChangeLogHlcFloor(db)).toBe(THROUGH);
	}
});

test("a locally constructed proof for a different peer cannot issue a receipt", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("wrong-peer-proof");
	gap(db);
	const acceptor = createRecoveryAcceptance(db, "other");
	expect(() => acceptor.issue(proof(db))).toThrow("authenticated peer");
	expectPending(db);
});

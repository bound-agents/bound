import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	clearSyncRecoveryRetry,
	finishSyncRecoveryReceipt,
	getSyncRecoveryRetryDelay,
	getSyncRecoveryVerificationFailure,
	hasSyncRecoveryObligation,
	listSyncRecoveryObligations,
	listSyncRecoveryRetryLines,
	listSyncRecoveryVerificationFailures,
	recordSyncRecoveryRetry,
	reserveSyncRecoveryReceipt,
	setSyncRecoveryVerificationFailure,
} from "../repositories/sync-state";
import { applySchema } from "../schema";

const peer = "peer-a";
const other = "peer-b";
const gap = {
	first_missed_hlc: "2026-01-01T00:00:00.000Z_0000_hub",
	pruned_through_hlc: "2026-01-01T00:00:00.000Z_0001_hub",
};
const wider = { ...gap, pruned_through_hlc: "2026-01-01T00:00:00.000Z_0002_hub" };
let db: Database;

function addGap(site: string) {
	db.run("INSERT INTO sync_recovery_obligations VALUES (?, ?, ?)", [
		site,
		gap.first_missed_hlc,
		gap.pruned_through_hlc,
	]);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	addGap(other);
	addGap(peer);
});

afterEach(() => db.close());

test("retry backoff saturates per peer and status never reanchors it", () => {
	const now = 100_000;
	for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
		recordSyncRecoveryRetry(db, peer, gap, "digest-mismatch", now);
		expect(getSyncRecoveryRetryDelay(db, peer, now)).toBe(delay);
		expect(getSyncRecoveryRetryDelay(db, peer, now + delay)).toBe(0);
	}
	expect(getSyncRecoveryRetryDelay(db, other, now)).toBe(0);
	expect(listSyncRecoveryRetryLines(db, now - 5_000).get(peer)).toBe(
		"recovery verification failed: digest-mismatch (7+ consecutive failures; retry in 60000 ms)",
	);
	expect(getSyncRecoveryRetryDelay(db, peer, now + 1_000)).toBe(59_000);
	expect(getSyncRecoveryRetryDelay(db, peer, now - 5_000)).toBe(60_000);
	expect(getSyncRecoveryRetryDelay(db, peer, now - 4_000)).toBe(59_000);
	expect(listSyncRecoveryRetryLines(db, now + 60_000).get(peer)).toContain("retry available");
});

test("receipt settlement charges once at reconnect or expiry; releasing does not charge", () => {
	expect(reserveSyncRecoveryReceipt(db, peer, gap, 1_000)).toBe(true);
	expect(reserveSyncRecoveryReceipt(db, peer, gap, 1_001)).toBe(false);
	expect(listSyncRecoveryRetryLines(db, 1_001).size).toBe(0);
	expect(getSyncRecoveryRetryDelay(db, peer, 2_000)).toBe(1_000);
	finishSyncRecoveryReceipt(db, peer, gap, 2_001);
	expect(getSyncRecoveryRetryDelay(db, peer, 2_001)).toBe(999);
	expect(listSyncRecoveryRetryLines(db, 2_001).get(peer)).toContain("1 consecutive failure;");

	expect(reserveSyncRecoveryReceipt(db, peer, gap, 3_000)).toBe(true);
	finishSyncRecoveryReceipt(db, peer, gap, null);
	expect(getSyncRecoveryRetryDelay(db, peer, 3_000)).toBe(0);
	expect(reserveSyncRecoveryReceipt(db, peer, gap, 4_000)).toBe(true);
	expect(getSyncRecoveryRetryDelay(db, peer, 34_500)).toBe(1_500);
	expect(getSyncRecoveryRetryDelay(db, peer, 35_000)).toBe(1_000);
});

test("gap changes and scoped clears do not carry a retry forward or affect another peer", () => {
	recordSyncRecoveryRetry(db, peer, gap, "read-failed", 1_000);
	recordSyncRecoveryRetry(db, other, gap, "read-failed", 1_000);
	expect(reserveSyncRecoveryReceipt(db, peer, gap, 2_000)).toBe(true);
	clearSyncRecoveryRetry(db, peer, wider);
	expect(reserveSyncRecoveryReceipt(db, peer, gap, 2_001)).toBe(false);

	db.run("UPDATE sync_recovery_obligations SET pruned_through_hlc = ? WHERE peer_site_id = ?", [
		wider.pruned_through_hlc,
		peer,
	]);
	finishSyncRecoveryReceipt(db, peer, gap, 2_100);
	recordSyncRecoveryRetry(db, peer, gap, "read-failed", 2_100);
	expect(reserveSyncRecoveryReceipt(db, peer, gap, 2_100)).toBe(false);
	expect(getSyncRecoveryRetryDelay(db, peer, 2_100)).toBe(0);
	recordSyncRecoveryRetry(db, peer, wider, "read-failed", 2_100);
	expect(getSyncRecoveryRetryDelay(db, peer, 2_100)).toBe(1_000);
	clearSyncRecoveryRetry(db, peer, wider);
	expect(getSyncRecoveryRetryDelay(db, peer, 2_100)).toBe(0);
	expect(getSyncRecoveryRetryDelay(db, other, 1_100)).toBe(900);
	clearSyncRecoveryRetry(db, other);
	expect(getSyncRecoveryRetryDelay(db, other, 1_100)).toBe(0);
	expect(hasSyncRecoveryObligation(db, peer)).toBe(true);
});

test("obligation and deadline diagnostics are separate from retry status", () => {
	expect(hasSyncRecoveryObligation(db)).toBe(true);
	expect(hasSyncRecoveryObligation(db, "unknown")).toBe(false);
	expect(listSyncRecoveryObligations(db)).toEqual([
		{ peer_site_id: peer, first_missed_hlc: gap.first_missed_hlc },
		{ peer_site_id: other, first_missed_hlc: gap.first_missed_hlc },
	]);
	setSyncRecoveryVerificationFailure(db, peer, "deadline-exceeded");
	expect(getSyncRecoveryVerificationFailure(db, peer)).toBe("deadline-exceeded");
	expect(listSyncRecoveryVerificationFailures(db)).toEqual([
		{ peer_site_id: peer, reason: "deadline-exceeded" },
	]);
	expect(listSyncRecoveryRetryLines(db).size).toBe(0);
	setSyncRecoveryVerificationFailure(db, peer, null);
	expect(getSyncRecoveryVerificationFailure(db, peer)).toBeNull();
	using olderDb = new Database(":memory:");
	expect(listSyncRecoveryVerificationFailures(olderDb)).toEqual([]);
	expect(listSyncRecoveryRetryLines(olderDb).size).toBe(0);
});

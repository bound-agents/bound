import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	clearSyncRecoveryPeer,
	recordSyncRecoveryRetry,
	resetSyncRecoveryTimeout,
	setSyncRecoveryVerificationFailure,
} from "@bound/core";
import { createRecoverySession, type RecoveryProofReply } from "../recovery-session.js";
import { DIGEST_VERSION, type RecoveryVerification } from "../recovery-state.js";
import { RecoveryVerificationError } from "../recovery-verification.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";

const peer = "spoke";
const through = "2026-01-01T00:00:00.000Z_0000_hub";
const gap = { peerSiteId: peer, first_missed_hlc: through, pruned_through_hlc: through };
const digest = `${DIGEST_VERSION}:${"a".repeat(64)}`;
const proof: RecoveryVerification = {
	digest,
	history: { gap, hlcFloor: through, latestRetainedHlc: null },
};

const cases = [
	["deadline-exceeded", "verification-failed", false],
	["matching proof", "verification-failed", false],
	["read-failed", "verification-failed", true],
	["parent-stalled", "verification-failed", true],
	["clock-expired", "verification-failed", true],
	["startup-timeout", "verification-failed", true],
	["digest-mismatch", "digest-mismatch", true],
] as const;

for (const [outcome, status, chargeRetry] of cases) {
	test(`recovery session handles ${outcome} after an operator reset`, async () => {
		using wal = recoveryWalFixture();
		using db = wal.open("hub");
		using operator = new Database(db.filename, { readwrite: true });
		db.run("INSERT INTO sync_recovery_obligations VALUES (?, ?, ?)", [peer, through, through]);
		recordSyncRecoveryRetry(db, peer, gap, "cancelled", 100);
		const started = Promise.withResolvers<void>();
		const reader = Promise.withResolvers<RecoveryVerification>();
		const replies: RecoveryProofReply[] = [];
		const failures: string[] = [];
		const session = createRecoverySession({
			db,
			peerSiteId: peer,
			verify: () => {
				started.resolve();
				return reader.promise;
			},
			isCurrent: () => true,
			credentialsCurrent: () => true,
			onCredentialsChanged: () => () => {},
			now: () => 1_000,
			onAccountingError: () => {
				throw new Error("unexpected accounting error");
			},
			onVerificationFailed: (code) => failures.push(code),
			send: (reply) => (replies.push(reply), true),
			resume: () => {
				throw new Error("unexpected resume");
			},
		});
		const pending = session.verify({ ...gap, digest, digestVersion: DIGEST_VERSION });
		await started.promise;
		setSyncRecoveryVerificationFailure(operator, peer, "deadline-exceeded");
		resetSyncRecoveryTimeout(operator, peer, () => {});
		const thrown = outcome !== "matching proof" && outcome !== "digest-mismatch";
		if (thrown) {
			reader.reject(new RecoveryVerificationError(outcome, "test"));
		} else if (outcome === "digest-mismatch") {
			reader.resolve({ ...proof, digest: `${DIGEST_VERSION}:${"b".repeat(64)}` });
		} else {
			reader.resolve(proof);
		}
		await pending;
		expect(failures).toEqual(thrown ? [outcome] : []);
		expect(db.query("SELECT * FROM sync_recovery_retry").all()).toEqual([
			{
				peer_site_id: peer,
				first_missed_hlc: through,
				pruned_through_hlc: through,
				reason: !chargeRetry ? "cancelled" : thrown ? "read-failed" : outcome,
				failure_count: chargeRetry ? 2 : 1,
				failed_at_ms: chargeRetry ? 1_000 : 100,
				receipt_started_at_ms: null,
			},
		]);
		expect(db.query("SELECT reason FROM sync_recovery_verification_failures").get()).toBeNull();
		expect(replies).toEqual([{ kind: "result", status }]);
	});
}

for (const outcome of ["matching proof", "deadline-exceeded"] as const) {
	test(`membership nonce fences ${outcome} after removal and re-add with no timeout epoch`, async () => {
		using wal = recoveryWalFixture();
		using db = wal.open("hub");
		db.run("INSERT INTO sync_recovery_obligations VALUES (?, ?, ?)", [peer, through, through]);
		const reader = Promise.withResolvers<RecoveryVerification>();
		const replies: RecoveryProofReply[] = [];
		const session = createRecoverySession({
			db,
			peerSiteId: peer,
			verify: () => reader.promise,
			isCurrent: () => true,
			credentialsCurrent: () => true,
			onCredentialsChanged: () => () => {},
			now: () => 1000,
			onAccountingError: () => {
				throw new Error("unexpected accounting error");
			},
			onVerificationFailed: () => {},
			send: (reply) => (replies.push(reply), true),
			resume: () => {
				throw new Error("unexpected resume");
			},
		});
		const pending = session.verify({ ...gap, digest, digestVersion: DIGEST_VERSION });
		// Deliberately leave the same exact gap and report current trust after re-add:
		// only the membership nonce, not the timeout epoch or socket predicate, fences this result.
		clearSyncRecoveryPeer(db, peer);
		expect(db.query("SELECT * FROM sync_recovery_timeout_epochs").all()).toEqual([]);
		if (outcome === "matching proof") reader.resolve(proof);
		else reader.reject(new RecoveryVerificationError("deadline-exceeded", "test"));
		expect(await pending).toBe(false);
		expect(replies).toEqual([{ kind: "result", status: "verification-failed" }]);
		expect(db.query("SELECT * FROM sync_recovery_retry").all()).toEqual([]);
		expect(db.query("SELECT * FROM sync_recovery_verification_failures").all()).toEqual([]);
		expect(db.query("SELECT peer_site_id FROM sync_recovery_obligations").all()).toEqual([
			{ peer_site_id: peer },
		]);
		session.abort("shutdown");
	});
}

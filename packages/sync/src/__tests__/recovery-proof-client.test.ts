import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	applySchema,
	getSyncRecoveryVerificationFailure,
	resetSyncRecoveryTimeout,
	setSyncRecoveryVerificationFailure,
} from "@bound/core";
import { startRecoveryProofClient } from "../recovery-proof-client.js";
import type { RecoveryProofRequest } from "../recovery-session.js";
import type { RecoveryVerification } from "../recovery-state.js";
import { RecoveryVerificationError } from "../recovery-verification.js";

const gap = { first_missed_hlc: "first", pruned_through_hlc: "through" };
const proof = { digest: `recovery-v2:${"a".repeat(64)}` } as RecoveryVerification;

function fixture() {
	const db = new Database(":memory:");
	applySchema(db);
	let ready = true;
	let current = true;
	let verifies = 0;
	let acceptsSends = true;
	const sent: RecoveryProofRequest[] = [];
	const statuses: string[] = [];
	const timers = new Set<{ run: () => void; ms: number }>();
	const admission: (boolean | "request")[] = [];
	let verify: () => Promise<RecoveryVerification> = async () => proof;
	const client = startRecoveryProofClient({
		db,
		hub: "hub",
		siteId: "spoke",
		gap,
		current: () => current,
		outboundReady: () => ready,
		verify: async () => {
			verifies++;
			return verify();
		},
		send: (request) => {
			sent.push(request);
			return acceptsSends;
		},
		status: (status) => statuses.push(status),
		admissionRequest: () => admission.push("request"),
		admissionWaiting: (waiting) => admission.push(waiting),
		schedule(run, ms) {
			const timer = { run, ms };
			timers.add(timer);
			return () => {
				timers.delete(timer);
			};
		},
	});
	return {
		db,
		client,
		sent,
		statuses,
		timers,
		admission,
		get verifies() {
			return verifies;
		},
		setReady(value: boolean) {
			ready = value;
		},
		invalidate() {
			current = false;
			client.stop();
		},
		refuseSend() {
			acceptsSends = false;
		},
		verifyWith(value: typeof verify) {
			verify = value;
		},
		tick() {
			const timer = [...timers].sort((a, b) => a.ms - b.ms)[0]!;
			timers.delete(timer);
			timer.run();
		},
		[Symbol.dispose]() {
			client.stop();
			db.close();
		},
	};
}
async function flush() {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

test("pending outbound writes prevent even a local snapshot; ack releases one proof", async () => {
	using f = fixture();
	f.setReady(false);
	await flush();
	expect(f.verifies).toBe(0);
	expect(f.sent).toHaveLength(0);
	f.setReady(true);
	f.tick();
	await flush();
	expect(f.verifies).toBe(1);
	expect(f.sent.map((x) => x.kind)).toEqual(["verify"]);
	f.client.receive({ kind: "receipt", attemptId: "receipt" });
	f.client.receive({ kind: "receipt", attemptId: "duplicate" });
	expect(f.sent.map((x) => x.kind)).toEqual(["verify", "accept"]);
	f.client.receive({ kind: "result", status: "accepted" });
	await f.client.work;
	expect(f.statuses).toEqual(["waiting", "accepted"]);
	expect(f.timers.size).toBe(0);
});

for (const [status, expected] of [
	["digest-mismatch", "proof-digest-mismatch"],
	["verification-blocked", "proof-blocked"],
	["verification-failed", "proof-refused"],
	["gap-mismatch", "proof-refused"],
	["stale-attempt", "proof-refused"],
] as const) {
	test(`proof ${status} is terminal without another snapshot or retry timer`, async () => {
		using f = fixture();
		await flush();
		f.client.receive({ kind: "result", status });
		await f.client.work;
		expect(f.verifies).toBe(1);
		expect(f.sent).toHaveLength(1);
		expect(f.timers.size).toBe(0);
		expect(f.statuses.at(-1)).toBe(expected);
	});
}

test("busy admission can outlast several reader budgets without consuming the proof deadline", async () => {
	using f = fixture();
	await flush();
	for (let i = 0; i < 200; i++) {
		f.client.receive({ kind: "result", status: "verification-busy" });
		// Only the capped retry is armed while another peer owns the reader.
		expect(f.timers.size).toBe(1);
		expect([...f.timers][0]!.ms).toBeLessThanOrEqual(2_000);
		expect(f.admission.slice(-3)).toEqual([false, "request", true]);
		f.tick();
		await flush();
	}
	expect(f.verifies).toBe(1);
	f.client.receive({ kind: "receipt", attemptId: "after-queue" });
	f.client.receive({ kind: "result", status: "accepted" });
	await f.client.work;
	expect(f.statuses.at(-1)).toBe("accepted");
	expect(f.timers.size).toBe(0);
});

test("durable backoff is admission wait, not a running verifier", async () => {
	using f = fixture();
	await flush();
	f.client.receive({ kind: "result", status: "verification-backoff", retryAfterMs: 60_000 });
	expect([...f.timers].map((t) => t.ms)).toEqual([60_000]);
	f.tick();
	await flush();
	expect(f.verifies).toBe(1);
	// An unanswered request still has a finite reply deadline.
	const deadline = [...f.timers][0]!;
	f.timers.delete(deadline);
	deadline.run();
	await f.client.work;
	expect(f.statuses.at(-1)).toBe("proof-timeout");
	expect(f.timers.size).toBe(0);
});

test("refused acceptance is not resent and never announces acceptance", async () => {
	using f = fixture();
	await flush();
	f.refuseSend();
	f.client.receive({ kind: "receipt", attemptId: "once" });
	await f.client.work;
	expect(f.statuses.at(-1)).toBe("send-refused");
	expect(f.sent).toHaveLength(2);
	expect(f.timers.size).toBe(0);
});

test("shutdown waits for the cancelled verifier to reap and cannot send its result", async () => {
	using f = fixture();
	const pending = Promise.withResolvers<RecoveryVerification>();
	f.verifyWith(() => pending.promise);
	await flush();
	f.invalidate();
	let done = false;
	void f.client.work.then(() => {
		done = true;
	});
	await flush();
	expect(done).toBe(false);
	pending.resolve(proof);
	await f.client.work;
	expect(f.sent).toHaveLength(0);
	expect(f.timers.size).toBe(0);
});

test("local verifier timeout survives reconnect until the existing operator reset", async () => {
	using f = fixture();
	f.verifyWith(async () => {
		throw new RecoveryVerificationError("deadline-exceeded", "test");
	});
	await f.client.work;
	expect(getSyncRecoveryVerificationFailure(f.db, "hub")).toBe("deadline-exceeded");
	expect(f.statuses.at(-1)).toBe("proof-local-deadline");
	let scans = 0;
	const reconnect = () =>
		startRecoveryProofClient({
			db: f.db,
			hub: "hub",
			siteId: "spoke",
			gap,
			current: () => true,
			outboundReady: () => true,
			verify: async () => {
				scans++;
				return proof;
			},
			send: () => true,
			status: () => {},
		});
	const blocked = reconnect();
	await blocked.work;
	expect(scans).toBe(0);
	resetSyncRecoveryTimeout(f.db, "hub", () => {});
	const resumed = reconnect();
	await flush();
	expect(scans).toBe(1);
	resumed.stop();
	await resumed.work;
});

test("operator reset invalidates a local snapshot still in flight", async () => {
	using f = fixture();
	const pending = Promise.withResolvers<RecoveryVerification>();
	f.verifyWith(() => pending.promise);
	await flush();
	setSyncRecoveryVerificationFailure(f.db, "hub", "deadline-exceeded");
	resetSyncRecoveryTimeout(f.db, "hub", () => {});
	pending.resolve(proof);
	await flush();
	expect(f.sent).toHaveLength(0);
	expect(f.statuses.at(-1)).toBe("proof-refused");
	await f.client.work;
});

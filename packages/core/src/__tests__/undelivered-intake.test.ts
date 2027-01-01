/** #995: which relayed platform messages the sending host may take back and run itself. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cancelQueuedWork, cancelWorkBefore } from "../dispatch";
import {
	acknowledgeDurableWorkTransfer,
	beginDurableWorkTransfer,
	claimLocalDurableWork,
	deadLetterExpiredDurableWork,
	INTAKE_AWAITING_SYNC_LAST_ERROR,
	insertDurableWork,
	parkIntakeAwaitingSync,
	reclassifyTransferExhaustedDeadLetters,
	redriveDeadLetterDurableWork,
	reopenIntakeAwaitingSync,
	restartIntakeTransferWait,
	TRANSFER_EXHAUSTED_LAST_ERROR,
	takeUndeliveredIntake,
} from "../durable-work";
import { getDurableWork } from "../repositories/durable-work";
import { createCoreTestDb } from "./test-database";

const PEER = "site-peer";
const REASON = "taken";
const NOW = "2026-01-01T01:00:00.000Z";
const ago = (seconds: number) => new Date(Date.parse(NOW) - seconds * 1000).toISOString();
const SENT_SINCE = ago(15 * 60);

let db: Database;
beforeEach(() => {
	db = createCoreTestDb();
	db.run(
		`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted)
		 VALUES ('t', 'u', 'platform', 'here', ?, ?, ?, 0)`,
		[NOW, NOW, NOW],
	);
});
afterEach(() => {
	db.close();
});

interface Seed {
	kind?: string;
	state?: string;
	/** Age of the message; null leaves the thread without the message row. */
	sentAt?: string | null;
	createdAt?: string;
	expiresAt?: string;
	claimedAt?: string;
	error?: string;
	failedAt?: string;
}

function seed(id: string, options: Seed = {}): void {
	const sentAt = options.sentAt === undefined ? ago(6 * 60) : options.sentAt;
	if (sentAt !== null) {
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
			 VALUES (?, 't', 'developer', '[]', ?, ?, 'here', 0)`,
			[`m-${id}`, sentAt, sentAt],
		);
	}
	insertDurableWork(db, {
		id,
		target_site_id: PEER,
		kind: options.kind ?? "intake",
		payload: JSON.stringify({ thread_id: "t", message_id: `m-${id}` }),
		idempotency_key: `key:${id}`,
		expires_at: options.expiresAt ?? ago(60),
	});
	const claimed = options.state === "processing" || options.state === "transferring";
	db.run(
		`UPDATE durable_work SET claim_state = ?, created_at = ?, claim_token = ?, claimed_at = ?,
		 last_error = ?, dead_lettered_at = ? WHERE id = ?`,
		[
			options.state ?? "pending",
			options.createdAt ?? ago(6 * 60),
			claimed ? "token" : null,
			claimed ? (options.claimedAt ?? ago(120)) : null,
			options.error ?? null,
			options.failedAt ?? null,
			id,
		],
	);
}

const take = (now = NOW) =>
	takeUndeliveredIntake(db, REASON, SENT_SINCE, now)
		.map((row) => row.id)
		.sort();
const dead = (error: string, failedAt = ago(30)): Seed => ({
	state: "dead_letter",
	error,
	failedAt,
	expiresAt: "2026-01-08T00:00:00.000Z",
});

describe("takeUndeliveredIntake", () => {
	it("takes expired and unacknowledged relays once, and keeps them as dead letters", () => {
		seed("pending");
		seed("transferring", { state: "transferring" });
		seed("expired", dead("expired"));
		seed("exhausted", dead(TRANSFER_EXHAUSTED_LAST_ERROR));

		expect(take()).toEqual(["exhausted", "expired", "pending", "transferring"]);
		expect(getDurableWork(db, "transferring")).toMatchObject({
			claim_state: "dead_letter",
			claim_token: null,
			claimed_at: null,
			last_error: REASON,
			dead_lettered_at: NOW,
			expires_at: "2026-01-08T01:00:00.000Z",
		});
		// The time of the first failure is kept.
		expect(getDurableWork(db, "expired")?.dead_lettered_at).toBe(ago(30));
		expect(take()).toEqual([]);
	});

	it("leaves live relays, finished or running rows, other failures and other kinds", () => {
		const live = "2026-01-01T01:01:00.000Z";
		seed("live-pending", { expiresAt: live });
		seed("live-transfer", { state: "transferring", expiresAt: live });
		seed("processing", { state: "processing" });
		seed("consumed", { state: "consumed" });
		seed("failed", dead("handler threw"));
		seed("tool", { kind: "tool_call" });
		expect(take()).toEqual([]);
		expect(getDurableWork(db, "failed")?.last_error).toBe("handler threw");
	});

	it("leaves an expired row that was just sent, so its acknowledgement still retires it", () => {
		seed("sent", { expiresAt: ago(1) });
		const token = beginDurableWorkTransfer(db, "sent") as string;
		db.run("UPDATE durable_work SET claimed_at = ? WHERE id = 'sent'", [ago(5)]);

		deadLetterExpiredDurableWork(db, NOW);
		expect(take()).toEqual([]);
		expect(acknowledgeDurableWorkTransfer(db, "sent", token)).toBe(true);
		expect(getDurableWork(db, "sent")).toBeNull();
	});

	it("takes the row once the acknowledgement is overdue, and ignores a later one", () => {
		seed("sent", { state: "transferring", claimedAt: ago(5) });
		const later = "2026-01-01T01:00:25.000Z";
		expect(take(later)).toEqual(["sent"]);
		expect(acknowledgeDurableWorkTransfer(db, "sent", "token")).toBe(false);
		expect(getDurableWork(db, "sent")?.last_error).toBe(REASON);
	});

	it("lets the expiry sweep dead-letter an overdue transfer, which is then taken", () => {
		seed("sent", { state: "transferring", claimedAt: ago(30) });
		expect(deadLetterExpiredDurableWork(db, NOW)).toBe(1);
		expect(take()).toEqual(["sent"]);
	});

	it("still expires a just-sent transfer of another kind", () => {
		seed("tool", { kind: "tool_call", state: "transferring", claimedAt: ago(5) });
		expect(deadLetterExpiredDurableWork(db, NOW)).toBe(1);
	});

	it("is not sent again by the reconnect redrive once taken", () => {
		seed("taken", dead(TRANSFER_EXHAUSTED_LAST_ERROR));
		expect(take()).toEqual(["taken"]);
		expect(reclassifyTransferExhaustedDeadLetters(db, PEER, 15 * 60_000, NOW)).toBe(0);
	});

	it("is not taken while the reconnect redrive is sending it again", () => {
		seed("redriven", { ...dead(TRANSFER_EXHAUSTED_LAST_ERROR), expiresAt: "2026-01-08T00:00:00Z" });
		expect(reclassifyTransferExhaustedDeadLetters(db, PEER, 15 * 60_000, NOW)).toBe(1);
		expect(take()).toEqual([]);
	});

	it("gives a redriven relay a fresh deadline, and leaves other kinds alone (#1001)", () => {
		seed("redriven", dead(TRANSFER_EXHAUSTED_LAST_ERROR));
		seed("tool", { ...dead(TRANSFER_EXHAUSTED_LAST_ERROR), kind: "tool_call" });
		expect(reclassifyTransferExhaustedDeadLetters(db, PEER, 15 * 60_000, NOW)).toBe(2);
		expect(getDurableWork(db, "redriven")?.expires_at).toBe("2026-01-01T01:05:00.000Z");
		expect(getDurableWork(db, "tool")?.expires_at).toBe("2026-01-08T00:00:00.000Z");
		expect(take("2026-01-01T01:05:00.000Z")).toEqual(["redriven"]);
	});

	it("can take an operator's redrive once that relay expires too (#1001)", () => {
		seed("failed", dead("handler threw"));
		expect(redriveDeadLetterDurableWork(db, "failed", ago(1))).toBe(true);
		deadLetterExpiredDurableWork(db, NOW);
		expect(take()).toEqual(["failed"]);
	});

	it("waits again after a resend, but not without end (#1001)", () => {
		seed("resent", { state: "transferring", expiresAt: ago(60) });
		seed("flapping", { state: "transferring", expiresAt: ago(121) });
		expect(restartIntakeTransferWait(db, ["resent", "flapping"], NOW)).toBe(1);
		expect(take()).toEqual(["flapping"]);
		expect(take("2026-01-01T01:00:30.000Z")).toEqual(["resent"]);
	});

	it("judges age by the message, however recently the relay failed", () => {
		const old = ago(3 * 60 * 60);
		seed("old-pending", { sentAt: old });
		seed("old-transfer", { sentAt: old, state: "transferring" });
		seed("old-expired", { ...dead("expired"), sentAt: old });
		seed("old-exhausted", { ...dead(TRANSFER_EXHAUSTED_LAST_ERROR), sentAt: old });
		seed("at-limit", { sentAt: SENT_SINCE });
		expect(take()).toEqual(["at-limit"]);
		expect(getDurableWork(db, "old-expired")?.last_error).toBe("expired");
		expect(db.query("SELECT deleted FROM messages WHERE id = 'm-old-expired'").get()).toEqual({
			deleted: 0,
		});
	});

	it("leaves a relay whose message or thread is not here yet (#1001)", () => {
		seed("no-message", { sentAt: null });
		seed("held", { ...dead(INTAKE_AWAITING_SYNC_LAST_ERROR), sentAt: null });
		expect(take()).toEqual([]);
		seed("no-thread");
		seed("held-no-thread", dead(INTAKE_AWAITING_SYNC_LAST_ERROR));
		db.run("UPDATE threads SET id = 'other'");
		expect(take()).toEqual([]);
		db.run("UPDATE threads SET id = 't', deleted = 1");
		expect(take()).toEqual(["held-no-thread", "no-thread"]);
	});

	it("parks a claimed row without charging the attempt, for its claim only (#1001)", () => {
		seed("held", { state: "processing" });
		db.run("UPDATE durable_work SET attempt_count = 2");
		expect(parkIntakeAwaitingSync(db, "held", "stale", NOW)).toBe(false);
		expect(parkIntakeAwaitingSync(db, "held", "token", NOW)).toBe(true);
		expect(getDurableWork(db, "held")).toMatchObject({
			claim_state: "dead_letter",
			claim_token: null,
			last_error: INTAKE_AWAITING_SYNC_LAST_ERROR,
			attempt_count: 1,
			dead_lettered_at: NOW,
			expires_at: "2026-01-08T01:00:00.000Z",
		});
	});

	it("reopens only named parked rows whose thread and message are here (#1001)", () => {
		seed("ready", dead(INTAKE_AWAITING_SYNC_LAST_ERROR));
		seed("unnamed", dead(INTAKE_AWAITING_SYNC_LAST_ERROR));
		seed("no-message", { ...dead(INTAKE_AWAITING_SYNC_LAST_ERROR), sentAt: null });
		seed("failed", dead("handler threw"));
		const ids = ["ready", "no-message", "failed"];
		db.run("UPDATE threads SET id = 'other'");
		expect(reopenIntakeAwaitingSync(db, ids, NOW)).toBe(0);
		db.run("UPDATE threads SET id = 't'");
		expect(reopenIntakeAwaitingSync(db, ids, NOW)).toBe(1);
		expect(reopenIntakeAwaitingSync(db, ids, NOW)).toBe(0);
		expect(getDurableWork(db, "ready")).toMatchObject({
			claim_state: "pending",
			last_error: null,
			dead_lettered_at: null,
			expires_at: "2026-01-01T01:05:00.000Z",
		});
		for (const id of ["unnamed", "no-message", "failed"]) {
			expect(getDurableWork(db, id)?.claim_state).toBe("dead_letter");
		}
	});

	it("claims the oldest row that is not named to be skipped (#1005)", () => {
		seed("first", { createdAt: ago(3) });
		seed("second", { createdAt: ago(2) });
		seed("third", { createdAt: ago(1) });
		expect(claimLocalDurableWork(db, PEER, "intake", ["first"])?.id).toBe("second");
		expect(claimLocalDurableWork(db, PEER, undefined, ["first"])?.id).toBe("third");
		expect(claimLocalDurableWork(db, PEER, "intake", ["first"])).toBeNull();
		expect(getDurableWork(db, "first")).toMatchObject({ claim_state: "pending", attempt_count: 0 });
		expect(claimLocalDurableWork(db, PEER, "intake")?.id).toBe("first");
	});
});

describe("a cancel and relayed intake (#1006)", () => {
	const LATER = "2026-01-01T01:00:10.000Z";
	const state = (id: string) => getDurableWork(db, id)?.claim_state;

	it("retires intake that reached this host before the cancel, in every state that can still run", () => {
		seed("pending", { expiresAt: LATER });
		seed("sending", { state: "transferring", expiresAt: LATER });
		seed("processing", { state: "processing" });
		seed("parked", { ...dead(INTAKE_AWAITING_SYNC_LAST_ERROR), sentAt: null });
		seed("expired", dead("expired"));
		seed("failed", dead("handler threw"));
		seed("tool", { kind: "tool_call", expiresAt: LATER });

		expect(cancelQueuedWork(db, "t").queued).toBe(5);
		for (const id of ["pending", "sending", "processing", "parked", "expired"]) {
			expect(state(id)).toBe("consumed");
		}
		expect(state("failed")).toBe("dead_letter");
		expect(state("tool")).toBe("pending");

		// Neither the sync wake nor the relay recovery brings one back.
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
			 VALUES ('m-parked', 't', 'developer', '[]', ?, ?, 'here', 0)`,
			[NOW, NOW],
		);
		expect(reopenIntakeAwaitingSync(db, ["parked"], NOW)).toBe(0);
		expect(take("2026-01-01T01:05:00.000Z")).toEqual([]);
		expect(claimLocalDurableWork(db, PEER, "intake")).toBeNull();
	});

	it("leaves intake of other threads and intake that arrived after a forwarded stop", () => {
		seed("before", { createdAt: ago(2), expiresAt: LATER });
		seed("after", { createdAt: ago(0), expiresAt: LATER });
		seed("other", { expiresAt: LATER });
		db.run(
			"UPDATE durable_work SET payload = json_set(payload, '$.thread_id', 'other') WHERE id = 'other'",
		);

		expect(cancelQueuedWork(db, "t", undefined, [], ago(1)).queued).toBe(1);
		expect(state("before")).toBe("consumed");
		expect(state("after")).toBe("pending");
		expect(state("other")).toBe("pending");
	});

	it("leaves another client's intake that arrived after a forwarded stop with a boundary", () => {
		seed("before", { createdAt: ago(2), expiresAt: LATER });
		seed("after", { createdAt: ago(0), expiresAt: LATER });
		cancelQueuedWork(db, "t", { client_id: "c", last_seq: 1 }, [], undefined, ago(1));
		expect(state("before")).toBe("consumed");
		expect(state("after")).toBe("pending");
	});

	it("retires it also when a later message has overtaken the cancel", () => {
		seed("pending", { expiresAt: LATER });
		seed("parked", { ...dead(INTAKE_AWAITING_SYNC_LAST_ERROR), sentAt: null });
		const boundary = { client_id: "c", last_seq: 1 };
		expect(cancelWorkBefore(db, "t", boundary, { rows: [], background: [] }).queued).toBe(2);
		expect(state("pending")).toBe("consumed");
		expect(state("parked")).toBe("consumed");
	});

	it("leaves intake that arrived after a forwarded stop that a later message overtook", () => {
		seed("before", { createdAt: ago(2), expiresAt: LATER });
		seed("after", { createdAt: ago(0), expiresAt: LATER });
		const boundary = { client_id: "c", last_seq: 1 };
		const older = { rows: [], background: [] };
		expect(cancelWorkBefore(db, "t", boundary, older, ago(1)).queued).toBe(1);
		expect(state("before")).toBe("consumed");
		expect(state("after")).toBe("pending");
		expect(claimLocalDurableWork(db, PEER, "intake")?.id).toBe("after");
	});
});

/** #995: which relayed platform messages the sending host may take back and run itself. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	acknowledgeDurableWorkTransfer,
	beginDurableWorkTransfer,
	deadLetterExpiredDurableWork,
	insertDurableWork,
	reclassifyTransferExhaustedDeadLetters,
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
		payload: JSON.stringify({ message_id: `m-${id}` }),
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

	it("falls back to the row's own age when the message is not here", () => {
		seed("recent", { sentAt: null });
		seed("old", { sentAt: null, createdAt: ago(3 * 60 * 60) });
		expect(take()).toEqual(["recent"]);
	});
});

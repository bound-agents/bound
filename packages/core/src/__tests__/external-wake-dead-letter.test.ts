import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import {
	beginDurableWorkTransfer,
	deadLetterDurableWork,
	deadLetterExpiredDurableWork,
	EXTERNAL_WAKE_SETTLED_LAST_ERROR,
	insertDurableWork,
	redriveDeadLetterDurableWork,
	sweepStaleTransferringDurableWork,
} from "../durable-work";
import { queueExternalWake, readExternalWakeSend } from "../external-wake-sends";
import { getDurableWork } from "../repositories/durable-work";
import { createCoreTestDb } from "./test-database";

let db: Database;
const ROUTE_HOST = "route-host";
const GATE = { hubSiteId: null, minVersion: "0.0.391" };

beforeEach(() => {
	db = createCoreTestDb();
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, 0, 1)",
		[ROUTE_HOST, ROUTE_HOST, "0.0.391", new Date().toISOString()],
	);
});

const row = (id = "wake-1") => ({
	id,
	target_site_id: ROUTE_HOST,
	kind: "notify_wakeup",
	payload: JSON.stringify({ thread_id: "t-1" }),
	idempotency_key: `notify:${id}`,
	expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
});
const queue = (id = "wake-1") =>
	expect(
		queueExternalWake(
			db,
			row(id),
			{ thread_id: "t-1", turn_kind: "message", owner_id: null },
			GATE,
		),
	).toBe(true);
const entry = (id = "wake-1") => readExternalWakeSend(db, id);
const afterExpiry = () => new Date(Date.now() + 10 * 60_000).toISOString();

describe("dead-letter settles the external wake record", () => {
	it("oversized on its first frame (proven unsent under the row's token) -> withdrawn", () => {
		queue();
		const token = beginDurableWorkTransfer(db, "wake-1") as string;
		expect(
			deadLetterDurableWork(db, "wake-1", "too large", undefined, { unsentToken: token }),
		).toBe(true);
		expect(getDurableWork(db, "wake-1")?.claim_state).toBe("dead_letter");
		expect(entry()).toMatchObject({ state: "withdrawn", transfer_token: null });
	});

	it("oversized with another token or after an earlier frame may have left -> uncertain", () => {
		queue();
		beginDurableWorkTransfer(db, "wake-1");
		expect(deadLetterDurableWork(db, "wake-1", "x", undefined, { unsentToken: "other" })).toBe(
			true,
		);
		expect(entry()?.state).toBe("uncertain");

		queue("wake-2");
		beginDurableWorkTransfer(db, "wake-2");
		sweepStaleTransferringDurableWork(db, 3, new Date(Date.now() + 60_000).toISOString());
		const second = beginDurableWorkTransfer(db, "wake-2") as string;
		expect(entry("wake-2")?.left_host).toBe(1);
		deadLetterDurableWork(db, "wake-2", "x", undefined, { unsentToken: second });
		expect(entry("wake-2")?.state).toBe("uncertain");
	});

	it("a dead-letter with no proof over `sending` -> uncertain (the frame may have left)", () => {
		queue();
		beginDurableWorkTransfer(db, "wake-1");
		expect(deadLetterDurableWork(db, "wake-1", "x")).toBe(true);
		expect(entry()).toMatchObject({ state: "uncertain", transfer_token: null });
	});

	it("expiry while still queued -> withdrawn", () => {
		queue();
		expect(deadLetterExpiredDurableWork(db, afterExpiry())).toBe(1);
		expect(entry()?.state).toBe("withdrawn");
	});

	it("expiry after a send (sending, left_host 0, own token) -> uncertain", () => {
		queue();
		const token = beginDurableWorkTransfer(db, "wake-1");
		expect(entry()).toMatchObject({ state: "sending", left_host: 0, transfer_token: token });
		expect(deadLetterExpiredDurableWork(db, afterExpiry())).toBe(1);
		expect(entry()?.state).toBe("uncertain");
	});

	it("attempts exhausted in the stale-transfer sweep -> uncertain", () => {
		queue();
		beginDurableWorkTransfer(db, "wake-1");
		db.run("UPDATE durable_work SET attempt_count = 3 WHERE id = 'wake-1'");
		expect(
			sweepStaleTransferringDurableWork(db, 3, new Date(Date.now() + 60_000).toISOString()),
		).toBe(1);
		expect(getDurableWork(db, "wake-1")?.claim_state).toBe("dead_letter");
		expect(entry()?.state).toBe("uncertain");
	});

	it.each(["withdrawn", "uncertain"])(
		"a redrive of a %s dead letter never sends it",
		(expected) => {
			queue();
			if (expected === "uncertain") beginDurableWorkTransfer(db, "wake-1");
			deadLetterExpiredDurableWork(db, afterExpiry());
			expect(entry()?.state).toBe(expected);
			expect(redriveDeadLetterDurableWork(db, "wake-1", null)).toBe(true);
			expect(beginDurableWorkTransfer(db, "wake-1")).toBeNull();
			expect(getDurableWork(db, "wake-1")).toMatchObject({
				claim_state: "dead_letter",
				last_error: EXTERNAL_WAKE_SETTLED_LAST_ERROR,
			});
			expect(entry()?.state).toBe(expected);
		},
	);

	it("a row with no send record dead-letters exactly as before", () => {
		insertDurableWork(db, row("plain"));
		const token = beginDurableWorkTransfer(db, "plain") as string;
		expect(deadLetterDurableWork(db, "plain", "x", undefined, { unsentToken: token })).toBe(true);
		expect(getDurableWork(db, "plain")).toMatchObject({
			claim_state: "dead_letter",
			last_error: "x",
		});
		expect(entry("plain")).toBeNull();
	});

	it("an already settled record keeps its state", () => {
		queue();
		db.run("UPDATE external_wake_sends SET state = 'refused' WHERE wake_id = 'wake-1'");
		deadLetterExpiredDurableWork(db, afterExpiry());
		expect(entry()?.state).toBe("refused");
	});
});

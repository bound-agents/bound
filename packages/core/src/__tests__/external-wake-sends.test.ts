import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import {
	acknowledgeDurableWorkTransfer,
	beginDurableWorkTransfer,
	deadLetterExpiredDurableWork,
	EXTERNAL_WAKE_SETTLED_LAST_ERROR,
	insertDurableWork,
	reclassifyTransferExhaustedDeadLetters,
	redriveDeadLetterDurableWork,
	rollbackUnsentDurableWorkTransfer,
	setDurableWorkEventBus,
	sweepStaleTransferringDurableWork,
	TRANSFER_EXHAUSTED_LAST_ERROR,
} from "../durable-work";
import {
	classifyExternalWake,
	EXTERNAL_WAKE_MIN_VERSION,
	externalWakePathSupported,
	queueExternalWake,
	readExternalWakeSend,
	withdrawExternalWake,
} from "../external-wake-sends";
import { getDurableWork } from "../repositories/durable-work";
import { createCoreTestDb } from "./test-database";

let db: Database;
const host = (siteId: string, version: string | null) =>
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, 0, 1)",
		[siteId, siteId, version, new Date().toISOString()],
	);

const ROUTE_HOST = "route-host";
/** Injected minimum: the shipped one is null until set on purpose. */
const MIN = "0.0.391";
const GATE = { hubSiteId: null, minVersion: MIN };
beforeEach(() => {
	db = createCoreTestDb();
	host(ROUTE_HOST, MIN);
});

const wake = (id = "wake-1") => ({
	row: {
		id,
		target_site_id: ROUTE_HOST,
		kind: "notify_wakeup",
		payload: JSON.stringify({ thread_id: "t-1", route_id: `${ROUTE_HOST}:agy:m` }),
		idempotency_key: `notify:${id}`,
		expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
	},
	send: { thread_id: "t-1", turn_kind: "message" as const, owner_id: null },
});

const state = (id = "wake-1") => readExternalWakeSend(db, id)?.state;
const queue = (id = "wake-1") => {
	const w = wake(id);
	expect(queueExternalWake(db, w.row, w.send, GATE)).toBe(true);
};

describe("external wake ledger: emit after commit", () => {
	afterEach(() => setDurableWorkEventBus(null));
	const listen = () => {
		const bus = new TypedEventEmitter();
		const seen: string[] = [];
		bus.on("durable_work:written", (event) => seen.push(event.id));
		setDurableWorkEventBus(bus);
		return seen;
	};

	it("emits nothing and stores nothing when an outer transaction rolls back", () => {
		const seen = listen();
		const w = wake();
		expect(() =>
			db.transaction(() => {
				expect(queueExternalWake(db, w.row, w.send, GATE)).toBe(true);
				throw new Error("outer rollback");
			})(),
		).toThrow("outer rollback");
		expect(seen).toEqual([]);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeSend(db, "wake-1")).toBeNull();
	});

	it("emits once after its own commit when no outer transaction is open", () => {
		const seen = listen();
		queue();
		expect(seen).toEqual(["wake-1"]);
	});
});

describe("external wake ledger: queue", () => {
	it("writes the durable_work row and the ledger entry together", () => {
		queue();
		expect(getDurableWork(db, "wake-1")?.claim_state).toBe("pending");
		expect(state()).toBe("queued");
		expect(classifyExternalWake(db, "wake-1")).toBe("not_accepted");
	});

	it("writes neither when the durable_work fence already exists", () => {
		const w = wake();
		insertDurableWork(db, { ...w.row, id: "other" });
		expect(queueExternalWake(db, w.row, w.send, GATE)).toBe(false);
		expect(readExternalWakeSend(db, "wake-1")).toBeNull();
	});

	it("rolls back the durable_work row when the ledger write fails", () => {
		const w = wake();
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, state, left_host, created_at, modified_at) VALUES ('wake-1', 't', 'message', 'queued', 0, 'x', 'x')",
		);
		expect(() => queueExternalWake(db, w.row, w.send, GATE)).toThrow();
		expect(getDurableWork(db, "wake-1")).toBeNull();
	});
});

describe("external wake ledger: transfer steps", () => {
	it("moves queued -> sending in the begin transaction, accepted on ack", () => {
		queue();
		const token = beginDurableWorkTransfer(db, "wake-1");
		expect(token).not.toBeNull();
		expect(readExternalWakeSend(db, "wake-1")).toMatchObject({
			state: "sending",
			transfer_token: token,
		});
		expect(classifyExternalWake(db, "wake-1")).toBe("uncertain");
		expect(acknowledgeDurableWorkTransfer(db, "wake-1", token as string)).toBe(true);
		expect(state()).toBe("accepted");
		expect(classifyExternalWake(db, "wake-1")).toBe("accepted");
	});

	it.each(["accepted", "withdrawn", "uncertain", "refused"] as const)(
		"dead-letters a row whose ledger entry is %s instead of sending it",
		(settled) => {
			queue();
			db.run("UPDATE external_wake_sends SET state = ? WHERE wake_id = 'wake-1'", [settled]);
			expect(beginDurableWorkTransfer(db, "wake-1")).toBeNull();
			expect(getDurableWork(db, "wake-1")).toMatchObject({
				claim_state: "dead_letter",
				last_error: EXTERNAL_WAKE_SETTLED_LAST_ERROR,
			});
			expect(readExternalWakeSend(db, "wake-1")).toMatchObject({
				state: settled,
				transfer_token: null,
			});
		},
	);

	it("an operator redrive of a settled wake ends dead-lettered again, never sent", () => {
		queue();
		db.run("UPDATE external_wake_sends SET state = 'uncertain' WHERE wake_id = 'wake-1'");
		expect(beginDurableWorkTransfer(db, "wake-1")).toBeNull();
		expect(redriveDeadLetterDurableWork(db, "wake-1", null)).toBe(true);
		expect(getDurableWork(db, "wake-1")?.claim_state).toBe("pending");
		expect(beginDurableWorkTransfer(db, "wake-1")).toBeNull();
		expect(getDurableWork(db, "wake-1")).toMatchObject({
			claim_state: "dead_letter",
			last_error: EXTERNAL_WAKE_SETTLED_LAST_ERROR,
		});
		expect(state()).toBe("uncertain");
		// The transfer-exhausted reclassify never reopens it.
		const now = new Date().toISOString();
		expect(reclassifyTransferExhaustedDeadLetters(db, ROUTE_HOST, 60_000, now)).toBe(0);
		expect(getDurableWork(db, "wake-1")?.claim_state).toBe("dead_letter");
	});

	it("rollback of an unsent first frame returns the entry to queued under the same token", () => {
		queue();
		const token = beginDurableWorkTransfer(db, "wake-1") as string;
		expect(rollbackUnsentDurableWorkTransfer(db, "wake-1", "other-token")).toBe(false);
		expect(state()).toBe("sending");
		expect(rollbackUnsentDurableWorkTransfer(db, "wake-1", token)).toBe(true);
		expect(readExternalWakeSend(db, "wake-1")).toMatchObject({
			state: "queued",
			transfer_token: null,
		});
		expect(classifyExternalWake(db, "wake-1")).toBe("not_accepted");
	});

	it("crash after begin (frame may have left): stale sweep resend keeps it uncertain even if the resend is rolled back", () => {
		queue();
		const first = beginDurableWorkTransfer(db, "wake-1") as string;
		const later = new Date(Date.now() + 60_000).toISOString();
		expect(sweepStaleTransferringDurableWork(db, 3, later)).toBe(1);
		expect(state()).toBe("sending");
		const second = beginDurableWorkTransfer(db, "wake-1") as string;
		expect(second).not.toBe(first);
		expect(readExternalWakeSend(db, "wake-1")).toMatchObject({ state: "sending", left_host: 1 });
		expect(rollbackUnsentDurableWorkTransfer(db, "wake-1", second)).toBe(true);
		expect(state()).toBe("sending");
		expect(classifyExternalWake(db, "wake-1")).toBe("uncertain");
		// A late ack for the first generation retires nothing.
		expect(acknowledgeDurableWorkTransfer(db, "wake-1", first)).toBe(false);
		expect(state()).toBe("sending");
	});

	it("an expired transfer stays uncertain, and a redriven dead letter is still uncertain", () => {
		queue();
		beginDurableWorkTransfer(db, "wake-1");
		const afterExpiry = new Date(Date.now() + 10 * 60_000).toISOString();
		expect(deadLetterExpiredDurableWork(db, afterExpiry)).toBe(1);
		expect(classifyExternalWake(db, "wake-1")).toBe("uncertain");
		expect(redriveDeadLetterDurableWork(db, "wake-1", null)).toBe(true);
		const token = beginDurableWorkTransfer(db, "wake-1") as string;
		rollbackUnsentDurableWorkTransfer(db, "wake-1", token);
		expect(classifyExternalWake(db, "wake-1")).toBe("uncertain");
	});

	it("a reclassified transfer-exhausted dead letter (attempt_count reset to 0) stays uncertain", () => {
		queue();
		beginDurableWorkTransfer(db, "wake-1");
		const now = new Date().toISOString();
		db.run(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = ?, dead_lettered_at = ?, attempt_count = 3 WHERE id = 'wake-1'",
			[TRANSFER_EXHAUSTED_LAST_ERROR, now],
		);
		expect(reclassifyTransferExhaustedDeadLetters(db, ROUTE_HOST, 60_000, now)).toBe(1);
		expect(getDurableWork(db, "wake-1")?.attempt_count).toBe(0);
		const token = beginDurableWorkTransfer(db, "wake-1") as string;
		expect(rollbackUnsentDurableWorkTransfer(db, "wake-1", token)).toBe(true);
		expect(classifyExternalWake(db, "wake-1")).toBe("uncertain");
	});
});

describe("external wake ledger: pull-back", () => {
	it("withdraws a queued wake as known not accepted", () => {
		queue();
		expect(withdrawExternalWake(db, "wake-1", "rerouted: target host stale")).toBe("not_accepted");
		expect(state()).toBe("withdrawn");
		expect(getDurableWork(db, "wake-1")?.claim_state).toBe("dead_letter");
		expect(beginDurableWorkTransfer(db, "wake-1")).toBeNull();
	});

	it("a pull-back of a sent wake is uncertain, and a late ack after it changes nothing", () => {
		queue();
		const token = beginDurableWorkTransfer(db, "wake-1") as string;
		expect(withdrawExternalWake(db, "wake-1", "rerouted: target host stale")).toBe("uncertain");
		expect(state()).toBe("uncertain");
		expect(acknowledgeDurableWorkTransfer(db, "wake-1", token)).toBe(false);
		expect(state()).toBe("uncertain");
		expect(classifyExternalWake(db, "wake-1")).toBe("uncertain");
	});

	it("an acknowledged wake is not pulled back", () => {
		queue();
		const token = beginDurableWorkTransfer(db, "wake-1") as string;
		acknowledgeDurableWorkTransfer(db, "wake-1", token);
		expect(withdrawExternalWake(db, "wake-1", "x")).toBe("accepted");
		expect(state()).toBe("accepted");
	});

	it("a wake with no ledger entry is not withdrawn", () => {
		insertDurableWork(db, wake().row);
		expect(withdrawExternalWake(db, "wake-1", "x")).toBeNull();
		expect(getDurableWork(db, "wake-1")?.claim_state).toBe("pending");
	});
});

describe("native durable work is unchanged", () => {
	it("a native wake and another kind transfer, roll back and ack as before", () => {
		insertDurableWork(db, {
			id: "native",
			target_site_id: ROUTE_HOST,
			kind: "notify_wakeup",
			payload: JSON.stringify({ thread_id: "t", payload: { type: "proactive" } }),
			idempotency_key: "notify:native",
		});
		insertDurableWork(db, {
			id: "tool",
			target_site_id: ROUTE_HOST,
			kind: "client_tool",
			payload: "{}",
			idempotency_key: "k",
		});
		for (const id of ["native", "tool"]) {
			const t1 = beginDurableWorkTransfer(db, id) as string;
			expect(t1).not.toBeNull();
			expect(rollbackUnsentDurableWorkTransfer(db, id, t1)).toBe(true);
			const t2 = beginDurableWorkTransfer(db, id) as string;
			expect(acknowledgeDurableWorkTransfer(db, id, t2)).toBe(true);
			expect(getDurableWork(db, id)).toBeNull();
		}
		expect(db.query("SELECT COUNT(*) AS c FROM external_wake_sends").get()).toEqual({ c: 0 });
	});
});

describe("version gate", () => {
	it("refuses every host until a minimum is set on purpose", () => {
		// Set EXTERNAL_WAKE_MIN_VERSION only to a published release that contains
		// route-host deduplication (step 3) and R-ET113 erasure on the hub and the
		// route host (step 4). Until then no path qualifies.
		expect(EXTERNAL_WAKE_MIN_VERSION).toBeNull();
		host("route", "999.0.0");
		host("hub", "999.0.0");
		expect(externalWakePathSupported(db, "route", "hub")).toBe(false);
		expect(externalWakePathSupported(db, "route", null)).toBe(false);
		const w = wake();
		expect(
			queueExternalWake(db, { ...w.row, target_site_id: "route" }, w.send, { hubSiteId: null }),
		).toBe(false);
		expect(getDurableWork(db, "wake-1")).toBeNull();
	});

	it("needs the route host and the hub at or above the minimum", () => {
		host("route", MIN);
		host("hub", MIN);
		expect(externalWakePathSupported(db, "route", "hub", MIN)).toBe(true);
		expect(externalWakePathSupported(db, "route", null, MIN)).toBe(true);
	});

	it.each([null, "dev", "0.0.1", "garbage"])("treats route host version %p as below", (v) => {
		host("route", v);
		host("hub", MIN);
		expect(externalWakePathSupported(db, "route", "hub", MIN)).toBe(false);
	});

	it("treats an old or unknown hub as below", () => {
		host("route", MIN);
		host("hub", "0.0.1");
		expect(externalWakePathSupported(db, "route", "hub", MIN)).toBe(false);
		expect(externalWakePathSupported(db, "route", "missing-hub", MIN)).toBe(false);
	});

	it("queueExternalWake refuses below the gate without writing anything", () => {
		host("route", "0.0.1");
		const w = wake();
		expect(
			queueExternalWake(db, { ...w.row, target_site_id: "route" }, w.send, {
				hubSiteId: null,
				minVersion: MIN,
			}),
		).toBe(false);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeSend(db, "wake-1")).toBeNull();
	});
});

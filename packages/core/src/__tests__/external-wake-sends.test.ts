import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import { eraseExternalWakes, eraseQueuedText } from "../dispatch";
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
	applyExternalWakeSendsSchema,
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
/** Injected minimum for tests that exercise the gate apart from the shipped one. */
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

describe("step 4: erasure on the starting host", () => {
	const thread = () =>
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
		);
	const alerts = () =>
		db.query("SELECT content FROM messages WHERE thread_id = 't-1' AND role = 'alert'").all();
	const erase = () => eraseQueuedText(db, "t-1", (q) => q.threadId === "t-1", { siteId: "A" });

	it.each([
		["queued", false],
		["sending", true],
	] as const)(
		"deletes a %s wake, settles it erased and tells the thread, together",
		(_s, begin) => {
			thread();
			queue();
			if (begin) expect(beginDurableWorkTransfer(db, "wake-1")).not.toBeNull();
			expect(erase()).toBe(1);
			expect(getDurableWork(db, "wake-1")).toBeNull();
			expect(state()).toBe("erased");
			// Erased never allows a resend or redirect, whether or not a frame left.
			expect(classifyExternalWake(db, "wake-1")).toBe("erased");
			expect(alerts()).toHaveLength(1);
		},
	);

	it("rolls back the delete, the ledger and the alert with the caller's transaction", () => {
		thread();
		queue();
		expect(() =>
			db.transaction(() => {
				erase();
				throw new Error("redaction failed");
			})(),
		).toThrow("redaction failed");
		expect(getDurableWork(db, "wake-1")).not.toBeNull();
		expect(state()).toBe("queued");
		expect(alerts()).toHaveLength(0);
	});

	it("leaves an already settled entry as it was", () => {
		thread();
		queue();
		// Hub decision: accepted/uncertain now settle erased (external-wake-erasure-accepted.test.ts).
		db.run("UPDATE external_wake_sends SET state = 'result_received' WHERE wake_id = 'wake-1'");
		erase();
		expect(state()).toBe("result_received");
		expect(alerts()).toHaveLength(0);
	});
});

describe("step 4: key-based erasure", () => {
	const thread = () =>
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
		);
	const queueWith = (id: string) => {
		const w = wake(id);
		const payload = JSON.stringify({
			thread_id: "t-1",
			route_id: "r",
			triggers: [{ message_id: "m-trig" }],
			trigger_count: 1,
			repeated: { known: true, keys: ["memory:mem-1", "thread:t-other"] },
			context: { history_sources: [{ id: "m-hist", content_hash: "h" }] },
		});
		expect(queueExternalWake(db, { ...w.row, payload }, w.send, GATE)).toBe(true);
	};

	it.each([
		[{ messageIds: ["m-trig"] }],
		[{ messageIds: ["m-hist"] }],
		[{ keys: ["memory:mem-1"] }],
		[{ keys: ["thread:t-other"] }],
		[{ threadId: "t-1" }],
		[{ threadId: "t-other" }],
	])("erases a queued wake naming %j and settles it erased", (source) => {
		thread();
		queueWith("wake-1");
		expect(eraseExternalWakes(db, source, { siteId: "A" })).toBe(1);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(state()).toBe("erased");
	});

	it("leaves a wake naming none of them, and a native wake naming the thread", () => {
		thread();
		queueWith("wake-1");
		db.run(
			"INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, expires_at, claim_state, attempt_count, created_at) VALUES ('native', 'x', 'notify_wakeup', ?, 'notify:native', 'z', 'pending', 0, 'c')",
			[JSON.stringify({ thread_id: "t-other", payload: { note: "memory:mem-2" } })],
		);
		for (const source of [
			{ messageIds: ["m-other"] },
			{ keys: ["memory:mem-2"] },
			{ threadId: "t-none" },
			{},
		])
			expect(eraseExternalWakes(db, source, { siteId: "A" })).toBe(0);
		expect(eraseExternalWakes(db, { threadId: "t-other" }, { siteId: "A" })).toBe(1);
		expect(getDurableWork(db, "native")).not.toBeNull();
	});
});

describe("step 4: state constraint on an existing table", () => {
	it("widens a table created by the step 2 schema and keeps its rows", () => {
		// macOS's SQLite defaults this to ON, which hides a rename that other builds
		// reject while a trigger names the dropped table.
		db.run("PRAGMA legacy_alter_table = OFF");
		db.run("DROP TABLE external_wake_sends");
		db.run(`CREATE TABLE external_wake_sends (
			wake_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
			turn_kind TEXT NOT NULL CHECK (turn_kind IN ('message', 'task', 'event', 'aux')),
			owner_id TEXT,
			state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'accepted', 'withdrawn', 'uncertain', 'refused')),
			transfer_token TEXT, left_host INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL, modified_at TEXT NOT NULL) STRICT`);
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, state, left_host, created_at, modified_at) VALUES ('old', 't', 'task', 'sending', 1, 'c', 'm')",
		);
		applyExternalWakeSendsSchema(db);
		applyExternalWakeSendsSchema(db);
		expect(readExternalWakeSend(db, "old")).toMatchObject({ state: "sending", left_host: 1 });
		for (const s of ["erased", "result_received", "stopped"])
			db.run("UPDATE external_wake_sends SET state = ? WHERE wake_id = 'old'", [s]);
		expect(() => db.run("UPDATE external_wake_sends SET state = 'bogus'")).toThrow();
		// The triggers on threads that name the table survive the rebuild and still work.
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
		);
		db.run("UPDATE threads SET deleted = 1 WHERE id = 't'");
		expect(readExternalWakeSend(db, "old")).toBeNull();
	});
});

describe("step 9 S3: the run's deadline on the send record", () => {
	it("writes the caller's deadline when the wake is queued, and null without one", () => {
		const w = wake("with");
		const deadline = "2027-01-01T14:00:00.000Z";
		expect(
			queueExternalWake(
				db,
				w.row,
				{ thread_id: "t-1", turn_kind: "aux", owner_id: "seed-1", run_deadline_at: deadline },
				GATE,
			),
		).toBe(true);
		expect(readExternalWakeSend(db, "with")?.run_deadline_at).toBe(deadline);
		queue("without");
		expect(readExternalWakeSend(db, "without")?.run_deadline_at).toBeNull();
	});

	it("writes the wake's route ID, null when the send names none", () => {
		const w = wake("routed");
		queueExternalWake(db, w.row, { ...w.send, route_id: "route-host:agy:m" }, GATE);
		expect(readExternalWakeSend(db, "routed")?.route_id).toBe("route-host:agy:m");
		queue("unrouted");
		expect(readExternalWakeSend(db, "unrouted")?.route_id).toBeNull();
	});

	it("adds route_id to a table created at da455234, keeping rows, key rows, index and triggers", () => {
		db.run("PRAGMA legacy_alter_table = OFF");
		db.run("DROP TABLE external_wake_sends");
		db.run(`CREATE TABLE external_wake_sends (
			wake_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
			turn_kind TEXT NOT NULL CHECK (turn_kind IN ('message', 'task', 'event', 'aux')),
			owner_id TEXT,
			state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'accepted', 'withdrawn', 'uncertain', 'refused', 'result_received', 'stopped', 'erased', 'stale', 'interrupted')),
			transfer_token TEXT, left_host INTEGER NOT NULL DEFAULT 0, route_site_id TEXT,
			answer_kind TEXT, turn_id TEXT, answer_status TEXT, final_message_id TEXT, expires_at TEXT,
			run_deadline_at TEXT, outcome_taken_at TEXT,
			created_at TEXT NOT NULL, modified_at TEXT NOT NULL) STRICT`);
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, run_deadline_at, created_at, modified_at) VALUES ('old', 't', 'task', 'task-1', 'accepted', 0, 'r', 'd', 'c', 'm')",
		);
		db.run(
			"INSERT INTO external_wake_send_keys (wake_id, kind, source_id) VALUES ('old', 'message', 'm-1')",
		);
		applyExternalWakeSendsSchema(db);
		applyExternalWakeSendsSchema(db);
		expect(readExternalWakeSend(db, "old")).toMatchObject({
			state: "accepted",
			owner_id: "task-1",
			run_deadline_at: "d",
			route_id: null,
		});
		expect(
			db
				.query(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_external_wake_sends_owner'",
				)
				.get(),
		).toEqual({ name: "idx_external_wake_sends_owner" });
		expect(
			db
				.query(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_external_wake_sends_message_thread'",
				)
				.get(),
		).toEqual({ name: "idx_external_wake_sends_message_thread" });
		const triggers = db
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'external_wake_send%' ORDER BY name",
			)
			.all()
			.map((t) => t.name);
		expect(triggers).toEqual([
			"external_wake_send_keys_entry_deleted",
			"external_wake_sends_thread_deleted",
		]);
		db.run("UPDATE external_wake_sends SET state = 'stopped' WHERE wake_id = 'old'");
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
		);
		db.run("UPDATE threads SET deleted = 1 WHERE id = 't'");
		expect(readExternalWakeSend(db, "old")).toBeNull();
		expect(db.query("SELECT COUNT(*) AS n FROM external_wake_send_keys").get()).toEqual({ n: 0 });
	});

	it("rebuilds a table from before the column, keeping rows, key rows and triggers", () => {
		db.run("PRAGMA legacy_alter_table = OFF");
		db.run("DROP TABLE external_wake_sends");
		db.run(`CREATE TABLE external_wake_sends (
			wake_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
			turn_kind TEXT NOT NULL CHECK (turn_kind IN ('message', 'task', 'event', 'aux')),
			owner_id TEXT,
			state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'accepted', 'withdrawn', 'uncertain', 'refused', 'result_received', 'stopped', 'erased', 'stale', 'interrupted')),
			transfer_token TEXT, left_host INTEGER NOT NULL DEFAULT 0, route_site_id TEXT,
			answer_kind TEXT, turn_id TEXT, answer_status TEXT, final_message_id TEXT, expires_at TEXT,
			created_at TEXT NOT NULL, modified_at TEXT NOT NULL) STRICT`);
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, expires_at, created_at, modified_at) VALUES ('old', 't', 'task', 'task-1', 'accepted', 0, 'r', 'e', 'c', 'm')",
		);
		db.run(
			"INSERT INTO external_wake_send_keys (wake_id, kind, source_id) VALUES ('old', 'message', 'm-1')",
		);
		applyExternalWakeSendsSchema(db);
		applyExternalWakeSendsSchema(db);
		expect(readExternalWakeSend(db, "old")).toMatchObject({
			state: "accepted",
			owner_id: "task-1",
			expires_at: "e",
			run_deadline_at: null,
		});
		expect(
			db.query("SELECT COUNT(*) AS n FROM external_wake_send_keys WHERE wake_id = 'old'").get(),
		).toEqual({ n: 1 });
		const triggers = db
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'external_wake_send%' ORDER BY name",
			)
			.all()
			.map((t) => t.name);
		expect(triggers).toEqual([
			"external_wake_send_keys_entry_deleted",
			"external_wake_sends_thread_deleted",
		]);
		// Both still work: a settled entry goes with its thread, and its keys with it.
		db.run("UPDATE external_wake_sends SET state = 'stopped' WHERE wake_id = 'old'");
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
		);
		db.run("UPDATE threads SET deleted = 1 WHERE id = 't'");
		expect(readExternalWakeSend(db, "old")).toBeNull();
		expect(db.query("SELECT COUNT(*) AS n FROM external_wake_send_keys").get()).toEqual({ n: 0 });
	});
});

describe("step 4: ledger retention", () => {
	const thread = () =>
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
		);
	const settle = (id: string) => {
		queue(id);
		db.run("UPDATE external_wake_sends SET state = 'erased' WHERE wake_id = ?", [id]);
	};

	it("removes settled entries with the thread's soft deletion and keeps unsettled ones", () => {
		thread();
		settle("done");
		db.run("DELETE FROM durable_work WHERE id = 'done'");
		queue("open");
		db.run("UPDATE threads SET deleted = 1 WHERE id = 't-1'");
		expect(readExternalWakeSend(db, "done")).toBeNull();
		expect(state("open")).toBe("queued");
	});

	it("keeps a settled entry while its durable_work row can still be redriven", () => {
		thread();
		settle("dead");
		db.run("UPDATE durable_work SET claim_state = 'dead_letter' WHERE id = 'dead'");
		db.run("UPDATE threads SET deleted = 1 WHERE id = 't-1'");
		expect(state("dead")).toBe("erased");
		redriveDeadLetterDurableWork(db, "dead");
		expect(beginDurableWorkTransfer(db, "dead")).toBeNull();
	});

	it("keeps every entry on a hard thread delete (reseed)", () => {
		thread();
		settle("done");
		db.run("DELETE FROM threads WHERE id = 't-1'");
		expect(state("done")).toBe("erased");
	});

	it("keeps an erased entry whose thread row is missing (reseed), with no alert", () => {
		queue("gone");
		expect(eraseQueuedText(db, "t-1", (q) => q.threadId === "t-1", { siteId: "A" })).toBe(1);
		expect(state("gone")).toBe("erased");
		expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get()).toEqual({
			n: 0,
		});
	});

	it("removes an erased entry whose thread is soft-deleted, with no alert", () => {
		thread();
		queue("gone");
		db.run("UPDATE threads SET deleted = 1 WHERE id = 't-1'");
		expect(eraseQueuedText(db, "t-1", (q) => q.threadId === "t-1", { siteId: "A" })).toBe(1);
		expect(readExternalWakeSend(db, "gone")).toBeNull();
		expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get()).toEqual({
			n: 0,
		});
	});
});

describe("version gate", () => {
	it("ships 0.0.399 as the minimum: the first release with every route-host piece", () => {
		expect(EXTERNAL_WAKE_MIN_VERSION).toBe("0.0.399");
	});

	it.each([
		["0.0.398", false],
		["0.0.399", true],
		["0.0.400", true],
	])("with the shipped minimum, route host and hub at %s are admitted: %p", (v, admitted) => {
		host("route", v);
		host("hub", v);
		expect(externalWakePathSupported(db, "route", "hub")).toBe(admitted);
		expect(externalWakePathSupported(db, "route", null)).toBe(admitted);
		const w = wake();
		expect(
			queueExternalWake(db, { ...w.row, target_site_id: "route" }, w.send, { hubSiteId: "hub" }),
		).toBe(admitted);
		expect(getDurableWork(db, "wake-1") !== null).toBe(admitted);
	});

	it("with the shipped minimum, a 0.0.398 hub blocks a 0.0.399 route host", () => {
		host("route", "0.0.399");
		host("hub", "0.0.398");
		expect(externalWakePathSupported(db, "route", "hub")).toBe(false);
	});

	it("an injected null minimum refuses every host", () => {
		host("route", "999.0.0");
		host("hub", "999.0.0");
		expect(externalWakePathSupported(db, "route", "hub", null)).toBe(false);
		expect(externalWakePathSupported(db, "route", null, null)).toBe(false);
		const w = wake();
		expect(
			queueExternalWake(db, { ...w.row, target_site_id: "route" }, w.send, {
				hubSiteId: null,
				minVersion: null,
			}),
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

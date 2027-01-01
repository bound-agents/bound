import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { insertDurableWork } from "../durable-work";
import {
	consumeExternalWakeAnswers,
	EXTERNAL_WAKE_FINAL_MESSAGE_WAIT_MS,
	ExternalWakeMessageSweep,
} from "../external-wake-answers";
import { queueExternalWake, readExternalWakeSend } from "../external-wake-sends";
import { PLATFORM_HOST_STALE_THRESHOLD_MS } from "../platform-routing";
import { getDurableWork } from "../repositories/durable-work";
import { createCoreTestDb } from "./test-database";

const SELF = "A";
const ROUTE = "route-host";
const STALE = PLATFORM_HOST_STALE_THRESHOLD_MS;
const STEP = Math.floor(STALE / 3);
const T = Date.parse("2027-01-01T08:00:00.000Z");
let db: Database;
let warnings: unknown[];
const logger = { warn: (message: string, context?: unknown) => warnings.push([message, context]) };

const heartbeat = (at: number) =>
	db.run("UPDATE hosts SET modified_at = ? WHERE site_id = ?", [new Date(at).toISOString(), ROUTE]);

beforeEach(() => {
	db = createCoreTestDb();
	warnings = [];
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
		[ROUTE, ROUTE, new Date(T).toISOString()],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
	);
});

const queue = (id = "wake-1", state = "accepted", kind: "message" | "task" = "message") => {
	expect(
		queueExternalWake(
			db,
			{
				id,
				target_site_id: ROUTE,
				kind: "notify_wakeup",
				payload: JSON.stringify({ thread_id: "t-1", route_id: `${ROUTE}:agy:m` }),
				idempotency_key: `notify:${id}`,
				expires_at: new Date(Date.now() + 60_000).toISOString(),
			},
			{ thread_id: "t-1", turn_kind: kind, owner_id: kind === "task" ? "task-1" : null },
			{ hubSiteId: null, minVersion: "0.0.391" },
		),
	).toBe(true);
	db.run("DELETE FROM durable_work WHERE id = ?", [id]);
	db.run("UPDATE external_wake_sends SET state = ? WHERE wake_id = ?", [state, id]);
};

let n = 0;
const answer = (kind: "result" | "error", body: Record<string, unknown>, refId = "wake-1") => {
	const id = `answer-${++n}`;
	insertDurableWork(db, {
		id,
		target_site_id: SELF,
		kind,
		payload: JSON.stringify(body),
		idempotency_key: `response:${refId}:${id}`,
		ref_id: refId,
		source_site: ROUTE,
	});
	return id;
};

const alerts = () =>
	db
		.query<{ content: string }, []>(
			"SELECT content FROM messages WHERE thread_id = 't-1' AND role = 'alert'",
		)
		.all()
		.map((row) => row.content);
const wakesSent = () =>
	db.query("SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'notify_wakeup'").get();

/** Passes on time, one interval apart, from T to `until`. */
const runOnTime = (sweep: ExternalWakeMessageSweep, until: number) => {
	for (let at = T; at <= until; at += STEP) sweep.run(at);
};

describe("step 6: sweep of unanswered message turns on the starting host", () => {
	it("does nothing when no message-turn record exists", () => {
		const sweep = new ExternalWakeMessageSweep(db, SELF, logger);
		expect(sweep.run(T)).toBe(0);
		expect(sweep.intervalMs).toBe(STEP);
	});

	it("interrupts once, with one alert, when the route host is gone", () => {
		queue();
		heartbeat(T - 2 * STALE);
		const sweep = new ExternalWakeMessageSweep(db, SELF, logger);
		runOnTime(sweep, T + STALE);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("interrupted");
		expect(alerts()).toHaveLength(1);
		sweep.run(T + STALE + STEP);
		expect(alerts()).toHaveLength(1);
		expect(wakesSent()).toEqual({ c: 0 });
	});

	it("never judges liveness on the startup pass or a late pass", () => {
		queue();
		heartbeat(T - 2 * STALE);
		const sweep = new ExternalWakeMessageSweep(db, SELF, logger);
		sweep.run(T);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
		sweep.run(T + STALE + STEP);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
		expect(alerts()).toHaveLength(0);
	});

	it("does not judge liveness before it has watched for one staleness threshold", () => {
		queue();
		heartbeat(T - 2 * STALE);
		const sweep = new ExternalWakeMessageSweep(db, SELF, logger);
		runOnTime(sweep, T + STALE - STEP);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
	});

	it("leaves a long-running turn on a live host alone", () => {
		queue();
		const sweep = new ExternalWakeMessageSweep(db, SELF, logger);
		for (let at = T; at <= T + 10 * STALE; at += STEP) {
			heartbeat(at - 60_000);
			sweep.run(at);
		}
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
		expect(alerts()).toHaveLength(0);
	});

	it("treats a route host offline for less than the threshold as live", () => {
		queue();
		const sweep = new ExternalWakeMessageSweep(db, SELF, logger);
		heartbeat(T + STALE - (STALE - 1_000));
		runOnTime(sweep, T + STALE);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
	});

	it("interrupts an uncertain record with nothing to answer, at startup", () => {
		queue("wake-1", "uncertain");
		new ExternalWakeMessageSweep(db, SELF, logger).run(T);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("interrupted");
		expect(alerts()).toHaveLength(1);
	});

	it("consumes a pending answer for the wake before interrupting", () => {
		queue("wake-1", "uncertain");
		const id = answer("result", {
			wake_id: "wake-1",
			turn_id: "turn-1",
			status: "ok",
			final_message_id: null,
		});
		new ExternalWakeMessageSweep(db, SELF, logger).run(T);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("result_received");
		expect(getDurableWork(db, id)?.claim_state).toBe("consumed");
		expect(alerts()).toHaveLength(0);
	});

	it("leaves task and aux records to their waiter", () => {
		queue("wake-1", "uncertain", "task");
		new ExternalWakeMessageSweep(db, SELF, logger).run(T);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("uncertain");
	});

	it("drops an answer that arrives after the sweep interrupted the record", () => {
		queue("wake-1", "uncertain");
		new ExternalWakeMessageSweep(db, SELF, logger).run(T);
		const late = answer("result", {
			wake_id: "wake-1",
			turn_id: "turn-1",
			status: "ok",
			final_message_id: "m-1",
		});
		expect(consumeExternalWakeAnswers(db, SELF, logger)).toEqual([
			{ accepted: false, reason: "settled" },
		]);
		expect(getDurableWork(db, late)?.claim_state).toBe("consumed");
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("interrupted");
		expect(alerts()).toHaveLength(1);
	});
});

describe("step 6: message-turn refusals tell the thread once", () => {
	const SECRET = "provider said sk-secret-text";
	it.each([
		[{ error: SECRET, retriable: false, code: "external_wake_refused" }, "refused"],
		[{ error: SECRET, retriable: false, code: "external_wake_refused", reason: "stale" }, "stale"],
	])("writes one alert for %j with no error text", (body, state) => {
		queue();
		answer("error", body);
		consumeExternalWakeAnswers(db, SELF, logger);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe(state);
		const written = alerts();
		expect(written).toHaveLength(1);
		expect(written[0]).toContain("did not complete");
		expect(written[0]).not.toContain("sk-secret");
		consumeExternalWakeAnswers(db, SELF, logger);
		expect(alerts()).toHaveLength(1);
	});

	it("writes no alert for a task turn's refusal (its waiter reports it)", () => {
		queue("wake-1", "accepted", "task");
		answer("error", { error: SECRET, retriable: false, code: "external_wake_refused" });
		consumeExternalWakeAnswers(db, SELF, logger);
		expect(alerts()).toHaveLength(0);
	});

	it("writes no second alert for an interrupted answer: the route host wrote the notice", () => {
		queue();
		answer("result", {
			wake_id: "wake-1",
			turn_id: "turn-1",
			status: "interrupted",
			final_message_id: null,
		});
		consumeExternalWakeAnswers(db, SELF, logger);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("result_received");
		expect(alerts()).toHaveLength(0);
	});

	it("waits 10 minutes for the final message by default (R-ET171)", () => {
		expect(EXTERNAL_WAKE_FINAL_MESSAGE_WAIT_MS).toBe(10 * 60 * 1000);
	});
});

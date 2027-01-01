import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { insertDurableWork } from "../durable-work";
import {
	awaitExternalWakeOutcome,
	consumeExternalWakeAnswers,
	type ExternalWakeWaitOptions,
} from "../external-wake-answers";
import { queueExternalWake, readExternalWakeSend } from "../external-wake-sends";
import { getDurableWork } from "../repositories/durable-work";
import { createCoreTestDb } from "./test-database";

const SELF = "A";
const ROUTE = "route-host";
let db: Database;
let warnings: unknown[];
const logger = { warn: (message: string, context?: unknown) => warnings.push([message, context]) };

beforeEach(() => {
	db = createCoreTestDb();
	warnings = [];
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
		[ROUTE, ROUTE, new Date().toISOString()],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
	);
});

const queue = (id = "wake-1", state = "accepted") => {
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
			{ thread_id: "t-1", turn_kind: "task", owner_id: "task-1" },
			{ hubSiteId: null, minVersion: "0.0.391" },
		),
	).toBe(true);
	db.run("DELETE FROM durable_work WHERE id = ?", [id]);
	db.run("UPDATE external_wake_sends SET state = ? WHERE wake_id = ?", [state, id]);
};

let n = 0;
const store = (
	kind: "result" | "error",
	body: Record<string, unknown>,
	refId = "wake-1",
	from = ROUTE,
) => {
	const id = `answer-${++n}`;
	insertDurableWork(db, {
		id,
		target_site_id: SELF,
		kind,
		payload: JSON.stringify(body),
		idempotency_key: `response:${refId}:${id}`,
		ref_id: refId,
		source_site: from,
	});
	return id;
};
const result = (extra: Record<string, unknown> = {}, refId = "wake-1") =>
	store("result", { wake_id: refId, turn_id: "turn-9", status: "ok", ...extra }, refId);

const message = (id: string, content: string, deleted = 0) =>
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, 't-1', 'assistant', ?, 'x', 'x', ?, ?)",
		[id, content, ROUTE, deleted],
	);

const wait = (extra: Partial<ExternalWakeWaitOptions> = {}) =>
	awaitExternalWakeOutcome(db, "wake-1", SELF, logger, {
		leaderLive: () => true,
		pollMs: 1,
		messageWaitMs: 20,
		...extra,
	});

describe("step 6 item 1: consumer for answers to sent wakes", () => {
	it("takes only answers whose ref_id has a record, leaving other responses pending", () => {
		queue();
		const ours = result();
		const native = store("result", { stdout: "{}" }, "outbox-7");
		const got = consumeExternalWakeAnswers(db, SELF, logger);
		expect(got).toHaveLength(1);
		expect(got[0]).toMatchObject({ accepted: true, outcome: "result" });
		expect(getDurableWork(db, ours)?.claim_state).toBe("consumed");
		expect(getDurableWork(db, native)?.claim_state).toBe("pending");
	});

	it("skips a response already claimed by another reader", () => {
		queue();
		const id = result();
		db.run("UPDATE durable_work SET claim_state = 'processing', claim_token = 'x' WHERE id = ?", [
			id,
		]);
		expect(consumeExternalWakeAnswers(db, SELF, logger)).toEqual([]);
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
	});

	it("reads an answer stored while no process was listening (startup pass)", () => {
		queue();
		result({ final_message_id: "m-9" });
		consumeExternalWakeAnswers(db, SELF, logger);
		expect(readExternalWakeSend(db, "wake-1")).toMatchObject({
			state: "result_received",
			answer_kind: "result",
			turn_id: "turn-9",
			answer_status: "ok",
			final_message_id: "m-9",
		});
	});

	it("stores no text from the answer in the record", () => {
		queue();
		result({ final_message_id: "m-9", text: "secret final text" });
		consumeExternalWakeAnswers(db, SELF, logger);
		expect(JSON.stringify(readExternalWakeSend(db, "wake-1"))).not.toContain("secret");
	});

	it("scopes to one wake when given its ID", () => {
		queue();
		queue("wake-2");
		result();
		const other = result({}, "wake-2");
		consumeExternalWakeAnswers(db, SELF, logger, "wake-1");
		expect(getDurableWork(db, other)?.claim_state).toBe("pending");
	});
});

describe("step 6 item 3: waiter keyed by wake ID", () => {
	it("returns a result whose answer arrived before the waiter started, with the synced text", async () => {
		queue();
		message("m-9", "the answer");
		result({ final_message_id: "m-9" });
		expect(await wait()).toEqual({
			outcome: "result",
			turnId: "turn-9",
			status: "ok",
			message: { state: "present", id: "m-9", text: "the answer" },
		});
	});

	it("returns an answer that arrives after it started", async () => {
		queue();
		const pending = wait({ messageWaitMs: 200 });
		setTimeout(() => {
			result({ final_message_id: "m-9" });
			setTimeout(() => message("m-9", "late text"), 10);
		}, 10);
		expect(await pending).toMatchObject({
			outcome: "result",
			message: { state: "present", text: "late text" },
		});
	});

	it("after a restart reads the settled record (the answer row is gone)", async () => {
		queue();
		result();
		consumeExternalWakeAnswers(db, SELF, logger);
		db.run("DELETE FROM durable_work");
		expect(await wait()).toMatchObject({ outcome: "result", message: { state: "none" } });
	});

	it("gives the redacted or deleted state of the message, never old text", async () => {
		queue();
		message("m-9", "[redacted]");
		result({ final_message_id: "m-9" });
		expect(await wait()).toMatchObject({ message: { state: "redacted", id: "m-9" } });
		db.run("UPDATE messages SET content = 'x', deleted = 1 WHERE id = 'm-9'");
		expect(await wait()).toMatchObject({ message: { state: "deleted", id: "m-9" } });
	});

	it("returns interrupted when the message never arrives (R-ET173), and sends nothing", async () => {
		queue();
		result({ final_message_id: "m-never" });
		expect(await wait()).toEqual({ outcome: "interrupted" });
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("result_received");
	});

	it("maps an answer with status interrupted to interrupted, with no alert here", async () => {
		queue();
		result({ status: "interrupted", final_message_id: null });
		expect(await wait()).toEqual({ outcome: "interrupted" });
		expect(db.query("SELECT COUNT(*) AS c FROM messages WHERE role = 'alert'").get()).toEqual({
			c: 0,
		});
		expect(
			db.query("SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'notify_wakeup'").get(),
		).toEqual({ c: 0 });
	});

	it.each([
		[{ error: "x", retriable: false }, "failed"],
		[{ error: "x", retriable: false, code: "external_wake_refused" }, "refused"],
		[{ error: "x", retriable: false, code: "external_wake_refused", reason: "stale" }, "stale"],
		[{ error: "x", retriable: false, code: "external_wake_refused", reason: "erased" }, "erased"],
	])("maps error %j to %s", async (body, outcome) => {
		queue();
		store("error", body);
		expect(await wait()).toEqual({ outcome } as never);
	});

	it("ends on abort", async () => {
		queue();
		const controller = new AbortController();
		const pending = wait({ signal: controller.signal });
		setTimeout(() => controller.abort(), 10);
		expect(await pending).toEqual({ outcome: "aborted" });
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("accepted");
	});

	it("ends interrupted when the leader is gone, and a later answer is dropped (R-ET37)", async () => {
		queue();
		expect(await wait({ leaderLive: () => false })).toEqual({ outcome: "interrupted" });
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("interrupted");
		result();
		expect(consumeExternalWakeAnswers(db, SELF, logger)).toEqual([
			{ accepted: false, reason: "settled" },
		]);
	});

	it("ends interrupted when the outcome is uncertain", async () => {
		queue("wake-1", "uncertain");
		expect(await wait()).toEqual({ outcome: "interrupted" });
	});

	it("ends interrupted when the wake has no record", async () => {
		expect(await wait()).toEqual({ outcome: "interrupted" });
	});

	it("race: an answer accepted between the waiter's read and its interruption wins", async () => {
		queue();
		let calls = 0;
		const got = await wait({
			leaderLive: () => {
				calls++;
				// The other writer: the consumer settles the record just before the waiter's CAS.
				result();
				consumeExternalWakeAnswers(db, SELF, logger);
				return false;
			},
		});
		expect(calls).toBe(1);
		expect(got).toMatchObject({ outcome: "result", turnId: "turn-9" });
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("result_received");
	});

	it("never moves a record out of queued into a send", async () => {
		queue("wake-1", "queued");
		expect(await wait({ leaderLive: () => false })).toEqual({ outcome: "interrupted" });
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("interrupted");
	});
});

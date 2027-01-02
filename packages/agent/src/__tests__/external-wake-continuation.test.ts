import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import {
	acceptExternalWakeContinuation,
	buildExternalWakeContinuation,
} from "../external-wake-continuation";
import { formatNotification } from "../notification-injection";

// #1085 piece 14d (R-ET36, R-ET37): the starting host's continuation receiver and the
// route host's continuation wake builder.

const SITE = "starter";
const ROUTE = "route-host";
let db: Database;

function sendRecord(state = "accepted") {
	db.run(
		"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES ('w-1', 't-1', 'message', NULL, ?, 0, ?, 'x', 'x')",
		[state, ROUTE],
	);
}

const wake = (
	records = [
		{ id: "m1", role: "assistant", content: "partial", created_at: "2027-01-02T00:00:00.000Z" },
		{ id: "m2", role: "tool_call", content: "[]", created_at: "2027-01-02T00:00:01.000Z" },
	],
) => ({ thread_id: "t-1", continues: "turn-1", wake_id: "w-1", records });

const count = () =>
	(db.query("SELECT count(*) AS n FROM messages WHERE thread_id = 't-1'").get() as { n: number }).n;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});
afterEach(() => db.close());

describe("acceptExternalWakeContinuation (R-ET36, R-ET37)", () => {
	it("stores the carried rows under their own IDs and settles the record once", () => {
		sendRecord();
		expect(acceptExternalWakeContinuation(db, SITE, ROUTE, wake())).toEqual({
			accepted: true,
			stored: 2,
		});
		expect((db.query("SELECT id FROM messages WHERE id = 'm1'").get() as { id: string }).id).toBe(
			"m1",
		);
		const entry = db
			.query("SELECT state, answer_kind, turn_id FROM external_wake_sends WHERE wake_id = 'w-1'")
			.get();
		expect(entry).toEqual({
			state: "result_received",
			answer_kind: "continuation",
			turn_id: "turn-1",
		});
	});

	it("a replay is refused and changes nothing", () => {
		sendRecord();
		acceptExternalWakeContinuation(db, SITE, ROUTE, wake());
		expect(acceptExternalWakeContinuation(db, SITE, ROUTE, wake())).toEqual({
			accepted: false,
			reason: "already_accepted",
			redeliver: true,
		});
		expect(count()).toBe(2);
	});

	it("rows already stored are kept as they are", () => {
		sendRecord();
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m1', 't-1', 'assistant', 'partial', 'x', 'x', ?, 0)",
			[ROUTE],
		);
		expect(acceptExternalWakeContinuation(db, SITE, ROUTE, wake())).toEqual({
			accepted: true,
			stored: 1,
		});
		expect(count()).toBe(2);
	});

	it("refuses a sender other than the wake's route host", () => {
		sendRecord();
		expect(acceptExternalWakeContinuation(db, SITE, "other-host", wake())).toEqual({
			accepted: false,
			reason: "wrong_sender",
		});
		expect(acceptExternalWakeContinuation(db, SITE, null, wake())).toEqual({
			accepted: false,
			reason: "wrong_sender",
		});
		expect(count()).toBe(0);
	});

	it("refuses a wake this host never sent, or for another thread", () => {
		expect(acceptExternalWakeContinuation(db, SITE, ROUTE, wake()).accepted).toBe(false);
		sendRecord();
		expect(
			acceptExternalWakeContinuation(db, SITE, ROUTE, { ...wake(), thread_id: "t-2" }),
		).toEqual({ accepted: false, reason: "wrong_thread" });
	});

	// M3 (R-ET37): default deny. A `queued` wake never left this host, so nothing may answer it.
	for (const state of ["stopped", "interrupted", "queued", "refused", "withdrawn"]) {
		it(`refuses a wake in state ${state}`, () => {
			sendRecord(state);
			expect(acceptExternalWakeContinuation(db, SITE, ROUTE, wake())).toEqual({
				accepted: false,
				reason: "not_answerable",
			});
			expect(count()).toBe(0);
		});
	}
});

describe("buildExternalWakeContinuation (R-ET36)", () => {
	const input = {
		threadId: "t-1",
		turnId: "turn-1",
		wakeId: "w-1",
		startingSiteId: SITE,
		records: [],
	};
	const host = (modifiedAt: string) =>
		db.run(
			"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
			[SITE, SITE, modifiedAt, modifiedAt],
		);

	it("builds the continuation when the starting host is live", () => {
		host(new Date().toISOString());
		expect(buildExternalWakeContinuation(db, input)).toEqual({
			thread_id: "t-1",
			continues: "turn-1",
			wake_id: "w-1",
			records: [],
			idempotency_key: "continuation:w-1",
		});
	});

	it("returns null for a stale or unknown starting host", () => {
		expect(buildExternalWakeContinuation(db, input)).toBeNull();
		host(new Date(Date.now() - 24 * 3600_000).toISOString());
		expect(buildExternalWakeContinuation(db, input)).toBeNull();
	});
});

// #1085 piece 14d (R-ET36): the wake that starts the native continuation turn.
describe("external_turn_continuation notification", () => {
	it("renders a continuation prompt, not raw JSON", () => {
		const text = formatNotification({
			kind: "external_turn_continuation",
			continues: "turn-1",
			wake_id: "w-1",
		});
		expect(text).toContain("stopped partway");
		expect(text).toContain("turn-1");
		expect(text).not.toContain("{");
	});

	it("leaves other payloads that name a kind to the usual rendering", () => {
		expect(formatNotification({ kind: "other", a: 1 })).toContain('"kind":"other"');
	});
});

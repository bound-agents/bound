import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { ExternalWakeMessageSweep } from "../external-wake-answers";
import { queueExternalWake } from "../external-wake-sends";
import {
	EXTERNAL_TURN_INTERRUPTED_TEXT,
	externalTurnInterruptedNoticeId,
	interruptExternalWakeTurn,
} from "../external-wake-turns";
import { recoverOpenExternalTurns } from "../repositories/external-turns";
import { createCoreTestDb } from "./test-database";

// R-ET168: the starting host (sweep/waiter) and the route host (startup step) each
// write the interruption notice; both use one ID derived from the wake, so the
// synced thread holds one notice.
const SELF = "A";
const ROUTE = "route-host";
const logger = { warn: () => {} };
let db: Database;

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
		[ROUTE, ROUTE, new Date().toISOString()],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
	);
});

const startingHostInterrupts = () => {
	expect(
		queueExternalWake(
			db,
			{
				id: "wake-1",
				target_site_id: ROUTE,
				kind: "notify_wakeup",
				payload: JSON.stringify({ thread_id: "t-1", route_id: `${ROUTE}:agy:m` }),
				idempotency_key: "notify:wake-1",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
			},
			{ thread_id: "t-1", turn_kind: "message", owner_id: null },
			{ hubSiteId: null, minVersion: "0.0.391" },
		),
	).toBe(true);
	db.run("DELETE FROM durable_work WHERE id = 'wake-1'");
	db.run("UPDATE external_wake_sends SET state = 'uncertain' WHERE wake_id = 'wake-1'");
	expect(new ExternalWakeMessageSweep(db, SELF, logger).run()).toBe(1);
};

const routeHostInterrupts = () => {
	db.run(
		"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at) VALUES ('wake-1', 't-1', ?, 'open', 'x')",
		[SELF],
	);
	expect(interruptExternalWakeTurn(db, "wake-1", ROUTE)).not.toBeNull();
	// One database stands for both hosts: drop the route host's answer, which only
	// the starting host would receive, so the sweep's own path is what runs.
	db.run("DELETE FROM durable_work WHERE ref_id = 'wake-1'");
};

const notices = () =>
	db
		.query<{ id: string; content: string; deleted: number }, []>(
			"SELECT id, content, deleted FROM messages WHERE role = 'alert'",
		)
		.all();

describe("R-ET168: one interruption notice per turn", () => {
	it("starting host then route host: one notice with the wake's ID and fixed text", () => {
		startingHostInterrupts();
		routeHostInterrupts();
		expect(notices()).toEqual([
			{
				id: externalTurnInterruptedNoticeId("wake-1"),
				content: EXTERNAL_TURN_INTERRUPTED_TEXT,
				deleted: 0,
			},
		]);
	});

	it("route host then starting host: the same single notice", () => {
		routeHostInterrupts();
		startingHostInterrupts();
		expect(notices()).toEqual([
			{
				id: externalTurnInterruptedNoticeId("wake-1"),
				content: EXTERNAL_TURN_INTERRUPTED_TEXT,
				deleted: 0,
			},
		]);
	});

	it("a deleted or redacted notice is not written again", () => {
		routeHostInterrupts();
		db.run("UPDATE messages SET content = '[redacted]', deleted = 1 WHERE role = 'alert'");
		startingHostInterrupts();
		expect(notices()).toEqual([
			{ id: externalTurnInterruptedNoticeId("wake-1"), content: "[redacted]", deleted: 1 },
		]);
	});

	it("a turn with no wake gets one notice keyed by its turn ID", () => {
		db.run(
			"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, status, host_origin, deleted) VALUES ('turn-1', 't-1', 'm', 0, 0, 'x', 'open', ?, 0)",
			[ROUTE],
		);
		expect(recoverOpenExternalTurns(db, ROUTE).aborted).toBe(1);
		expect(notices()).toEqual([
			{
				id: externalTurnInterruptedNoticeId("turn-1"),
				content: EXTERNAL_TURN_INTERRUPTED_TEXT,
				deleted: 0,
			},
		]);
	});
});

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import {
	findRunExternalWake,
	markExternalWakeOutcomeTaken,
	queueExternalWake,
	readExternalWakeSend,
} from "../external-wake-sends";
import { createCoreTestDb } from "./test-database";

let db: Database;
const ROUTE = "route-host";
const GATE = { hubSiteId: null, minVersion: "0.0.391" };

beforeEach(() => {
	db = createCoreTestDb();
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, 0, 1)",
		[ROUTE, ROUTE, "0.0.391", new Date().toISOString()],
	);
});

const queue = (id: string, turnKind: "task" | "aux" | "message", owner: string | null) =>
	expect(
		queueExternalWake(
			db,
			{
				id,
				target_site_id: ROUTE,
				kind: "notify_wakeup",
				payload: JSON.stringify({ thread_id: "t-1" }),
				idempotency_key: `notify:${id}`,
				expires_at: new Date(Date.now() + 60_000).toISOString(),
			},
			{ thread_id: "t-1", turn_kind: turnKind, owner_id: owner },
			GATE,
		),
	).toBe(true);

describe("step 9 S3: a restarted run finds its own wake", () => {
	it("finds nothing when the run never queued a wake (one indexed read)", () => {
		expect(findRunExternalWake(db, "task", "task-1")).toBeNull();
	});

	it("finds the run's wake, settled or not, matched by turn kind and owner", () => {
		queue("w-1", "task", "task-1");
		expect(findRunExternalWake(db, "task", "task-1")?.wake_id).toBe("w-1");
		expect(findRunExternalWake(db, "aux", "task-1")).toBeNull();
		expect(findRunExternalWake(db, "task", "task-2")).toBeNull();
		db.run("UPDATE external_wake_sends SET state = 'result_received' WHERE wake_id = 'w-1'");
		expect(findRunExternalWake(db, "task", "task-1")?.state).toBe("result_received");
	});

	it("never hands a later occurrence the outcome an earlier one took", () => {
		queue("w-1", "task", "task-1");
		db.run("UPDATE external_wake_sends SET state = 'result_received' WHERE wake_id = 'w-1'");
		expect(markExternalWakeOutcomeTaken(db, "w-1")).toBe(true);
		expect(markExternalWakeOutcomeTaken(db, "w-1")).toBe(false);
		expect(readExternalWakeSend(db, "w-1")?.outcome_taken_at).not.toBeNull();
		expect(findRunExternalWake(db, "task", "task-1")).toBeNull();
		queue("w-2", "task", "task-1");
		expect(findRunExternalWake(db, "task", "task-1")?.wake_id).toBe("w-2");
	});

	it("refuses to mark an unsettled record taken", () => {
		queue("w-1", "aux", "seed-1");
		expect(markExternalWakeOutcomeTaken(db, "w-1")).toBe(false);
		expect(findRunExternalWake(db, "aux", "seed-1")?.wake_id).toBe("w-1");
	});

	it("ignores message turns, even one that carries an owner", () => {
		queue("w-1", "message", null);
		db.run("UPDATE external_wake_sends SET owner_id = 'task-1' WHERE wake_id = 'w-1'");
		expect(findRunExternalWake(db, "task", "task-1")).toBeNull();
		expect(findRunExternalWake(db, "aux", "task-1")).toBeNull();
	});

	it("breaks a created_at tie by insertion order, newest first", () => {
		queue("w-b", "task", "task-1");
		queue("w-a", "task", "task-1");
		db.run("UPDATE external_wake_sends SET created_at = '2027-01-01T00:00:00.000Z'");
		expect(findRunExternalWake(db, "task", "task-1")?.wake_id).toBe("w-a");
	});
});

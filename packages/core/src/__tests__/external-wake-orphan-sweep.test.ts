import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { insertRow } from "../change-log";
import { retireOrphanedRunExternalWakes } from "../external-wake-answers";
import { externalTurnInterruptedNoticeId } from "../external-wake-turns";
import { createCoreTestDb } from "./test-database";

// #1085 companion sweep: a task or aux wake whose owner is over (seed settled, handed off or
// gone; task no longer claimed or running, or gone) and whose outcome no run took is retired.
// Settled: marked taken. Unsettled: settled interrupted with the one R-ET168 notice.

const SITE = "starter";
const T0 = "2027-01-01T00:00:00.000Z";
const AT = "2027-01-01T01:00:00.000Z";
const THREAD = "th-orphan";
const logger = { warn: () => {} };
let db: Database;

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, 'u', 'web', ?, 0, ?, ?, ?, 0)",
		[THREAD, SITE, T0, T0, T0],
	);
});
afterEach(() => db.close());

function seed(id: string, metadata: Record<string, unknown> | null, deleted = 0): void {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted, exit_code, metadata) VALUES (?, ?, 'user', 'errand', NULL, NULL, ?, ?, ?, ?, NULL, ?)",
		[id, THREAD, T0, T0, SITE, deleted, metadata ? JSON.stringify(metadata) : null],
	);
}

function task(id: string, status: string, deleted = 0): void {
	insertRow(
		db,
		"tasks",
		{
			id,
			type: "deferred",
			status,
			trigger_spec: "in:1m",
			created_at: T0,
			modified_at: T0,
			deleted,
		} as never,
		SITE,
	);
}

function send(wakeId: string, kind: "task" | "aux", owner: string, state: string): void {
	db.run(
		"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, route_site_id, created_at, modified_at) VALUES (?, ?, ?, ?, ?, 'route', ?, ?)",
		[wakeId, THREAD, kind, owner, state, T0, T0],
	);
}

const record = (wakeId: string) =>
	db
		.query("SELECT state, outcome_taken_at FROM external_wake_sends WHERE wake_id = ?")
		.get(wakeId) as { state: string; outcome_taken_at: string | null };

const notices = (wakeId: string) =>
	(
		db
			.query("SELECT COUNT(*) AS n FROM messages WHERE id = ? AND role = 'alert'")
			.get(externalTurnInterruptedNoticeId(wakeId)) as { n: number }
	).n;

describe("retireOrphanedRunExternalWakes", () => {
	it("marks a settled wake of a settled aux seed taken, with no notice", () => {
		seed("s1", { foreground_parent: { thread_id: "p", call_id: "c" }, foreground_settled: true });
		send("w1", "aux", "s1", "refused");
		expect(retireOrphanedRunExternalWakes(db, SITE, logger)).toEqual({
			retired: 1,
			interrupted: 0,
		});
		expect(record("w1").outcome_taken_at).not.toBeNull();
		expect(notices("w1")).toBe(0);
	});
	it("interrupts an unsettled wake of a reported, deleted or missing seed, once", () => {
		seed("s2", { background_parent: { thread_id: "p", call_id: "c" }, background_reported: true });
		seed("s3", null, 1);
		send("w2", "aux", "s2", "accepted");
		send("w3", "aux", "s3", "sending");
		send("w4", "aux", "missing-seed", "uncertain");
		expect(retireOrphanedRunExternalWakes(db, SITE, logger)).toEqual({
			retired: 0,
			interrupted: 3,
		});
		for (const w of ["w2", "w3", "w4"]) {
			expect(record(w)).toMatchObject({ state: "interrupted" });
			expect(record(w).outcome_taken_at).not.toBeNull();
			expect(notices(w)).toBe(1);
		}
		expect(retireOrphanedRunExternalWakes(db, SITE, logger)).toEqual({
			retired: 0,
			interrupted: 0,
		});
		expect(notices("w2")).toBe(1);
	});

	it("leaves the wake of a live aux seed alone, foreground or background", () => {
		seed("s5", { foreground_parent: { thread_id: "p", call_id: "c" } });
		seed("s5b", { background_parent: { thread_id: "p", call_id: "c2" } });
		send("w5", "aux", "s5", "accepted");
		send("w5b", "aux", "s5b", "refused");
		expect(retireOrphanedRunExternalWakes(db, SITE, logger)).toEqual({
			retired: 0,
			interrupted: 0,
		});
		expect(record("w5")).toEqual({ state: "accepted", outcome_taken_at: null });
		expect(record("w5b")).toEqual({ state: "refused", outcome_taken_at: null });
	});

	it("retires wakes of a task that is over, deleted or gone", () => {
		task("t-done", "completed");
		task("t-del", "running", 1);
		send("w6", "task", `firing:t-done:${AT}`, "result_received");
		send("w7", "task", `firing:t-del:${AT}`, "accepted");
		send("w8", "task", "event:t-gone:m-1", "sending");
		expect(retireOrphanedRunExternalWakes(db, SITE, logger)).toEqual({
			retired: 1,
			interrupted: 2,
		});
		expect(record("w6")).toMatchObject({ state: "result_received" });
		expect(record("w6").outcome_taken_at).not.toBeNull();
		expect(record("w7").state).toBe("interrupted");
		expect(record("w8").state).toBe("interrupted");
		expect(notices("w7")).toBe(1);
	});

	it("leaves the wakes of a claimed or running task alone", () => {
		task("t-run", "running");
		task("t-claim", "claimed");
		send("w9", "task", `firing:t-run:${AT}`, "accepted");
		send("w10", "task", `firing:t-claim:${AT}`, "refused");
		expect(retireOrphanedRunExternalWakes(db, SITE, logger)).toEqual({
			retired: 0,
			interrupted: 0,
		});
		expect(record("w9").outcome_taken_at).toBeNull();
		expect(record("w10").outcome_taken_at).toBeNull();
	});

	it("never touches message wakes or a taken record", () => {
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, route_site_id, created_at, modified_at) VALUES ('wm', ?, 'message', NULL, 'accepted', 'route', ?, ?)",
			[THREAD, T0, T0],
		);
		send("w11", "aux", "missing", "refused");
		db.run("UPDATE external_wake_sends SET outcome_taken_at = ? WHERE wake_id = 'w11'", [T0]);
		expect(retireOrphanedRunExternalWakes(db, SITE, logger)).toEqual({
			retired: 0,
			interrupted: 0,
		});
		expect(record("wm")).toEqual({ state: "accepted", outcome_taken_at: null });
	});
});

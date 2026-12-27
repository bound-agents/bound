import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { insertRow } from "../../change-log";
import { applySchema } from "../../schema";
import { deleteResumeWait, listResumeWaits, setResumeWait } from "../resume-waits";
import { listRateLimitParkTasksWithoutThread } from "../tasks";

describe("usage-limit resumes without a thread row (#974)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	afterEach(() => db.close());

	it("keeps the time waited per task, off the change log", () => {
		setResumeWait(db, "a", 0);
		setResumeWait(db, "b", 10.4);
		setResumeWait(db, "a", 7);
		db.run("INSERT INTO local_flags (key, value, set_at) VALUES ('other', '1', '')");
		expect(listResumeWaits(db)).toEqual(
			new Map([
				["a", 7],
				["b", 10],
			]),
		);
		deleteResumeWait(db, "a");
		expect([...listResumeWaits(db).keys()]).toEqual(["b"]);
		expect(db.query("SELECT 1 FROM change_log").all()).toEqual([]);
	});

	it("lists only unsettled resumes whose thread row is absent", () => {
		const now = new Date().toISOString();
		const add = (id: string, status: string, thread: string, reason = "rate_limit_park") =>
			insertRow(
				db,
				"tasks",
				{
					id,
					type: "deferred",
					status,
					trigger_spec: JSON.stringify({ type: "deferred", reason }),
					thread_id: thread,
					created_at: now,
					modified_at: now,
					deleted: 0,
				} as never,
				"site",
			);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('here', 'u', 'web', 'h', 0, ?, ?, ?, 0)",
			[now, now, now],
		);
		for (const status of ["pending", "claimed", "running", "failed", "completed", "cancelled"])
			add(status, status, "absent");
		add("present", "pending", "here");
		add("ordinary", "pending", "absent", "other");
		expect(
			listRateLimitParkTasksWithoutThread(db)
				.map((task) => task.id)
				.sort(),
		).toEqual(["claimed", "failed", "pending", "running"]);
	});
});

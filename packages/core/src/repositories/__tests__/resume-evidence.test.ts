import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema } from "../../schema";
import { readResumeEvidence } from "../resume-waits";

it("reads the rows that can show how a resume ended, in order, from its own park (#982)", () => {
	const db = new Database(":memory:");
	try {
		applySchema(db);
		const at = "2026-01-01T06:00:00.000Z";
		let minute = 0;
		const add = (role: string, content: string, metadata: string | null = null, thread = "t") =>
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, metadata, created_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, 'h', 0)",
				[
					`m${minute}`,
					thread,
					role,
					content,
					metadata,
					`2026-01-01T00:${String(minute++).padStart(2, "0")}:00.000Z`,
				],
			);
		add("user", "before the park");
		add("developer", `[Usage limit] It resumes at ${at}.`);
		add("user", "between the parks");
		add("developer", `[Usage limit] It resumes at ${at}.`, '{"resume_task_id":"other"}');
		add("developer", `[Usage limit] It resumes at ${at}.`, '{"resume_task_id":"task"}');
		add("developer", "[Background result] done", "not json");
		add("tool_result", "late");
		add("alert", "Error");
		add("user", "elsewhere", null, "other");
		add("developer", "wakeup", JSON.stringify({ source: "scheduler", task_id: "other" }));
		add("developer", "wakeup", JSON.stringify({ source: "scheduler", task_id: "task" }));
		add("tool_call", "x".repeat(100));

		const since = "2026-01-01T00:01:00.000Z";
		const read = (taskId: string) =>
			readResumeEvidence(db, "t", since, { taskId, at }, (rows) => [...rows]);
		const head = `[Usage limit] It resumes at ${at}`.slice(0, 40);
		const own = [
			{ role: "developer", head, parks: 1, wakeup: null, run: null },
			{ role: "developer", head: "[Background result] done", parks: 0, wakeup: null, run: null },
			{ role: "developer", head: "wakeup", parks: 0, wakeup: "other", run: null },
			{ role: "developer", head: "wakeup", parks: 0, wakeup: "task", run: null },
			{ role: "tool_call", head: "", parks: 0, wakeup: null, run: null },
		];
		expect(read("task")).toEqual(own);
		// Without a message that names it, the one that names no resume is its park.
		const old = read("unnamed");
		expect(old.map((row) => row.parks)).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
		expect(old[1].role).toBe("user");
	} finally {
		db.close();
	}
});

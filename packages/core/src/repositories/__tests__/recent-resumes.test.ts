import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, ensureDeferredIndexes } from "../../schema";
import {
	listRecentRateLimitParkTasksForThread,
	RECENT_PARK_MESSAGES_WITHOUT_INDEX,
} from "../tasks";

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

describe("the newest usage-limit resumes of a thread (#989)", () => {
	let db: Database;
	let messages = 0;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});
	afterEach(() => db.close());

	const task = (id: string, status: string, minute: number) =>
		db.run(
			"INSERT INTO tasks (id, type, status, trigger_spec, created_at, modified_at, thread_id) VALUES (?, 'deferred', ?, ?, ?, ?, 't')",
			[id, status, '{"type":"deferred","reason":"rate_limit_park"}', at(minute), at(minute)],
		);
	const say = (metadata: string | null, minute: number, thread = "t") =>
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, metadata, created_at, host_origin, deleted) VALUES (?, ?, 'developer', 'x', ?, ?, 'h', 0)",
			[`m${messages++}`, thread, metadata, at(minute)],
		);
	const wake = (id: string, minute: number) =>
		say(JSON.stringify({ source: "scheduler", task_id: id }), minute);
	const parkMessage = (id: string, minute: number, thread?: string) =>
		say(JSON.stringify({ resume_task_id: id }), minute, thread);

	/** The lookup's result, and each statement it ran with its parameters. */
	function recorded() {
		const calls: Array<{ text: string; params: unknown[] }> = [];
		const query = db.query.bind(db);
		db.query = ((text: string) => {
			const statement = query(text);
			const run =
				(method: "get" | "all") =>
				(...params: never[]) => {
					calls.push({ text, params });
					return statement[method](...params);
				};
			return { get: run("get"), all: run("all") };
		}) as never;
		const rows = listRecentRateLimitParkTasksForThread(db, "t");
		db.query = query as never;
		return { rows, calls };
	}

	it("looks for a wakeup only for those of the newest three that have not ended", () => {
		for (let i = 0; i < 40; i++) task(`p${i}`, "running", i);
		db.run("UPDATE tasks SET status = 'completed' WHERE id = 'p38'");
		wake("p37", 50);
		wake("p38", 51);

		const { rows, calls } = recorded();
		expect(rows).toEqual([
			{ id: "p39", status: "running", woke: false },
			{ id: "p38", status: "completed", woke: false },
			{ id: "p37", status: "running", woke: true },
		]);
		const wakeups = calls.filter(({ text }) => text.includes("'$.source'"));
		expect(
			wakeups.map(({ params }) => params.filter((value) => /^p\d+$/.test(String(value)))),
		).toEqual([["p39"], ["p37"]]);
		// No statement may visit the thread once per resume.
		for (const { text, params } of calls) {
			const plan = db.query(`EXPLAIN QUERY PLAN ${text}`).all(...(params as never[])) as Array<{
				detail: string;
			}>;
			expect(plan.filter((step) => step.detail.includes("CORRELATED"))).toEqual([]);
		}
	});

	it("includes a resume known only from its park message, without scanning the thread for it", () => {
		task("synced", "cancelled", 1);
		parkMessage("synced", 2);
		parkMessage("unsynced", 3);
		wake("begun", 6);
		parkMessage("begun", 5);
		parkMessage("elsewhere", 7, "other");
		say('"resume_task_id", not JSON', 8);

		const { rows, calls } = recorded();
		expect(rows).toEqual([
			{ id: "begun", status: null, woke: true },
			{ id: "unsynced", status: null, woke: false },
			{ id: "synced", status: "cancelled", woke: false },
		]);
		const parks = calls.find(({ text }) => text.includes("resume_task_id"));
		if (!parks) throw new Error("no park lookup");
		const plan = db
			.query(`EXPLAIN QUERY PLAN ${parks.text}`)
			.all(...(parks.params as never[])) as Array<{ detail: string }>;
		expect(plan.map((step) => step.detail).join("\n")).toContain("idx_messages_parks");
	});

	it("keeps to three when more resumes are known only from their messages", () => {
		for (let i = 0; i < 40; i++) parkMessage(`p${i}`, i);
		const { rows, calls } = recorded();
		expect(rows.map((row) => row.id)).toEqual(["p39", "p38", "p37"]);
		expect(calls.filter(({ text }) => text.includes("'$.source'"))).toHaveLength(3);
	});

	// A large database builds the index after boot (#991), and may leave it for the
	// offline command (#1050).
	it("finds an unsynced resume from the thread's recent messages until the index exists", () => {
		db.run("DROP INDEX idx_messages_parks");
		task("ended", "completed", 1);
		task("begun", "running", 2);
		wake("begun", 3);
		parkMessage("unsynced", 4);

		const before = recorded();
		expect(before.rows).toEqual([
			{ id: "unsynced", status: null, woke: false },
			{ id: "begun", status: "running", woke: true },
			{ id: "ended", status: "completed", woke: false },
		]);
		const parks = before.calls.find(({ text }) => text.includes("resume_task_id"));
		if (!parks) throw new Error("no park lookup");
		const plan = (
			db.query(`EXPLAIN QUERY PLAN ${parks.text}`).all(...(parks.params as never[])) as Array<{
				detail: string;
			}>
		)
			.map((step) => step.detail)
			.join("\n");
		// Bounded: a seek on the thread's index, never a read of the whole table.
		expect(plan).toContain("idx_messages_thread");
		expect(plan).not.toMatch(/SCAN messages\b/);

		ensureDeferredIndexes(db);
		expect(recorded().rows).toEqual(before.rows);
	});

	it("reads only the newest messages of a long thread until the index exists", () => {
		db.run("DROP INDEX idx_messages_parks");
		parkMessage("old", 0);
		for (let i = 0; i < RECENT_PARK_MESSAGES_WITHOUT_INDEX; i++) say(null, 1);
		parkMessage("recent", 2);
		const { rows } = recorded();
		expect(rows.map((row) => row.id)).toEqual(["recent"]);
		// With the index, the older park is found too.
		ensureDeferredIndexes(db);
		expect(recorded().rows.map((row) => row.id)).toEqual(["recent", "old"]);
	});
});

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { insertRow, updateRow, updateRowIf } from "../change-log";
import { createDatabase } from "../database";
import {
	applyExternalWakeTurnsSchema,
	findOtherLiveTaskWake,
	recordExternalWakeClaim,
} from "../external-wake-turns";
import { applySchema } from "../schema";
import { mergeTaskRows, TASK_RUN_COLUMNS, TASK_SETTINGS_COLUMNS } from "../task-row-merge";

// #1085 R-ET174, R-ET188, §4.2: the task's mark (`external_wake`) belongs to the run group,
// and a write that ends the run clears it.

let db: Database;
const SITE = "site-a";
const T0 = "2027-01-01T00:00:00.000Z";
const LATER = "2999-01-01T00:00:00.000Z";
const MARK = JSON.stringify({ wakeId: "w1", routeSiteId: "route" });

const row = (): Record<string, unknown> =>
	db.query("SELECT * FROM tasks WHERE id = 't1'").get() as Record<string, unknown>;

function insertRunning(): void {
	insertRow(
		db,
		"tasks",
		{
			id: "t1",
			type: "deferred",
			status: "running",
			trigger_spec: "in:1m",
			created_at: T0,
			modified_at: T0,
			deleted: 0,
			claimed_by: SITE,
			lease_id: "L",
		} as never,
		SITE,
	);
}

const mark = () =>
	updateRowIf(
		db,
		"tasks",
		"t1",
		{ status: "running", lease_id: "L" },
		{ external_wake: MARK },
		SITE,
	);

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
});

describe("tasks.external_wake (#1085 R-ET174)", () => {
	it("is a nullable column of the run group", () => {
		insertRunning();
		expect(row().external_wake).toBeNull();
		expect(TASK_RUN_COLUMNS as readonly string[]).toContain("external_wake");
		expect(TASK_SETTINGS_COLUMNS as readonly string[]).not.toContain("external_wake");
	});

	it("a mark write raises only the run stamp", () => {
		insertRunning();
		const before = row();
		expect(mark()).toBe(true);
		const after = row();
		expect(after.external_wake).toBe(MARK);
		expect(String(after.run_modified_at) > String(before.run_modified_at)).toBe(true);
		expect(after.settings_modified_at).toBe(before.settings_modified_at);
		expect(after.run_gen).toBe(before.run_gen);
	});

	it("is merged with the run group, and a cleared lease is never brought back (R-ET188)", () => {
		insertRunning();
		const base = row();
		mark();
		const marked = row();
		const edited = { ...base, model_hint: "m", settings_modified_at: LATER, modified_at: LATER };
		for (const out of [mergeTaskRows(marked, edited), mergeTaskRows(edited, marked)]) {
			expect(out.external_wake).toBe(MARK);
			expect(out.model_hint).toBe("m");
		}
		const evicted = {
			...marked,
			status: "pending",
			claimed_by: null,
			lease_id: null,
			external_wake: null,
			run_gen: Number(marked.run_gen) + 1,
			run_gen_key: "evict",
			run_modified_at: LATER,
			modified_at: LATER,
		};
		for (const out of [mergeTaskRows(marked, evicted), mergeTaskRows(evicted, marked)]) {
			expect(out.external_wake).toBeNull();
			expect(out.lease_id).toBeNull();
		}
	});

	for (const status of ["completed", "failed", "pending", "cancelled"] as const) {
		it(`a write that moves the run to ${status} clears the mark`, () => {
			insertRunning();
			mark();
			expect(
				updateRowIf(db, "tasks", "t1", { lease_id: "L" }, { status, lease_id: null }, SITE),
			).toBe(true);
			expect(row().external_wake).toBeNull();
			mark();
			db.run("UPDATE tasks SET status = 'running', lease_id = 'L' WHERE id = 't1'");
			mark();
			updateRow(db, "tasks", "t1", { status }, SITE);
			expect(row().external_wake).toBeNull();
		});
	}

	it("a refresh, or a write that names a mark, keeps it", () => {
		insertRunning();
		mark();
		updateRowIf(db, "tasks", "t1", { lease_id: "L" }, { heartbeat_at: LATER }, SITE);
		expect(row().external_wake).toBe(MARK);
		updateRow(db, "tasks", "t1", { status: "running", heartbeat_at: T0 }, SITE);
		expect(row().external_wake).toBe(MARK);
		const other = JSON.stringify({ wakeId: "w2", routeSiteId: "route" });
		updateRow(db, "tasks", "t1", { status: "pending", external_wake: other }, SITE);
		expect(row().external_wake).toBe(other);
	});

	it("a soft delete clears the mark unless it names one", () => {
		insertRunning();
		mark();
		updateRow(db, "tasks", "t1", { deleted: 1 }, SITE);
		expect(row().external_wake).toBeNull();
		db.run("UPDATE tasks SET deleted = 0 WHERE id = 't1'");
		mark();
		updateRow(db, "tasks", "t1", { deleted: 1, external_wake: MARK }, SITE);
		expect(row().external_wake).toBe(MARK);
	});
});

describe("route host: wakes of one task (#1085 R-ET177, R-ET193)", () => {
	const wake = (taskId?: string) =>
		JSON.stringify({ thread_id: "th", model: "m", ...(taskId && { task_id: taskId }) });

	beforeEach(() => applyExternalWakeTurnsSchema(db));

	it("a claim records the wake's task; another wake of it is found while claimed or open", () => {
		recordExternalWakeClaim(db, { id: "w1", kind: "notify_wakeup", payload: wake("task-1") }, T0);
		const link = db.query("SELECT task_id FROM external_wake_turns WHERE wake_id = 'w1'").get() as {
			task_id: string | null;
		};
		expect(link.task_id).toBe("task-1");
		expect(findOtherLiveTaskWake(db, "task-1", "w1")).toBeNull();
		expect(findOtherLiveTaskWake(db, "task-1", "w2")).toBe("w1");
		expect(findOtherLiveTaskWake(db, "task-2", "w2")).toBeNull();
		db.run("UPDATE external_wake_turns SET state = 'open' WHERE wake_id = 'w1'");
		expect(findOtherLiveTaskWake(db, "task-1", "w2")).toBe("w1");
		for (const state of ["finished", "refused"]) {
			db.run("UPDATE external_wake_turns SET state = ? WHERE wake_id = 'w1'", [state]);
			expect(findOtherLiveTaskWake(db, "task-1", "w2")).toBeNull();
		}
	});

	it("a wake without a task records none", () => {
		recordExternalWakeClaim(db, { id: "w1", kind: "notify_wakeup", payload: wake() }, T0);
		const link = db.query("SELECT task_id FROM external_wake_turns WHERE wake_id = 'w1'").get() as {
			task_id: string | null;
		};
		expect(link.task_id).toBeNull();
	});

	it("an older links table gains the column", () => {
		const old = createDatabase(":memory:");
		old.run(
			"CREATE TABLE external_wake_turns (wake_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, source_site TEXT, state TEXT NOT NULL, turn_id TEXT, outcome TEXT, claimed_at TEXT NOT NULL, settled_at TEXT) STRICT",
		);
		applyExternalWakeTurnsSchema(old);
		applyExternalWakeTurnsSchema(old);
		const columns = (
			old.query("PRAGMA table_info(external_wake_turns)").all() as Array<{
				name: string;
			}>
		).map((c) => c.name);
		expect(columns).toContain("task_id");
	});
});

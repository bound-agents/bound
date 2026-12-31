/**
 * #914: redacting a thread must never change a task's status, lease, claim, counters,
 * heartbeat or schedule on any host. `tasks` is a whole-row last-writer-wins table, so
 * any write of the redacting host's copy would carry its stale scheduler columns.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { applyEvent, applySnapshotRows } from "../../../sync/src/reducers";
import { redactThread } from "../redaction";

const T0 = "2026-01-01T00:00:00.000Z";
const CLAIMED = "2026-01-01T00:10:00.000Z";
const DONE = "2026-01-01T00:20:00.000Z";
const SCHEDULER_COLUMNS =
	"status, lease_id, claimed_by, claimed_at, run_count, consecutive_failures, heartbeat_at, next_run_at, last_run_at, result, modified_at";

const open: Database[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

function host(site: string): Database {
	const db = new Database(":memory:");
	open.push(db);
	applySchema(db);
	applyMetricsSchema(db);
	insertRow(
		db,
		"threads",
		{
			id: "t1",
			user_id: "u1",
			interface: "web",
			host_origin: "A",
			color: 0,
			created_at: T0,
			last_message_at: T0,
			modified_at: T0,
			deleted: 0,
		} as never,
		site,
	);
	return db;
}

function addTask(db: Database, site: string, over: Record<string, unknown>): void {
	insertRow(
		db,
		"tasks",
		{
			id: "k1",
			type: "cron",
			status: "pending",
			trigger_spec: "0 * * * *",
			payload: "p",
			thread_id: "t1",
			origin_thread_id: null,
			created_at: T0,
			created_by: null,
			run_count: 3,
			alert_threshold: 3,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			no_history: 0,
			require_success: 0,
			allow_fallback: 0,
			result: "last run said hunter2",
			error: null,
			lease_id: null,
			claimed_by: null,
			claimed_at: null,
			heartbeat_at: null,
			last_run_at: null,
			next_run_at: "2026-01-01T01:00:00.000Z",
			modified_at: T0,
			deleted: 0,
			...over,
		} as never,
		site,
	);
}

const taskEntries = (db: Database) =>
	db
		.query("SELECT * FROM change_log WHERE table_name = 'tasks' ORDER BY rowid")
		.all() as ChangeLogEntry[];
const taskRow = (db: Database) =>
	db.query(`SELECT ${SCHEDULER_COLUMNS} FROM tasks WHERE id = 'k1'`).get() as Record<
		string,
		unknown
	>;
const fullRow = (db: Database) =>
	db.query("SELECT * FROM tasks WHERE id = 'k1'").get() as Record<string, unknown>;

type Route = (to: Database, from: Database, since: number) => void;
const ROUTES: Record<string, Route> = {
	replay: (to, from, since) => {
		for (const entry of taskEntries(from).slice(since)) applyEvent(to, entry);
	},
	"snapshot or row pull": (to, from) => {
		applySnapshotRows(to, "tasks", [fullRow(from)]);
	},
};

const CASES = {
	"A holds pending, B runs it under lease L": {
		a: {},
		b: {
			status: "running",
			lease_id: "L",
			claimed_by: "B",
			claimed_at: CLAIMED,
			heartbeat_at: CLAIMED,
			modified_at: CLAIMED,
		},
	},
	"A holds running, B has finished it": {
		a: {
			status: "running",
			lease_id: "L",
			claimed_by: "B",
			claimed_at: CLAIMED,
			heartbeat_at: CLAIMED,
			modified_at: CLAIMED,
		},
		b: {
			status: "pending",
			run_count: 4,
			last_run_at: DONE,
			next_run_at: "2026-01-01T02:00:00.000Z",
			result: "new run output",
			modified_at: DONE,
		},
	},
};

describe("redacting a thread on A leaves B's newer task row as B had it", () => {
	for (const [name, { a: aOver, b: bOver }] of Object.entries(CASES)) {
		for (const [route, sync] of Object.entries(ROUTES)) {
			it(`${name}; A's writes reach B first (${route})`, () => {
				const a = host("A");
				const b = host("B");
				addTask(a, "A", aOver);
				addTask(b, "B", bOver);
				const before = taskRow(b);
				const aSince = taskEntries(a).length;
				expect(redactThread(a, "t1", "A").ok).toBe(true);
				sync(b, a, aSince);
				expect(taskRow(b)).toEqual(before);
				sync(a, b, 0);
				expect(taskRow(a)).toEqual(before);
			});

			it(`${name}; B's row reaches A first (${route})`, () => {
				const a = host("A");
				const b = host("B");
				addTask(a, "A", aOver);
				addTask(b, "B", bOver);
				const before = taskRow(b);
				const aSince = taskEntries(a).length;
				expect(redactThread(a, "t1", "A").ok).toBe(true);
				sync(a, b, 0);
				sync(b, a, aSince);
				expect(taskRow(b)).toEqual(before);
				expect(taskRow(a)).toEqual(before);
			});
		}
	}

	it("writes nothing to tasks, so no route can carry A's copy", () => {
		const a = host("A");
		addTask(a, "A", { status: "failed", error: "hunter2" });
		const since = taskEntries(a).length;
		const before = fullRow(a);
		expect(redactThread(a, "t1", "A").ok).toBe(true);
		expect(taskEntries(a).length).toBe(since);
		expect(fullRow(a)).toEqual(before);
	});
});

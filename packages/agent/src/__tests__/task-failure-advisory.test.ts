/**
 * #1078: one failure advisory per task across hosts, closed when the task
 * next succeeds or is cancelled, and not reopened after a dismissal within
 * the same run of failures.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	insertRow,
	setChangelogEventBus,
} from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { applyLWWReducer } from "@bound/sync";
import { dismissAdvisory } from "../advisories";
import { cancelTask } from "../task-cancel";
import {
	closeTaskFailureAdvisory,
	raiseTaskFailureAdvisory,
	taskFailureAdvisoryId,
} from "../task-failure-advisory";

const T0 = Date.parse("2026-12-31T01:00:00.000Z");
const siteA = "site-a";
const siteB = "site-b";

function at(offsetMs: number): void {
	setSystemTime(new Date(T0 + offsetMs));
}

function makeDb(): Database {
	const db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function seedTask(db: Database, siteId: string, taskId: string, failures: number): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"tasks",
		{
			id: taskId,
			type: "cron",
			status: "pending",
			trigger_spec: JSON.stringify({ type: "cron", expression: "*/15 * * * *" }),
			payload: null,
			created_at: now,
			created_by: siteId,
			thread_id: null,
			next_run_at: now,
			run_count: 3,
			no_history: 0,
			inject_mode: "results",
			require_success: 0,
			alert_threshold: 3,
			consecutive_failures: failures,
			event_depth: 0,
			no_quiescence: 0,
			allow_fallback: 0,
			modified_at: now,
			deleted: 0,
		} as never,
		siteId,
	);
}

const content = (failures: number) => ({
	title: `Task has failed ${failures} times consecutively`,
	detail: `failed ${failures} times`,
	action: "Review the task.",
	impact: "The task is not completing.",
	evidence: JSON.stringify({ failures }),
});

function rows(db: Database, taskId: string) {
	return db
		.query("SELECT id, status, deleted FROM advisories WHERE evidence LIKE ? OR id = ?")
		.all("%failures%", taskFailureAdvisoryId(taskId)) as Array<{
		id: string;
		status: string;
		deleted: number;
	}>;
}

function openRows(db: Database, taskId: string) {
	return rows(db, taskId).filter(
		(r) => r.deleted === 0 && r.status !== "applied" && r.status !== "dismissed",
	);
}

describe("#1078: task failure advisories", () => {
	let dbA: Database;
	let dbB: Database;
	const cursors = new Map<string, string>();

	function ship(from: Database, fromSite: string, to: Database): void {
		const entries = from
			.query("SELECT * FROM change_log WHERE site_id = ? AND hlc > ? ORDER BY hlc ASC")
			.all(fromSite, cursors.get(fromSite) ?? "") as ChangeLogEntry[];
		for (const entry of entries) applyLWWReducer(to, entry);
		const last = entries.at(-1);
		if (last) cursors.set(fromSite, last.hlc);
	}

	beforeEach(() => {
		setChangelogEventBus(null);
		cursors.clear();
		at(0);
		dbA = makeDb();
		dbB = makeDb();
	});

	afterEach(() => {
		setSystemTime();
		dbA.close();
		dbB.close();
	});

	it("keeps one advisory when two hosts file before they sync", () => {
		const taskId = randomUUID();
		seedTask(dbA, siteA, taskId, 3);
		ship(dbA, siteA, dbB);
		at(1000);
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(3));
		at(2000);
		raiseTaskFailureAdvisory(dbB, siteB, { id: taskId, thread_id: null }, content(3));
		ship(dbA, siteA, dbB);
		ship(dbB, siteB, dbA);
		expect(openRows(dbA, taskId)).toHaveLength(1);
		expect(openRows(dbB, taskId)).toHaveLength(1);
		expect(rows(dbA, taskId)).toHaveLength(1);
	});

	it("refreshes the open advisory instead of filing a second one on the same host", () => {
		const taskId = randomUUID();
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(3));
		at(1000);
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(4));
		expect(rows(dbA, taskId)).toHaveLength(1);
		expect(openRows(dbA, taskId)).toHaveLength(1);
	});

	it("closes on another host that already has the advisory", () => {
		const taskId = randomUUID();
		seedTask(dbA, siteA, taskId, 3);
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(3));
		ship(dbA, siteA, dbB);
		at(1000);
		expect(closeTaskFailureAdvisory(dbB, siteB, taskId, { mayExist: true })).toBe(true);
		ship(dbB, siteB, dbA);
		expect(openRows(dbA, taskId)).toHaveLength(0);
		expect(openRows(dbB, taskId)).toHaveLength(0);
	});

	it("closes on a host that has not yet received the advisory", () => {
		const taskId = randomUUID();
		seedTask(dbA, siteA, taskId, 3);
		ship(dbA, siteA, dbB);
		at(1000);
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(3));
		at(2000);
		// B saw the failing task but not the advisory, then the task succeeded there.
		closeTaskFailureAdvisory(dbB, siteB, taskId, { mayExist: true });
		ship(dbA, siteA, dbB);
		ship(dbB, siteB, dbA);
		expect(openRows(dbA, taskId)).toHaveLength(0);
		expect(openRows(dbB, taskId)).toHaveLength(0);
	});

	it("writes nothing on success when the task never reached its threshold", () => {
		const taskId = randomUUID();
		expect(closeTaskFailureAdvisory(dbA, siteA, taskId, { mayExist: false })).toBe(false);
		expect(rows(dbA, taskId)).toHaveLength(0);
	});

	it("closes when the task is cancelled on another host", () => {
		const taskId = randomUUID();
		seedTask(dbA, siteA, taskId, 3);
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(3));
		ship(dbA, siteA, dbB);
		at(1000);
		cancelTask(dbB, taskId, siteB);
		ship(dbB, siteB, dbA);
		expect(openRows(dbA, taskId)).toHaveLength(0);
	});

	it("does not reopen a dismissal in the same run, but a later run reopens it", () => {
		const taskId = randomUUID();
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(3));
		dismissAdvisory(dbA, taskFailureAdvisoryId(taskId), { note: "known", by: "operator" }, siteA);
		at(1000);
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(3));
		expect(openRows(dbA, taskId)).toHaveLength(0);
		// The task succeeds: the run of failures ends.
		at(2000);
		closeTaskFailureAdvisory(dbA, siteA, taskId, { mayExist: true });
		at(3000);
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(3));
		expect(openRows(dbA, taskId)).toHaveLength(1);
		expect(rows(dbA, taskId)).toHaveLength(1);
	});

	it("closes on a host whose clock is behind the one that filed", () => {
		const taskId = randomUUID();
		at(600_000);
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(3));
		ship(dbA, siteA, dbB);
		at(300_000);
		closeTaskFailureAdvisory(dbB, siteB, taskId, { mayExist: true });
		ship(dbB, siteB, dbA);
		expect(openRows(dbA, taskId)).toHaveLength(0);
		expect(openRows(dbB, taskId)).toHaveLength(0);
	});

	it("reopens on a host whose clock is behind the one that closed", () => {
		const taskId = randomUUID();
		raiseTaskFailureAdvisory(dbA, siteA, { id: taskId, thread_id: null }, content(3));
		at(600_000);
		closeTaskFailureAdvisory(dbA, siteA, taskId, { mayExist: true });
		ship(dbA, siteA, dbB);
		at(300_000);
		raiseTaskFailureAdvisory(dbB, siteB, { id: taskId, thread_id: null }, content(3));
		ship(dbB, siteB, dbA);
		expect(openRows(dbA, taskId)).toHaveLength(1);
		expect(openRows(dbB, taskId)).toHaveLength(1);
	});
});

/**
 * #1076: a backfill pull must not take the lease from a live run, and a firing
 * whose run here lost its lease is recorded, not passed off as done elsewhere.
 *
 * Two hosts with the real reducers: the runner ships its change_log to the hub
 * with `applyLWWReducer` and pulls the hub's row image the way backfill does
 * (`mergeDiffEntries` routing, then `applySnapshotRowsWithCounts`).
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AgentLoopConfig, AgentLoopResult } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	getBackfillableEntriesSorted,
	insertDurableWork,
	insertRow,
	mergeDiffEntries,
} from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { applyLWWReducer } from "@bound/sync";
import { applySnapshotRowsWithCounts } from "../../../sync/src/reducers";
import { Scheduler, taskFireIdempotencyKey } from "../scheduler";
import { findInterruption, LEASE_LOST_ERROR } from "../task-wakeup";
import { waitFor } from "./helpers";

const T0 = Date.parse("2026-12-30T19:30:53.179Z");
const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function at(ms: number): void {
	setSystemTime(new Date(ms));
}

function makeDb(): Database {
	const db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function ctxFor(db: Database, siteId: string): AppContext {
	return {
		db,
		logger: quiet,
		eventBus: new TypedEventEmitter(),
		hostName: `host-${siteId}`,
		siteId,
		config: {
			allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
			modelBackends: { backends: [], default: "mock" },
		},
		optionalConfig: {},
	} as unknown as AppContext;
}

type Internals = {
	running: boolean;
	runningTasks: Map<string, { leaseId: string; abort: AbortController }>;
	updateHeartbeats(): void;
	phase3Run(only?: string[]): void;
};

describe("#1076: a live run keeps its lease through a backfill pull", () => {
	let runner: Database;
	let hub: Database;
	const runnerSite = "site-runner";
	const cursors = new Map<string, string>();
	const releases: Array<() => void> = [];
	let runs = 0;
	let aborted = 0;
	const live: Internals[] = [];

	function ship(from: Database, fromSite: string, to: Database): void {
		const entries = from
			.query("SELECT * FROM change_log WHERE site_id = ? AND hlc > ? ORDER BY hlc ASC")
			.all(fromSite, cursors.get(fromSite) ?? "") as ChangeLogEntry[];
		for (const entry of entries) applyLWWReducer(to, entry);
		const last = entries.at(-1);
		if (last) cursors.set(fromSite, last.hlc);
	}

	/** The runner's backfill against the hub for `tasks`: pull what the diff routes to pull. */
	function backfillPull(): number {
		const diff = mergeDiffEntries(
			getBackfillableEntriesSorted(runner, "tasks"),
			getBackfillableEntriesSorted(hub, "tasks"),
		);
		const pull = diff.remoteOnly.concat(diff.remoteNewerMismatch);
		if (pull.length === 0) return 0;
		const rows = pull.map(
			(id) => hub.query("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown>,
		);
		return applySnapshotRowsWithCounts(runner, "tasks", rows).applied;
	}

	function row(db: Database, id: string) {
		return db
			.query(
				"SELECT status, lease_id, claimed_by, next_run_at, error, consecutive_failures, run_count, modified_at FROM tasks WHERE id = ?",
			)
			.get(id) as {
			status: string;
			lease_id: string | null;
			claimed_by: string | null;
			next_run_at: string | null;
			error: string | null;
			consecutive_failures: number;
			run_count: number;
			modified_at: string;
		};
	}

	function seedDueTask(id: string, nextRunAt: string): void {
		const now = new Date().toISOString();
		insertRow(
			runner,
			"tasks",
			{
				id,
				type: "cron",
				status: "pending",
				trigger_spec: JSON.stringify({ type: "cron", expression: "*/30 * * * *" }),
				payload: "watch",
				created_at: now,
				created_by: "system",
				owner_user_id: "system",
				thread_id: null,
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
				next_run_at: nextRunAt,
				last_run_at: now,
				run_count: 3,
				max_runs: null,
				requires: null,
				model_hint: null,
				no_history: 1,
				inject_mode: "status",
				depends_on: null,
				require_success: 0,
				alert_threshold: 5,
				consecutive_failures: 0,
				event_depth: 0,
				no_quiescence: 1,
				heartbeat_at: null,
				result: null,
				error: "",
				allow_fallback: 0,
				modified_at: now,
				deleted: 0,
			} as never,
			runnerSite,
		);
	}

	function makeScheduler(
		db: Database = runner,
		site = runnerSite,
	): { scheduler: Scheduler; internals: Internals } {
		db.run("DELETE FROM host_meta WHERE key = 'site_id'");
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [site]);
		const factory = (config: AgentLoopConfig) => ({
			run: () =>
				new Promise<AgentLoopResult>((resolve) => {
					runs++;
					const done = () => resolve({ messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 });
					releases.push(done);
					config.abortSignal?.addEventListener("abort", () => {
						aborted++;
						resolve({ messagesCreated: 1, toolCallsMade: 0, filesChanged: 0, aborted: true });
					});
				}),
		});
		const scheduler = new Scheduler(ctxFor(db, site), factory as never);
		const internals = scheduler as unknown as Internals;
		internals.running = true;
		live.push(internals);
		return { scheduler, internals };
	}

	async function fire(
		scheduler: Scheduler,
		id: string,
		scheduledAt: string,
		db: Database = runner,
		site = runnerSite,
	): Promise<void> {
		insertDurableWork(db, {
			id: randomUUID(),
			target_site_id: site,
			kind: "task_fire",
			payload: JSON.stringify({ task_id: id, scheduled_at: scheduledAt }),
			idempotency_key: taskFireIdempotencyKey({ task_id: id, scheduled_at: scheduledAt }),
		});
		await scheduler.processPendingTaskFire();
	}

	beforeEach(() => {
		at(T0);
		runner = makeDb();
		hub = makeDb();
		cursors.clear();
		releases.length = 0;
		live.length = 0;
		runs = 0;
		aborted = 0;
	});

	afterEach(async () => {
		for (const release of releases) release();
		// Let each run's end write before the databases close.
		await waitFor(() => live.every((host) => host.runningTasks.size === 0));
		await new Promise((resolve) => setTimeout(resolve, 20));
		setSystemTime();
		runner.close();
		hub.close();
	});

	it("claims and starts with row versions the hub applies, so a pull keeps the lease", async () => {
		const id = randomUUID();
		const due = "2026-12-30T20:00:00.000Z";
		seedDueTask(id, due);
		ship(runner, runnerSite, hub);

		// The claim and the start land in the same millisecond, as they do live.
		const start = Date.parse("2026-12-30T20:00:01.114Z");
		at(start);
		const { scheduler, internals } = makeScheduler();
		await fire(scheduler, id, due);
		await waitFor(() => runs === 1);
		const lease = row(runner, id).lease_id;
		expect(row(runner, id).status).toBe("running");
		ship(runner, runnerSite, hub);
		// The hub holds the running row, under the version the runner stores.
		expect(row(hub, id)).toMatchObject({ status: "running", lease_id: lease });
		expect(row(hub, id).modified_at).toBe(row(runner, id).modified_at);

		// The run refreshes its heartbeat; the hub applies the refresh.
		at(start + 30_000);
		internals.updateHeartbeats();
		ship(runner, runnerSite, hub);
		expect(row(hub, id).modified_at).toBe(row(runner, id).modified_at);

		// A backfill finds nothing newer on the hub, and the next refresh holds.
		at(start + 54_000);
		backfillPull();
		at(start + 57_000);
		internals.updateHeartbeats();
		expect(internals.runningTasks.get(id)?.abort.signal.aborted).toBe(false);
		expect(row(runner, id)).toMatchObject({ status: "running", lease_id: lease });
		expect(aborted).toBe(0);
	});

	it("still stops the run when the hub holds a newer claim from a peer", async () => {
		const id = randomUUID();
		const due = "2026-12-30T20:00:00.000Z";
		seedDueTask(id, due);
		ship(runner, runnerSite, hub);
		const start = Date.parse("2026-12-30T20:00:01.114Z");
		at(start);
		const { scheduler, internals } = makeScheduler();
		await fire(scheduler, id, due);
		await waitFor(() => runs === 1);
		ship(runner, runnerSite, hub);

		// A peer evicted and re-claimed the row after the runner's last write.
		at(start + 40_000);
		hub.run(
			"UPDATE tasks SET status = 'claimed', claimed_by = 'site-peer', lease_id = NULL, modified_at = ? WHERE id = ?",
			[new Date().toISOString(), id],
		);
		at(start + 54_000);
		expect(backfillPull()).toBe(1);
		internals.updateHeartbeats();
		expect(internals.runningTasks.get(id)?.abort.signal.aborted).toBe(true);
		expect(row(runner, id).claimed_by).toBe("site-peer");
	});

	it.each([10, -10])(
		"leaves one run when two hosts claim a firing with clocks %i minutes apart",
		async (minutes) => {
			const skew = minutes * 60_000;
			const hubSite = "site-hub";
			const id = randomUUID();
			const due = "2026-12-30T20:00:00.000Z";
			seedDueTask(id, due);
			ship(runner, runnerSite, hub);
			const start = Date.parse("2026-12-30T20:00:01.114Z");

			// Both hosts start the firing before either sees the other's claim.
			at(start);
			const a = makeScheduler();
			await fire(a.scheduler, id, due);
			await waitFor(() => runs === 1);
			at(start + skew);
			const b = makeScheduler(hub, hubSite);
			await fire(b.scheduler, id, due, hub, hubSite);
			await waitFor(() => runs === 2);
			ship(runner, runnerSite, hub);
			ship(hub, hubSite, runner);

			// The host with the later clock wins on both sides; the other run stops.
			at(start + 30_000);
			a.internals.updateHeartbeats();
			at(start + 30_000 + skew);
			b.internals.updateHeartbeats();
			await waitFor(() => aborted === 1);
			const winner = skew > 0 ? hubSite : runnerSite;
			for (const db of [runner, hub]) {
				expect(row(db, id)).toMatchObject({ status: "running", claimed_by: winner });
			}
			expect(row(runner, id).lease_id).toBe(row(hub, id).lease_id);

			// The surviving run completes, and both hosts hold the same next run.
			at(start + 60_000 + Math.max(skew, 0));
			for (const release of releases) release();
			await waitFor(() => live.every((host) => host.runningTasks.size === 0));
			ship(runner, runnerSite, hub);
			ship(hub, hubSite, runner);
			for (const db of [runner, hub]) {
				expect(row(db, id)).toMatchObject({
					status: "pending",
					lease_id: null,
					run_count: 4,
					consecutive_failures: 0,
					next_run_at: "2026-12-30T20:30:00.000Z",
				});
			}
		},
	);

	it("records a firing whose run here lost its lease instead of skipping it as done", async () => {
		const id = randomUUID();
		const due = "2026-12-30T20:00:00.000Z";
		seedDueTask(id, due);
		ship(runner, runnerSite, hub);
		const start = Date.parse("2026-12-30T20:00:01.114Z");
		at(start);
		const { scheduler, internals } = makeScheduler();
		await fire(scheduler, id, due);
		await waitFor(() => runs === 1);
		ship(runner, runnerSite, hub);

		// The row comes back claimed by this host without its lease (the live case).
		at(start + 40_000);
		hub.run("UPDATE tasks SET status = 'claimed', lease_id = NULL, modified_at = ? WHERE id = ?", [
			new Date().toISOString(),
			id,
		]);
		at(start + 54_000);
		expect(backfillPull()).toBe(1);
		internals.updateHeartbeats();
		await waitFor(() => aborted === 1 && !internals.runningTasks.has(id));

		// The same host picks the claimed row up again: its wakeup exists, so the
		// loop does not run twice, and the firing is recorded as interrupted.
		at(start + 55_000);
		internals.phase3Run();
		await waitFor(() => row(runner, id).status === "pending");
		expect(runs).toBe(1);
		const after = row(runner, id);
		expect(after.error).toBe(LEASE_LOST_ERROR);
		// The next wakeup warns that this run may have had side effects (#941).
		expect(findInterruption(after.error)).toBe(LEASE_LOST_ERROR);
		expect(after.consecutive_failures).toBe(1);
		expect(after.run_count).toBe(3);
		expect(after.next_run_at).not.toBe(due);
		expect(after.lease_id).toBeNull();
	});
});

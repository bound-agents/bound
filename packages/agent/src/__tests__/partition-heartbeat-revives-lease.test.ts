/**
 * Reproduction (#1085 piece 13 review): a host cut off from the hub keeps
 * refreshing its run locally. A peer evicts the task, claims it and starts a
 * new run. When the first host reconnects, its queued refreshes carry the full
 * row, so the row with the old lease can win the modified_at merge.
 *
 * Two databases, the real change log and the real LWW reducer, and two real
 * schedulers. Host A is the runner; host B stands in for the hub and the
 * evicting peer.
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
	insertDurableWork,
	insertRow,
	KEYED_TASK_MERGE_KEY,
	updateRow,
} from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { applyLWWReducer } from "@bound/sync";
import { Scheduler, taskFireIdempotencyKey } from "../scheduler";
import { waitFor } from "./helpers";

const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const at = (iso: string) => setSystemTime(new Date(iso));

type Internals = {
	running: boolean;
	runningTasks: Map<string, { leaseId: string; abort: AbortController }>;
	updateHeartbeats(): void;
	phase0Eviction(): void;
};

type Host = {
	db: Database;
	site: string;
	scheduler: Scheduler;
	internals: Internals;
	runs: number;
	aborted: number;
	releases: Array<() => void>;
};

function makeDb(): Database {
	const db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	// #1112: the cluster has switched to keyed task merging.
	db.run(
		"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, 'on', '2026-12-30T00:00:00.000Z', 0)",
		[KEYED_TASK_MERGE_KEY],
	);
	return db;
}

function makeHost(site: string): Host {
	const db = makeDb();
	db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [site]);
	const host = { db, site, runs: 0, aborted: 0, releases: [] } as unknown as Host;
	const factory = (config: AgentLoopConfig) => ({
		run: () =>
			new Promise<AgentLoopResult>((resolve) => {
				host.runs++;
				host.releases.push(() =>
					resolve({ messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 }),
				);
				config.abortSignal?.addEventListener("abort", () => {
					host.aborted++;
					resolve({ messagesCreated: 1, toolCallsMade: 0, filesChanged: 0, aborted: true });
				});
			}),
	});
	const ctx = {
		db,
		logger: quiet,
		eventBus: new TypedEventEmitter(),
		hostName: `host-${site}`,
		siteId: site,
		config: {
			allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
			modelBackends: { backends: [], default: "mock" },
		},
		optionalConfig: {},
	} as unknown as AppContext;
	host.scheduler = new Scheduler(ctx, factory as never);
	host.internals = host.scheduler as unknown as Internals;
	host.internals.running = true;
	return host;
}

describe("a cut-off host's queued heartbeat after a peer evicted and re-claimed the task", () => {
	let a: Host;
	let b: Host;
	const cursors = new Map<string, string>();

	/** Deliver every change_log entry `from` wrote since the last delivery. */
	function ship(from: Host, to: Host): void {
		const entries = from.db
			.query("SELECT * FROM change_log WHERE site_id = ? AND hlc > ? ORDER BY hlc ASC")
			.all(from.site, cursors.get(from.site) ?? "") as ChangeLogEntry[];
		for (const entry of entries) applyLWWReducer(to.db, entry);
		const last = entries.at(-1);
		if (last) cursors.set(from.site, last.hlc);
	}

	function row(host: Host, id: string) {
		return host.db
			.query(
				"SELECT status, claimed_by, lease_id, error, consecutive_failures, run_count, next_run_at, modified_at FROM tasks WHERE id = ?",
			)
			.get(id) as Record<string, unknown>;
	}

	async function fire(host: Host, id: string, scheduledAt: string): Promise<void> {
		insertDurableWork(host.db, {
			id: randomUUID(),
			target_site_id: host.site,
			kind: "task_fire",
			payload: JSON.stringify({ task_id: id, scheduled_at: scheduledAt }),
			idempotency_key: taskFireIdempotencyKey({ task_id: id, scheduled_at: scheduledAt }),
		});
		await host.scheduler.processPendingTaskFire();
	}

	function seed(id: string, due: string): void {
		insertRow(
			a.db,
			"tasks",
			{
				id,
				type: "cron",
				status: "pending",
				trigger_spec: JSON.stringify({ type: "cron", expression: "* * * * *" }),
				payload: "watch",
				created_at: new Date().toISOString(),
				created_by: "system",
				owner_user_id: "system",
				thread_id: null,
				claimed_by: null,
				claimed_at: null,
				lease_id: null,
				next_run_at: due,
				last_run_at: null,
				run_count: 0,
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
				modified_at: new Date().toISOString(),
				deleted: 0,
			} as never,
			a.site,
		);
	}

	/** A refreshes alone every 30 s from `fromIso` (exclusive) to `toIso` (inclusive). */
	function refreshAlone(host: Host, fromIso: string, toIso: string): void {
		for (let t = Date.parse(fromIso) + 30_000; t <= Date.parse(toIso); t += 30_000) {
			setSystemTime(new Date(t));
			host.internals.updateHeartbeats();
		}
	}

	beforeEach(() => {
		at("2026-12-30T20:00:00.000Z");
		cursors.clear();
		a = makeHost("site-a");
		b = makeHost("site-b");
	});

	afterEach(async () => {
		for (const host of [a, b]) for (const release of host.releases) release();
		await waitFor(() => a.internals.runningTasks.size === 0 && b.internals.runningTasks.size === 0);
		await new Promise((resolve) => setTimeout(resolve, 20));
		setSystemTime();
		a.db.close();
		b.db.close();
	});

	async function partitionAndReclaim(id: string): Promise<string> {
		seed(id, "2026-12-30T20:00:00.000Z");
		ship(a, b);
		at("2026-12-30T20:00:01.000Z");
		await fire(a, id, "2026-12-30T20:00:00.000Z");
		await waitFor(() => a.runs === 1);
		ship(a, b);
		// A is cut off from here on, and keeps refreshing its own copy.
		refreshAlone(a, "2026-12-30T20:00:01.000Z", "2026-12-30T20:11:01.000Z");
		// B sees A's heartbeat stale past the eviction time and A's host row absent.
		b.internals.phase0Eviction();
		expect(row(b, id)).toMatchObject({
			status: "pending",
			lease_id: null,
			consecutive_failures: 1,
		});
		const next = row(b, id).next_run_at as string;
		at(next);
		await fire(b, id, next);
		await waitFor(() => b.runs === 1);
		expect(row(b, id)).toMatchObject({ status: "running", claimed_by: "site-b" });
		return next;
	}

	for (const minutes of [1, 4, 30]) {
		for (const order of ["a-first", "b-first"] as const) {
			it(`A reconnecting ${minutes} min into B's run (${order}) keeps B's lease and stops A`, async () => {
				const id = randomUUID();
				const bStart = await partitionAndReclaim(id);
				const leaseB = row(b, id).lease_id;
				const reconnect = Date.parse(bStart) + minutes * 60_000;
				refreshAlone(b, bStart, new Date(reconnect - 30_000).toISOString());
				refreshAlone(a, "2026-12-30T20:11:01.000Z", new Date(reconnect - 10_000).toISOString());
				const leaseA = row(a, id).lease_id;
				expect(leaseA).not.toBe(leaseB);

				setSystemTime(new Date(reconnect));
				if (order === "a-first") {
					ship(a, b);
					ship(b, a);
				} else {
					ship(b, a);
					ship(a, b);
				}
				for (const host of [a, b]) {
					expect(row(host, id)).toMatchObject({
						status: "running",
						claimed_by: "site-b",
						lease_id: leaseB,
						consecutive_failures: 1,
					});
				}

				// The next refresh on each host: A finds B's lease and stops its run.
				setSystemTime(new Date(reconnect + 20_000));
				a.internals.updateHeartbeats();
				b.internals.updateHeartbeats();
				await waitFor(() => a.aborted === 1 && !a.internals.runningTasks.has(id));
				expect(b.aborted).toBe(0);
				expect(b.internals.runningTasks.get(id)?.abort.signal.aborted).toBe(false);
				ship(a, b);
				ship(b, a);
				for (const host of [a, b]) expect(row(host, id)).toMatchObject({ lease_id: leaseB });
			});
		}
	}

	it("A reconnecting within 2 minutes of B's start loses to B's row", async () => {
		const id = randomUUID();
		const bStart = await partitionAndReclaim(id);
		const leaseB = row(b, id).lease_id;
		refreshAlone(b, bStart, "2026-12-30T20:13:00.000Z");
		refreshAlone(a, "2026-12-30T20:11:01.000Z", "2026-12-30T20:13:01.000Z");
		at("2026-12-30T20:13:10.000Z");
		ship(a, b);
		ship(b, a);
		for (const host of [a, b]) {
			expect(row(host, id)).toMatchObject({
				status: "running",
				claimed_by: "site-b",
				lease_id: leaseB,
			});
		}
		at("2026-12-30T20:13:30.000Z");
		a.internals.updateHeartbeats();
		b.internals.updateHeartbeats();
		await waitFor(() => a.aborted === 1 && !a.internals.runningTasks.has(id));
		expect(b.aborted).toBe(0);
	});

	// A user's edit on the cut-off host carries the whole row, old lease included.
	// No stamp keeps both the edit and B's lease: stamped now it revives A's
	// lease, stamped low it is lost. Only per-column ordering keeps both.
	for (const order of ["a-first", "b-first"] as const) {
		it(`a user's edit on A while cut off keeps B's lease and the edit (${order})`, async () => {
			const id = randomUUID();
			const bStart = await partitionAndReclaim(id);
			const leaseB = row(b, id).lease_id;
			at(new Date(Date.parse(bStart) + 4 * 60_000).toISOString());
			updateRow(a.db, "tasks", id, { alert_threshold: 7 } as never, a.site);
			at(new Date(Date.parse(bStart) + 5 * 60_000).toISOString());
			if (order === "a-first") {
				ship(a, b);
				ship(b, a);
			} else {
				ship(b, a);
				ship(a, b);
			}
			for (const host of [a, b]) {
				expect(row(host, id)).toMatchObject({ claimed_by: "site-b", lease_id: leaseB });
				const threshold = host.db
					.query("SELECT alert_threshold FROM tasks WHERE id = ?")
					.get(id) as { alert_threshold: number };
				expect(threshold.alert_threshold).toBe(7);
			}
		});
	}
});

/**
 * #1103: a host that cannot resolve a task's model must not take the firing
 * while another live host can run it. Peers cannot see a host's routes, so the
 * unroutable host passes its rendezvous turn silently and the next candidate's
 * turn comes after the offer window; once every candidate has had a turn the
 * winner fires anyway, so a model no host can resolve still fails visibly.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AgentLoopConfig, AgentLoopResult } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { Scheduler } from "../scheduler";
import { computeFiringKey, selectFiringHost } from "../task-resolution";
import { ownFixtureTasksAsSystem } from "./helpers";

const NO_ROUTE = {
	ok: false as const,
	error:
		'Failed to resolve requested model "default": Hub-only mode: no remote inference backends available',
	permanent: false,
};

describe("scheduled dispatch skips a host with no route to the model (#1103)", () => {
	let db: Database;
	const sites = ["site-a", "site-b"];

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		ownFixtureTasksAsSystem(db);
		applyMetricsSchema(db);
		const now = new Date().toISOString();
		for (const site of sites) {
			db.run(
				"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
				[site, site, now, now],
			);
		}
	});

	afterEach(() => {
		db.close();
	});

	function makeScheduler(siteId: string, routable: boolean): Scheduler {
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: new TypedEventEmitter(),
			hostName: siteId,
			siteId,
			config: {
				allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
			},
			optionalConfig: {},
		} as unknown as AppContext;
		const factory = (_config: AgentLoopConfig) => ({
			run: async (): Promise<AgentLoopResult> => ({
				messagesCreated: 1,
				toolCallsMade: 0,
				filesChanged: 0,
			}),
		});
		return new Scheduler(ctx, factory as never, {
			modelValidator: () => (routable ? { ok: true as const } : NO_ROUTE),
		});
	}

	function insertDeferredTask(
		taskId: string,
		overdueMs: number,
		extra: { dependsOn?: string; status?: string; lastRunAt?: string } = {},
	): string {
		const nextRunAt = new Date(Date.now() - overdueMs).toISOString();
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				?, 'deferred', ?, 'manual', 'check CI', NULL,
				NULL, NULL, NULL, ?, ?,
				0, NULL, NULL, NULL, 1,
				'status', ?, 0, 5,
				0, 0, 1,
				NULL, NULL, NULL, ?, 'system', ?, 0
			)`,
			[
				taskId,
				extra.status ?? "pending",
				nextRunAt,
				extra.lastRunAt ?? null,
				extra.dependsOn ?? null,
				now,
				now,
			],
		);
		return nextRunAt;
	}

	/** Which hosts enqueued a task_fire for the task after one phase-1 pass each. */
	function dispatchers(schedulers: Scheduler[], taskId: string): string[] {
		for (const scheduler of schedulers) {
			(scheduler as unknown as { phase1Schedule(): void }).phase1Schedule();
		}
		const rows = db
			.query(
				"SELECT target_site_id FROM durable_work WHERE kind = 'task_fire' AND payload LIKE ? ORDER BY target_site_id",
			)
			.all(`%${taskId}%`) as Array<{ target_site_id: string }>;
		return rows.map((row) => row.target_site_id);
	}

	/** Set up a task whose first rendezvous winner is the host with no route. */
	function setup(overdueMs: number, otherRoutable = true, dependsOn?: string) {
		const taskId = randomUUID();
		const nextRunAt = insertDeferredTask(taskId, overdueMs, { dependsOn });
		const key = computeFiringKey(taskId, nextRunAt) as string;
		const unroutable = selectFiringHost(
			key,
			sites.map((siteId) => ({ siteId, hostName: siteId })),
		) as string;
		const capable = sites.find((site) => site !== unroutable) as string;
		const schedulers = [makeScheduler(unroutable, false), makeScheduler(capable, otherRoutable)];
		return { taskId, unroutable, capable, schedulers };
	}

	it("the rendezvous winner with no route declines its turn", () => {
		const { taskId, schedulers } = setup(60_000);
		expect(dispatchers(schedulers, taskId)).toEqual([]);
	});

	it("the next live host with a working model takes the firing on its turn", () => {
		const { taskId, capable, schedulers } = setup(6 * 60_000);
		expect(dispatchers(schedulers, taskId)).toEqual([capable]);
	});

	it("fires on the winner once every host has had a turn, so the task fails visibly", () => {
		const { taskId, unroutable, schedulers } = setup(11 * 60_000, false);
		expect(dispatchers(schedulers, taskId)).toEqual([unroutable]);
	});

	describe("a depends_on task due hours before its dependency completed", () => {
		const HOURS_OVERDUE = 3 * 60 * 60_000;

		function completedDependency(completedAgoMs: number): string {
			const depId = randomUUID();
			insertDeferredTask(depId, HOURS_OVERDUE, {
				status: "completed",
				lastRunAt: new Date(Date.now() - completedAgoMs).toISOString(),
			});
			return depId;
		}

		it("the unroutable winner still declines its first turn after the dependency completes", () => {
			const depId = completedDependency(60_000);
			const { taskId, schedulers } = setup(HOURS_OVERDUE, true, JSON.stringify([depId]));
			expect(dispatchers(schedulers, taskId)).toEqual([]);
		});

		it("the routable peer takes the firing on the next turn", () => {
			const depId = completedDependency(6 * 60_000);
			const { taskId, capable, schedulers } = setup(HOURS_OVERDUE, true, JSON.stringify([depId]));
			expect(dispatchers(schedulers, taskId)).toEqual([capable]);
		});
	});

	it("a lone host with no route still fires and reports the resolution error", () => {
		db.run("DELETE FROM hosts WHERE site_id = 'site-b'");
		const taskId = randomUUID();
		insertDeferredTask(taskId, 0);
		expect(dispatchers([makeScheduler("site-a", false)], taskId)).toEqual(["site-a"]);
	});
});

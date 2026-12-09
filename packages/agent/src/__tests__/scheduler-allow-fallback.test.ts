/**
 * Per-task fallback opt-in for scheduled tasks (2026-11-21-model-routing.md §6.3).
 *
 * A task with `allow_fallback = 1` whose primary `model_hint` is unresolvable
 * runs the firing on the first resolvable candidate in the model's fallback
 * chain instead of being poison-pill parked. The stored hint is never rewritten.
 * With no viable candidate the task parks (all permanent) or re-arms (any
 * transient) rather than spinning.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLoopConfig, AgentLoopResult } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import { ROUTING_DEFAULT_FALLBACK_MODELS_KEY, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { Scheduler } from "../scheduler";
import { ownFixtureTasksAsSystem, sleep, waitFor } from "./helpers";

type Validation = { ok: true } | { ok: false; error: string; permanent?: boolean };

describe("Scheduler allow_fallback", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	let eventBus: TypedEventEmitter;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `sched-fallback-${randomBytes(4).toString("hex")}-`));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		ownFixtureTasksAsSystem(db);
		applyMetricsSchema(db);
	});

	beforeEach(() => {
		siteId = randomUUID();
		eventBus = new TypedEventEmitter();
		db.run("DELETE FROM host_meta");
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	});

	afterEach(() => {
		db.run("DELETE FROM tasks");
		db.run("DELETE FROM cluster_config");
		db.run("DELETE FROM model_routing_rules");
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	function makeCtx(): AppContext {
		return {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus,
			hostName: "test-host",
			siteId,
			config: {
				allowlist: {
					default_web_user: "test",
					users: { test: { display_name: "Test" } },
				},
				modelBackends: {
					backends: [
						{
							id: "mock",
							provider: "openai-compatible",
							model: "mock",
							base_url: "http://localhost:11434",
							context_window: 8000,
							price_per_m_input: 0,
							price_per_m_output: 0,
						},
					],
					default: "mock",
				},
			},
			optionalConfig: {},
		} as unknown as AppContext;
	}

	function makeFactory(calls: AgentLoopConfig[]) {
		return (config: AgentLoopConfig) => {
			calls.push({ ...config });
			return {
				run: async (): Promise<AgentLoopResult> => ({
					messagesCreated: 1,
					toolCallsMade: 0,
					filesChanged: 0,
				}),
			};
		};
	}

	/** Validator: `live` models resolve, `transient` models are retryable, everything else is decommissioned. */
	function validator(live: string[], transient: string[] = []) {
		return (modelId: string): Validation => {
			if (live.includes(modelId)) return { ok: true };
			if (transient.includes(modelId)) {
				return { ok: false, error: `Model "${modelId}" temporarily unavailable`, permanent: false };
			}
			return { ok: false, error: `Unknown model "${modelId}"`, permanent: true };
		};
	}

	function setDefaultFallbacks(models: string[]): void {
		db.run("INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, ?, 0)", [
			ROUTING_DEFAULT_FALLBACK_MODELS_KEY,
			JSON.stringify(models),
			new Date().toISOString(),
		]);
	}

	function setPolicy(model: string, policy: unknown): void {
		db.run(
			"INSERT INTO model_routing_rules (logical_model, route_order, fallback_policy, deleted, modified_at) VALUES (?, NULL, ?, 0, ?)",
			[model, JSON.stringify(policy), new Date().toISOString()],
		);
	}

	function insertTask(opts: {
		type: "cron" | "event";
		modelHint: string | null;
		allowFallback: 0 | 1;
		triggerSpec?: string;
	}): string {
		const id = randomUUID();
		const now = new Date().toISOString();
		const pastTime = new Date(Date.now() - 60_000).toISOString();
		const triggerSpec =
			opts.triggerSpec ?? JSON.stringify({ type: "cron", expression: "0 * * * *" });
		db.run(
			`INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id,
				claimed_by, claimed_at, lease_id, next_run_at, last_run_at,
				run_count, max_runs, requires, model_hint, no_history,
				inject_mode, depends_on, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence, allow_fallback,
				heartbeat_at, result, error, created_at, created_by, modified_at, deleted
			) VALUES (
				?, ?, 'pending', ?, NULL, NULL,
				NULL, NULL, NULL, ?, NULL,
				0, NULL, NULL, ?, 0,
				'status', NULL, 0, 5,
				0, 0, 0, ?,
				NULL, NULL, NULL, ?, 'system', ?, 0
			)`,
			[
				id,
				opts.type,
				triggerSpec,
				opts.type === "cron" ? pastTime : null,
				opts.modelHint,
				opts.allowFallback,
				now,
				now,
			],
		);
		return id;
	}

	function row(id: string) {
		return db
			.query("SELECT status, next_run_at, claimed_by, model_hint, error FROM tasks WHERE id = ?")
			.get(id) as {
			status: string;
			next_run_at: string | null;
			claimed_by: string | null;
			model_hint: string | null;
			error: string | null;
		};
	}

	it("(a) allow_fallback=0 with a decommissioned literal model parks the task (baseline)", async () => {
		setDefaultFallbacks(["live-model"]);
		const taskId = insertTask({ type: "cron", modelHint: "dead-model", allowFallback: 0 });
		const calls: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), makeFactory(calls) as any, {
			modelValidator: validator(["live-model"]),
		});
		const { stop } = scheduler.start(10);
		await waitFor(() => row(taskId).status === "failed", { message: "task did not park" });
		await sleep(100);
		stop();

		expect(calls).toHaveLength(0);
		const task = row(taskId);
		expect(task.status).toBe("failed");
		expect(task.next_run_at).toBeNull();
		expect(task.claimed_by).toBeNull();
		expect(task.error).toContain("dead-model");
	});

	it("(b) allow_fallback=1 runs the firing on the first resolvable fallback and keeps model_hint", async () => {
		setDefaultFallbacks(["also-dead", "live-model", "other-live"]);
		const taskId = insertTask({ type: "cron", modelHint: "dead-model", allowFallback: 1 });
		const calls: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), makeFactory(calls) as any, {
			modelValidator: validator(["live-model", "other-live"]),
		});
		const { stop } = scheduler.start(10);
		await waitFor(() => calls.length > 0, { message: "agent loop never ran on fallback" });
		await waitFor(() => row(taskId).status !== "running", { message: "task stuck running" });
		stop();

		expect(calls[0]?.modelId).toBe("live-model");
		expect(calls[0]?.modelHintBaseline).toBe("dead-model");
		const task = row(taskId);
		expect(task.status).not.toBe("failed");
		expect(task.model_hint).toBe("dead-model");
	});

	it("(c) allow_fallback=1 under fallback_policy never parks with a diagnostic instead of looping", async () => {
		setDefaultFallbacks(["live-model"]);
		setPolicy("dead-model", { mode: "never" });
		const taskId = insertTask({ type: "cron", modelHint: "dead-model", allowFallback: 1 });
		const calls: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), makeFactory(calls) as any, {
			modelValidator: validator(["live-model"]),
		});
		const { stop } = scheduler.start(10);
		await waitFor(() => row(taskId).status === "failed", { message: "task did not park" });
		await sleep(100);
		stop();

		expect(calls).toHaveLength(0);
		const task = row(taskId);
		expect(task.next_run_at).toBeNull();
		expect(task.claimed_by).toBeNull();
		expect(task.error).toContain('Primary model "dead-model"');
		expect(task.error).toContain("fallback policy is 'never'");
	});

	it("(c) allow_fallback=1 with every fallback permanently invalid parks and names the exhausted chain", async () => {
		setPolicy("dead-model", { mode: "custom", models: ["gone-1", "gone-2"] });
		const taskId = insertTask({ type: "cron", modelHint: "dead-model", allowFallback: 1 });
		const calls: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), makeFactory(calls) as any, {
			modelValidator: validator([]),
		});
		const { stop } = scheduler.start(10);
		await waitFor(() => row(taskId).status === "failed", { message: "task did not park" });
		await sleep(100);
		stop();

		expect(calls).toHaveLength(0);
		const task = row(taskId);
		expect(task.next_run_at).toBeNull();
		expect(task.error).toContain("fallback chain exhausted");
		expect(task.error).toContain('"gone-1" (permanent');
		expect(task.error).toContain('"gone-2" (permanent');
	});

	it("allow_fallback=1 with a transiently unavailable fallback re-arms instead of parking", async () => {
		setPolicy("dead-model", { mode: "custom", models: ["gone-1", "busy-model"] });
		const taskId = insertTask({ type: "cron", modelHint: "dead-model", allowFallback: 1 });
		const calls: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), makeFactory(calls) as any, {
			modelValidator: validator([], ["busy-model"]),
		});
		const { stop } = scheduler.start(10);
		await waitFor(() => row(taskId).error !== null, { message: "validation never ran" });
		await waitFor(() => row(taskId).status === "pending", { message: "task did not re-arm" });
		stop();

		expect(calls).toHaveLength(0);
		const task = row(taskId);
		expect(task.next_run_at).not.toBeNull();
		expect(task.error).toContain('"busy-model" (transient');
	});

	it("(d) event task with allow_fallback=1 claims and runs via fallback when the primary is decommissioned", async () => {
		setDefaultFallbacks(["live-model"]);
		const triggerSpec = "webhook:fallback";
		const taskId = insertTask({
			type: "event",
			modelHint: "dead-model",
			allowFallback: 1,
			triggerSpec,
		});
		const calls: AgentLoopConfig[] = [];
		const scheduler = new Scheduler(makeCtx(), makeFactory(calls) as any, {
			modelValidator: validator(["live-model"]),
		});

		scheduler.onEvent(triggerSpec, null);
		expect(row(taskId).status).toBe("claimed");

		const { stop } = scheduler.start(10);
		await waitFor(() => calls.length > 0, { message: "event task never ran on fallback" });
		stop();

		expect(calls[0]?.modelId).toBe("live-model");
		expect(row(taskId).model_hint).toBe("dead-model");
	});

	it("event task with allow_fallback=0 still declines the claim when the primary is decommissioned", () => {
		setDefaultFallbacks(["live-model"]);
		const triggerSpec = "webhook:nofallback";
		const taskId = insertTask({
			type: "event",
			modelHint: "dead-model",
			allowFallback: 0,
			triggerSpec,
		});
		const scheduler = new Scheduler(makeCtx(), makeFactory([]) as any, {
			modelValidator: validator(["live-model"]),
		});

		scheduler.onEvent(triggerSpec, null);
		expect(row(taskId).status).toBe("pending");
	});
});

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase, insertDurableWork } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { Scheduler, taskFireIdempotencyKey } from "../scheduler";
import { ownFixtureTasksAsSystem, waitFor } from "./helpers";

// #1112: each scheduler writer states what its task write does to the run. A claim
// and a write ending a lease raise run_gen; a host releasing its own claim states no
// kind, so only run_modified_at rises.

type Keys = {
	status: string;
	settings_modified_at: string;
	run_epoch: number;
	run_gen: number;
	run_gen_key: string;
	run_modified_at: string;
};

const T0 = "2027-01-01T00:00:00.000Z";

describe("scheduler task writes keep the ordering keys (#1112)", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `sched-keys-${randomBytes(4).toString("hex")}-`));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		ownFixtureTasksAsSystem(db);
		applyMetricsSchema(db);
	});

	beforeEach(() => {
		siteId = randomUUID();
		db.run("DELETE FROM host_meta");
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	});

	afterEach(() => {
		db.run("DELETE FROM tasks");
		db.run("DELETE FROM turns");
		db.run("DELETE FROM durable_work");
		db.run("DELETE FROM change_log");
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	function makeCtx(dailyBudget?: number): AppContext {
		return {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: new TypedEventEmitter(),
			hostName: "test-host",
			siteId,
			config: {
				allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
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
					...(dailyBudget === undefined ? {} : { daily_budget_usd: dailyBudget }),
				},
			},
			optionalConfig: {},
		} as unknown as AppContext;
	}

	let runsStarted = 0;

	function makeScheduler(dailyBudget?: number): Scheduler {
		return new Scheduler(
			makeCtx(dailyBudget) as never,
			// A run that never ends, so the start and claim stay the last run writes.
			(() => ({
				run: () => {
					runsStarted++;
					return new Promise(() => {});
				},
			})) as never,
			{ modelValidator: () => ({ ok: true as const }), leaseVerifySettleMs: 0 } as never,
		);
	}

	function overBudget(): void {
		db.run(
			"INSERT INTO turns (id, model_id, tokens_in, tokens_out, cost_usd, created_at, deleted) VALUES (?, 'mock', 100, 100, 1.0, ?, 0)",
			[randomUUID(), new Date().toISOString()],
		);
	}

	/** A task row with known keys: epoch 0, generation `gen`, both stamps T0. */
	function insertTask(fields: {
		type?: string;
		status: string;
		claimedBy?: string | null;
		claimedAt?: string | null;
		heartbeatAt?: string | null;
		nextRunAt?: string | null;
		threadId?: string | null;
		triggerSpec?: string;
		gen?: number;
	}): string {
		const id = randomUUID();
		db.run(
			`INSERT INTO tasks (
				id, type, status, trigger_spec, thread_id, claimed_by, claimed_at, heartbeat_at,
				next_run_at, run_count, no_history, inject_mode, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence, created_at, created_by, modified_at,
				deleted, settings_modified_at, run_epoch, run_gen, run_gen_key, run_modified_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 'status', 0, 5, 0, 0, 1, ?, 'system', ?, 0, ?, 0, ?, 'k0', ?)`,
			[
				id,
				fields.type ?? "deferred",
				fields.status,
				fields.triggerSpec ?? "manual",
				fields.threadId ?? null,
				fields.claimedBy ?? null,
				fields.claimedAt ?? null,
				fields.heartbeatAt ?? null,
				fields.nextRunAt ?? null,
				T0,
				T0,
				T0,
				fields.gen ?? 0,
				T0,
			],
		);
		return id;
	}

	const keys = (id: string) =>
		db
			.query(
				"SELECT status, settings_modified_at, run_epoch, run_gen, run_gen_key, run_modified_at FROM tasks WHERE id = ?",
			)
			.get(id) as Keys;

	/** The keys each change-log entry for `id` carried, in write order. */
	const loggedKeys = (id: string) =>
		(
			db
				.query(
					"SELECT row_data FROM change_log WHERE table_name = 'tasks' AND row_id = ? ORDER BY hlc",
				)
				.all(id) as Array<{ row_data: string }>
		).map((r) => JSON.parse(r.row_data) as Keys);

	function expectLeaseEnd(id: string): void {
		const k = keys(id);
		expect(k.status).toBe("pending");
		expect(k.run_gen).toBe(1);
		expect(k.run_gen_key).not.toBe("k0");
		expect(k.run_epoch).toBe(0);
		expect(k.run_modified_at > T0).toBe(true);
		expect(k.settings_modified_at).toBe(T0);
	}

	it("an event claim raises run_gen and draws a new key", () => {
		const id = insertTask({ type: "event", status: "pending", triggerSpec: "webhook:keys" });
		makeScheduler().onEvent("webhook:keys", null);
		const k = keys(id);
		expect(k.status).toBe("claimed");
		expect(k.run_gen).toBe(1);
		expect(k.run_gen_key).not.toBe("k0");
		expect(k.run_epoch).toBe(0);
		expect(k.settings_modified_at).toBe(T0);
		// The change log carries the full row with its keys, not a partial one.
		const [entry] = loggedKeys(id);
		expect(entry?.run_gen).toBe(1);
		expect(entry?.run_gen_key).toBe(k.run_gen_key);
	});

	it("a task_fire claim raises run_gen; the start after it raises only run_modified_at", async () => {
		const scheduledAt = new Date(Date.now() - 60_000).toISOString();
		const id = insertTask({ status: "pending", nextRunAt: scheduledAt });
		const payload = { task_id: id, scheduled_at: scheduledAt };
		insertDurableWork(db, {
			id: randomUUID(),
			target_site_id: siteId,
			kind: "task_fire",
			payload: JSON.stringify(payload),
			idempotency_key: taskFireIdempotencyKey(payload),
		});
		await makeScheduler().processPendingTaskFire();
		// Let the launched run pass its lease check before the database closes.
		await waitFor(() => runsStarted > 0);
		const [claim, start] = loggedKeys(id);
		expect(claim?.status).toBe("claimed");
		expect(claim?.run_gen).toBe(1);
		expect(claim?.run_gen_key).not.toBe("k0");
		expect(start?.status).toBe("running");
		expect(start?.run_gen).toBe(1);
		expect(start?.run_gen_key).toBe(claim?.run_gen_key);
		expect((start?.run_modified_at ?? "") > (claim?.run_modified_at ?? "")).toBe(true);
	});

	it("expiring a stale claim ends the lease: run_gen rises, run_epoch does not", () => {
		const stale = new Date(Date.now() - 6 * 60_000).toISOString();
		const id = insertTask({ status: "claimed", claimedBy: "peer", claimedAt: stale });
		(makeScheduler() as unknown as { phase0Eviction(): void }).phase0Eviction();
		expectLeaseEnd(id);
	});

	it("evicting a crashed running task ends the lease: run_gen rises, run_epoch does not", () => {
		const old = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
		const id = insertTask({
			status: "running",
			claimedBy: "gone-host",
			claimedAt: old,
			heartbeatAt: old,
		});
		(makeScheduler() as unknown as { phase0Eviction(): void }).phase0Eviction();
		expectLeaseEnd(id);
	});

	it("the startup delivery claim raises run_gen", () => {
		const threadId = randomUUID();
		const id = insertTask({ type: "event", status: "pending", threadId, triggerSpec: "webhook:x" });
		insertDurableWork(db, {
			id: randomUUID(),
			target_site_id: siteId,
			kind: "webhook_intake",
			payload: "{}",
			idempotency_key: randomUUID(),
			ref_id: threadId,
		});
		const scheduler = makeScheduler() as unknown as {
			startupDeliveries: Map<string, boolean>;
			claimStartupDelivery(): void;
		};
		scheduler.startupDeliveries.set(id, false);
		scheduler.claimStartupDelivery();
		const k = keys(id);
		expect(k.status).toBe("claimed");
		expect(k.run_gen).toBe(1);
		expect(k.run_gen_key).not.toBe("k0");
		expect(k.run_epoch).toBe(0);
	});

	it("the task_fire budget release states no kind: only run_modified_at rises past the claim", async () => {
		overBudget();
		const scheduledAt = new Date(Date.now() - 60_000).toISOString();
		const id = insertTask({ status: "pending", nextRunAt: scheduledAt });
		const payload = { task_id: id, scheduled_at: scheduledAt };
		insertDurableWork(db, {
			id: randomUUID(),
			target_site_id: siteId,
			kind: "task_fire",
			payload: JSON.stringify(payload),
			idempotency_key: taskFireIdempotencyKey(payload),
		});
		await makeScheduler(0.01).processPendingTaskFire();
		const [claim, release] = loggedKeys(id);
		expect(claim?.status).toBe("claimed");
		expect(release?.status).toBe("pending");
		expect(release?.run_gen).toBe(claim?.run_gen);
		expect(release?.run_gen_key).toBe(claim?.run_gen_key);
		expect(release?.run_epoch).toBe(0);
		expect(release?.settings_modified_at).toBe(T0);
		expect((release?.run_modified_at ?? "") > (claim?.run_modified_at ?? "")).toBe(true);
	});

	it("the phase-3 budget release states no kind: only run_modified_at rises", () => {
		overBudget();
		const id = insertTask({
			status: "claimed",
			claimedBy: siteId,
			claimedAt: new Date().toISOString(),
			gen: 1,
		});
		(makeScheduler(0.01) as unknown as { phase3Run(): void }).phase3Run();
		const k = keys(id);
		expect(k.status).toBe("pending");
		expect(k.run_gen).toBe(1);
		expect(k.run_gen_key).toBe("k0");
		expect(k.run_epoch).toBe(0);
		expect(k.settings_modified_at).toBe(T0);
		expect(k.run_modified_at > T0).toBe(true);
	});
});

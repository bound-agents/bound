import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase, insertDurableWork } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { Scheduler, taskFireIdempotencyKey } from "../scheduler";
import { waitFor } from "./helpers";

/**
 * A deferred transaction that reads before it writes gets SQLITE_BUSY at once,
 * without waiting for busy_timeout, when another connection changed the schema
 * and then holds the write lock. The scheduler's claim and start writes read
 * the stored version first, so they take the write lock first.
 */
describe("scheduler claim and start writes wait for the write lock", () => {
	let tmpDir: string;
	let db: Database;
	let other: Database;
	let siteId: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `sched-lock-${randomBytes(4).toString("hex")}-`));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);
		siteId = randomUUID();
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	});

	afterEach(() => {
		try {
			other?.run("ROLLBACK");
		} catch {}
		other?.close();
		db.close();
		cleanupTmpDirSync(tmpDir);
	});

	function makeScheduler(): Scheduler {
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: new TypedEventEmitter(),
			hostName: "test-host",
			siteId,
			config: { allowlist: { default_web_user: "t", users: { t: { display_name: "T" } } } },
			optionalConfig: {},
		} as unknown as AppContext;
		return new Scheduler(
			ctx,
			() => ({ run: async () => ({ messagesCreated: 0, toolCallsMade: 0, filesChanged: 0 }) }),
			{ modelValidator: () => ({ ok: true as const }), leaseVerifySettleMs: 0 } as never,
		);
	}

	function insertTask(
		type: string,
		status: string,
		triggerSpec: string,
		nextRunAt: string | null,
	): string {
		const id = randomUUID();
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO tasks (id, type, status, trigger_spec, claimed_by, claimed_at, next_run_at,
			 run_count, no_history, inject_mode, require_success, alert_threshold, consecutive_failures,
			 event_depth, no_quiescence, created_at, created_by, modified_at, deleted)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, 'status', 0, 5, 0, 0, 1, ?, 'system', ?, 0)`,
			[
				id,
				type,
				status,
				triggerSpec,
				status === "claimed" ? siteId : null,
				status === "claimed" ? now : null,
				nextRunAt,
				now,
				now,
			],
		);
		return id;
	}

	function statusOf(id: string): string {
		return (db.query("SELECT status FROM tasks WHERE id = ?").get(id) as { status: string }).status;
	}

	/** Another connection changes the schema, this one reads, the other holds the write lock. */
	function holdLockAfterSchemaChange(): void {
		db.run("PRAGMA busy_timeout = 100");
		other = createDatabase(join(tmpDir, "test.db"));
		other.run("CREATE INDEX lock_test_index ON tasks (type, status)");
		db.query("SELECT COUNT(*) FROM tasks").get();
		other.run("BEGIN IMMEDIATE");
	}

	function expectWaitThenLocked(fn: () => unknown): void {
		const startedAt = performance.now();
		expect(fn).toThrow("database is locked");
		expect(performance.now() - startedAt).toBeGreaterThanOrEqual(50);
		expect(db.inTransaction).toBe(false);
		other.run("ROLLBACK");
	}

	it("runTask's claimed → running start", async () => {
		const id = insertTask("deferred", "claimed", "manual", new Date().toISOString());
		const scheduler = makeScheduler();
		const task = db.query("SELECT * FROM tasks WHERE id = ?").get(id);
		holdLockAfterSchemaChange();
		expectWaitThenLocked(() =>
			(scheduler as unknown as { runTask(t: unknown): void }).runTask(task),
		);
		// The claim survives the failed start, so the next phase-3 pass starts it.
		expect(statusOf(id)).toBe("claimed");
		(scheduler as unknown as { runTask(t: unknown): void }).runTask(task);
		expect(statusOf(id)).toBe("running");
		// Let the started run finish before the database closes.
		await waitFor(
			() =>
				(scheduler as unknown as { runningTasks: Map<string, unknown> }).runningTasks.size === 0,
		);
	});

	it("onEvent's pending → claimed claim", () => {
		const id = insertTask("event", "pending", "webhook:lock", null);
		const scheduler = makeScheduler();
		holdLockAfterSchemaChange();
		expectWaitThenLocked(() => scheduler.onEvent("webhook:lock", null));
		// The claim was not written; only a later event for this trigger claims it.
		expect(statusOf(id)).toBe("pending");
		scheduler.onEvent("webhook:lock", null);
		expect(statusOf(id)).toBe("claimed");
	});

	it("the task_fire bridge's pending → claimed claim", async () => {
		const scheduledAt = new Date(Date.now() - 60_000).toISOString();
		const id = insertTask("deferred", "pending", "manual", scheduledAt);
		const payload = { task_id: id, scheduled_at: scheduledAt };
		insertDurableWork(db, {
			id: randomUUID(),
			target_site_id: siteId,
			kind: "task_fire",
			payload: JSON.stringify(payload),
			idempotency_key: taskFireIdempotencyKey(payload),
		});
		const scheduler = makeScheduler();
		const errors: string[] = [];
		(scheduler as unknown as { ctx: AppContext }).ctx.logger.error = ((
			msg: string,
			meta: unknown,
		) => errors.push(`${msg} ${JSON.stringify(meta)}`)) as never;
		// The durable claim runs first; the lock is taken just before the bridge.
		const original = db.query.bind(db);
		let armed = true;
		(db as unknown as { query: typeof db.query }).query = ((sql: string) => {
			if (armed && sql.startsWith("SELECT * FROM tasks WHERE id = ? AND deleted = 0")) {
				armed = false;
				holdLockAfterSchemaChange();
			}
			return original(sql);
		}) as typeof db.query;
		const startedAt = performance.now();
		await scheduler.processPendingTaskFire();
		(db as unknown as { query: typeof db.query }).query = original;
		const elapsed = performance.now() - startedAt;
		other.run("ROLLBACK");
		expect(errors.join("\n")).toContain("database is locked");
		expect(elapsed).toBeGreaterThanOrEqual(50);
		// The firing stays claimed (processing) and the task pending until the row expires.
		expect(statusOf(id)).toBe("pending");
		const work = db
			.query("SELECT claim_state FROM durable_work WHERE kind = 'task_fire'")
			.get() as {
			claim_state: string;
		};
		expect(work.claim_state).toBe("processing");
	});
});

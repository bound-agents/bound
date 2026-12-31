import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLoopResult } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { Scheduler } from "../scheduler";
import { ownFixtureTasksAsSystem, waitFor } from "./helpers";

/**
 * The scheduler's run-end writes read the task row before they write it. In a
 * deferred transaction, a commit by another connection between that read and
 * the write makes the write fail at once with "database is locked", without
 * waiting for busy_timeout. These writes take the write lock first, so the
 * other connection's commit waits instead.
 */
describe("scheduler run-end writes take the write lock first", () => {
	let tmpDir: string;
	let db: Database;
	let other: Database;
	let siteId: string;
	let otherErrors: string[];
	let info: (msg: string) => void;
	let warn: (msg: string) => void;
	let error: (msg: string) => void;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `sched-runend-${randomBytes(4).toString("hex")}-`));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);
		ownFixtureTasksAsSystem(db);
		db.run("PRAGMA busy_timeout = 100");
		siteId = randomUUID();
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
		other = createDatabase(join(tmpDir, "test.db"));
		other.run("PRAGMA busy_timeout = 20");
		otherErrors = [];
		info = () => {};
		warn = () => {};
		error = () => {};
	});

	afterEach(() => {
		try {
			other.run("ROLLBACK");
		} catch {}
		other.close();
		db.close();
		cleanupTmpDirSync(tmpDir);
	});

	function makeScheduler(
		run: () => Promise<AgentLoopResult>,
		retryBackoffMs = 50,
		completionWriteRetry = { retries: 3, delayMs: 10 },
	): Scheduler {
		const ctx = {
			db,
			logger: {
				debug: () => {},
				info: (msg: string) => info(msg),
				warn: (msg: string) => warn(msg),
				error: (msg: string) => error(msg),
			},
			eventBus: new TypedEventEmitter(),
			hostName: "test-host",
			siteId,
			config: {
				allowlist: { default_web_user: "t", users: { t: { display_name: "T" } } },
				modelBackends: { backends: [], default: "" },
			},
			optionalConfig: {},
		} as unknown as AppContext;
		return new Scheduler(ctx, () => ({ run }) as never, {
			modelValidator: () => ({ ok: true as const }),
			leaseVerifySettleMs: 0,
			retryBackoffMs,
			completionWriteRetry,
			basePollIntervalMs: 20,
		} as never);
	}
	function insertTask(type: string, triggerSpec: string, threadId: string | null = null): string {
		const id = randomUUID();
		const now = new Date().toISOString();
		const due = new Date(Date.now() - 60_000).toISOString();
		db.run(
			`INSERT INTO tasks (id, type, status, trigger_spec, thread_id, next_run_at,
			 run_count, no_history, inject_mode, require_success, alert_threshold, consecutive_failures,
			 event_depth, no_quiescence, created_at, created_by, modified_at, deleted)
			 VALUES (?, ?, 'pending', ?, ?, ?, 0, 1, 'status', 0, 5, 0, 0, 1, ?, 'system', ?, 0)`,
			[id, type, triggerSpec, threadId, type === "event" ? null : due, now, now],
		);
		return id;
	}

	function row(id: string) {
		return db
			.query("SELECT status, error, run_count, consecutive_failures FROM tasks WHERE id = ?")
			.get(id) as {
			status: string;
			error: string | null;
			run_count: number;
			consecutive_failures: number;
		};
	}

	function running(scheduler: Scheduler): number {
		return (scheduler as unknown as { runningTasks: Map<string, unknown> }).runningTasks.size;
	}

	/**
	 * The next read of a task's stored version (the read updateRowIf makes before
	 * its UPDATE) is followed by a commit on the other connection.
	 */
	function commitAfterNextVersionRead(): void {
		const original = db.query.bind(db);
		(db as unknown as { query: typeof db.query }).query = ((sql: string) => {
			const statement = original(sql);
			if (!sql.startsWith("SELECT modified_at FROM tasks WHERE id = ?")) return statement;
			(db as unknown as { query: typeof db.query }).query = original;
			const get = statement.get.bind(statement);
			statement.get = ((...args: never[]) => {
				statement.get = get;
				const result = get(...args);
				try {
					other.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('lock-test', ?)", [
						randomUUID(),
					]);
				} catch (e) {
					otherErrors.push(e instanceof Error ? e.message : String(e));
				}
				return result;
			}) as typeof statement.get;
			return statement;
		}) as typeof db.query;
	}

	const done: AgentLoopResult = { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };

	it("completion: a finished deferred task runs once", async () => {
		const id = insertTask("deferred", "manual");
		let runs = 0;
		const scheduler = makeScheduler(async () => {
			runs++;
			if (runs === 1) commitAfterNextVersionRead();
			return done;
		});
		const { stop } = scheduler.start(20);
		try {
			await waitFor(() => row(id).status === "completed" && running(scheduler) === 0);
		} finally {
			stop();
		}
		expect(runs).toBe(1);
		expect(row(id)).toMatchObject({ run_count: 1, consecutive_failures: 0 });
		expect(otherErrors.join()).toContain("database is locked");
	});

	it("completion: a finished cron run is recorded as a success", async () => {
		const id = insertTask("cron", "0 0 1 1 *");
		let runs = 0;
		const scheduler = makeScheduler(async () => {
			runs++;
			if (runs === 1) commitAfterNextVersionRead();
			return done;
		});
		const { stop } = scheduler.start(20);
		try {
			await waitFor(() => runs === 1 && running(scheduler) === 0 && row(id).status === "pending");
		} finally {
			stop();
		}
		expect(runs).toBe(1);
		expect(row(id)).toMatchObject({ error: "", run_count: 1, consecutive_failures: 0 });
	});

	it("persistTaskFailure: a soft failure keeps its error and result", async () => {
		const id = insertTask("deferred", "manual");
		let runs = 0;
		const scheduler = makeScheduler(async () => {
			runs++;
			commitAfterNextVersionRead();
			return { ...done, error: "soft failure" };
		}, 60_000);
		const { stop } = scheduler.start(20);
		try {
			await waitFor(() => runs === 1 && running(scheduler) === 0 && row(id).status === "pending");
		} finally {
			stop();
		}
		expect(row(id)).toMatchObject({ error: "soft failure", run_count: 1, consecutive_failures: 1 });
	});

	it("eviction: a crashed running task is evicted in the same pass", () => {
		const id = insertTask("deferred", "manual");
		const stale = new Date(Date.now() - 30 * 60_000).toISOString();
		db.run(
			"UPDATE tasks SET status = 'running', claimed_by = ?, lease_id = 'lease', heartbeat_at = ? WHERE id = ?",
			[randomUUID(), stale, id],
		);
		const scheduler = makeScheduler(async () => done);
		commitAfterNextVersionRead();
		(scheduler as unknown as { phase0Eviction(): void }).phase0Eviction();
		expect(row(id)).toMatchObject({ status: "pending", consecutive_failures: 1 });
	});

	it("no-intake release: a re-armed event task with no intake is released, not failed", async () => {
		const threadId = randomUUID();
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted)
			 VALUES (?, 'u', 'web', 'test', ?, ?, ?, 0)`,
			[threadId, now, now, now],
		);
		const id = insertTask("event", "webhook:lock", threadId);
		db.run(
			"UPDATE tasks SET status = 'claimed', claimed_by = ?, claimed_at = ?, run_count = 1 WHERE id = ?",
			[siteId, now, id],
		);
		let runs = 0;
		const scheduler = makeScheduler(async () => {
			runs++;
			return done;
		});
		info = (msg) => {
			if (msg.includes("Skipping re-armed event task with no local inbox payload")) {
				commitAfterNextVersionRead();
			}
		};
		const task = db.query("SELECT * FROM tasks WHERE id = ?").get(id);
		(scheduler as unknown as { runTask(t: unknown): void }).runTask(task);
		await waitFor(() => running(scheduler) === 0);
		expect(runs).toBe(0);
		expect(row(id)).toMatchObject({ status: "pending", consecutive_failures: 0 });
		expect(otherErrors.join()).toContain("database is locked");
	});

	const BUSY_RETRY = "Completion write found the database locked";
	// Each attempt waits out busy_timeout, which can take several times 100 ms on a slow CI runner.
	const LOCK_WAIT = { timeoutMs: 10_000 };

	for (const [type, spec] of [
		["deferred", "manual"],
		["cron", "0 0 1 1 *"],
	] as const) {
		it(`a lock released during the completion retries gives one ${type} run`, async () => {
			const id = insertTask(type, spec);
			let runs = 0;
			let retries = 0;
			const scheduler = makeScheduler(async () => {
				runs++;
				if (runs === 1) other.run("BEGIN IMMEDIATE");
				return done;
			});
			// The lock is released after the first attempt has timed out.
			warn = (msg) => {
				if (!msg.includes(BUSY_RETRY)) return;
				retries++;
				if (other.inTransaction) other.run("ROLLBACK");
			};
			const settled = type === "cron" ? "pending" : "completed";
			const { stop } = scheduler.start(20);
			try {
				await waitFor(
					() => runs === 1 && running(scheduler) === 0 && row(id).status === settled,
					LOCK_WAIT,
				);
				await Bun.sleep(100);
			} finally {
				stop();
			}
			expect(retries).toBe(1);
			expect(runs).toBe(1);
			expect(row(id)).toMatchObject({
				status: settled,
				error: "",
				run_count: 1,
				consecutive_failures: 0,
			});
		});
	}

	it("a lock held through every retry still records the run as failed", async () => {
		const id = insertTask("deferred", "manual");
		let runs = 0;
		let retries = 0;
		const scheduler = makeScheduler(
			async () => {
				runs++;
				if (runs === 1) other.run("BEGIN IMMEDIATE");
				return done;
			},
			50,
			{ retries: 2, delayMs: 10 },
		);
		warn = (msg) => {
			if (msg.includes(BUSY_RETRY)) retries++;
		};
		// The lock is released once the completion write has given up.
		error = (msg) => {
			if (msg.includes("Task hard-failed") && other.inTransaction) other.run("ROLLBACK");
		};
		const { stop } = scheduler.start(20);
		try {
			await waitFor(() => row(id).status === "completed" && running(scheduler) === 0, LOCK_WAIT);
		} finally {
			stop();
		}
		expect(retries).toBe(2);
		// No safer outcome is available without the write lock: the run is retried.
		expect(runs).toBe(2);
	});

	it("an error other than a lock timeout is not retried", async () => {
		const id = insertTask("deferred", "manual");
		let runs = 0;
		let retries = 0;
		const errors: string[] = [];
		const scheduler = makeScheduler(async () => {
			runs++;
			if (runs === 1) {
				const original = db.query.bind(db);
				(db as unknown as { query: typeof db.query }).query = ((sql: string) => {
					if (!sql.startsWith("SELECT modified_at FROM tasks WHERE id = ?")) return original(sql);
					(db as unknown as { query: typeof db.query }).query = original;
					throw new Error("disk exploded");
				}) as typeof db.query;
			}
			return done;
		});
		warn = (msg) => {
			if (msg.includes(BUSY_RETRY)) retries++;
		};
		error = (msg) => errors.push(msg);
		const { stop } = scheduler.start(20);
		try {
			await waitFor(() => row(id).status === "completed" && running(scheduler) === 0);
		} finally {
			stop();
		}
		expect(retries).toBe(0);
		expect(errors.join()).toContain("Task hard-failed");
		expect(runs).toBe(2);
	});

	it("a lease lost while waiting for the lock stops the retries without a write", async () => {
		const id = insertTask("deferred", "manual");
		let runs = 0;
		let retries = 0;
		const errors: string[] = [];
		const scheduler = makeScheduler(async () => {
			runs++;
			if (runs === 1) other.run("BEGIN IMMEDIATE");
			return done;
		});
		// Another host takes the run over while this one waits for the lock.
		warn = (msg) => {
			if (!msg.includes(BUSY_RETRY)) return;
			retries++;
			if (!other.inTransaction) return;
			other.run("UPDATE tasks SET lease_id = 'stolen' WHERE id = ?", [id]);
			other.run("COMMIT");
		};
		error = (msg) => errors.push(msg);
		const { stop } = scheduler.start(20);
		try {
			await waitFor(() => retries === 1 && running(scheduler) === 0, LOCK_WAIT);
			await Bun.sleep(100);
		} finally {
			stop();
		}
		expect(runs).toBe(1);
		expect(errors).toEqual([]);
		const stored = db
			.query("SELECT status, lease_id, run_count FROM tasks WHERE id = ?")
			.get(id) as { status: string; lease_id: string; run_count: number };
		expect(stored).toEqual({ status: "running", lease_id: "stolen", run_count: 0 });
	});

	it("a failure write that also finds the lock held does not escape the run", async () => {
		const id = insertTask("deferred", "manual");
		let runs = 0;
		const errors: string[] = [];
		const scheduler = makeScheduler(
			async () => {
				runs++;
				other.run("BEGIN IMMEDIATE");
				return done;
			},
			50,
			{ retries: 1, delayMs: 10 },
		);
		error = (msg) => errors.push(msg);
		const { stop } = scheduler.start(20);
		try {
			await waitFor(() => runs === 1 && running(scheduler) === 0, LOCK_WAIT);
			await Bun.sleep(50);
		} finally {
			stop();
			other.run("ROLLBACK");
		}
		expect(errors.join()).toContain("Task failure not recorded");
		expect(row(id)).toMatchObject({ status: "running", run_count: 0 });
	});
});

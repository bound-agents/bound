/**
 * A scheduled task interrupted by a host restart (#940). Each case drives the
 * real path: Scheduler enqueue and claim, `initBootstrap` recovery on the same
 * data directory, then a new Scheduler. The clock is moved, never slept on, and
 * nothing prunes `durable_work`, so a pass cannot depend on the consumed-row
 * fence ageing out.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentLoopConfig, type AgentLoopResult, Scheduler } from "@bound/agent";
import {
	type AppContext,
	claimLocalDurableWork,
	deadLetterExpiredDurableWork,
	insertDurableWork,
	insertMessage,
	insertRow,
	pruneConsumedDurableWork,
	recordTurn,
	updateRow,
} from "@bound/core";
import { BOUND_NAMESPACE, type ChangeLogEntry, deterministicUUID, type Task } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { applyLWWReducer } from "@bound/sync";
import { runInit } from "../commands/init.js";
import { initBootstrap } from "../commands/start/bootstrap.js";
import { resolveStartupHold } from "../commands/start/scheduler.js";

type Boot = Awaited<ReturnType<typeof initBootstrap>>;
type TaskType = "deferred" | "cron" | "heartbeat" | "event";
type Stage = "wakeup" | "turn" | "reply";
type Internals = {
	running: boolean;
	tick(): void;
	phase1Schedule(): void;
};

const MINUTE = 60_000;
const EVENT = "webhook:restart";
const OK: AgentLoopResult = { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
const TRIGGERS: Record<TaskType, string> = {
	deferred: "manual",
	cron: "*/5 * * * *",
	heartbeat: JSON.stringify({ type: "heartbeat", interval_ms: 5 * MINUTE }),
	event: EVENT,
};

const cleanups: Array<() => void> = [];
// Between five-minute boundaries, so cron and heartbeat cases see a fixed schedule.
beforeEach(() => {
	setSystemTime(new Date("2026-12-26T12:01:00.000Z"));
});
afterEach(() => {
	setSystemTime();
	for (const fn of cleanups.splice(0).reverse()) fn();
});

async function makeConfigDir(): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), "task-restart-"));
	cleanups.push(() => cleanupTmpDirSync(dir));
	const configDir = join(dir, "config");
	await runInit({ ollama: true, name: "restart-op", configDir });
	return configDir;
}
/** Boot; the returned `crash` closes the process's handles without any task write-back. */
async function boot(configDir: string) {
	const result: Boot = await initBootstrap({ configDir }, {});
	const schedulers: Scheduler[] = [];
	let closed = false;
	const crash = () => {
		if (closed) return;
		closed = true;
		for (const scheduler of schedulers) (scheduler as unknown as Internals).running = false;
		result.appContext.db.close(false);
		Bun.gc(true);
		result.removePidFile();
	};
	cleanups.push(crash);
	const schedule = (
		run: (config: AgentLoopConfig) => Promise<AgentLoopResult>,
		options: ConstructorParameters<typeof Scheduler>[2] = {},
	) => {
		const scheduler = new Scheduler(
			result.appContext,
			((config: AgentLoopConfig) => ({ run: () => run(config) })) as never,
			{ leaseVerifySettleMs: 0, ...options },
		);
		const internals = scheduler as unknown as Internals;
		internals.running = true;
		schedulers.push(scheduler);
		return { scheduler, internals };
	};
	return { ctx: result.appContext, crash, schedule };
}

function seedTask(ctx: AppContext, type: TaskType, overrides: Partial<Task> = {}): string {
	const id = randomUUID();
	const now = new Date().toISOString();
	const threadId = randomUUID();
	insertRow(
		ctx.db,
		"threads",
		{
			id: threadId,
			user_id: "system",
			interface: "scheduler",
			host_origin: ctx.siteId,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
		} as never,
		ctx.siteId,
	);
	insertRow(
		ctx.db,
		"tasks",
		{
			id,
			type,
			status: "pending",
			trigger_spec: TRIGGERS[type],
			payload: "do the errand",
			created_at: now,
			created_by: "system",
			owner_user_id: "system",
			thread_id: threadId,
			next_run_at: type === "event" ? null : new Date(Date.now() - 1000).toISOString(),
			run_count: 0,
			consecutive_failures: 0,
			alert_threshold: 5,
			no_history: 0,
			inject_mode: "status",
			require_success: 0,
			event_depth: 0,
			no_quiescence: 0,
			modified_at: now,
			deleted: 0,
			...overrides,
		} as never,
		ctx.siteId,
	);
	return id;
}

function readTask(ctx: AppContext, id: string): Task {
	return ctx.db.query("SELECT * FROM tasks WHERE id = ?").get(id) as Task;
}

function fireStates(ctx: AppContext): string[] {
	return (
		ctx.db.query("SELECT claim_state AS s FROM durable_work WHERE kind = 'task_fire'").all() as {
			s: string;
		}[]
	).map((row) => row.s);
}

function addIntake(ctx: AppContext, taskId: string): void {
	insertDurableWork(ctx.db, {
		id: randomUUID(),
		target_site_id: ctx.siteId,
		kind: "webhook_intake",
		payload: JSON.stringify({ body: "delivery" }),
		idempotency_key: randomUUID(),
		ref_id: readTask(ctx, taskId).thread_id,
	});
}

/** Let a tick's fire-and-forget consumer and setImmediate run reach their next await. */
async function settle(scheduler?: Scheduler): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	// A heartbeat's validations finish on real timers after its run returns.
	while (scheduler && scheduler.activeTaskCount > 0) await Bun.sleep(1);
}

/** Fire a task and stop the process with its run at `stage`. */
async function interruptAt(configDir: string, type: TaskType, stage: Stage, overrides = {}) {
	const first = await boot(configDir);
	const { ctx } = first;
	const taskId = seedTask(ctx, type, overrides);
	let started = false;
	const { scheduler, internals } = first.schedule((config) => {
		started = true;
		config.eventWakeup?.fold(100_000);
		if (stage !== "wakeup") {
			recordTurn(
				ctx.db,
				{
					thread_id: config.threadId,
					task_id: taskId,
					model_id: "m",
					tokens_in: 1,
					tokens_out: 1,
					created_at: new Date().toISOString(),
				},
				ctx.siteId,
			);
			insertMessage(
				ctx.db,
				{
					threadId: config.threadId,
					role: stage === "turn" ? "tool_call" : "assistant",
					content: stage === "turn" ? "[]" : "done",
					hostOrigin: ctx.siteId,
				},
				ctx.siteId,
			);
		}
		return new Promise<AgentLoopResult>(() => {});
	});
	if (type === "event") {
		addIntake(ctx, taskId);
		scheduler.onEvent(EVENT, {});
	}
	internals.tick();
	await settle();
	expect(started).toBe(true);
	expect(readTask(ctx, taskId).status).toBe("running");
	if (type !== "event") expect(fireStates(ctx)).toEqual(["consumed"]);
	first.crash();
	return taskId;
}

/** Tick a rebooted host over `minutes` and count completed runs. */
async function runFor(host: Awaited<ReturnType<typeof boot>>, minutes: number): Promise<number> {
	let runs = 0;
	const { scheduler, internals } = host.schedule(async (config) => {
		runs++;
		config.eventWakeup?.fold(100_000);
		return OK;
	});
	const start = Date.now();
	for (let i = 0; i <= minutes * 2; i++) {
		setSystemTime(new Date(start + i * 30_000));
		internals.tick();
		await settle(scheduler);
	}
	return runs;
}

describe("a restart while a task's run is in progress", () => {
	for (const type of ["deferred", "cron", "heartbeat", "event"] as const) {
		for (const stage of ["wakeup", "turn"] as const) {
			it(`${type}: fires again after a restart at the ${stage} stage`, async () => {
				const configDir = await makeConfigDir();
				const taskId = await interruptAt(configDir, type, stage);

				const second = await boot(configDir);
				const recovered = readTask(second.ctx, taskId);
				expect(recovered.status).toBe("pending");
				expect(recovered.claimed_by).toBeNull();

				const runs = await runFor(second, 6);
				if (type === "deferred" || type === "event") expect(runs).toBe(1);
				else expect(runs).toBeGreaterThanOrEqual(1);
				const after = readTask(second.ctx, taskId);
				expect(after.run_count).toBe(runs);
				expect(after.consecutive_failures).toBe(0);
				if (type === "deferred") {
					expect(after.status).toBe("completed");
					expect(after.result).not.toContain("skipped");
				}
			});
		}

		it(`${type}: records a finished run instead of repeating it`, async () => {
			const configDir = await makeConfigDir();
			const taskId = await interruptAt(configDir, type, "reply");

			const second = await boot(configDir);
			const recovered = readTask(second.ctx, taskId);
			expect(recovered.run_count).toBe(1);
			expect(recovered.consecutive_failures).toBe(0);
			expect(recovered.claimed_by).toBeNull();
			expect(recovered.status).toBe(type === "deferred" ? "completed" : "pending");
			if (type === "deferred" || type === "event") expect(await runFor(second, 6)).toBe(0);
			else expect(recovered.next_run_at! > new Date().toISOString()).toBe(true);
		});
	}
});

// #941: tool rows are saved only after a whole batch, so the wakeup itself must
// carry the warning. These interruptions leave no tool row behind.
describe("what a retry is told after a restart", () => {
	const NOTE = "An earlier run of this task was interrupted";

	function wakeups(ctx: AppContext): string[] {
		return (
			ctx.db
				.query(
					"SELECT content FROM messages WHERE content LIKE '%<task-wakeup%' ORDER BY created_at, rowid",
				)
				.all() as { content: string }[]
		).map((row) => row.content);
	}

	for (const type of ["deferred", "cron", "event"] as const) {
		for (const no_history of [0, 1]) {
			it(`${type}, no_history=${no_history}: warns the retry, then stops warning`, async () => {
				const configDir = await makeConfigDir();
				const taskId = await interruptAt(configDir, type, "wakeup", { no_history });
				const second = await boot(configDir);
				expect(
					second.ctx.db
						.query("SELECT COUNT(*) AS n FROM messages WHERE role IN ('tool_call','tool_result')")
						.get(),
				).toEqual({ n: 0 });

				await runFor(second, 11);
				const [first, retry, ...later] = wakeups(second.ctx);
				expect(first).not.toContain(NOTE);
				expect(retry).toContain('previous_status="interrupted"');
				expect(retry).toContain(NOTE);
				expect(later.length).toBe(type === "cron" ? 1 : 0);
				for (const text of later) expect(text).not.toContain(NOTE);
				expect(readTask(second.ctx, taskId).error).toBe("");
			});
		}
	}

	it("still warns after a retry fails for another reason", async () => {
		const configDir = await makeConfigDir();
		const taskId = await interruptAt(configDir, "deferred", "wakeup");
		const second = await boot(configDir);
		const failing = second.schedule(async () => {
			throw new Error("model unavailable");
		});
		setSystemTime(new Date(Date.now() + 2 * MINUTE));
		failing.internals.tick();
		await settle(failing.scheduler);
		failing.internals.running = false;
		expect(readTask(second.ctx, taskId).error).toContain("model unavailable");

		expect(await runFor(second, 2)).toBe(1);
		expect(wakeups(second.ctx).at(-1)).toContain(NOTE);
	});
});

// #942: a peer can take a task over while this host is down, and that takeover
// can sync long after boot. Firing first would beat it and run the task twice.
describe("a recovered task waits for this host to catch up", () => {
	type Host = Awaited<ReturnType<typeof boot>>;

	function changes(host: Host): ChangeLogEntry[] {
		return host.ctx.db
			.query("SELECT * FROM change_log WHERE table_name IN ('threads', 'tasks') ORDER BY hlc")
			.all() as ChangeLogEntry[];
	}

	/** Tick `host` every 30s for `seconds`; `at` runs before the tick at each offset. */
	async function tickFor(
		host: Host,
		seconds: number,
		hold: ConstructorParameters<typeof Scheduler>[2],
		at?: (s: number) => void,
	) {
		let runs = 0;
		let monotonicMs = 0;
		const { scheduler, internals } = host.schedule(
			async (config) => {
				runs++;
				config.eventWakeup?.fold(100_000);
				return OK;
			},
			{ ...hold, monotonicNow: () => monotonicMs },
		);
		const start = Date.now();
		const seen: number[] = [];
		for (let s = 0; s <= seconds; s += 30) {
			monotonicMs = s * 1000;
			setSystemTime(new Date(start + s * 1000));
			at?.(s);
			internals.tick();
			await settle(scheduler);
			seen.push(runs);
		}
		return { runs, seen };
	}

	it("runs once across two hosts when the takeover arrives late", async () => {
		const configDir = await makeConfigDir();
		const taskId = await interruptAt(configDir, "deferred", "wakeup");
		setSystemTime(new Date(Date.now() + 30 * MINUTE));

		const original = await boot(configDir);
		const peer = await boot(await makeConfigDir());
		// The peer saw the run start, not this boot's recovery write. The clock is
		// frozen, so the claim ties with the insert and LWW would drop it: set it here.
		for (const entry of changes(original).slice(0, 2)) applyLWWReducer(peer.ctx.db, entry);
		const crashedAt = new Date(Date.now() - 30 * MINUTE).toISOString();
		peer.ctx.db.run(
			"UPDATE tasks SET status='running', claimed_by=?, claimed_at=?, heartbeat_at=?, lease_id='lease' WHERE id=?",
			[original.ctx.siteId, crashedAt, crashedAt, taskId],
		);
		expect(readTask(peer.ctx, taskId)).toMatchObject({
			status: "running",
			claimed_by: original.ctx.siteId,
		});
		const bootedAt = Date.now();
		const takeover = await tickFor(peer, 60, {});
		expect(takeover.runs).toBe(1);

		setSystemTime(new Date(bootedAt));
		let caughtUp = false;
		const late = await tickFor(
			original,
			300,
			{ startupHold: { caughtUp: () => caughtUp, maxWaitMs: 2 * MINUTE } },
			(s) => {
				if (s !== 90) return;
				const row = changes(peer).findLast((entry) => entry.row_id === taskId);
				if (row) applyLWWReducer(original.ctx.db, row);
				caughtUp = true;
			},
		);
		expect(late.runs).toBe(0);
		expect(readTask(original.ctx, taskId)).toMatchObject({ status: "completed", run_count: 1 });
	});

	it("fires after the bounded wait when no peer can be reached", async () => {
		const configDir = await makeConfigDir();
		const taskId = await interruptAt(configDir, "deferred", "wakeup");
		const host = await boot(configDir);
		const { runs, seen } = await tickFor(host, 180, {
			startupHold: { caughtUp: () => false, maxWaitMs: 2 * MINUTE },
		});
		expect(seen.slice(0, 4)).toEqual([0, 0, 0, 0]);
		expect(runs).toBe(1);
		expect(readTask(host.ctx, taskId).status).toBe("completed");
	});

	it("holds an overdue task that never started", async () => {
		const host = await boot(await makeConfigDir());
		seedTask(host.ctx, "deferred");
		let caughtUp = false;
		const { seen } = await tickFor(
			host,
			60,
			{ startupHold: { caughtUp: () => caughtUp, maxWaitMs: 2 * MINUTE } },
			(s) => {
				caughtUp = s >= 60;
			},
		);
		expect(seen).toEqual([0, 0, 1]);
	});

	for (const interrupted of [true, false]) {
		it(`${interrupted ? "holds" : "runs"} an event during the wait, interrupted=${interrupted}`, async () => {
			const host = await boot(await makeConfigDir());
			const taskId = seedTask(host.ctx, "event", {
				error: interrupted ? "interrupted by a host restart" : null,
			});
			let caughtUp = false;
			let runs = 0;
			const { scheduler, internals } = host.schedule(
				async (config) => {
					runs++;
					config.eventWakeup?.fold(100_000);
					return OK;
				},
				{ startupHold: { caughtUp: () => caughtUp, maxWaitMs: 2 * MINUTE } },
			);
			addIntake(host.ctx, taskId);
			scheduler.onEvent(EVENT, {});
			internals.tick();
			await settle(scheduler);
			expect(runs).toBe(interrupted ? 0 : 1);
			caughtUp = true;
			internals.tick();
			await settle(scheduler);
			expect(runs).toBe(1);
		});
	}

	for (const step of [-3_600_000, 3_600_000]) {
		it(`bounds the wait using elapsed time despite a ${step}ms wall-clock step (#948)`, async () => {
			const host = await boot(await makeConfigDir());
			seedTask(host.ctx, "deferred");
			let monotonicMs = 10_000;
			const { internals } = host.schedule(async () => OK, {
				startupHold: { caughtUp: () => false, maxWaitMs: MINUTE },
				monotonicNow: () => monotonicMs,
			});
			const held = () => (internals as unknown as { isStartupHeld(): boolean }).isStartupHeld();
			setSystemTime(new Date(Date.now() + step));
			monotonicMs += MINUTE - 1;
			expect(held()).toBe(true);
			monotonicMs++;
			expect(held()).toBe(false);
			setSystemTime(new Date(Date.now() - 2 * step));
			expect(held()).toBe(false);
		});
	}

	for (const caughtUp of [false, true]) {
		it(`delivers pre-restart event claims once without a burst when the wait ends, caughtUp=${caughtUp} (#948)`, async () => {
			const configDir = await makeConfigDir();
			const first = await boot(configDir);
			const ids = Array.from({ length: 4 }, () => {
				const id = seedTask(first.ctx, "event", {
					status: "claimed",
					claimed_by: first.ctx.siteId,
					claimed_at: new Date().toISOString(),
					lease_id: randomUUID(),
				});
				addIntake(first.ctx, id);
				return id;
			});
			first.crash();
			setSystemTime(new Date(Date.now() + 1000));
			const host = await boot(configDir);
			let monotonicMs = 0;
			let synced = false;
			const delivered: string[] = [];
			const { scheduler, internals } = host.schedule(
				async (config) => {
					delivered.push(config.threadId);
					config.eventWakeup?.fold(100_000);
					return OK;
				},
				{
					startupHold: { caughtUp: () => synced, maxWaitMs: 5 * MINUTE },
					monotonicNow: () => monotonicMs,
				},
			);
			scheduler.onEvent(EVENT, {});
			internals.tick();
			await settle(scheduler);
			expect(delivered).toHaveLength(0);
			// Past lease expiry: eviction must not erase these deliveries.
			setSystemTime(new Date(Date.now() + 6 * MINUTE));
			monotonicMs = caughtUp ? MINUTE : 5 * MINUTE;
			synced = caughtUp;
			scheduler.onEvent(EVENT, {});
			for (let tick = 1; tick <= 6; tick++) {
				internals.tick();
				await settle(scheduler);
				expect(delivered).toHaveLength(Math.min(tick, ids.length));
			}
			expect(new Set(delivered).size).toBe(ids.length);
			for (const id of ids) expect(readTask(host.ctx, id).run_count).toBe(1);
		});
	}

	// Deliveries live only on the host that accepted them, so these cases replay
	// real change logs between two hosts (#948).
	function sync(from: Host, to: Host): void {
		const rows = from.ctx.db
			.query(
				"SELECT * FROM change_log WHERE table_name IN ('hosts', 'threads', 'tasks') ORDER BY hlc",
			)
			.all() as ChangeLogEntry[];
		for (const row of rows) applyLWWReducer(to.ctx.db, row);
	}

	const advance = (ms: number) => setSystemTime(new Date(Date.now() + ms));

	/** A scheduler that counts runs and the deliveries they fold. */
	function track(host: Host, options: ConstructorParameters<typeof Scheduler>[2] = {}) {
		const seen = { runs: 0, delivered: 0 };
		const { scheduler, internals } = host.schedule(async (config) => {
			seen.runs++;
			seen.delivered += config.eventWakeup?.fold(100_000).folded ?? 0;
			return OK;
		}, options);
		const tick = async () => {
			internals.tick();
			await settle(scheduler);
		};
		return { seen, scheduler, tick };
	}

	const claimBy = (siteId: string): Partial<Task> => ({
		status: "claimed",
		claimed_by: siteId,
		claimed_at: new Date().toISOString(),
	});

	for (const status of ["claimed", "running"] as const) {
		for (const run_count of [0, 1]) {
			it(`delivers on the host holding the delivery when a peer would win, ${status}, run_count=${run_count} (#948)`, async () => {
				const peer = await boot(await makeConfigDir());
				const configDir = await makeConfigDir();
				const first = await boot(configDir);
				const siteId = first.ctx.siteId;
				const bootAt = Date.now() + 1000;
				// An id for which the peer wins a retry scheduled 60s after boot.
				const score = (id: string, site: string) =>
					deterministicUUID(
						BOUND_NAMESPACE,
						`firing:${id}:${new Date(bootAt + MINUTE).toISOString()}:${site}`,
					);
				let id = randomUUID();
				while (score(id, peer.ctx.siteId) <= score(id, siteId)) id = randomUUID();
				seedTask(first.ctx, "event", { id, run_count, ...claimBy(siteId), status });
				addIntake(first.ctx, id);
				first.crash();

				setSystemTime(new Date(bootAt));
				const host = await boot(configDir);
				let caughtUp = false;
				const here = track(host, {
					startupHold: { caughtUp: () => caughtUp, maxWaitMs: 5 * MINUTE },
				});
				const there = track(peer);
				sync(host, peer);
				sync(peer, host);
				for (let s = 0; s <= 180; s += 30) {
					caughtUp = s >= 60;
					await there.tick();
					sync(peer, host);
					advance(1000);
					await here.tick();
					sync(host, peer);
					advance(29_000);
				}
				expect({ here: here.seen, there: there.seen }).toEqual({
					here: { runs: 1, delivered: 1 },
					there: { runs: 0, delivered: 0 },
				});
				expect(readTask(host.ctx, id)).toMatchObject({
					status: "pending",
					run_count: run_count + 1,
				});
			});
		}
	}

	for (const status of ["claimed", "running"] as const) {
		for (const restarts of [0, 1]) {
			it(`delivers once when a peer's eviction of a ${status} task arrives in catch-up, extra restarts=${restarts} (#948)`, async () => {
				const peer = await boot(await makeConfigDir());
				const configDir = await makeConfigDir();
				const first = await boot(configDir);
				const id = seedTask(first.ctx, "event", {
					...claimBy(first.ctx.siteId),
					status,
					heartbeat_at: new Date().toISOString(),
				});
				addIntake(first.ctx, id);
				sync(first, peer);
				first.crash();

				advance(25 * MINUTE);
				const there = track(peer);
				await there.tick();
				expect(readTask(peer.ctx, id)).toMatchObject({ status: "pending", next_run_at: null });

				let host = await boot(configDir);
				let caughtUp = false;
				const hold = { startupHold: { caughtUp: () => caughtUp, maxWaitMs: 5 * MINUTE } };
				let here = track(host, hold);
				await here.tick();
				sync(peer, host);
				await here.tick();
				expect(here.seen.runs).toBe(0);
				for (let i = 0; i < restarts; i++) {
					host.crash();
					advance(1000);
					host = await boot(configDir);
					here = track(host, hold);
					await here.tick();
					expect(here.seen.runs).toBe(0);
				}
				caughtUp = true;
				for (let i = 0; i < 4; i++) {
					advance(30_000);
					await here.tick();
					sync(host, peer);
					await there.tick();
					sync(peer, host);
				}
				expect(here.seen).toEqual({ runs: 1, delivered: 1 });
				expect(there.seen.runs).toBe(0);
			});
		}
	}

	it("waits for a live peer's claim, then delivers what only this host holds (#948)", async () => {
		const configDir = await makeConfigDir();
		const first = await boot(configDir);
		const id = seedTask(first.ctx, "event", claimBy(first.ctx.siteId));
		addIntake(first.ctx, id);
		first.crash();
		advance(1000);
		const host = await boot(configDir);
		const here = track(host);
		updateRow(host.ctx.db, "tasks", id, { ...claimBy("peer") }, "peer");
		await here.tick();
		await here.tick();
		expect(here.seen.runs).toBe(0);
		expect(readTask(host.ctx, id).claimed_by).toBe("peer");
		updateRow(
			host.ctx.db,
			"tasks",
			id,
			{ status: "pending", claimed_by: null, claimed_at: null, run_count: 1 },
			"peer",
		);
		await here.tick();
		await here.tick();
		expect(here.seen).toEqual({ runs: 1, delivered: 1 });
	});

	for (const ending of [{ status: "cancelled" as const }, { deleted: 1 }]) {
		it(`does not revive a task a peer ended during the wait, ${JSON.stringify(ending)} (#948)`, async () => {
			const configDir = await makeConfigDir();
			const first = await boot(configDir);
			const id = seedTask(first.ctx, "event", claimBy(first.ctx.siteId));
			addIntake(first.ctx, id);
			first.crash();
			const host = await boot(configDir);
			let caughtUp = false;
			const here = track(host, {
				startupHold: { caughtUp: () => caughtUp, maxWaitMs: 5 * MINUTE },
			});
			await here.tick();
			updateRow(host.ctx.db, "tasks", id, { claimed_by: null, ...ending }, "peer");
			caughtUp = true;
			await here.tick();
			await here.tick();
			expect(here.seen.runs).toBe(0);
			expect(readTask(host.ctx, id)).toMatchObject(ending);
		});
	}

	it("runs a claimed event on the first tick of a host with no peers (#948)", async () => {
		const configDir = await makeConfigDir();
		const first = await boot(configDir);
		const id = seedTask(first.ctx, "event", claimBy(first.ctx.siteId));
		addIntake(first.ctx, id);
		first.crash();
		advance(10 * MINUTE);
		const here = track(await boot(configDir));
		await here.tick();
		expect(here.seen).toEqual({ runs: 1, delivered: 1 });
	});

	it("runs a new event without waiting out an earlier retry's backoff (#948)", async () => {
		const host = await boot(await makeConfigDir());
		const here = track(host);
		await here.tick();
		const id = seedTask(host.ctx, "event", {
			consecutive_failures: 1,
			error: "model unavailable",
			next_run_at: new Date(Date.now() + MINUTE).toISOString(),
		});
		addIntake(host.ctx, id);
		here.scheduler.onEvent(EVENT, {});
		await here.tick();
		expect(here.seen).toEqual({ runs: 1, delivered: 1 });
	});

	it("leaves a listener at its failure limit until a new event arrives (#948)", async () => {
		const host = await boot(await makeConfigDir());
		const id = seedTask(host.ctx, "event", { consecutive_failures: 5, error: "model unavailable" });
		addIntake(host.ctx, id);
		const here = track(host);
		await here.tick();
		expect(here.seen.runs).toBe(0);
		here.scheduler.onEvent(EVENT, {});
		await here.tick();
		expect(here.seen).toEqual({ runs: 1, delivered: 1 });
	});
	it("delivers past a waiting task that is over the daily budget (#948)", async () => {
		const host = await boot(await makeConfigDir());
		(host.ctx.config.modelBackends as { daily_budget_usd?: number }).daily_budget_usd = 0;
		const autonomous = seedTask(host.ctx, "event");
		addIntake(host.ctx, autonomous);
		advance(1000);
		const interactive = seedTask(host.ctx, "event", { created_by: "user" });
		addIntake(host.ctx, interactive);
		const here = track(host);
		await here.tick();
		await here.tick();
		expect(readTask(host.ctx, interactive).run_count).toBe(1);
		expect(readTask(host.ctx, autonomous)).toMatchObject({ status: "pending", run_count: 0 });
	});

	it("runs a new event during the wait after the wall clock steps back (#948)", async () => {
		const host = await boot(await makeConfigDir());
		const here = track(host, { startupHold: { caughtUp: () => false, maxWaitMs: 5 * MINUTE } });
		advance(-60 * MINUTE);
		const id = seedTask(host.ctx, "event");
		addIntake(host.ctx, id);
		here.scheduler.onEvent(EVENT, {});
		await here.tick();
		expect(here.seen).toEqual({ runs: 1, delivered: 1 });
	});

	it("holds only hosts that have peers", () => {
		let done = false;
		const transport = { hasCaughtUpTasks: () => done };
		expect(resolveStartupHold(undefined, false)).toBeUndefined();
		const spoke = resolveStartupHold(transport, true);
		expect(spoke?.caughtUp()).toBe(false);
		done = true;
		expect(spoke?.caughtUp()).toBe(true);
		expect(spoke?.maxWaitMs).toBe(5 * MINUTE);
		expect(resolveStartupHold(transport, false)?.maxWaitMs).toBe(MINUTE);
	});

	// #943: a retry scheduled in normal running syncs, but its deliveries stay here.
	it("delivers a retry on the host holding the delivery when a peer wins the rendezvous (#943)", async () => {
		const peer = await boot(await makeConfigDir());
		const host = await boot(await makeConfigDir());
		const here = track(host);
		const there = track(peer);
		await here.tick();
		await there.tick();
		const retryAt = new Date(Date.now() - 1000).toISOString();
		const score = (id: string, site: string) =>
			deterministicUUID(BOUND_NAMESPACE, `firing:${id}:${retryAt}:${site}`);
		let id = randomUUID();
		while (score(id, peer.ctx.siteId) <= score(id, host.ctx.siteId)) id = randomUUID();
		seedTask(host.ctx, "event", {
			id,
			run_count: 1,
			consecutive_failures: 1,
			error: "model unavailable",
			next_run_at: retryAt,
		});
		addIntake(host.ctx, id);
		sync(host, peer);
		sync(peer, host);
		for (let i = 0; i < 4; i++) {
			await there.tick();
			sync(peer, host);
			await here.tick();
			sync(host, peer);
			advance(30_000);
		}
		expect({ here: here.seen, there: there.seen }).toEqual({
			here: { runs: 1, delivered: 1 },
			there: { runs: 0, delivered: 0 },
		});
	});
});

describe("a restart before a task's run starts", () => {
	for (const type of ["deferred", "cron", "heartbeat"] as const) {
		it(`${type}: fires after a restart between enqueue and claim`, async () => {
			const configDir = await makeConfigDir();
			const first = await boot(configDir);
			const taskId = seedTask(first.ctx, type);
			first.schedule(async () => OK).internals.phase1Schedule();
			expect(fireStates(first.ctx)).toEqual(["pending"]);
			first.crash();

			const second = await boot(configDir);
			expect(await runFor(second, 1)).toBe(1);
			expect(readTask(second.ctx, taskId).run_count).toBe(1);
		});

		it(`${type}: fires after a restart between the fire claim and the task claim`, async () => {
			const configDir = await makeConfigDir();
			const first = await boot(configDir);
			const taskId = seedTask(first.ctx, type);
			first.schedule(async () => OK).internals.phase1Schedule();
			expect(claimLocalDurableWork(first.ctx.db, first.ctx.siteId, "task_fire")).not.toBeNull();
			first.crash();

			const second = await boot(configDir);
			expect(await runFor(second, 1)).toBe(1);
			expect(readTask(second.ctx, taskId).run_count).toBe(1);
		});
	}

	it("fires a queued firing that expired while the host stayed up", async () => {
		const host = await boot(await makeConfigDir());
		const taskId = seedTask(host.ctx, "deferred");
		host.schedule(async () => OK).internals.phase1Schedule();
		setSystemTime(new Date(Date.now() + 6 * MINUTE));
		expect(deadLetterExpiredDurableWork(host.ctx.db)).toBe(1);
		expect(await runFor(host, 1)).toBe(1);
		expect(readTask(host.ctx, taskId).status).toBe("completed");
	});

	it("fires when the queued firing expired while the host was down", async () => {
		const configDir = await makeConfigDir();
		const first = await boot(configDir);
		const taskId = seedTask(first.ctx, "deferred");
		first.schedule(async () => OK).internals.phase1Schedule();
		first.crash();

		setSystemTime(new Date(Date.now() + 6 * MINUTE));
		const second = await boot(configDir);
		expect(await runFor(second, 1)).toBe(1);
		expect(readTask(second.ctx, taskId).status).toBe("completed");
	});

	it("event: runs after a restart between the event claim and the run", async () => {
		const configDir = await makeConfigDir();
		const first = await boot(configDir);
		const taskId = seedTask(first.ctx, "event");
		addIntake(first.ctx, taskId);
		first.schedule(async () => OK).scheduler.onEvent(EVENT, {});
		expect(readTask(first.ctx, taskId).status).toBe("claimed");
		first.crash();

		const second = await boot(configDir);
		expect(await runFor(second, 1)).toBe(1);
	});

	it("event: releases intake claimed but not yet folded into a message", async () => {
		const configDir = await makeConfigDir();
		const first = await boot(configDir);
		const taskId = seedTask(first.ctx, "event");
		addIntake(first.ctx, taskId);
		expect(claimLocalDurableWork(first.ctx.db, first.ctx.siteId, "webhook_intake")).not.toBeNull();
		first.crash();

		const second = await boot(configDir);
		expect(
			second.ctx.db
				.query("SELECT claim_state FROM durable_work WHERE kind = 'webhook_intake'")
				.all(),
		).toEqual([{ claim_state: "pending" }]);
	});
});

describe("restart recovery limits", () => {
	it("recovers a task an older build already stranded", async () => {
		const configDir = await makeConfigDir();
		const taskId = await interruptAt(configDir, "deferred", "wakeup");
		const old = await boot(configDir);
		// The state the old boot reset left: pending, unclaimed, same instant, fire consumed.
		const instant = (
			JSON.parse(
				(
					old.ctx.db.query("SELECT payload FROM durable_work WHERE kind = 'task_fire'").get() as {
						payload: string;
					}
				).payload,
			) as { scheduled_at: string }
		).scheduled_at;
		old.ctx.db.run(
			"UPDATE tasks SET status='pending', claimed_by=NULL, claimed_at=NULL, lease_id=NULL, next_run_at=?, consecutive_failures=0 WHERE id=?",
			[instant, taskId],
		);
		old.crash();

		const second = await boot(configDir);
		expect(readTask(second.ctx, taskId).next_run_at).not.toBe(instant);
		expect(await runFor(second, 2)).toBe(1);
	});

	it("leaves cancelled, deleted and peer-held tasks alone", async () => {
		const configDir = await makeConfigDir();
		const first = await boot(configDir);
		const { ctx } = first;
		const now = new Date().toISOString();
		const claim = { claimed_at: now, lease_id: "lease", heartbeat_at: now };
		const ids = [
			seedTask(ctx, "deferred", { status: "cancelled", claimed_by: ctx.siteId, ...claim }),
			seedTask(ctx, "deferred", {
				status: "running",
				deleted: 1,
				claimed_by: ctx.siteId,
				...claim,
			}),
			seedTask(ctx, "deferred", { status: "running", claimed_by: "peer", ...claim }),
		];
		insertDurableWork(ctx.db, {
			id: "peer-fire",
			target_site_id: "peer",
			kind: "task_fire",
			payload: "{}",
			idempotency_key: "peer-fire",
		});
		claimLocalDurableWork(ctx.db, "peer", "task_fire");
		const before = ids.map((id) => readTask(ctx, id));
		first.crash();

		const second = await boot(configDir);
		expect(ids.map((id) => readTask(second.ctx, id))).toEqual(before);
		expect(fireStates(second.ctx)).toEqual(["processing"]);
		expect(await runFor(second, 2)).toBe(0);
	});

	it("starts recovered tasks one per scheduler tick", async () => {
		const configDir = await makeConfigDir();
		const first = await boot(configDir);
		const now = new Date().toISOString();
		for (let i = 0; i < 4; i++)
			seedTask(first.ctx, "deferred", {
				status: "running",
				claimed_by: first.ctx.siteId,
				claimed_at: now,
				heartbeat_at: now,
				lease_id: `lease-${i}`,
			});
		first.crash();

		const second = await boot(configDir);
		let runs = 0;
		const { scheduler, internals } = second.schedule(async () => {
			runs++;
			return OK;
		});
		setSystemTime(new Date(Date.now() + 2 * MINUTE));
		for (let tick = 1; tick <= 4; tick++) {
			internals.tick();
			await settle(scheduler);
			expect(runs).toBe(tick);
		}
	});

	function advisoriesFor(ctx: AppContext, taskId: string): string[] {
		return (
			ctx.db.query("SELECT title FROM advisories WHERE detail LIKE ?").all(`%${taskId}%`) as {
				title: string;
			}[]
		).map((row) => row.title);
	}

	const claimByPeer = (): Partial<Task> => ({
		status: "claimed",
		claimed_by: "peer",
		claimed_at: new Date().toISOString(),
	});

	it("keeps an event's deliveries and tells the operator when its retries run out (#943)", async () => {
		const configDir = await makeConfigDir();
		const taskId = await interruptAt(configDir, "event", "wakeup", {
			consecutive_failures: 4,
			alert_threshold: 9,
		});
		const second = await boot(configDir);
		expect(readTask(second.ctx, taskId)).toMatchObject({
			status: "pending",
			consecutive_failures: 5,
		});
		expect(advisoriesFor(second.ctx, taskId)).toHaveLength(1);
		// At the limit a retry waits for a new event, which then carries these too.
		const seen = { runs: 0, delivered: 0 };
		const { scheduler, internals } = second.schedule(async (config) => {
			seen.runs++;
			seen.delivered += config.eventWakeup?.fold(100_000).folded ?? 0;
			return OK;
		});
		internals.tick();
		await settle(scheduler);
		expect(seen.runs).toBe(0);
		scheduler.onEvent(EVENT, {});
		internals.tick();
		await settle(scheduler);
		expect(seen).toEqual({ runs: 1, delivered: 1 });
	});

	it("reopens an event's deliveries after a run longer than the consumed-row retention (#943)", async () => {
		const configDir = await makeConfigDir();
		const first = await boot(configDir);
		const taskId = seedTask(first.ctx, "event");
		const { scheduler, internals } = first.schedule((config) => {
			config.eventWakeup?.fold(100_000);
			return new Promise<AgentLoopResult>(() => {});
		});
		addIntake(first.ctx, taskId);
		scheduler.onEvent(EVENT, {});
		internals.tick();
		await settle();
		expect(readTask(first.ctx, taskId).status).toBe("running");
		// The hourly prune runs while the run is still going, two hours in.
		setSystemTime(new Date(Date.now() + 2 * 60 * MINUTE));
		pruneConsumedDurableWork(first.ctx.db, new Date(Date.now() - 60 * MINUTE).toISOString());
		first.crash();

		const second = await boot(configDir);
		expect(
			second.ctx.db
				.query("SELECT claim_state FROM durable_work WHERE kind = 'webhook_intake'")
				.all(),
		).toEqual([{ claim_state: "pending" }]);
	});

	for (const type of ["cron", "heartbeat"] as const) {
		it(`${type}: files an advisory at the alert threshold after a restart (#943)`, async () => {
			const configDir = await makeConfigDir();
			const taskId = await interruptAt(configDir, type, "wakeup", { consecutive_failures: 4 });
			const second = await boot(configDir);
			expect(readTask(second.ctx, taskId).consecutive_failures).toBe(5);
			expect(advisoriesFor(second.ctx, taskId)).toHaveLength(1);
		});
	}

	it("does not count a firing a peer held as an interrupted run (#943)", async () => {
		const configDir = await makeConfigDir();
		const first = await boot(configDir);
		const taskId = seedTask(first.ctx, "deferred");
		const { scheduler, internals } = first.schedule(async () => OK);
		internals.phase1Schedule();
		updateRow(first.ctx.db, "tasks", taskId, { ...claimByPeer() }, "peer");
		await scheduler.processPendingTaskFire();
		expect(fireStates(first.ctx)).toEqual(["consumed"]);
		// The peer gives the firing back without running it, at the same instant.
		updateRow(
			first.ctx.db,
			"tasks",
			taskId,
			{ status: "pending", claimed_by: null, claimed_at: null },
			"peer",
		);
		first.crash();

		const second = await boot(configDir);
		expect(readTask(second.ctx, taskId)).toMatchObject({ consecutive_failures: 0, error: null });
		expect(await runFor(second, 2)).toBe(1);
		expect(readTask(second.ctx, taskId).status).toBe("completed");
	});

	it("stops retrying a deferred task after the retry limit and files an advisory", async () => {
		const configDir = await makeConfigDir();
		const taskId = await interruptAt(configDir, "deferred", "turn", { consecutive_failures: 2 });
		const second = await boot(configDir);
		const task = readTask(second.ctx, taskId);
		expect(task.status).toBe("failed");
		expect(task.next_run_at).toBeNull();
		expect(task.error).toContain("restart");
		expect(
			second.ctx.db
				.query("SELECT COUNT(*) AS n FROM advisories WHERE detail LIKE ?")
				.get(`%${taskId}%`),
		).toEqual({ n: 1 });
		expect(await runFor(second, 2)).toBe(0);
	});

	it("keeps a version a peer's takeover during the downtime outranks", async () => {
		const configDir = await makeConfigDir();
		const taskId = await interruptAt(configDir, "deferred", "wakeup");
		const downSince = new Date().toISOString();
		setSystemTime(new Date(Date.now() + 30 * MINUTE));
		const second = await boot(configDir);
		const task = readTask(second.ctx, taskId);
		// A peer evicts only after the claim goes stale, so any takeover is newer.
		expect(Date.parse(task.modified_at)).toBeLessThan(Date.parse(downSince) + MINUTE);
		// And sync gets time to deliver it before this host retries.
		expect(Date.parse(task.next_run_at!)).toBeGreaterThanOrEqual(Date.now() + 50_000);
		const logged = second.ctx.db
			.query("SELECT row_data FROM change_log WHERE row_id = ? ORDER BY hlc DESC LIMIT 1")
			.get(taskId) as { row_data: string };
		expect(JSON.parse(logged.row_data)).toMatchObject({
			status: "pending",
			next_run_at: task.next_run_at,
		});
	});
});

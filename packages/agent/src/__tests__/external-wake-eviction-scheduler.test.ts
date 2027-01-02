import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applySchema, createDatabase, insertRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import type { ExternalWakeEvictionDecision } from "../external-wake-eviction";
import { isTaskEvictable, Scheduler } from "../scheduler";

// #1085 R-ET178, R-ET181 to R-ET186, R-ET197, R-ET203: the scheduler asks the route host
// before it evicts a running task whose record carries an external wake mark.

const MARK = JSON.stringify({ wakeId: "w1", routeSiteId: "route" });
let db: Database;
let ctx: AppContext;

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	ctx = {
		db,
		config: {
			allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
			modelBackends: { backends: [], default: "" },
		},
		optionalConfig: { mcp_servers: [] },
		eventBus: new TypedEventEmitter(),
		logger: { debug() {}, info() {}, warn() {}, error() {} },
		siteId: "evictor",
		hostName: "evictor",
	} as unknown as AppContext;
});
afterEach(() => db.close());

function staleTask(extra: Record<string, unknown> = {}, id = "task-1"): { id: string } {
	const now = Date.now();
	insertRow(
		db,
		"tasks",
		{
			id,
			type: "deferred",
			trigger_spec: "{}",
			status: "running",
			created_at: new Date(now).toISOString(),
			modified_at: new Date(now - 30 * 60_000).toISOString(),
			claimed_by: "gone-host",
			claimed_at: new Date(now - 30 * 60_000).toISOString(),
			lease_id: randomUUID(),
			consecutive_failures: 0,
			alert_threshold: 3,
			thread_id: "th1",
			deleted: 0,
			heartbeat_at: new Date(now - 30 * 60_000).toISOString(),
			external_wake: MARK,
			...extra,
		} as never,
		"evictor",
	);
	return { id };
}

type Row = Record<string, unknown>;
const row = (id = "task-1") => db.query("SELECT * FROM tasks WHERE id = ?").get(id) as Row;

function scheduler(
	decide: () => Promise<ExternalWakeEvictionDecision>,
	calls: string[] = [],
	finalMessageWaitMs = 200,
) {
	const s = new Scheduler(ctx, undefined as never, {
		externalWakeEvictionProbe: async ({ taskId }) => {
			calls.push(taskId);
			return decide();
		},
		externalWakeFinalMessageWaitMs: finalMessageWaitMs,
		externalWakeFinalMessagePollMs: 5,
	});
	const internals = s as unknown as {
		phase0Eviction(): void;
		externalWakeProbes: Map<string, Promise<void>>;
	};
	return {
		scheduler: s,
		evict: () => internals.phase0Eviction(),
		settle: async () => {
			await Promise.all([...internals.externalWakeProbes.values()]);
		},
		inFlight: () => internals.externalWakeProbes.size,
	};
}

const advisories = () =>
	(db.query("SELECT COUNT(*) AS n FROM advisories WHERE deleted = 0").get() as { n: number }).n;
const openAdvisories = () =>
	(
		db
			.query(
				"SELECT COUNT(*) AS n FROM advisories WHERE deleted = 0 AND status NOT IN ('applied', 'dismissed')",
			)
			.get() as { n: number }
	).n;

function insertMessage(id: string, content = "the answer", deleted = 0): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: "th1",
			role: "assistant",
			content,
			created_at: now,
			modified_at: now,
			host_origin: "route",
			deleted,
		} as never,
		"route",
	);
}

function pendingIntake(threadId = "th1"): void {
	const now = new Date();
	db.run(
		"INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, ref_id, source_site, received_at) VALUES (?, ?, 'webhook_intake', '{}', ?, 'pending', 0, ?, ?, ?, ?, ?)",
		[
			randomUUID(),
			"evictor",
			randomUUID(),
			now.toISOString(),
			new Date(now.getTime() + 1_800_000).toISOString(),
			threadId,
			"evictor",
			now.toISOString(),
		],
	);
}

describe("eviction of a task with an external wake mark", () => {
	it("a running answer holds the task running with its mark (R-ET184)", async () => {
		staleTask();
		const s = scheduler(async () => ({ kind: "hold", reason: "running" }));
		s.evict();
		await s.settle();
		expect(row()).toMatchObject({
			status: "running",
			external_wake: MARK,
			claimed_by: "gone-host",
		});
	});

	it("an unanswered question holds the task, and the hold is reported once (R-ET184, R-ET185, R-ET189)", async () => {
		staleTask();
		const calls: string[] = [];
		const s = scheduler(async () => ({ kind: "hold", reason: "not answered: timeout" }), calls);
		s.evict();
		await s.settle();
		s.evict();
		await s.settle();
		expect(calls).toEqual(["task-1", "task-1"]);
		expect(row()).toMatchObject({ status: "running", external_wake: MARK });
		expect(advisories()).toBe(1);
		const a = db.query("SELECT title FROM advisories").get() as { title: string };
		expect(a.title).toContain("has not answered");
	});

	it("a hold on a running answer is reported as a turn still running, not as unanswered (R-ET185)", async () => {
		staleTask();
		const s = scheduler(async () => ({ kind: "hold", reason: "running" }));
		s.evict();
		await s.settle();
		const a = db.query("SELECT title, action FROM advisories").get() as {
			title: string;
			action: string;
		};
		expect(a.title).toContain("still running");
		expect(a.title).not.toContain("has not answered");
	});

	it("a successful finish after a hold closes the hold advisory (R-ET185)", async () => {
		staleTask();
		insertMessage("m");
		let decision: ExternalWakeEvictionDecision = { kind: "hold", reason: "not answered: timeout" };
		const s = scheduler(async () => decision);
		s.evict();
		await s.settle();
		expect(openAdvisories()).toBe(1);
		decision = { kind: "finish", turnId: "t", turnStatus: "ok", finalMessageId: "m" };
		s.evict();
		await s.settle();
		expect(row().status).toBe("completed");
		expect(openAdvisories()).toBe(0);
	});

	it("voided or refused clears the mark and evicts as without it (R-ET182)", async () => {
		for (const reason of ["voided", "refused"] as const) {
			const id = `task-${reason}`;
			staleTask({}, id);
			const s = scheduler(async () => ({ kind: "evict", reason }));
			s.evict();
			await s.settle();
			expect(row(id)).toMatchObject({
				status: "pending",
				external_wake: null,
				claimed_by: null,
				lease_id: null,
				consecutive_failures: 1,
				error: "evicted due to heartbeat timeout",
			});
		}
	});

	it("an ended turn finishes the occurrence with its turn and final message, clearing the mark (R-ET197, R-ET198, R-ET210)", async () => {
		staleTask();
		insertMessage("m-9");
		const s = scheduler(async () => ({
			kind: "finish",
			turnId: "turn-1",
			turnStatus: "ok",
			finalMessageId: "m-9",
		}));
		s.evict();
		await s.settle();
		const r = row();
		expect(r).toMatchObject({
			status: "completed",
			external_wake: null,
			claimed_by: null,
			lease_id: null,
			consecutive_failures: 0,
			run_count: 1,
		});
		const result = String(r.result);
		expect(JSON.parse(result)).toEqual({
			external_turn: {
				turn_id: "turn-1",
				status: "ok",
				final_message_id: "m-9",
				final_message: { state: "present", id: "m-9" },
			},
		});
		// R-ET172: the text stays in messages, where a later redaction reaches it.
		expect(result).not.toContain("the answer");
	});

	it("waits for a final message that syncs after the answer (R-ET171, R-ET210)", async () => {
		staleTask();
		const s = scheduler(
			async () => ({
				kind: "finish",
				turnId: "turn-1",
				turnStatus: "ok",
				finalMessageId: "m-late",
			}),
			[],
			5_000,
		);
		s.evict();
		await new Promise((r) => setTimeout(r, 40));
		// Nothing is written while the message is awaited.
		expect(row()).toMatchObject({ status: "running", external_wake: MARK });
		insertMessage("m-late", "late text");
		await s.settle();
		const r = row();
		expect(r.status).toBe("completed");
		const result = String(r.result);
		expect(JSON.parse(result).external_turn.final_message).toEqual({
			state: "present",
			id: "m-late",
		});
		expect(result).not.toContain("late text");
	});

	it("a stop during the final-message wait writes nothing, and the next pass asks again", async () => {
		staleTask();
		const calls: string[] = [];
		const s = scheduler(
			async () => ({
				kind: "finish",
				turnId: "turn-1",
				turnStatus: "ok",
				finalMessageId: "m-wait",
			}),
			calls,
			5_000,
		);
		const handle = s.scheduler.start(3_600_000);
		s.evict();
		await new Promise((r) => setTimeout(r, 40));
		handle.stop();
		await s.settle();
		expect(row()).toMatchObject({ status: "running", external_wake: MARK, run_count: 0 });
		expect(row().result ?? null).toBeNull();
		const again = s.scheduler.start(3_600_000);
		try {
			s.evict();
			expect(calls).toEqual(["task-1", "task-1"]);
			insertMessage("m-wait");
			await s.settle();
			expect(row().status).toBe("completed");
		} finally {
			again.stop();
		}
	});

	it("records an erased final message in its erased state, never other text (R-ET172, R-ET210)", async () => {
		for (const [id, content, deleted, state] of [
			["task-del", "secret", 1, "deleted"],
			["task-red", "[redacted]", 0, "redacted"],
		] as const) {
			staleTask({}, id);
			insertMessage(`m-${id}`, content, deleted);
			const s = scheduler(async () => ({
				kind: "finish",
				turnId: "turn-1",
				turnStatus: "ok",
				finalMessageId: `m-${id}`,
			}));
			s.evict();
			await s.settle();
			const r = row(id);
			expect(r.status).toBe("completed");
			const result = String(r.result);
			expect(JSON.parse(result).external_turn.final_message).toEqual({ state, id: `m-${id}` });
			expect(result).not.toContain("secret");
		}
	});

	it("a final message that never arrives ends the occurrence interrupted, not run again (R-ET173, R-ET210)", async () => {
		staleTask();
		const calls: string[] = [];
		const s = scheduler(
			async () => ({
				kind: "finish",
				turnId: "turn-1",
				turnStatus: "ok",
				finalMessageId: "m-never",
			}),
			calls,
			30,
		);
		s.evict();
		await s.settle();
		const r = row();
		expect(r).toMatchObject({
			status: "failed",
			external_wake: null,
			claimed_by: null,
			consecutive_failures: 1,
			run_count: 1,
		});
		expect(String(r.error)).toContain("interrupted");
		expect(JSON.parse(String(r.result)).external_turn).toMatchObject({
			status: "interrupted",
			final_message_id: "m-never",
			final_message: null,
		});
		s.evict();
		await s.settle();
		expect(calls).toEqual(["task-1"]);
	});

	it("an ended turn that failed records a failure", async () => {
		staleTask();
		const s = scheduler(async () => ({
			kind: "finish",
			turnId: "turn-1",
			turnStatus: "interrupted",
			finalMessageId: null,
		}));
		s.evict();
		await s.settle();
		expect(row()).toMatchObject({ status: "failed", external_wake: null, consecutive_failures: 1 });
	});

	it("an event task with pending intake re-arms immediately when its ended turn succeeded (R-ET211)", async () => {
		staleTask({ type: "event", trigger_spec: JSON.stringify({ event: "x" }) });
		pendingIntake();
		insertMessage("m");
		const before = Date.now();
		const s = scheduler(async () => ({
			kind: "finish",
			turnId: "t",
			turnStatus: "ok",
			finalMessageId: "m",
		}));
		s.evict();
		await s.settle();
		const r = row();
		expect(r).toMatchObject({ status: "pending", external_wake: null, consecutive_failures: 0 });
		expect(r.next_run_at).not.toBeNull();
		expect(Date.parse(String(r.next_run_at))).toBeLessThan(before + 30_000);
	});

	it("an event task with pending intake re-arms on the failure backoff when its ended turn failed (R-ET211)", async () => {
		staleTask({ type: "event", trigger_spec: JSON.stringify({ event: "x" }) });
		pendingIntake();
		const before = Date.now();
		const s = scheduler(async () => ({
			kind: "finish",
			turnId: "t",
			turnStatus: "interrupted",
			finalMessageId: null,
		}));
		s.evict();
		await s.settle();
		const r = row();
		expect(r).toMatchObject({ status: "pending", external_wake: null, consecutive_failures: 1 });
		expect(r.next_run_at).not.toBeNull();
		expect(Date.parse(String(r.next_run_at))).toBeGreaterThanOrEqual(before + 59_000);
	});

	it("the finish and the eviction write only while the copy still carries the same mark (R-ET197)", async () => {
		staleTask();
		insertMessage("m");
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const s = scheduler(async () => {
			await gate;
			return { kind: "finish", turnId: "t", turnStatus: "ok", finalMessageId: "m" };
		});
		s.evict();
		const other = JSON.stringify({ wakeId: "w2", routeSiteId: "route" });
		db.run("UPDATE tasks SET external_wake = ? WHERE id = 'task-1'", [other]);
		release();
		await s.settle();
		expect(row()).toMatchObject({ status: "running", external_wake: other });
	});

	it("starts no second question or run while one is in flight (R-ET203)", async () => {
		staleTask();
		const calls: string[] = [];
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const s = scheduler(async () => {
			await gate;
			return { kind: "hold", reason: "running" };
		}, calls);
		s.evict();
		s.evict();
		expect(calls).toEqual(["task-1"]);
		expect(s.inFlight()).toBe(1);
		expect(row().status).toBe("running");
		release();
		await s.settle();
		expect(s.inFlight()).toBe(0);
	});

	it("a task without a mark is evicted without a question", async () => {
		staleTask({ external_wake: null });
		const calls: string[] = [];
		const s = scheduler(async () => ({ kind: "hold", reason: "x" }), calls);
		s.evict();
		await s.settle();
		expect(calls).toEqual([]);
		expect(row().status).toBe("pending");
	});

	it("a task cancelled while the question was in flight is not held (R-ET186)", async () => {
		staleTask();
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const s = scheduler(async () => {
			await gate;
			return { kind: "hold", reason: "running" };
		});
		s.evict();
		db.run("UPDATE tasks SET status = 'cancelled', external_wake = NULL WHERE id = 'task-1'");
		release();
		await s.settle();
		expect(row().status).toBe("cancelled");
		expect(advisories()).toBe(0);
	});
});

describe("isTaskEvictable (R-ET179 single-task eviction rule)", () => {
	it("matches the eviction selector for one task", () => {
		staleTask();
		staleTask({ heartbeat_at: new Date().toISOString() }, "fresh");
		expect(isTaskEvictable(db, "task-1")).toBe(true);
		expect(isTaskEvictable(db, "fresh")).toBe(false);
		expect(isTaskEvictable(db, "missing")).toBe(false);
	});
});

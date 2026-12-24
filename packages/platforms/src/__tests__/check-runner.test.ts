import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applySchema,
	createCheckBinding,
	findCheckById,
	type insertDurableWork,
} from "@bound/core";
import type { Check, TypedEventEmitter } from "@bound/shared";
import {
	type CheckExec,
	type CheckExecResult,
	CheckRunner,
	evaluateCheckTrigger,
	hashCheckOutput,
	isCheckDue,
	MAX_CHECK_OUTPUT_CHARS,
} from "../check-runner.js";

const SITE = "site-a";
const T0 = Date.parse("2026-12-07T00:00:00.000Z");

function result(overrides: Partial<CheckExecResult> = {}): CheckExecResult {
	return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...overrides };
}

interface Harness {
	db: Database;
	events: Array<Record<string, unknown>>;
	calls: Array<{ command: string; timeoutMs: number; threadId: string }>;
	setNext: (r: CheckExecResult | Error) => void;
	setNow: (ms: number) => void;
	runner: CheckRunner;
	intake: () => Array<{ kind: string; payload: string; ref_id: string; idempotency_key: string }>;
}

function harness(overrides: { exec?: CheckExec | null } = {}): Harness {
	const db = new Database(":memory:");
	applySchema(db);
	const events: Array<Record<string, unknown>> = [];
	const calls: Harness["calls"] = [];
	let next: CheckExecResult | Error = result();
	let now = T0;
	const exec: CheckExec = async (command, options) => {
		calls.push({ command, ...options });
		if (next instanceof Error) throw next;
		return next;
	};
	const eventBus = {
		emit: (name: string, payload: Record<string, unknown>) => {
			if (name === "connector:event") events.push(payload);
		},
	} as unknown as TypedEventEmitter;
	const runner = new CheckRunner({
		db,
		siteId: SITE,
		exec: overrides.exec === undefined ? exec : overrides.exec,
		eventBus,
		now: () => now,
	});
	return {
		db,
		events,
		calls,
		setNext: (r) => {
			next = r;
		},
		setNow: (ms) => {
			now = ms;
		},
		runner,
		intake: () =>
			db
				.prepare(
					"SELECT kind, payload, ref_id, idempotency_key FROM durable_work WHERE kind = 'check_intake' ORDER BY created_at",
				)
				.all() as Array<{ kind: string; payload: string; ref_id: string; idempotency_key: string }>,
	};
}

function makeCheck(h: Harness, input: Record<string, unknown> = {}): Check {
	const { checkId } = createCheckBinding(h.db, SITE, {
		name: "probe",
		command: "curl -fsS https://example.com/health",
		...input,
	} as { name: unknown; command: unknown });
	return findCheckById(h.db, checkId) as Check;
}

describe("evaluateCheckTrigger", () => {
	it("on_nonzero fires on non-zero exit or timeout", () => {
		const c = { trigger_mode: "on_nonzero" as const, last_output_hash: null };
		expect(evaluateCheckTrigger(c, result(), "h").fire).toBe(false);
		expect(evaluateCheckTrigger(c, result({ exitCode: 2 }), "h").fire).toBe(true);
		expect(evaluateCheckTrigger(c, result({ timedOut: true }), "h").fire).toBe(true);
	});

	it("on_nonempty ignores whitespace-only stdout", () => {
		const c = { trigger_mode: "on_nonempty" as const, last_output_hash: null };
		expect(evaluateCheckTrigger(c, result({ stdout: " \n" }), "h").fire).toBe(false);
		expect(evaluateCheckTrigger(c, result({ stdout: "x" }), "h").fire).toBe(true);
	});

	it("on_change seeds without a cursor and fires on a different hash", () => {
		expect(
			evaluateCheckTrigger({ trigger_mode: "on_change", last_output_hash: null }, result(), "h"),
		).toEqual({ fire: false, seed: true });
		expect(
			evaluateCheckTrigger({ trigger_mode: "on_change", last_output_hash: "h" }, result(), "h"),
		).toEqual({ fire: false, seed: false });
		expect(
			evaluateCheckTrigger({ trigger_mode: "on_change", last_output_hash: "g" }, result(), "h"),
		).toEqual({ fire: true, seed: false });
	});
});

describe("isCheckDue", () => {
	it("is due when never run, and after the interval (floored at 60s)", () => {
		expect(isCheckDue({ interval_seconds: 300, last_run_at: null }, T0)).toBe(true);
		const last = new Date(T0).toISOString();
		expect(isCheckDue({ interval_seconds: 300, last_run_at: last }, T0 + 299_000)).toBe(false);
		expect(isCheckDue({ interval_seconds: 300, last_run_at: last }, T0 + 300_000)).toBe(true);
		expect(isCheckDue({ interval_seconds: 5, last_run_at: last }, T0 + 30_000)).toBe(false);
	});
});

describe("CheckRunner", () => {
	let h: Harness;

	beforeEach(() => {
		h = harness();
	});

	afterEach(() => {
		h.db.close();
	});

	it("a passing on_nonzero check records the run and wakes nothing", async () => {
		const check = makeCheck(h);
		const r = await h.runner.runCheck(check);
		expect(r).toMatchObject({ exit_code: 0, fired: false, delivered: false });
		expect(h.calls).toEqual([
			{ command: check.command, timeoutMs: 60_000, threadId: check.thread_id },
		]);
		expect(h.intake()).toEqual([]);
		expect(h.events).toEqual([]);
		expect(findCheckById(h.db, check.id)).toMatchObject({
			last_run_at: new Date(T0).toISOString(),
			last_exit_code: 0,
			last_fired_at: null,
			// on_nonzero does not maintain the output cursor.
			last_output_hash: null,
		});
	});

	it("a failing on_nonzero check writes one check_intake row and emits connector:event", async () => {
		const check = makeCheck(h);
		h.setNext(result({ exitCode: 7, stderr: "connection refused" }));
		const r = await h.runner.runCheck(check);
		expect(r).toMatchObject({ fired: true, delivered: true, exit_code: 7 });

		const rows = h.intake();
		expect(rows.length).toBe(1);
		expect(rows[0].ref_id).toBe(check.thread_id);
		expect(rows[0].idempotency_key).toBe(`check-probe-${Math.floor(T0 / 300_000)}`);
		const payload = JSON.parse(rows[0].payload);
		expect(payload).toMatchObject({
			check: "probe",
			trigger_mode: "on_nonzero",
			exit_code: 7,
			stderr: "connection refused",
		});
		expect(h.events).toEqual([
			{ trigger_key: "check:probe", handle_id: check.id, task_id: check.task_id, batch_size: 1 },
		]);
		expect(findCheckById(h.db, check.id)?.last_fired_at).toBe(new Date(T0).toISOString());
	});

	it("on_change seeds on the first run, stays quiet on equal output, fires on change", async () => {
		makeCheck(h, { trigger_mode: "on_change" });
		const load = () => findCheckById(h.db, makeId()) as Check;
		const makeId = () =>
			(h.db.prepare("SELECT id FROM checks WHERE name = 'probe'").get() as { id: string }).id;

		h.setNext(result({ stdout: "v1" }));
		expect(await h.runner.runCheck(load())).toMatchObject({ seeded: true, delivered: false });
		expect(load().last_output_hash).toBe(hashCheckOutput("v1"));

		h.setNow(T0 + 300_000);
		expect(await h.runner.runCheck(load())).toMatchObject({ fired: false, delivered: false });

		h.setNext(result({ stdout: "v2" }));
		h.setNow(T0 + 600_000);
		expect(await h.runner.runCheck(load())).toMatchObject({ fired: true, delivered: true });
		expect(load().last_output_hash).toBe(hashCheckOutput("v2"));
		const payload = JSON.parse(h.intake()[0].payload);
		expect(payload.previous_output_hash).toBe(hashCheckOutput("v1"));
		expect(h.events.length).toBe(1);
	});

	it("dry runs report the outcome without touching the row or waking the task", async () => {
		const check = makeCheck(h, { trigger_mode: "on_nonempty" });
		h.setNext(result({ stdout: "alert" }));
		const r = await h.runner.runCheck(check, { dryRun: true });
		expect(r).toMatchObject({ fired: true, delivered: false, stdout: "alert" });
		expect(h.intake()).toEqual([]);
		expect(h.events).toEqual([]);
		expect(findCheckById(h.db, check.id)?.last_run_at).toBeNull();
	});

	it("caps captured output", async () => {
		const check = makeCheck(h, { trigger_mode: "on_nonempty" });
		h.setNext(result({ stdout: "x".repeat(MAX_CHECK_OUTPUT_CHARS + 10) }));
		const r = await h.runner.runCheck(check, { dryRun: true });
		expect(r.stdout_truncated).toBe(true);
		expect(r.stdout.length).toBe(MAX_CHECK_OUTPUT_CHARS + 1);
	});

	it("an infrastructure failure records last_error and wakes nothing", async () => {
		const check = makeCheck(h);
		h.setNext(new Error("VM boot failed"));
		const r = await h.runner.runCheck(check);
		expect(r).toMatchObject({ error: "VM boot failed", fired: false, delivered: false });
		expect(findCheckById(h.db, check.id)).toMatchObject({
			last_error: "VM boot failed",
			last_run_at: new Date(T0).toISOString(),
		});
		expect(h.intake()).toEqual([]);

		// The next successful run clears the error.
		h.setNext(result());
		h.setNow(T0 + 300_000);
		await h.runner.runCheck(findCheckById(h.db, check.id) as Check);
		expect(findCheckById(h.db, check.id)?.last_error).toBeNull();
	});

	it("a host without a sandbox records unavailability", async () => {
		const noExec = harness({ exec: null });
		const check = makeCheck(noExec);
		const r = await noExec.runner.runCheck(check);
		expect(r.error).toContain("not available");
		expect(findCheckById(noExec.db, check.id)?.last_error).toContain("not available");
		noExec.db.close();
	});

	it("tick runs only due checks, anchored on the synced last_run_at", async () => {
		makeCheck(h);
		makeCheck(h, { name: "other", command: "true", interval_seconds: 600 });
		await h.runner.tick();
		expect(h.calls.length).toBe(2);

		h.setNow(T0 + 300_000);
		await h.runner.tick();
		expect(h.calls.map((c) => c.command)).toEqual([
			"true",
			"curl -fsS https://example.com/health",
			"curl -fsS https://example.com/health",
		]);
	});

	it("tick skips paused checks; a manual run still executes", async () => {
		const check = makeCheck(h, { paused: true });
		expect(check.paused).toBe(1);
		await h.runner.tick();
		expect(h.calls.length).toBe(0);
		const r = await h.runner.runCheck(check, { dryRun: true });
		expect(r.error).toBeNull();
		expect(h.calls.length).toBe(1);
	});

	it("a slot already delivered (racing leader) is fenced by the idempotency key", async () => {
		const check = makeCheck(h);
		h.setNext(result({ exitCode: 1 }));
		await h.runner.runCheck(check);
		const again = await h.runner.runCheck(check);
		expect(again).toMatchObject({ fired: true, delivered: false });
		expect(h.intake().length).toBe(1);
		expect(h.events.length).toBe(1);
	});

	it("a failed intake insert rolls back the run state", async () => {
		const db = new Database(":memory:");
		applySchema(db);
		const failing = new CheckRunner({
			db,
			siteId: SITE,
			exec: async () => result({ exitCode: 1 }),
			now: () => T0,
			insertDurableWork: (() => {
				throw new Error("disk full");
			}) as unknown as typeof insertDurableWork,
		});
		const { checkId } = createCheckBinding(db, SITE, { name: "probe", command: "false" });
		await expect(failing.runCheck(findCheckById(db, checkId) as Check)).rejects.toThrow(
			"disk full",
		);
		expect(findCheckById(db, checkId)?.last_run_at).toBeNull();
		db.close();
	});

	it("refuses to overlap a running check", async () => {
		const check = makeCheck(h);
		let release: () => void = () => {};
		const slow = new CheckRunner({
			db: h.db,
			siteId: SITE,
			exec: () =>
				new Promise((resolve) => {
					release = () => resolve(result());
				}),
			now: () => T0,
		});
		const first = slow.runCheck(check);
		const second = await slow.runCheck(check, { dryRun: true });
		expect(second.error).toBe("check is already running");
		release();
		await first;
	});

	it.each([false, true])("discards a held check after handoff (rejects: %s)", async (rejects) => {
		const check = makeCheck(h);
		const execution = Promise.withResolvers<CheckExecResult>();
		let signal: AbortSignal | undefined;
		const eventBus = {
			emit: (_event: string, payload: Record<string, unknown>) => h.events.push(payload),
		} as unknown as TypedEventEmitter;
		const old = new CheckRunner({
			db: h.db,
			siteId: SITE,
			exec: (_command, options) => {
				signal = options.signal;
				return execution.promise;
			},
			eventBus,
			now: () => T0,
		});
		const oldTick = old.tick();
		await old.disconnect();
		const successorResult = Promise.withResolvers<CheckExecResult>();
		const successor = new CheckRunner({
			db: h.db,
			siteId: "site-b",
			exec: () => successorResult.promise,
			eventBus,
			now: () => T0,
		});
		const successorTick = successor.tick();
		if (rejects) execution.reject(new Error("cancelled by executor"));
		else execution.resolve(result({ exitCode: 7 }));
		await oldTick;
		try {
			expect(findCheckById(h.db, check.id)).toEqual(check);
			expect(h.intake()).toEqual([]);
			expect(h.events).toEqual([]);
			expect(signal?.aborted).toBe(true);
		} finally {
			successorResult.resolve(result({ exitCode: 8 }));
			await successorTick;
		}
		expect(h.intake()).toHaveLength(1);
		expect(JSON.parse(h.intake()[0].payload).exit_code).toBe(8);
		expect(findCheckById(h.db, check.id)?.last_exit_code).toBe(8);
		expect(h.events).toHaveLength(1);
	});

	it("connect/disconnect manage the tick timer idempotently", async () => {
		await h.runner.connect();
		await h.runner.connect();
		await h.runner.disconnect();
		await h.runner.disconnect();
	});
});

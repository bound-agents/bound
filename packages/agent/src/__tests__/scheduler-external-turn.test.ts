/**
 * #1085 S5e: scheduled tasks on the external-turn hook. A task run's hook is owned by its
 * occurrence (`computeFiringKey`), its cancel is the hook's stop, and a lost lease or a
 * scheduler stop only releases it (R-ET187): nothing is written for a released run (R-ET194).
 */

import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AgentLoopConfig, AgentLoopResult } from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	countPendingIntakeDurableWork,
	findTaskById,
	insertDurableWork,
} from "@bound/core";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import { assembleContext, frozenClock } from "../context-assembly";
import { type ExternalTurnAssembleCaller, externalTurnLoopEnd } from "../external-turn-runner";
import { Scheduler } from "../scheduler";
import { createTaskExternalTurn, type TaskExternalTurnDeps } from "../task-external-turn";
import { computeFiringKey, deriveFiringWakeupIds } from "../task-resolution";

const trace = process.env.S5E_TRACE
	? (m: string, d?: unknown) => console.log(m, JSON.stringify(d))
	: () => {};
const logger = { debug() {}, info: trace, warn: trace, error: trace };

const ROUTE = "route-host";

function fakeDeps(
	admit = false,
	gate: { hubSiteId: null; minVersion?: string } = { hubSiteId: null },
) {
	const runs: Array<{ stopSignal?: AbortSignal; releaseSignal: AbortSignal }> = [];
	const deps: TaskExternalTurnDeps = {
		admits: () => admit,
		pathSupported: () => admit,
		forRun(signals) {
			const run = {
				gate,
				requestStop: async () => false,
				probe: async () => null,
				routeWatch: { leaderLive: () => true } as never,
				...(signals.stopSignal && { stopSignal: signals.stopSignal }),
				releaseSignal: signals.releaseSignal ?? new AbortController().signal,
			};
			runs.push(run);
			return run;
		},
	};
	return { deps, runs };
}

function setup() {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const siteId = randomUUID();
	db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	const ctx = {
		db,
		logger,
		eventBus: new TypedEventEmitter(),
		hostName: "h",
		siteId,
		config: { allowlist: { default_web_user: "test", users: { test: { display_name: "T" } } } },
		optionalConfig: {},
	} as unknown as AppContext;
	return { db, siteId, ctx };
}

function insertClaimedTask(
	db: Database,
	siteId: string,
	nextRunAt: string | null,
	opts: { owner?: string; type?: string; threadId?: string } = {},
): string {
	const id = randomUUID();
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO tasks (id, type, status, trigger_spec, created_at, created_by, claimed_by, claimed_at,
			next_run_at, run_count, consecutive_failures, alert_threshold, modified_at, deleted, allow_fallback, owner_user_id, thread_id)
		 VALUES (?, ?, 'claimed', ?, ?, 'system', ?, ?, ?, 0, 0, 5, ?, 0, 0, ?, ?)`,
		[
			id,
			opts.type ?? "deferred",
			opts.type === "event" ? "webhook:x" : "in:1m",
			now,
			siteId,
			now,
			nextRunAt,
			now,
			opts.owner ?? "system",
			opts.threadId ?? null,
		],
	);
	return id;
}

function insertUser(db: Database, id: string) {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'U', NULL, ?, ?, 0)",
		[id, now, now],
	);
}

function insertThread(db: Database, id: string, userId: string, siteId: string) {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', ?, 0, 'T', ?, ?, ?, 0)",
		[id, userId, siteId, now, now, now],
	);
}

const wakes = (db: Database) =>
	db
		.query(
			"SELECT wake_id, state, owner_id, outcome_taken_at FROM external_wake_sends ORDER BY rowid",
		)
		.all() as Array<{
		wake_id: string;
		state: string;
		owner_id: string;
		outcome_taken_at: string | null;
	}>;

/** The route host: accepts each queued wake and answers it (a result names a synced final message). */
function routeHost(db: Database, siteId: string, answer: "result" | "failed") {
	const done = new Set<string>();
	let stopped = false;
	void (async () => {
		while (!stopped) {
			for (const w of wakes(db)) {
				if (done.has(w.wake_id) || w.state !== "queued") continue;
				done.add(w.wake_id);
				db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [w.wake_id]);
				const thread = (
					db
						.query("SELECT thread_id FROM external_wake_sends WHERE wake_id = ?")
						.get(w.wake_id) as {
						thread_id: string;
					}
				).thread_id;
				const finalId = randomUUID();
				const now = new Date().toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'assistant', 'external answer', ?, ?, ?, 0)",
					[finalId, thread, now, now, ROUTE],
				);
				const id = randomUUID();
				insertDurableWork(db, {
					id,
					target_site_id: siteId,
					kind: answer === "result" ? "result" : "error",
					payload: JSON.stringify(
						answer === "result"
							? { wake_id: w.wake_id, turn_id: "turn", status: "ok", final_message_id: finalId }
							: { error: "boom", retriable: false },
					),
					idempotency_key: `response:${id}`,
					ref_id: w.wake_id,
					source_site: ROUTE,
				});
			}
			await new Promise((r) => setTimeout(r, 5));
		}
	})();
	return () => {
		stopped = true;
	};
}

/**
 * The loop's side of one external attempt (BoundAgentLoop.branchExternalTurn): the hook runs
 * the real `runExternalTurn` on an assembly of the task's thread, and the outcome ends the run
 * as `externalTurnLoopEnd` ends it.
 */
async function externalAttempt(
	db: Database,
	config: AgentLoopConfig,
	siteId: string,
	onAssemble?: (caller: ExternalTurnAssembleCaller) => void,
): Promise<AgentLoopResult> {
	const hook = config.externalTurn;
	if (!hook) throw new Error("no hook");
	expect(await hook.resume?.()).toBeNull();
	const routeId = `${ROUTE}:antigravity:gemini-4-neon`;
	const outcome = await hook.run({
		resolution: {} as never,
		routeId,
		routeSiteId: ROUTE,
		redirected: false,
		redirectedFrom: undefined,
		assemble: (caller) => {
			onAssemble?.(caller);
			const nowMs = Date.now();
			return {
				...caller,
				assembled: assembleContext({
					db,
					threadId: config.threadId,
					userId: config.userId,
					currentModel: "gemini-4-neon",
					hostName: "h",
					siteId,
					clock: frozenClock(nowMs),
					withParts: true,
				}),
				threadId: config.threadId,
				model: "gemini-4-neon",
				routeId,
				routeHostSiteId: ROUTE,
				agent: { kind: "main" },
				tools: [{ name: "memory" }],
				nowMs,
				confirmedWatermark: HLC_ZERO,
			};
		},
	});
	const end = externalTurnLoopEnd(outcome);
	return {
		...done,
		...(end.error !== undefined && { error: end.error }),
		...(end.mayHaveRun && { mayHaveRun: true }),
		externalTurn: { kind: outcome.kind, take: outcome.take },
	} as AgentLoopResult;
}

function routeHostRow(db: Database) {
	db.run(
		"INSERT OR REPLACE INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
		[ROUTE, ROUTE, new Date().toISOString()],
	);
}

const GATE = { hubSiteId: null, minVersion: "0.0.391" } as const;

function record(db: Database, wakeId: string, ownerId: string, state: string) {
	db.run(
		"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES (?, 't', 'task', ?, ?, 0, 'route', 'x', 'x')",
		[wakeId, ownerId, state],
	);
}

const taken = (db: Database, wakeId: string) =>
	(
		db.query("SELECT outcome_taken_at FROM external_wake_sends WHERE wake_id = ?").get(wakeId) as {
			outcome_taken_at: string | null;
		}
	).outcome_taken_at;

async function waitFor(cond: () => boolean, ms = 3000) {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}

type Loop = (config: AgentLoopConfig) => Promise<AgentLoopResult>;

function scheduler(ctx: AppContext, deps: TaskExternalTurnDeps | undefined, loop: Loop) {
	const configs: AgentLoopConfig[] = [];
	const s = new Scheduler(
		ctx,
		((config: AgentLoopConfig) => {
			configs.push(config);
			return { run: () => loop(config) };
		}) as never,
		{ ...(deps && { externalTurnDeps: deps }), retryBackoffMs: 1 },
	);
	(s as unknown as { running: boolean }).running = true;
	const run = (taskId: string) =>
		(s as unknown as { runTask: (t: unknown) => void }).runTask(findTaskById(ctx.db, taskId));
	return { s, configs, run };
}

const done = { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 } as AgentLoopResult;
const at = () => new Date(Date.now() - 1000).toISOString();

describe("scheduler external turns (#1085 S5e)", () => {
	it("shipped gate: a native task runs unchanged, with one indexed read at most", async () => {
		const { db, siteId, ctx } = setup();
		const { deps } = fakeDeps(false);
		const id = insertClaimedTask(db, siteId, at());
		const reads: string[] = [];
		const query = db.query.bind(db);
		(db as unknown as { query: typeof db.query }).query = ((sql: string) => {
			if (sql.includes("external_wake_sends")) reads.push(sql);
			return query(sql);
		}) as typeof db.query;
		const { configs, run } = scheduler(ctx, deps, async (config) => {
			expect(config.externalTurn?.admits()).toBe(false);
			expect(await config.externalTurn?.resume?.()).toBeNull();
			return done;
		});
		run(id);
		await waitFor(() => findTaskById(db, id)?.status === "completed");
		expect(configs).toHaveLength(1);
		expect(findTaskById(db, id)?.run_count).toBe(1);
		expect(reads.length).toBeLessThanOrEqual(1);
	});

	it("without deps a task loop gets no hook", async () => {
		const { db, siteId, ctx } = setup();
		const id = insertClaimedTask(db, siteId, at());
		const { configs, run } = scheduler(ctx, undefined, async () => done);
		run(id);
		await waitFor(() => findTaskById(db, id)?.status === "completed");
		expect(configs[0]?.externalTurn).toBeUndefined();
	});

	it("a result marks its take in the completion's transaction", async () => {
		const { db, siteId, ctx } = setup();
		const { deps } = fakeDeps(true);
		const nextRunAt = at();
		const id = insertClaimedTask(db, siteId, nextRunAt);
		const owner = computeFiringKey(id, nextRunAt) ?? id;
		record(db, "w1", owner, "result_received");
		const { run } = scheduler(ctx, deps, async () => ({
			...done,
			externalTurn: { kind: "result", take: "w1" },
		}));
		run(id);
		await waitFor(() => findTaskById(db, id)?.status === "completed");
		expect(taken(db, "w1")).not.toBeNull();
	});

	it("a lost completion CAS marks nothing", () => {
		const { db } = setup();
		const { deps } = fakeDeps(true);
		const task = { id: "t", next_run_at: "2027-01-01T00:00:00.000Z" };
		const turn = createTaskExternalTurn({
			deps,
			db,
			siteId: "s",
			logger,
			task,
			ownerUserId: "u",
			triggerMessageId: "m",
			stopSignal: new AbortController().signal,
			releaseSignal: new AbortController().signal,
		});
		record(db, "w1", turn.ownerId, "result_received");
		expect(turn.finish({ externalTurn: { kind: "result", take: "w1" } }, () => false)).toBe(false);
		expect(taken(db, "w1")).toBeNull();
		expect(() =>
			turn.finish({ externalTurn: { kind: "result", take: "w1" } }, () => {
				throw new Error("disk");
			}),
		).toThrow("disk");
		expect(taken(db, "w1")).toBeNull();
	});

	it("a cancel fires the hook's stop, never its release", async () => {
		const { db, siteId, ctx } = setup();
		const { deps, runs } = fakeDeps(true);
		const id = insertClaimedTask(db, siteId, at());
		const { s, run } = scheduler(ctx, deps, async () => {
			await waitFor(() => runs[0]?.stopSignal?.aborted === true);
			return { ...done, externalTurn: { kind: "stopped", take: null }, mayHaveRun: true };
		});
		run(id);
		await waitFor(() => runs.length === 1);
		(s as unknown as { abortRun: (id: string, r: string) => boolean }).abortRun(id, "cancelled");
		await waitFor(() => findTaskById(db, id)?.status !== "running");
		expect(runs[0]?.releaseSignal.aborted).toBe(false);
	});

	for (const how of ["lost lease", "scheduler stop"] as const) {
		it(`${how} releases the run: no stop, nothing written`, async () => {
			const { db, siteId, ctx } = setup();
			const { deps, runs } = fakeDeps(true);
			const id = insertClaimedTask(db, siteId, at());
			let ended = false;
			const { s, run } = scheduler(ctx, deps, async () => {
				await waitFor(() => runs[0]?.releaseSignal.aborted === true);
				ended = true;
				return {
					...done,
					error: "aborted",
					externalTurn: { kind: "released", take: null },
				} as AgentLoopResult;
			});
			run(id);
			await waitFor(() => runs.length === 1);
			if (how === "lost lease") {
				db.run("UPDATE tasks SET lease_id = 'other' WHERE id = ?", [id]);
				(s as unknown as { refreshRun: (a: string, b: string, c: string) => boolean }).refreshRun(
					id,
					"mine",
					new Date().toISOString(),
				);
			} else {
				s.stop();
				(s as unknown as { running: boolean }).running = true;
			}
			await waitFor(() => ended);
			await waitFor(() => s.activeTaskCount === 0);
			expect(runs[0]?.stopSignal?.aborted).toBe(false);
			const row = findTaskById(db, id);
			expect(row?.run_count).toBe(0);
			expect(row?.consecutive_failures).toBe(0);
			expect(row?.status).toBe("running");
		});
	}

	it("a mayHaveRun failure is never retried", async () => {
		const { db, siteId, ctx } = setup();
		const { deps } = fakeDeps(true);
		const id = insertClaimedTask(db, siteId, at());
		const { run } = scheduler(ctx, deps, async () => ({
			...done,
			error: "External turn interrupted",
			mayHaveRun: true,
			externalTurn: { kind: "interrupted", take: null },
		}));
		run(id);
		await waitFor(() => findTaskById(db, id)?.status !== "running");
		const row = findTaskById(db, id);
		expect(row?.status).toBe("failed");
		expect(row?.next_run_at === null || row?.status === "failed").toBe(true);
	});

	it("the same occurrence resumes its record; a new firing after a throw does not", async () => {
		const { db } = setup();
		const { deps } = fakeDeps(true);
		const make = (nextRunAt: string) =>
			createTaskExternalTurn({
				deps,
				db,
				siteId: "s",
				logger,
				task: { id: "t", next_run_at: nextRunAt },
				ownerUserId: "u",
				triggerMessageId: "m",
				stopSignal: new AbortController().signal,
				releaseSignal: new AbortController().signal,
			});
		const first = make("2027-01-01T00:00:00.000Z");
		record(db, "w1", first.ownerId, "refused");
		// Re-claim of the same occurrence: resumes the record, sends nothing new.
		const again = make("2027-01-01T00:00:00.000Z");
		expect((await again.hook.resume?.())?.take).toBe("w1");
		// A throw marks nothing and retires nothing.
		again.finish({ mayHaveRun: true }, () => true);
		expect(taken(db, "w1")).toBeNull();
		// The next firing is a new owner: no resume of the old record.
		const next = make("2027-01-01T01:00:00.000Z");
		expect(next.ownerId).not.toBe(first.ownerId);
		expect(await next.hook.resume?.()).toBeNull();
	});

	it("a throw after a redirect marks only the redirect's take, and retires nothing", () => {
		const { db } = setup();
		const { deps } = fakeDeps(true);
		const turn = createTaskExternalTurn({
			deps,
			db,
			siteId: "s",
			logger,
			task: { id: "t", next_run_at: "2027-01-01T00:00:00.000Z" },
			ownerUserId: "u",
			triggerMessageId: "m",
			stopSignal: new AbortController().signal,
			releaseSignal: new AbortController().signal,
		});
		record(db, "w1", turn.ownerId, "refused");
		record(db, "w2", turn.ownerId, "stale");
		turn.finish({ mayHaveRun: true, externalTurn: { kind: "redirect", take: "w1" } }, () => true);
		expect(taken(db, "w1")).not.toBeNull();
		expect(taken(db, "w2")).toBeNull();
	});

	it("scheduler stop leaves a native run alone: it completes as before", async () => {
		const { db, siteId, ctx } = setup();
		const { deps } = fakeDeps(false);
		const id = insertClaimedTask(db, siteId, at());
		let stopped = false;
		let aborted: boolean | undefined;
		const { s, run } = scheduler(ctx, deps, async (config) => {
			await waitFor(() => stopped);
			aborted = config.abortSignal?.aborted;
			return done;
		});
		run(id);
		await waitFor(() => s.activeTaskCount === 1);
		s.stop();
		(s as unknown as { running: boolean }).running = true;
		stopped = true;
		await waitFor(() => findTaskById(db, id)?.status === "completed");
		expect(aborted).toBe(false);
		expect(findTaskById(db, id)?.run_count).toBe(1);
	});

	it("a lost lease still stops a native run", async () => {
		const { db, siteId, ctx } = setup();
		const { deps } = fakeDeps(false);
		const id = insertClaimedTask(db, siteId, at());
		let signal: AbortSignal | undefined;
		const { s, run } = scheduler(ctx, deps, async (config) => {
			signal = config.abortSignal;
			await waitFor(() => signal?.aborted === true);
			return { ...done, error: "aborted" } as AgentLoopResult;
		});
		run(id);
		await waitFor(() => signal !== undefined);
		db.run("UPDATE tasks SET lease_id = 'other' WHERE id = ?", [id]);
		(s as unknown as { refreshRun: (a: string, b: string, c: string) => boolean }).refreshRun(
			id,
			"mine",
			new Date().toISOString(),
		);
		await waitFor(() => s.activeTaskCount === 0);
		expect(signal?.aborted).toBe(true);
		expect(findTaskById(db, id)?.lease_id).toBe("other");
	});

	it("a hard failure after the hook ran is never retried; a native one is", async () => {
		for (const external of [true, false]) {
			const { db, siteId, ctx } = setup();
			const { deps } = fakeDeps(true);
			const id = insertClaimedTask(db, siteId, at());
			const { run } = scheduler(ctx, deps, async (config) => {
				if (external) {
					await config.externalTurn?.run({
						resolution: {} as never,
						routeId: "r",
						routeSiteId: ROUTE,
						redirected: false,
						redirectedFrom: undefined,
						assemble: () => {
							throw new Error("assemble");
						},
					});
				}
				throw new Error("boom");
			});
			run(id);
			await waitFor(() => findTaskById(db, id)?.status !== "running");
			await waitFor(() => (findTaskById(db, id)?.consecutive_failures ?? 0) === 1);
			expect(findTaskById(db, id)?.status).toBe(external ? "failed" : "pending");
		}
	});

	it("a real wake: one sent, owned by the occurrence, taken with the completion", async () => {
		const { db, siteId, ctx } = setup();
		const { deps } = fakeDeps(true, GATE);
		routeHostRow(db);
		insertUser(db, "u");
		insertThread(db, "t-u", "u", siteId);
		const nextRunAt = at();
		const id = insertClaimedTask(db, siteId, nextRunAt, { owner: "u", threadId: "t-u" });
		const callers: ExternalTurnAssembleCaller[] = [];
		const stop = routeHost(db, siteId, "result");
		try {
			const { run } = scheduler(ctx, deps, (config) =>
				externalAttempt(db, config, siteId, (c) => callers.push(c)),
			);
			run(id);
			await waitFor(() => findTaskById(db, id)?.status === "completed");
		} finally {
			stop();
		}
		const sent = wakes(db);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.owner_id).toBe(computeFiringKey(id, nextRunAt) ?? id);
		expect(sent[0]?.outcome_taken_at).not.toBeNull();
		expect(findTaskById(db, id)?.run_count).toBe(1);
		expect(callers).toHaveLength(1);
		expect(callers[0]).toMatchObject({
			triggerCount: 1,
			ownerUserId: "u",
			thinkingLevel: "high",
			fileReadScope: ["u"],
		});
	});

	it("a real wake whose completion write fails marks nothing and is never retried", async () => {
		const { db, siteId, ctx } = setup();
		const { deps } = fakeDeps(true, GATE);
		routeHostRow(db);
		const id = insertClaimedTask(db, siteId, at());
		const stop = routeHost(db, siteId, "result");
		try {
			const { run } = scheduler(ctx, deps, async (config) => {
				const r = await externalAttempt(db, config, siteId, (c) => {
					// A system task's thread is the operator's: it reads every row.
					expect(c.fileReadScope).toBe("all");
				});
				db.run(
					"CREATE TRIGGER fail_done BEFORE UPDATE ON tasks WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'disk'); END",
				);
				return r;
			});
			run(id);
			await waitFor(() => findTaskById(db, id)?.status === "failed");
		} finally {
			stop();
		}
		expect(wakes(db)).toHaveLength(1);
		expect(wakes(db)[0]?.outcome_taken_at).toBeNull();
		expect(findTaskById(db, id)?.run_count).toBe(0);
	});

	function eventSetup(answer: "result" | "failed") {
		const s = setup();
		const { deps } = fakeDeps(true, GATE);
		routeHostRow(s.db);
		insertThread(s.db, "t-e", "system", s.siteId);
		const id = insertClaimedTask(s.db, s.siteId, null, { type: "event", threadId: "t-e" });
		const intake = () =>
			insertDurableWork(s.db, {
				id: randomUUID(),
				target_site_id: s.siteId,
				kind: "webhook_intake",
				payload: JSON.stringify({ text: "event" }),
				idempotency_key: randomUUID(),
				ref_id: "t-e",
				source_site: s.siteId,
			});
		intake();
		intake();
		return { ...s, deps, id, intake, stop: routeHost(s.db, s.siteId, answer) };
	}
	const pendingIntake = (db: Database) => countPendingIntakeDurableWork(db, "t-e");

	it("an external event turn folds its intake once, before the wake; a result does not replay it", async () => {
		const { db, siteId, ctx, deps, id, intake, stop } = eventSetup("result");
		const atAssemble: number[] = [];
		let refolded = -1;
		try {
			const { run } = scheduler(ctx, deps, async (config) => {
				const r = await externalAttempt(db, config, siteId, () =>
					atAssemble.push(pendingIntake(db)),
				);
				// Arrived mid-run: a second fold (the native frame's) claims nothing.
				intake();
				refolded = config.eventWakeup?.fold(Number.MAX_SAFE_INTEGER).folded ?? -1;
				return r;
			});
			run(id);
			await waitFor(() => findTaskById(db, id)?.status === "pending");
		} finally {
			stop();
		}
		expect(atAssemble).toEqual([0]);
		expect(refolded).toBe(0);
		expect(wakes(db)).toHaveLength(1);
		expect(wakes(db)[0]?.outcome_taken_at).not.toBeNull();
		// Only the mid-run row is left; it re-arms the listener, the folded two never replay.
		expect(pendingIntake(db)).toBe(1);
		expect(findTaskById(db, id)?.next_run_at).not.toBeNull();
	});

	it("a mayHaveRun event failure does not re-arm on the intake it held", async () => {
		const { db, siteId, ctx, deps, id, stop } = eventSetup("failed");
		try {
			const { run } = scheduler(ctx, deps, (config) => externalAttempt(db, config, siteId));
			run(id);
			await waitFor(() => (findTaskById(db, id)?.consecutive_failures ?? 0) === 1);
		} finally {
			stop();
		}
		const row = findTaskById(db, id);
		expect(row?.status).toBe("pending");
		expect(row?.next_run_at).toBeNull();
		expect(pendingIntake(db)).toBe(0);
		expect(wakes(db)).toHaveLength(1);
	});

	for (const type of ["heartbeat", "consolidation"] as const) {
		it(`a ${type} run never gets the hook (R-ET208)`, async () => {
			const { db, siteId, ctx } = setup();
			const { deps, runs } = fakeDeps(true);
			const id = insertClaimedTask(db, siteId, at(), { type });
			const { configs, run } = scheduler(ctx, deps, async () => done);
			run(id);
			await waitFor(() => configs.length === 1);
			expect(configs[0]?.externalTurn).toBeUndefined();
			expect(runs).toHaveLength(0);
		});
	}

	it("a cancel synced from a peer stops the external turn, never releases it", async () => {
		const { db, siteId, ctx } = setup();
		const { deps, runs } = fakeDeps(true);
		const id = insertClaimedTask(db, siteId, at());
		const { s, run } = scheduler(ctx, deps, async () => {
			await waitFor(
				() => runs[0]?.stopSignal?.aborted === true || runs[0]?.releaseSignal.aborted === true,
			);
			return { ...done, externalTurn: { kind: "stopped", take: null }, mayHaveRun: true };
		});
		run(id);
		await waitFor(() => runs.length === 1);
		const leaseId = findTaskById(db, id)?.lease_id ?? "";
		db.run("UPDATE tasks SET status = 'cancelled', lease_id = NULL WHERE id = ?", [id]);
		expect(
			(s as unknown as { refreshRun: (a: string, b: string, c: string) => boolean }).refreshRun(
				id,
				leaseId,
				new Date().toISOString(),
			),
		).toBe(false);
		await waitFor(() => s.activeTaskCount === 0);
		expect(runs[0]?.stopSignal?.aborted).toBe(true);
		expect(runs[0]?.releaseSignal.aborted).toBe(false);
		expect(
			(s as unknown as { leaseLostFirings: Map<string, unknown> }).leaseLostFirings.has(id),
		).toBe(false);
	});

	it("an event firing's record is never resumed by the next event firing", async () => {
		const { db } = setup();
		const { deps } = fakeDeps(true);
		const make = (triggerMessageId: string) =>
			createTaskExternalTurn({
				deps,
				db,
				siteId: "s",
				logger,
				task: { id: "t", next_run_at: null },
				ownerUserId: "u",
				triggerMessageId,
				stopSignal: new AbortController().signal,
				releaseSignal: new AbortController().signal,
			});
		const first = make(randomUUID());
		record(db, "w1", first.ownerId, "refused");
		first.finish({ mayHaveRun: true }, () => true);
		expect(taken(db, "w1")).toBeNull();
		const next = make(randomUUID());
		expect(next.ownerId).not.toBe(first.ownerId);
		expect(await next.hook.resume?.()).toBeNull();
	});

	it("a re-claimed firing with an untaken wake resumes it instead of skipping as dispatched", async () => {
		const { db, siteId, ctx } = setup();
		const { deps } = fakeDeps(true, GATE);
		routeHostRow(db);
		const nextRunAt = at();
		const id = insertClaimedTask(db, siteId, nextRunAt);
		const firingKey = computeFiringKey(id, nextRunAt) as string;
		const now = new Date().toISOString();
		// The earlier run of this firing: its wakeup row and its queued wake.
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, 't', 'developer', 'wakeup', ?, ?, ?, 0)",
			[deriveFiringWakeupIds(firingKey).wakeupMessageId, now, now, siteId],
		);
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES ('w1', 't', 'task', ?, 'queued', 0, ?, 'x', 'x')",
			[firingKey, ROUTE],
		);
		const stop = routeHost(db, siteId, "result");
		let resumedKind: string | undefined;
		try {
			const { configs, run } = scheduler(ctx, deps, async (config) => {
				const r = await config.externalTurn?.resume?.();
				resumedKind = r?.kind;
				return { ...done, externalTurn: { kind: r?.kind ?? "none", take: r?.take ?? null } };
			});
			run(id);
			await waitFor(() => findTaskById(db, id)?.status === "completed");
			expect(configs).toHaveLength(1);
		} finally {
			stop();
		}
		expect(resumedKind).toBe("result");
		const row = findTaskById(db, id);
		expect(row?.result ?? "").not.toContain("already dispatched");
		expect(row?.run_count).toBe(1);
		expect(taken(db, "w1")).not.toBeNull();
		expect(wakes(db)).toHaveLength(1);
	});
});

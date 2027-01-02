/**
 * #1085 S5f item 6: a foreground aux run hands its turn to the external-turn hook, owned by
 * the errand's seed. The aux tool ends it: the report and the mark share one write.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	AuxAgentLoop,
	assembleContext,
	frozenClock,
	recoverForegroundAuxErrands,
} from "@bound/agent";
import { externalTurnLoopEnd } from "../../../../../agent/src/external-turn-runner";
import { runWithAuxThreadHook } from "../../../../../agent/src/tools/aux-thread-hook";
import { createAuxTool } from "../../../../../agent/src/tools/auxiliary";

const AUX_LOOP_ABORTED_KEY = "aux_loop_aborted";

import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	ExecutorTimeoutError,
	enqueueNotification,
	insertDurableWork,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import { createAgentLoopFactory } from "../agent-factory";
import { createAuxExternalTurn } from "../aux-external-turn";
import { createExternalTurnDeps } from "../external-turn-deps";

const SITE = "site-a";
const ROUTE_ID = "route:antigravity:m";
const logger = { debug() {}, info() {}, warn() {}, error() {} };
type Hook = {
	admits(): boolean;
	resume?(): Promise<{ kind: string; take: string | null } | null>;
	run(input: unknown): Promise<{ kind: string; take: string | null }>;
};

const restore: Array<() => void> = [];
afterEach(() => {
	for (const r of restore.splice(0)) r();
});

function setup(opts: { attach?: boolean; minVersion?: string | null; router?: ModelRouter } = {}) {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u', 'U', NULL, ?, ?, 0)",
		[now, now],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES ('parent', 'u', 'web', ?, 0, 'P', ?, ?, ?, 0)",
		[SITE, now, now, now],
	);
	db.run(
		"INSERT INTO agents (id, name, persona, tools, model_hint, created_at, modified_at, deleted) VALUES ('agent', 'tama', 'p', NULL, NULL, ?, ?, 0)",
		[now, now],
	);
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('route', 'route', '0.0.391', ?, 0, 1)",
		[now],
	);
	const ctx = {
		db,
		logger,
		eventBus: new TypedEventEmitter(),
		hostName: "h",
		siteId: SITE,
		config: {},
		optionalConfig: {},
	} as unknown as AppContext;
	const factory = createAgentLoopFactory(
		ctx,
		opts.router ?? new ModelRouter(new Map(), "none"),
		undefined,
		null,
	);
	const deps = createExternalTurnDeps({
		db,
		siteId: SITE,
		hubSiteId: undefined,
		...(opts.minVersion !== undefined && { minVersion: opts.minVersion }),
	});
	deps.attachForwarder(async () => []);
	if (opts.attach !== false) factory.attachExternalTurnDeps?.(deps);
	return { db, ctx, factory, deps };
}

/** The loop's side: resume, then one external attempt, ended as the loop ends it. */
function stubLoop(
	onHook: (hook: Hook | undefined, threadId: string) => Promise<unknown> | unknown = () => {},
) {
	const seen: Array<Hook | undefined> = [];
	const spy = spyOn(AuxAgentLoop.prototype, "run").mockImplementation(async function (
		this: unknown,
	) {
		const config = (this as { config: { externalTurn?: Hook; threadId: string } }).config;
		seen.push(config.externalTurn);
		const r = await onHook(config.externalTurn, config.threadId);
		return (r ?? { outcome: "completed" }) as never;
	});
	restore.push(() => spy.mockRestore());
	return seen;
}

async function runExternal(db: Database, hook: Hook, threadId: string) {
	expect(await hook.resume?.()).toBeNull();
	const outcome = await hook.run({
		resolution: {},
		routeId: ROUTE_ID,
		routeSiteId: "route",
		redirected: false,
		redirectedFrom: undefined,
		assemble: (caller: Record<string, unknown>) => {
			callers.push(caller);
			const nowMs = Date.now();
			return {
				...caller,
				assembled: assembleContext({
					db,
					threadId,
					userId: "u",
					currentModel: "m",
					hostName: "h",
					siteId: SITE,
					clock: frozenClock(nowMs),
					withParts: true,
				}),
				threadId,
				model: "m",
				routeId: ROUTE_ID,
				routeHostSiteId: "route",
				agent: { kind: "aux", id: "agent" },
				tools: [{ name: "memory" }],
				nowMs,
				confirmedWatermark: HLC_ZERO,
			};
		},
	});
	return {
		...externalTurnLoopEnd(outcome as never),
		externalTurn: { kind: outcome.kind, take: outcome.take },
	};
}
let callers: Array<Record<string, unknown>> = [];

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

/** The route host: runs each queued wake and answers with a synced final message. */
function answerEachWake(db: Database, auxThread: () => string | null, status = "ok") {
	const done = new Set<string>();
	let stopped = false;
	void (async () => {
		while (!stopped) {
			const thread = auxThread();
			for (const w of thread ? wakes(db) : []) {
				if (done.has(w.wake_id)) continue;
				done.add(w.wake_id);
				answer(db, thread as string, w.wake_id, status);
			}
			await new Promise((r) => setTimeout(r, 5));
		}
	})();
	return () => {
		stopped = true;
	};
}

const auxThreadOf = (db: Database) =>
	(db.query("SELECT id FROM threads WHERE agent_id = 'agent'").get() as { id: string } | null)
		?.id ?? null;
const seedMeta = (db: Database) =>
	JSON.parse(
		(
			db
				.query(
					"SELECT m.metadata FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.agent_id = 'agent' AND m.role = 'user' LIMIT 1",
				)
				.get() as { metadata: string }
		).metadata,
	) as Record<string, unknown>;

function auxTool(
	ctx: AppContext,
	factory: ReturnType<typeof setup>["factory"],
	parentSignal?: AbortSignal,
	onActivity?: () => void,
) {
	const tool = createAuxTool({
		db: ctx.db,
		siteId: SITE,
		eventBus: ctx.eventBus,
		logger,
		threadId: "parent",
		auxLoopRunner: factory.createAuxLoopRunner({
			...(parentSignal && { abortSignal: parentSignal }),
			...(onActivity && { onActivity }),
		}),
	} as never);
	return (args: Record<string, unknown>, callId = "call-1") =>
		tool.execute?.(args, callId) as Promise<{ content: string; metadata: Record<string, unknown> }>;
}

describe("foreground aux external turn (#1085 S5f item 6)", () => {
	it("no holder attached: the loop gets no hook and the tool writes as before", async () => {
		const { db, ctx, factory } = setup({ attach: false });
		const seen = stubLoop();
		const out = await auxTool(ctx, factory)({ action: "invoke", name: "tama", instructions: "go" });
		expect(seen).toEqual([undefined]);
		expect(out.metadata.aux_thread).toBeDefined();
		expect(seedMeta(db).foreground_report).toBeDefined();
	});

	it("the shipped gate admits, but refuses the 0.0.391 route host (below 0.0.399)", () => {
		const { deps } = setup();
		expect(deps.admits()).toBe(true);
		expect(deps.pathSupported("route")).toBe(false);
	});

	it("null minimum: a hook owned by the seed admits nothing, and the native run makes one indexed read", async () => {
		const { db, ctx, factory } = setup({ minVersion: null });
		let reads = 0;
		const prepare = db.prepare.bind(db);
		const query = db.query.bind(db);
		const count = (sql: string) => {
			if (sql.includes("external_wake_sends")) reads++;
		};
		db.prepare = ((sql: string, ...a: unknown[]) => {
			count(sql);
			return (prepare as (...x: unknown[]) => unknown)(sql, ...a);
		}) as never;
		db.query = ((sql: string) => {
			count(sql);
			return query(sql);
		}) as never;
		const seen = stubLoop(async (hook) => {
			expect(hook?.admits()).toBe(false);
			expect(await hook?.resume?.()).toBeNull();
		});
		const out = await auxTool(ctx, factory)({ action: "invoke", name: "tama", instructions: "go" });
		expect(seen[0]).toBeDefined();
		expect(reads).toBe(1);
		expect(out.content).toBe("(no response)");
		expect(seedMeta(db).foreground_report).toEqual({ content: "(no response)", is_error: false });
	});

	it("injected minimum: one wake owned by the seed, its result is the report, taken with it", async () => {
		const { db, ctx, factory } = setup({ minVersion: "0.0.1" });
		callers = [];
		const stop = answerEachWake(db, () => auxThreadOf(db));
		try {
			let threadId = "";
			stubLoop(async (hook, t) => {
				threadId = t;
				// Queued before the wake: it is context, delivered first.
				enqueueNotification(db, t, { type: "proactive", content: "before the wake" });
				return runExternal(db, hook as Hook, t);
			});
			const out = await auxTool(
				ctx,
				factory,
			)({
				action: "invoke",
				name: "tama",
				instructions: "go",
				effort: "low",
			});
			expect(out.content).toBe("external report");
			const [w] = wakes(db);
			expect(wakes(db)).toHaveLength(1);
			const seed = db
				.query("SELECT id FROM messages WHERE thread_id = ? AND role = 'user'")
				.get(threadId) as { id: string };
			expect(w?.owner_id).toBe(seed.id);
			expect(w?.outcome_taken_at).not.toBeNull();
			expect(seedMeta(db).foreground_report).toEqual({
				content: "external report",
				is_error: false,
			});
			expect(callers[0]).toMatchObject({
				triggers: [{ message_id: seed.id }],
				thinkingLevel: "low",
				ownerUserId: "u",
				fileReadScope: ["u"],
			});
			const developer = db
				.query("SELECT COUNT(*) AS c FROM messages WHERE thread_id = ? AND role = 'developer'")
				.get(threadId) as { c: number };
			expect(developer.c).toBe(1);
		} finally {
			stop();
		}
	});

	it("a report write that fails marks nothing: recovery finds the record", async () => {
		const { db, ctx, factory } = setup({ minVersion: "0.0.1" });
		callers = [];
		const stop = answerEachWake(db, () => auxThreadOf(db));
		try {
			stubLoop(async (hook, t) => {
				const r = await runExternal(db, hook as Hook, t);
				db.run(
					"CREATE TRIGGER fail_report BEFORE UPDATE ON messages WHEN NEW.role = 'user' BEGIN SELECT RAISE(ABORT, 'disk'); END",
				);
				return r;
			});
			await auxTool(ctx, factory)({ action: "invoke", name: "tama", instructions: "go" });
			expect(wakes(db)[0]?.outcome_taken_at).toBeNull();
		} finally {
			stop();
		}
	});

	it("a parent cancel stops the wake: fatal to Yard, report stored, the stopped take marked", async () => {
		const { db, ctx, factory } = setup({ minVersion: "0.0.1" });
		callers = [];
		const parent = new AbortController();
		stubLoop(async (hook, t) => {
			const running = runExternal(db, hook as Hook, t);
			while (wakes(db).length === 0) await new Promise((r) => setTimeout(r, 5));
			parent.abort(new Error("agent:cancel"));
			return running;
		});
		const out = await auxTool(
			ctx,
			factory,
			parent.signal,
		)({
			action: "invoke",
			name: "tama",
			instructions: "go",
		});
		expect(out.metadata[AUX_LOOP_ABORTED_KEY]).toBe(true);
		const [w] = wakes(db);
		expect(w?.state).toBe("stopped");
		expect(w?.outcome_taken_at).not.toBeNull();
		expect(seedMeta(db).foreground_report).toEqual({ content: out.content, is_error: true });
	});

	it("the parent's executor timeout stops a foreground wake (it has no limit of its own)", () => {
		const { db, deps } = setup({ minVersion: "0.0.1" });
		let stop: AbortSignal | undefined;
		const forRun = deps.forRun.bind(deps);
		deps.forRun = (s) => {
			const r = forRun(s);
			stop = r.stopSignal;
			return r;
		};
		const parent = new AbortController();
		createAuxExternalTurn({
			deps,
			db,
			siteId: SITE,
			logger,
			seedMessageId: "s",
			ownerUserId: "u",
			stopSignal: parent.signal,
			stopOnExecutorTimeout: true,
		});
		parent.abort(new ExecutorTimeoutError("parent", 1));
		expect(stop?.aborted).toBe(true);
	});

	it("a drain releases the wait: nothing stored or marked, and recovery's rerun resumes that record", async () => {
		const { db, ctx, factory, deps } = setup({ minVersion: "0.0.1" });
		callers = [];
		stubLoop(async (hook, t) => {
			const running = runExternal(db, hook as Hook, t);
			while (wakes(db).length === 0) await new Promise((r) => setTimeout(r, 5));
			deps.drain();
			return running;
		});
		const out = await auxTool(ctx, factory)({ action: "invoke", name: "tama", instructions: "go" });
		expect(out.metadata[AUX_LOOP_ABORTED_KEY]).toBe(true);
		expect(seedMeta(db).foreground_report).toBeUndefined();
		const [w] = wakes(db);
		expect(w?.outcome_taken_at).toBeNull();
		// The restart: recovery hands the errand to the background path, owned by the same seed.
		const recovered = recoverForegroundAuxErrands({ db, siteId: SITE, eventBus: ctx.eventBus });
		expect(recovered.rerun).toBe(1);
		const next = createExternalTurnDeps({
			db,
			siteId: SITE,
			hubSiteId: undefined,
			minVersion: "0.0.1",
		});
		next.attachForwarder(async () => []);
		const stopAnswer = answerEachWake(db, () => auxThreadOf(db));
		try {
			const resumed = await createAuxExternalTurn({
				deps: next,
				db,
				siteId: SITE,
				logger,
				seedMessageId: w?.owner_id ?? "missing",
				ownerUserId: "u",
			}).hook.resume?.();
			expect(resumed?.kind).toBe("result");
			expect(resumed?.take).toBe(w?.wake_id ?? "missing");
			expect(wakes(db)).toHaveLength(1);
		} finally {
			stopAnswer();
		}
	});

	it("a background run brings its own hook: the factory builds none", async () => {
		const { ctx, factory } = setup();
		const mine = { admits: () => false, pathSupported: () => false, run: async () => ({}) };
		const seen = stubLoop();
		const result = await factory.createAuxLoopRunner({})({
			threadId: randomUUID(),
			agentId: "agent",
			persona: "p",
			modelHint: null,
			allowlistedTools: null,
			instructions: "x",
			userId: "u",
			parentThreadId: "parent",
			seedMessageId: "s",
			externalTurn: mine as never,
		});
		expect(seen[0]).toBe(mine as never);
		expect(result.settle).toBeUndefined();
		void ctx;
	});

	it("a Yard tree abort stops a foreground wake: fatal, may have run, the stopped take marked", async () => {
		const { db, ctx, factory } = setup({ minVersion: "0.0.1" });
		callers = [];
		const yard = new AbortController();
		stubLoop(async (hook, t) => {
			const running = runExternal(db, hook as Hook, t);
			await until(() => wakes(db).length > 0);
			yard.abort(new Error("yard root deadline"));
			return running;
		});
		const out = await runWithAuxThreadHook(
			() => {},
			() => auxTool(ctx, factory)({ action: "invoke", name: "tama", instructions: "go" }),
			yard.signal,
		);
		expect(out.metadata[AUX_LOOP_ABORTED_KEY]).toBe(true);
		const [w] = wakes(db);
		expect(w?.state).toBe("stopped");
		expect(w?.outcome_taken_at).not.toBeNull();
		// A Yard-dispatched errand is not recoverable (#1082): no report is stored, but the
		// stopped take is still marked, so nothing resumes it.
		expect(seedMeta(db).foreground_report).toBeUndefined();
		expect(out.content).toContain("may have run");
	});

	it("the parent's executor timeout, through the aux tool, stops the wake", async () => {
		const { db, ctx, factory, deps } = setup({ minVersion: "0.0.1" });
		callers = [];
		const parent = new AbortController();
		stubLoop(async (hook, t) => {
			const running = runExternal(db, hook as Hook, t);
			await until(() => wakes(db).length > 0);
			parent.abort(new ExecutorTimeoutError("parent", 1));
			// Backstop: a wait the timeout did not stop is released, so the test fails, not hangs.
			if (!(await until(() => wakes(db)[0]?.state === "stopped", 1_500))) deps.drain();
			return running;
		});
		const out = await auxTool(
			ctx,
			factory,
			parent.signal,
		)({
			action: "invoke",
			name: "tama",
			instructions: "go",
		});
		const [w] = wakes(db);
		expect(w?.state).toBe("stopped");
		expect(w?.outcome_taken_at).not.toBeNull();
		expect(out.metadata[AUX_LOOP_ABORTED_KEY]).toBe(true);
	});

	it("onActivity fires on progress during the wait, never on idle time alone", async () => {
		const { db, ctx, factory } = setup({ minVersion: "0.0.1" });
		callers = [];
		let activity = 0;
		const seen: number[] = [];
		stubLoop(async (hook, t) => {
			const running = runExternal(db, hook as Hook, t);
			// The wake queued: progress.
			expect(await until(() => wakes(db).length > 0 && activity >= 1)).toBe(true);
			const wakeId = wakes(db)[0]?.wake_id ?? "missing";
			// The wake accepted: progress.
			const before = activity;
			db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [wakeId]);
			expect(await until(() => activity > before)).toBe(true);
			// Idle: several polls with no change feed nothing.
			const idle = activity;
			await new Promise((r) => setTimeout(r, 800));
			seen.push(activity - idle);
			// A fresh heartbeat from the route host: progress.
			db.run("UPDATE hosts SET modified_at = ? WHERE site_id = 'route'", [
				new Date(Date.now() + 1_000).toISOString(),
			]);
			expect(await until(() => activity > idle)).toBe(true);
			answer(db, t, wakeId, "ok");
			return running;
		});
		const out = await auxTool(
			ctx,
			factory,
			undefined,
			() => activity++,
		)({
			action: "invoke",
			name: "tama",
			instructions: "go",
		});
		expect(seen).toEqual([0]);
		expect(out.content).toBe("external report");
	});

	describe("the real aux loop through the hook", () => {
		const EXT = "ext-backend";
		class CountingBackend implements LLMBackend {
			calls = 0;
			async *chat(params: { system?: unknown }): AsyncGenerator<StreamChunk> {
				if (!String(params.system ?? "").includes("running summary")) this.calls++;
				yield { type: "text", content: "native" };
				yield {
					type: "done",
					usage: {
						input_tokens: 1,
						output_tokens: 1,
						cache_write_tokens: null,
						cache_read_tokens: null,
						estimated: false,
					},
				};
			}
			capabilities() {
				return {
					streaming: true,
					tool_use: true,
					system_prompt: true,
					prompt_caching: false,
					vision: false,
					max_context: 8000,
				};
			}
		}

		function realSetup() {
			const backend = new CountingBackend();
			const router = new ModelRouter(
				new Map<string, LLMBackend>([[EXT, backend]]),
				EXT,
				undefined,
				new Map([
					[
						EXT,
						{
							id: EXT,
							provider: "test",
							model: EXT,
							logicalModel: "shared",
							turnMode: "external" as const,
						},
					],
				]),
				undefined,
				Date.now,
				new Map([[EXT, { routeId: `${SITE}:test:${EXT}`, reasoningOrigin: `${SITE}:test` }]]),
			);
			const s = setup({ minVersion: "0.0.1", router });
			const now = new Date().toISOString();
			s.db.run(
				"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, 'h', '0.0.391', ?, 0, 1)",
				[SITE, now],
			);
			const original = AuxAgentLoop.prototype.run;
			const counts = { resumes: 0 };
			const spy = spyOn(AuxAgentLoop.prototype, "run").mockImplementation(async function (
				this: AuxAgentLoop,
			) {
				const hook = (this as unknown as { config: { externalTurn?: Hook } }).config.externalTurn;
				const resume = hook?.resume?.bind(hook);
				if (hook && resume)
					hook.resume = () => {
						counts.resumes++;
						return resume();
					};
				return original.call(this);
			});
			restore.push(() => spy.mockRestore());
			return { ...s, backend, counts };
		}

		it("a result: one resume, no model request, the report taken with the wake", async () => {
			const { db, ctx, factory, backend, counts } = realSetup();
			const stop = answerEachWake(db, () => auxThreadOf(db));
			try {
				const out = await auxTool(
					ctx,
					factory,
				)({
					action: "invoke",
					name: "tama",
					instructions: "go",
					model: "shared",
				});
				expect(counts.resumes).toBe(1);
				expect(backend.calls).toBe(0);
				expect(out.content).toBe("external report");
				expect(wakes(db)).toHaveLength(1);
				expect(wakes(db)[0]?.outcome_taken_at).not.toBeNull();
				expect(seedMeta(db).foreground_report).toEqual({
					content: "external report",
					is_error: false,
				});
			} finally {
				stop();
			}
		});

		it("an interrupted answer: a finished errand with an error that says it may have run", async () => {
			const { db, ctx, factory, backend, counts } = realSetup();
			const stop = answerEachWake(db, () => auxThreadOf(db), "interrupted");
			try {
				const out = await auxTool(
					ctx,
					factory,
				)({
					action: "invoke",
					name: "tama",
					instructions: "go",
					model: "shared",
				});
				expect(counts.resumes).toBe(1);
				expect(backend.calls).toBe(0);
				expect(out.metadata[AUX_LOOP_ABORTED_KEY]).toBeUndefined();
				expect(out.content).toStartWith("Error:");
				expect(out.content).toContain("may have run");
				expect(wakes(db)[0]?.outcome_taken_at).not.toBeNull();
				expect(seedMeta(db).foreground_report).toEqual({ content: out.content, is_error: true });
			} finally {
				stop();
			}
		});
	});
});

async function until(cond: () => boolean, ms = 5_000): Promise<boolean> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() >= end) return false;
		await new Promise((r) => setTimeout(r, 5));
	}
	return true;
}

/** The route host's answer to one wake, with a synced final message. */
function answer(db: Database, threadId: string, wakeId: string, status: string): void {
	const final = randomUUID();
	const at = new Date().toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'assistant', 'external report', ?, ?, 'route', 0)",
		[final, threadId, at, at],
	);
	db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [wakeId]);
	insertDurableWork(db, {
		id: `answer-${wakeId}`,
		target_site_id: SITE,
		kind: "result",
		payload: JSON.stringify({
			wake_id: wakeId,
			turn_id: `turn-${wakeId}`,
			status,
			final_message_id: final,
		}),
		idempotency_key: `response:answer-${wakeId}`,
		ref_id: wakeId,
		source_site:
			(
				db.query("SELECT route_site_id FROM external_wake_sends WHERE wake_id = ?").get(wakeId) as {
					route_site_id: string | null;
				} | null
			)?.route_site_id ?? "route",
	});
}

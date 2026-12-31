import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	findTaskById,
	insertMessageRow,
	listPendingRateLimitParkTasksForThread,
	RECENT_PARK_MESSAGES_WITHOUT_INDEX,
} from "@bound/core";
import type { BackendConfig, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter, OpenAICompatibleDriver } from "@bound/llm";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { MainAgentLoop } from "../agent-loop";
import { convertDeltaMessages, type DbMessageRow } from "../agent-loop-utils";
import {
	cancelRateLimitParkTasks,
	decideRateLimitPark,
	findResumeEnding,
	parseRateLimitParkSpec,
	RATE_LIMIT_PARK_JITTER_MS,
	RATE_LIMIT_PARK_MAX_CHAIN,
	RATE_LIMIT_PARK_MAX_MS,
	scheduleRateLimitResume,
} from "../rate-limit-park";
import type { AgentLoopConfig } from "../types";

/**
 * Single-route usage-limit parking (#387). When the only route serving a model
 * returns a usage limit with a known future reset, the turn parks: a one-shot
 * deferred resume task fires on the same thread at `resetsAt` + jitter, and a
 * newer run on the thread (user message, model switch) or a cancel supersedes
 * it. Unknown/past/over-cap resets end the turn with a clean terminal error,
 * and a model with a second route still fails over instead of parking.
 */

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};

class FailingBackend implements LLMBackend {
	calls = 0;
	constructor(private readonly makeError: () => unknown) {}
	// biome-ignore lint/correctness/useYield: throws before the first yield
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		throw this.makeError();
	}
	capabilities() {
		return CAPS;
	}
}

class TextBackend implements LLMBackend {
	calls = 0;
	constructor(
		private readonly text: string,
		private readonly onChat: () => void = () => {},
	) {}
	async *chat(): AsyncGenerator<StreamChunk> {
		this.calls++;
		this.onChat();
		yield { type: "text" as const, content: this.text };
		yield {
			type: "done" as const,
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
	}
	capabilities() {
		return CAPS;
	}
}

function makeRouter(...routes: LLMBackend[]): ModelRouter {
	const backends = new Map<string, LLMBackend>();
	const configs = new Map<string, BackendConfig>();
	routes.forEach((backend, i) => {
		const id = `route-${String.fromCharCode(97 + i)}`;
		backends.set(id, backend);
		configs.set(id, { id, provider: "openai-compatible", model: "m1", logicalModel: "m1" });
	});
	return new ModelRouter(backends, "route-a", undefined, configs);
}

const usageLimit = (resetsAt: number | undefined) => () =>
	new LLMError("Usage limit reached", "chatgpt-oauth", 429, undefined, undefined, resetsAt);

describe("single-route usage-limit parking (#387)", () => {
	let tmpDir: string;
	let db: Database;
	let threadId: string;
	let events: Array<{ name: string; data: Record<string, unknown> }>;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "rate-limit-park-"));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	beforeEach(() => {
		threadId = randomUUID();
		events = [];
	});

	function makeCtx(): AppContext {
		return {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: {
				on: () => {},
				off: () => {},
				emit: (name: string, data: Record<string, unknown>) => {
					events.push({ name, data });
				},
			},
			hostName: "test-host",
			siteId: "test-site-id",
		} as unknown as AppContext;
	}

	const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };

	/** Write a developer row as the scheduler or a park does. */
	function sayDeveloper(content: string, metadata: Record<string, unknown>): void {
		const now = new Date().toISOString();
		insertMessageRow(
			db,
			{
				id: randomUUID(),
				thread_id: threadId,
				role: "developer",
				content,
				created_at: now,
				modified_at: now,
				host_origin: "test-site-id",
				deleted: 0,
				metadata: JSON.stringify(metadata),
			} as never,
			"test-site-id",
		);
	}

	/** Another turn on the thread parks: its resume task and its message. */
	function park() {
		const { taskId, runAt } = scheduleRateLimitResume(db, "test-site-id", {
			threadId,
			model: "m1",
			modelHint: "m1",
			routeId: "route-a",
			resetsAt: Date.now() + 60_000,
			attempt: 1,
		});
		sayDeveloper(`[Usage limit] It resumes at ${runAt}.`, { resume_task_id: taskId });
		const task = findTaskById(db, taskId);
		if (!task) throw new Error("no task");
		return task;
	}

	const wake = (taskId: string) => sayDeveloper("wakeup", { source: "scheduler", task_id: taskId });

	// #983: the thread must show which run wrote a reply or a tool call.
	it("does not take an event run that began before the park for a new turn", async () => {
		let task: ReturnType<typeof park> | undefined;
		await makeLoop(makeRouter(new TextBackend("event done")), "event-task", {
			taskType: "event",
			eventWakeup: {
				fold: () => {
					task = park();
					wake("event-task");
					return { folded: 1 };
				},
			},
		}).run();
		expect(threadMessages("assistant")).toEqual(["event done"]);
		if (!task) throw new Error("not parked");
		expect(findResumeEnding(db, task)).toBeNull();
	}, 20_000);

	it("does not take an overlapping turn's reply for the resume's own", async () => {
		let task: ReturnType<typeof park> | undefined;
		const overlapping = new TextBackend("older turn done", () => {
			task = park();
			wake(task.id);
		});
		await makeLoop(makeRouter(overlapping)).run();
		expect(threadMessages("assistant")).toEqual(["older turn done"]);
		if (!task) throw new Error("not parked");
		expect(findResumeEnding(db, task)).toBeNull();

		await makeLoop(makeRouter(new TextBackend("resumed")), task.id).run();
		expect(findResumeEnding(db, task)).toBe("completed");
	}, 20_000);

	it("shows that a turn with no message that starts it replaced the resume", async () => {
		const task = park();
		await makeLoop(makeRouter(new TextBackend("woken by a tool result"))).run();
		expect(threadMessages("assistant")).toEqual(["woken by a tool result"]);
		// `task` is the copy that a host kept from before the cancel.
		expect(findResumeEnding(db, task)).toBe("cancelled");
	}, 20_000);

	it("shows the end in a later turn when the one that replaced the resume wrote nothing", async () => {
		const task = park();
		cancelRateLimitParkTasks(db, "test-site-id", threadId);
		await makeLoop(makeRouter(new TextBackend("next turn"))).run();
		expect(findResumeEnding(db, task)).toBe("cancelled");
	}, 20_000);

	it("replaces a claimed resume before its wakeup, but not one that has begun", async () => {
		for (const begun of [false, true]) {
			threadId = randomUUID();
			const task = park();
			db.run("UPDATE tasks SET status = 'claimed', claimed_by = 'other' WHERE id = ?", [task.id]);
			if (begun) wake(task.id);
			await makeLoop(makeRouter(new TextBackend("newer turn"))).run();
			expect({ begun, ending: findResumeEnding(db, task) }).toEqual({
				begun,
				ending: begun ? null : "cancelled",
			});
			expect(findTaskById(db, task.id)?.status).toBe("claimed");
		}
	}, 20_000);

	// #1054: the rows below stand for what another host had when its run began.
	const PARKS_INDEX =
		"CREATE INDEX IF NOT EXISTS idx_messages_parks ON messages(thread_id, created_at) WHERE role = 'developer' AND instr(metadata, '\"resume_task_id\"') > 0";

	/** A cron task's wakeup on the thread, as the scheduler writes it before the run. */
	function wakeCron(): string {
		const id = randomUUID();
		const now = new Date().toISOString();
		db.run(
			'INSERT INTO tasks (id, type, status, trigger_spec, created_at, modified_at, thread_id, deleted, allow_fallback) VALUES (?, \'cron\', \'running\', \'{"type":"cron","expression":"0 * * * *"}\', ?, ?, ?, 0, 0)',
			[id, now, now, threadId],
		);
		wake(id);
		return id;
	}

	/** Run a cron turn on a host that lacks the resume's task row, and the park message unless `sawPark`. */
	async function runCronWithout(task: ReturnType<typeof park>, sawPark: boolean): Promise<void> {
		const row = db.query("SELECT * FROM tasks WHERE id = ?").get(task.id) as Record<
			string,
			unknown
		>;
		const parkRow = db
			.query(
				"SELECT id, created_at FROM messages WHERE thread_id = ? AND content LIKE '[Usage limit]%'",
			)
			.get(threadId) as { id: string; created_at: string };
		const parkId = parkRow.id;
		db.run("DELETE FROM tasks WHERE id = ?", [task.id]);
		if (!sawPark) db.run("UPDATE messages SET thread_id = 'elsewhere' WHERE id = ?", [parkId]);
		const cron = wakeCron();
		if (!sawPark) {
			// The two rows often share a millisecond, and a random id then decides their
			// order. Date the wakeup just after the park, so it always sorts after it.
			db.run("UPDATE messages SET created_at = ? WHERE thread_id = ? AND content = 'wakeup'", [
				new Date(Date.parse(parkRow.created_at) + 1).toISOString(),
				threadId,
			]);
		}
		await makeLoop(makeRouter(new TextBackend("cron done")), cron, { taskType: "cron" }).run();
		db.run("UPDATE messages SET thread_id = ? WHERE id = ?", [threadId, parkId]);
		const columns = Object.keys(row);
		db.run(
			`INSERT INTO tasks (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
			columns.map((c) => row[c]) as never,
		);
	}

	it("leaves the resume due when the run that replaced it missed a park over 500 messages back (#1054)", async () => {
		const endings: Record<string, unknown> = {};
		try {
			for (const indexed of [true, false]) {
				threadId = randomUUID();
				db.run(indexed ? PARKS_INDEX : "DROP INDEX IF EXISTS idx_messages_parks");
				const task = park();
				const base = Date.now();
				db.transaction(() => {
					for (let i = 1; i <= RECENT_PARK_MESSAGES_WITHOUT_INDEX + 1; i++) {
						db.run(
							"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted) VALUES (?, ?, 'tool_result', 'x', ?, 'h', 1)",
							[randomUUID(), threadId, new Date(base + i).toISOString()],
						);
					}
				})();
				await runCronWithout(task, true);
				endings[indexed ? "indexed" : "unindexed"] = findResumeEnding(db, task);
			}
		} finally {
			db.run(PARKS_INDEX);
		}
		// Accepted limit (#1054). Without the index the cron run's marker does not list
		// the resume, and the thread reads the same as when the run's host did not have
		// the park yet (the next test), where cancelling would drop work not yet done.
		expect(endings).toEqual({ indexed: "cancelled", unindexed: null });
	}, 30_000);

	it("keeps a resume due after a task run that began before the park reached its host", async () => {
		// Sync lag, or a clock ahead of the park's: the wakeup sorts after the park.
		const task = park();
		await runCronWithout(task, false);
		expect(threadMessages("developer").map((m) => m.slice(0, 6))).toEqual(["[Usage", "wakeup"]);
		expect(findResumeEnding(db, task)).toBeNull();
	}, 20_000);

	it("does not take a notification that an older run took up for a new turn", async () => {
		let task: ReturnType<typeof park> | undefined;
		const older = new TextBackend("older turn done", () => {
			task = park();
			sayDeveloper("[notification] New advisory: x", {});
		});
		await makeLoop(makeRouter(older)).run();
		if (!task) throw new Error("not parked");
		expect(findResumeEnding(db, task)).toBeNull();
	}, 20_000);

	it("keeps the run marker out of the prompt", async () => {
		park();
		await makeLoop(makeRouter(new TextBackend("first"))).run();
		const rows = db
			.query("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at")
			.all(threadId) as DbMessageRow[];
		const reply = rows.find((row) => row.role === "assistant");
		expect(JSON.parse(reply?.metadata ?? "{}")).toMatchObject({
			agent_run: { id: expect.any(String) },
		});
		// Warm turns convert the rows directly.
		expect(JSON.stringify(convertDeltaMessages(rows))).toBe(
			JSON.stringify(convertDeltaMessages(rows.map((row) => ({ ...row, metadata: null })))),
		);

		// Cold turns load them. The last message is the tail, which carries the time.
		const prompts: string[] = [];
		const nextPrompt = async () => {
			const backend = new TextBackend("ok");
			const chat = backend.chat.bind(backend);
			backend.chat = ((params: { messages: unknown[] }) => {
				prompts.push(JSON.stringify(params.messages.slice(0, -1)));
				return chat();
			}) as never;
			await makeLoop(makeRouter(backend)).run();
			db.run("DELETE FROM messages WHERE thread_id = ? AND content = 'ok'", [threadId]);
		};
		await nextPrompt();
		db.run("UPDATE messages SET metadata = NULL WHERE thread_id = ?", [threadId]);
		await nextPrompt();
		expect(prompts[0]).toContain("first");
		expect(prompts[0]).not.toContain("agent_run");
		expect(prompts[1]).toBe(prompts[0]);
	}, 20_000);

	function makeLoop(router: ModelRouter, taskId?: string, extra: Partial<AgentLoopConfig> = {}) {
		return new MainAgentLoop(makeCtx(), sandbox, router, {
			threadId,
			userId: "test-user",
			modelId: "m1",
			...(taskId ? { taskId, taskType: "deferred" } : {}),
			...extra,
		});
	}

	function threadMessages(role: string): string[] {
		return (
			db
				.query("SELECT content FROM messages WHERE thread_id = ? AND role = ? ORDER BY created_at")
				.all(threadId, role) as Array<{ content: string }>
		).map((r) => r.content);
	}

	function named(name: string) {
		return events.filter((e) => e.name === name).map((e) => e.data);
	}

	it("parks a single-route usage limit with a known reset and schedules one resume at resetsAt", async () => {
		const resetsAt = Date.now() + 30 * 60 * 1000;
		const capped = new FailingBackend(usageLimit(resetsAt));
		const result = await makeLoop(makeRouter(capped)).run();

		expect(result.outcome).toBe("parked");
		expect(result.error).toBeUndefined();
		// No spin: the capped route is called once, not retried in a loop.
		expect(capped.calls).toBe(1);

		const pending = listPendingRateLimitParkTasksForThread(db, threadId);
		expect(pending).toHaveLength(1);
		const task = findTaskById(db, pending[0].id);
		expect(task?.type).toBe("deferred");
		expect(task?.thread_id).toBe(threadId);
		expect(task?.max_runs).toBe(1);
		expect(task?.next_run_at).toBe(new Date(resetsAt + RATE_LIMIT_PARK_JITTER_MS).toISOString());
		const spec = parseRateLimitParkSpec(task?.trigger_spec);
		expect(spec?.resets_at).toBe(new Date(resetsAt).toISOString());
		expect(spec?.model).toBe("m1");
		expect(spec?.attempt).toBe(1);

		const status = threadMessages("developer").find((c) => c.startsWith("[Usage limit]"));
		expect(status).toContain("m1");
		expect(status).toContain("route-a");
		expect(status).toContain(new Date(resetsAt).toISOString());
		expect(threadMessages("alert")).toHaveLength(0);
		// #982: the message names its own resume.
		const row = db
			.query("SELECT metadata FROM messages WHERE thread_id = ? AND content = ?")
			.get(threadId, status ?? "") as { metadata: string | null };
		expect(JSON.parse(row.metadata ?? "{}")).toMatchObject({
			resume_task_id: pending[0].id,
			agent_run: { id: expect.any(String) },
		});

		const parked = named("llm:rate_limit_parked");
		expect(parked).toHaveLength(1);
		expect(parked[0]).toMatchObject({
			thread_id: threadId,
			model: "m1",
			resets_at: new Date(resetsAt).toISOString(),
			resume_task_id: pending[0].id,
		});
	}, 20_000);

	it("never piles up duplicate resume tasks on re-park", async () => {
		const first = Date.now() + 10 * 60 * 1000;
		await makeLoop(makeRouter(new FailingBackend(usageLimit(first)))).run();
		const second = Date.now() + 20 * 60 * 1000;
		await makeLoop(makeRouter(new FailingBackend(usageLimit(second)))).run();

		const pending = listPendingRateLimitParkTasksForThread(db, threadId);
		expect(pending).toHaveLength(1);
		expect(parseRateLimitParkSpec(pending[0].trigger_spec)?.resets_at).toBe(
			new Date(second).toISOString(),
		);
	}, 20_000);

	it("cancels the parked resume when a new run (user message / model switch) supersedes it", async () => {
		await makeLoop(makeRouter(new FailingBackend(usageLimit(Date.now() + 60_000 * 15)))).run();
		const [parkedTask] = listPendingRateLimitParkTasksForThread(db, threadId);
		expect(parkedTask).toBeDefined();
		events = [];

		const healthy = new TextBackend("override served");
		const result = await makeLoop(makeRouter(healthy)).run();

		expect(result.error).toBeUndefined();
		expect(healthy.calls).toBe(1);
		expect(listPendingRateLimitParkTasksForThread(db, threadId)).toHaveLength(0);
		expect(findTaskById(db, parkedTask.id)?.status).toBe("cancelled");
		expect(named("llm:rate_limit_park_cleared")).toEqual([
			{ thread_id: threadId, reason: "superseded", cancelled_task_ids: [parkedTask.id] },
		]);
	}, 20_000);

	it("cancelRateLimitParkTasks (thread cancel path) drops only this thread's pending resume", () => {
		const other = randomUUID();
		const resetsAt = Date.now() + 60_000;
		const mine = scheduleRateLimitResume(db, "test-site-id", {
			threadId,
			model: "m1",
			modelHint: "m1",
			routeId: "route-a",
			resetsAt,
			attempt: 1,
		});
		const theirs = scheduleRateLimitResume(db, "test-site-id", {
			threadId: other,
			model: "m1",
			modelHint: "m1",
			routeId: "route-a",
			resetsAt,
			attempt: 1,
		});

		expect(cancelRateLimitParkTasks(db, "test-site-id", threadId)).toEqual([mine.taskId]);
		expect(findTaskById(db, mine.taskId)?.status).toBe("cancelled");
		expect(findTaskById(db, mine.taskId)?.next_run_at).toBeNull();
		expect(findTaskById(db, theirs.taskId)?.status).toBe("pending");
	});

	it("cancelRateLimitParkTasks with createdBefore keeps a resume created at or after it (#1077)", () => {
		const { taskId } = scheduleRateLimitResume(db, "test-site-id", {
			threadId,
			model: "m1",
			modelHint: "m1",
			routeId: "route-a",
			resetsAt: Date.now() + 60_000,
			attempt: 1,
		});
		const before = new Date(Date.now() - 60_000).toISOString();
		expect(cancelRateLimitParkTasks(db, "test-site-id", threadId, before)).toEqual([]);
		expect(findTaskById(db, taskId)?.status).toBe("pending");
		const after = new Date(Date.now() + 60_000).toISOString();
		expect(cancelRateLimitParkTasks(db, "test-site-id", threadId, after)).toEqual([taskId]);
		expect(findTaskById(db, taskId)?.status).toBe("cancelled");
	});

	it("the resume run clears the parked state without cancelling itself", async () => {
		const { taskId } = scheduleRateLimitResume(db, "test-site-id", {
			threadId,
			model: "m1",
			modelHint: "m1",
			routeId: "route-a",
			resetsAt: Date.now() - 1_000,
			attempt: 1,
		});
		const result = await makeLoop(makeRouter(new TextBackend("resumed")), taskId).run();

		expect(result.error).toBeUndefined();
		expect(findTaskById(db, taskId)?.status).toBe("pending");
		expect(named("llm:rate_limit_park_cleared")).toEqual([
			{ thread_id: threadId, reason: "resumed", cancelled_task_ids: [] },
		]);
	}, 20_000);

	const terminalCases: Array<[string, () => number | undefined, string]> = [
		["an unknown reset time", () => undefined, "did not report a reset time"],
		[
			"a reset beyond the auto-park window",
			() => Date.now() + RATE_LIMIT_PARK_MAX_MS + 3_600_000,
			"auto-park window",
		],
		["a reset that already passed", () => Date.now() - 60_000, "already passed"],
	];
	for (const [label, resetsAt, note] of terminalCases) {
		it(`fails cleanly without parking on ${label}`, async () => {
			const capped = new FailingBackend(usageLimit(resetsAt()));
			const result = await makeLoop(makeRouter(capped)).run();

			expect(result.error).toBeDefined();
			expect(result.error).toContain(note);
			expect(result.outcome).not.toBe("parked");
			expect(capped.calls).toBe(1);
			expect(listPendingRateLimitParkTasksForThread(db, threadId)).toHaveLength(0);
			expect(named("llm:rate_limit_parked")).toHaveLength(0);
			expect(threadMessages("alert").some((a) => a.includes(note))).toBe(true);
		}, 20_000);
	}

	it("stops re-parking once the park chain cap is reached", async () => {
		const { taskId } = scheduleRateLimitResume(db, "test-site-id", {
			threadId,
			model: "m1",
			modelHint: "m1",
			routeId: "route-a",
			resetsAt: Date.now() - 1_000,
			attempt: RATE_LIMIT_PARK_MAX_CHAIN,
		});
		const result = await makeLoop(
			makeRouter(new FailingBackend(usageLimit(Date.now() + 60_000))),
			taskId,
		).run();

		expect(result.error).toContain("parked resumes");
		// Only the (pending) resume task itself remains; no new park was scheduled.
		const pending = listPendingRateLimitParkTasksForThread(db, threadId);
		expect(pending.map((p) => p.id)).toEqual([taskId]);
		expect(named("llm:rate_limit_parked")).toHaveLength(0);
	}, 20_000);

	it("a model with a second route fails over instead of parking", async () => {
		const capped = new FailingBackend(usageLimit(Date.now() + 30 * 60 * 1000));
		const healthy = new TextBackend("served by route-b");
		const result = await makeLoop(makeRouter(capped, healthy)).run();

		expect(result.error).toBeUndefined();
		expect(result.outcome).not.toBe("parked");
		expect(capped.calls).toBe(1);
		expect(healthy.calls).toBe(1);
		expect(listPendingRateLimitParkTasksForThread(db, threadId)).toHaveLength(0);
		expect(named("llm:rate_limit_parked")).toHaveLength(0);
	}, 20_000);

	describe("a reset quoted in an error without a status (#1015)", () => {
		const HOUR = 3_600_000;

		/** Run a turn on a real driver whose request fails with `message` and nothing else. */
		async function runWith(message: string) {
			const driver = new OpenAICompatibleDriver({
				baseUrl: "https://provider.test/v1",
				apiKey: "test",
				model: "m1",
				contextWindow: 128_000,
				fetch: (async () => {
					throw new Error(message);
				}) as unknown as typeof fetch,
			} as never);
			const router = makeRouter(driver);
			const before = Date.now();
			const result = await makeLoop(router).run();
			const state = router.getRouteHealthState("route-a");
			if (state.status !== "backoff") throw new Error(`expected a backoff, got ${state.status}`);
			return {
				outcome: result.outcome,
				resetBacked: state.reset_backed === true,
				kind: state.last_error_kind,
				pauseHours: Math.round((state.next_trial_at - before) / HOUR),
				resumes: listPendingRateLimitParkTasksForThread(db, threadId).length,
			};
		}

		it.each(['Limit reached for tool "resets in 20d"', "Limit reached for tool 'resets in 2h'"])(
			"gives the route the normal pause and does not park: %s",
			async (message) => {
				const { outcome, ...rest } = await runWith(message);
				expect(rest).toEqual({
					resetBacked: false,
					kind: "rate_limit",
					pauseHours: 0,
					resumes: 0,
				});
				expect(outcome).not.toBe("parked");
			},
			20_000,
		);

		it("still pauses until the provider's own reset, beside a quoted name", async () => {
			expect(await runWith('Limit reached for "gpt-6", resets in 2h')).toEqual({
				outcome: "parked",
				resetBacked: true,
				kind: "rate_limit",
				pauseHours: 2,
				resumes: 1,
			});
		}, 20_000);
	});

	describe("when every route fails (#973)", () => {
		const MIN = 60_000;
		const authError = () => new LLMError("key rejected", "p", 401);
		const cases: Array<[string, (now: number) => Array<() => unknown>, number | null]> = [
			[
				"the only reset, from the first route",
				(t) => [usageLimit(t + 30 * MIN), authError],
				30 * MIN,
			],
			[
				"the only reset, from the last route",
				(t) => [authError, usageLimit(t + 30 * MIN)],
				30 * MIN,
			],
			[
				"the earliest of several resets",
				(t) => [usageLimit(t + 50 * MIN), usageLimit(t + 20 * MIN), usageLimit(t + 40 * MIN)],
				20 * MIN,
			],
			[
				"a coming reset before a passed one",
				(t) => [usageLimit(t - 5 * MIN), usageLimit(t + 20 * MIN)],
				20 * MIN,
			],
			["no reset when no route gave one", () => [usageLimit(undefined), authError], null],
			[
				"the limit's reset, not an earlier one sent with another failure",
				(t) => [
					() => new LLMError("key rejected", "p", 401, undefined, undefined, t + 10 * MIN),
					usageLimit(t + 30 * MIN),
				],
				30 * MIN,
			],
		];
		for (const [label, errors, offset] of cases) {
			it(`reports ${label}, and does not park`, async () => {
				const now = Date.now();
				const backends = errors(now).map((makeError) => new FailingBackend(makeError));
				const result = await makeLoop(makeRouter(...backends)).run();

				expect(backends.map((b) => b.calls)).toEqual(backends.map(() => 1));
				const reported = result.error?.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g) ?? [];
				expect(reported).toEqual(offset === null ? [] : [new Date(now + offset).toISOString()]);
				expect(threadMessages("alert").some((a) => a.includes(result.error ?? "?"))).toBe(true);
				expect(listPendingRateLimitParkTasksForThread(db, threadId)).toHaveLength(0);
			}, 20_000);
		}
	});
});

describe("decideRateLimitPark (#387)", () => {
	const now = 1_800_000_000_000;
	const err = (resetsAt?: number) =>
		new LLMError("limit", "p", 429, undefined, undefined, resetsAt);

	it("ignores errors that are not usage/rate limits", () => {
		expect(decideRateLimitPark(new LLMError("boom", "p", 500), now)).toBeNull();
		expect(decideRateLimitPark(new LLMError("nope", "p", 401), now)).toBeNull();
	});

	it("parks within the window and reports the wait", () => {
		expect(decideRateLimitPark(err(now + 5_000), now)).toEqual({
			kind: "park",
			resetsAt: now + 5_000,
			waitMs: 5_000,
		});
		expect(decideRateLimitPark(err(now + RATE_LIMIT_PARK_MAX_MS), now)?.kind).toBe("park");
	});

	it("classifies the terminal cases", () => {
		expect(decideRateLimitPark(err(), now)).toEqual({ kind: "terminal", reason: "unknown_reset" });
		expect(decideRateLimitPark(err(now), now)).toMatchObject({ reason: "reset_passed" });
		expect(decideRateLimitPark(err(now + RATE_LIMIT_PARK_MAX_MS + 1), now)).toMatchObject({
			reason: "beyond_cap",
		});
		expect(decideRateLimitPark(err(now + 1_000), now, RATE_LIMIT_PARK_MAX_CHAIN)).toMatchObject({
			reason: "chain_exhausted",
		});
	});

	it("treats a 402 quota exhaustion as a usage limit", () => {
		expect(
			decideRateLimitPark(new LLMError("quota", "p", 402, undefined, undefined, now + 1_000), now)
				?.kind,
		).toBe("park");
	});
});

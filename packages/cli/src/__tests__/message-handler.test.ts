import type { Database } from "bun:sqlite";
/**
 * End-to-end tests for the agent:cancel propagation path and model resolution.
 *
 * These tests exercise the full runLocalAgentLoop pipeline:
 *   message:created → AbortController wired → agent:cancel → loop aborted
 *
 * The loop-in-isolation approach was used because start.ts nests the handler
 * inside createWebServer, making it impractical to test without starting the
 * full server.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLoopConfig, AgentLoopResult, MainAgentLoop } from "@bound/agent";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { runLocalAgentLoop } from "../lib/message-handler";

describe("runLocalAgentLoop — agent:cancel propagation", () => {
	const controllers = new Map<string, AbortController>();

	afterEach(() => {
		controllers.clear();
	});

	function makeEventBus() {
		return new TypedEventEmitter();
	}

	function makeSlowFactory(
		durationMs: number,
		capturedSignals: AbortSignal[],
	): (config: AgentLoopConfig) => MainAgentLoop {
		return (config) => {
			if (config.abortSignal) capturedSignals.push(config.abortSignal);
			return {
				run: async (): Promise<AgentLoopResult> => {
					await new Promise((resolve) => setTimeout(resolve, durationMs));
					return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
				},
			} as MainAgentLoop;
		};
	}

	it("passes abortSignal to the agent loop factory", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();
		const capturedSignals: AbortSignal[] = [];

		const factory = makeSlowFactory(10, capturedSignals);

		await runLocalAgentLoop({
			eventBus,
			threadId,
			userId: "u1",
			modelId: "mock",
			activeLoopAbortControllers: controllers,
			agentLoopFactory: factory as any,
		});

		expect(capturedSignals.length).toBe(1);
		expect(capturedSignals[0]).toBeInstanceOf(AbortSignal);
	});

	it("propagates executor cancellation to the running agent loop", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();
		const parentController = new AbortController();
		let capturedSignal: AbortSignal | undefined;
		const reason = new Error("executor timed out");
		const agentLoopFactory = (config: AgentLoopConfig): MainAgentLoop => {
			capturedSignal = config.abortSignal;
			return {
				run: () =>
					new Promise<AgentLoopResult>((_resolve, reject) => {
						const signal = config.abortSignal;
						if (!signal) {
							reject(new Error("agent loop abort signal was not propagated"));
							return;
						}
						signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					}),
			} as MainAgentLoop;
		};

		const run = runLocalAgentLoop({
			eventBus,
			threadId,
			userId: "u1",
			modelId: "mock",
			activeLoopAbortControllers: controllers,
			abortSignal: parentController.signal,
			agentLoopFactory,
		});

		parentController.abort(reason);

		await expect(run).rejects.toBe(reason);
		expect(capturedSignal?.aborted).toBe(true);
		expect(capturedSignal?.reason).toBe(reason);
		expect(controllers.has(threadId)).toBe(false);
	});

	it("aborts immediately when the parent signal is already aborted", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();
		const parentController = new AbortController();
		const reason = new Error("cancelled before start");
		parentController.abort(reason);
		let capturedSignal: AbortSignal | undefined;
		const agentLoopFactory = (config: AgentLoopConfig): MainAgentLoop => {
			capturedSignal = config.abortSignal;
			return {
				run: async (): Promise<AgentLoopResult> => ({
					messagesCreated: 0,
					toolCallsMade: 0,
					filesChanged: 0,
				}),
			} as MainAgentLoop;
		};

		await runLocalAgentLoop({
			eventBus,
			threadId,
			userId: "u1",
			modelId: "mock",
			activeLoopAbortControllers: controllers,
			abortSignal: parentController.signal,
			agentLoopFactory,
		}).catch(() => {});

		expect(capturedSignal?.aborted).toBe(true);
		expect(capturedSignal?.reason).toBe(reason);
		expect(controllers.has(threadId)).toBe(false);
	});

	it("aborts the running loop when agent:cancel fires for the thread", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();
		const capturedSignals: AbortSignal[] = [];

		// Loop that takes 500ms — test fires cancel after 50ms
		let _loopFinishedNaturally = false;
		const factory = (config: AgentLoopConfig): MainAgentLoop => {
			if (config.abortSignal) capturedSignals.push(config.abortSignal);
			return {
				run: async (): Promise<AgentLoopResult> => {
					await new Promise((resolve) => setTimeout(resolve, 500));
					_loopFinishedNaturally = true;
					return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
				},
			} as MainAgentLoop;
		};

		// Fire agent:cancel after 50ms (well before 500ms loop)
		setTimeout(() => {
			eventBus.emit("agent:cancel", { thread_id: threadId });
		}, 50);

		await runLocalAgentLoop({
			eventBus,
			threadId,
			userId: "u1",
			modelId: "mock",
			activeLoopAbortControllers: controllers,
			agentLoopFactory: factory as any,
		});

		// The abort signal must have been triggered
		expect(capturedSignals.length).toBe(1);
		expect(capturedSignals[0].aborted).toBe(true);
		// The loop did NOT finish its natural 500ms wait (test completed in ~50ms)
		// Note: the mock loop doesn't check the signal — we verify the signal itself
		// was set. Real MainAgentLoop checks the signal on each LLM call.
	});

	it("does NOT abort loops for other threads", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();
		const otherThreadId = randomUUID();
		const capturedSignals: AbortSignal[] = [];

		const factory = makeSlowFactory(50, capturedSignals);

		// Fire cancel for a DIFFERENT thread
		setTimeout(() => {
			eventBus.emit("agent:cancel", { thread_id: otherThreadId });
		}, 10);

		await runLocalAgentLoop({
			eventBus,
			threadId,
			userId: "u1",
			modelId: "mock",
			activeLoopAbortControllers: controllers,
			agentLoopFactory: factory as any,
		});

		// Signal for THIS thread must NOT be aborted
		expect(capturedSignals[0]?.aborted).toBe(false);
	});

	it("cleans up: removes abort controller from map and event listener after completion", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();
		const capturedSignals: AbortSignal[] = [];

		const factory = makeSlowFactory(10, capturedSignals);

		await runLocalAgentLoop({
			eventBus,
			threadId,
			userId: "u1",
			modelId: "mock",
			activeLoopAbortControllers: controllers,
			agentLoopFactory: factory as any,
		});

		// Controller should be removed from the map after loop finishes
		expect(controllers.has(threadId)).toBe(false);

		// Event listener should be removed — emitting cancel after loop should not throw
		expect(() => {
			eventBus.emit("agent:cancel", { thread_id: threadId });
		}).not.toThrow();
	});

	it("cleans up even when the agent loop throws", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();

		const factory = (_config: AgentLoopConfig): MainAgentLoop =>
			({
				run: async (): Promise<AgentLoopResult> => {
					throw new Error("LLM connection error");
				},
			}) as MainAgentLoop;

		await expect(
			runLocalAgentLoop({
				eventBus,
				threadId,
				userId: "u1",
				modelId: "mock",
				activeLoopAbortControllers: controllers,
				agentLoopFactory: factory as any,
			}),
		).rejects.toThrow("LLM connection error");

		// Controller must still be cleaned up despite the throw
		expect(controllers.has(threadId)).toBe(false);
	});

	it("aborts via timeout when timeoutMs elapses before loop completes", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();
		const capturedSignals: AbortSignal[] = [];

		const factory = makeSlowFactory(500, capturedSignals);

		await runLocalAgentLoop({
			eventBus,
			threadId,
			userId: "u1",
			modelId: "mock",
			activeLoopAbortControllers: controllers,
			agentLoopFactory: factory as any,
			timeoutMs: 30, // very short timeout for the test
		});

		// Timeout must have fired and aborted the signal, naming its deadline.
		expect(capturedSignals[0]?.aborted).toBe(true);
		expect((capturedSignals[0]?.reason as Error).message).toBe(
			"LLM response timeout: no agent activity for 30ms",
		);
	});

	it("resets the inactivity timeout for each activity without aborting before the final deadline", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();
		const capturedSignals: AbortSignal[] = [];
		let nextId = 0;
		const scheduled = new Map<number, () => void>();
		const cancelled: number[] = [];
		const timeoutScheduler = {
			setTimeout(callback: () => void) {
				const id = nextId++;
				scheduled.set(id, callback);
				return id;
			},
			clearTimeout(id: unknown) {
				cancelled.push(id as number);
				scheduled.delete(id as number);
			},
		};

		let onActivity: (() => void) | undefined;
		let finish: (() => void) | undefined;
		const factory = (config: AgentLoopConfig): MainAgentLoop => {
			if (config.abortSignal) capturedSignals.push(config.abortSignal);
			onActivity = config.onActivity;
			return {
				run: () =>
					new Promise<AgentLoopResult>((resolve) => {
						finish = () => resolve({ messagesCreated: 1, toolCallsMade: 2, filesChanged: 0 });
					}),
			} as MainAgentLoop;
		};

		const run = runLocalAgentLoop({
			eventBus,
			threadId,
			userId: "u1",
			modelId: "mock",
			activeLoopAbortControllers: controllers,
			agentLoopFactory: factory as any,
			timeoutMs: 100,
			timeoutScheduler,
		});

		expect([...scheduled.keys()]).toEqual([0]);
		onActivity?.();
		expect(cancelled).toEqual([0]);
		expect([...scheduled.keys()]).toEqual([1]);
		onActivity?.();
		expect(cancelled).toEqual([0, 1]);
		expect([...scheduled.keys()]).toEqual([2]);

		expect(capturedSignals[0]?.aborted).toBe(false);
		finish?.();
		const result = await run;
		expect(result.agentResult.messagesCreated).toBe(1);
	});

	it("hands the external-turn hook factory the inactivity watchdog's reset (#1085 S5g)", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();
		let nextId = 0;
		const scheduled = new Map<number, () => void>();
		const timeoutScheduler = {
			setTimeout(callback: () => void) {
				const id = nextId++;
				scheduled.set(id, callback);
				return id;
			},
			clearTimeout(id: unknown) {
				scheduled.delete(id as number);
			},
		};
		const hook = { admits: () => false, pathSupported: () => false, run: async () => ({}) };
		let progress: (() => void) | undefined;
		let handed: unknown;
		let finish: (() => void) | undefined;
		const factory = (config: AgentLoopConfig): MainAgentLoop => {
			handed = config.externalTurn;
			return {
				run: () =>
					new Promise<AgentLoopResult>((resolve) => {
						finish = () => resolve({ messagesCreated: 0, toolCallsMade: 0, filesChanged: 0 });
					}),
			} as MainAgentLoop;
		};
		const run = runLocalAgentLoop({
			eventBus,
			threadId,
			userId: "u1",
			modelId: "mock",
			activeLoopAbortControllers: controllers,
			agentLoopFactory: factory as any,
			timeoutMs: 100,
			timeoutScheduler,
			externalTurn: (onActivity) => {
				progress = onActivity;
				return hook as any;
			},
		});
		expect(handed).toBe(hook);
		expect([...scheduled.keys()]).toEqual([0]);
		// Progress during the external wait restarts the watchdog, as any loop activity does.
		progress?.();
		expect([...scheduled.keys()]).toEqual([1]);
		finish?.();
		await run;
	});

	it("should abort if no activity resets happen within timeoutMs", async () => {
		const eventBus = makeEventBus();
		const threadId = randomUUID();
		const capturedSignals: AbortSignal[] = [];

		// Loop takes 200ms with no activity calls. Timeout is 100ms.
		const factory = (config: AgentLoopConfig): MainAgentLoop => {
			if (config.abortSignal) capturedSignals.push(config.abortSignal);
			return {
				run: async (): Promise<AgentLoopResult> => {
					await new Promise((resolve) => setTimeout(resolve, 200));
					return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
				},
			} as MainAgentLoop;
		};

		await runLocalAgentLoop({
			eventBus,
			threadId,
			userId: "u1",
			modelId: "mock",
			activeLoopAbortControllers: controllers,
			agentLoopFactory: factory as any,
			timeoutMs: 100,
		});

		// Should have been aborted — no activity to reset timeout
		expect(capturedSignals[0]?.aborted).toBe(true);
	});
});

import { applySchema, createDatabase, insertRow } from "@bound/core";
import { resolveThreadModel } from "../lib/message-handler";

describe("resolveThreadModel", () => {
	let dbPath: string;
	let db: Database;
	const siteId = "test-site-000";

	beforeEach(() => {
		dbPath = join(tmpdir(), `bound-test-${randomBytes(4).toString("hex")}.db`);
		db = createDatabase(dbPath);
		applySchema(db);

		// Seed a user for FK
		insertRow(
			db,
			"users",
			{
				id: "u1",
				display_name: "Test",
				platform_ids: null,
				first_seen_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				deleted: 0,
			},
			siteId,
		);
	});

	afterEach(() => {
		db.close();
		cleanupTmpDirSync(dbPath);
	});

	function makeThread(id: string, modelHint: string | null = null): string {
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: "u1",
				interface: "web",
				host_origin: "test-host",
				color: 0,
				title: null,
				summary: null,
				summary_through: null,
				summary_model_id: null,
				extracted_through: null,
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
				model_hint: modelHint,
			},
			siteId,
		);
		return id;
	}

	it("returns threads.model_hint when set", () => {
		const threadId = makeThread(randomUUID(), "opus");
		const result = resolveThreadModel(db, threadId, "glm-4.7");
		expect(result).toBe("opus");
	});

	it("returns nodeDefault when threads.model_hint is null", () => {
		const threadId = makeThread(randomUUID(), null);
		const result = resolveThreadModel(db, threadId, "glm-4.7");
		expect(result).toBe("glm-4.7");
	});

	it("returns nodeDefault when thread does not exist", () => {
		const result = resolveThreadModel(db, randomUUID(), "opus");
		expect(result).toBe("opus");
	});
});

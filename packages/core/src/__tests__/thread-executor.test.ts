import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "@bound/shared";
import { createDatabase } from "../database";
import { acknowledgeBatch, claimPending, enqueueMessage } from "../dispatch";
import { applySchema } from "../schema";
import type { ExecutorRunResult } from "../thread-executor";
import { ThreadExecutor } from "../thread-executor";

let db: ReturnType<typeof createDatabase>;
let dbPath: string;
let executor: ThreadExecutor;
let siteId: string;

const noopLogger: Logger = {
	debug() {},
	info() {},
	warn() {},
	error() {},
};

beforeEach(() => {
	dbPath = join(tmpdir(), `bound-test-${randomBytes(4).toString("hex")}.db`);
	db = createDatabase(dbPath);
	applySchema(db);
	executor = new ThreadExecutor(db, noopLogger);
	siteId = randomUUID();
});

afterEach(() => {
	db.close();
	try {
		unlinkSync(dbPath);
	} catch {
		/* ignore */
	}
});

/** Helper: claim and acknowledge all pending messages for a thread */
function drainOnce(threadId: string): string[] {
	const claimed = claimPending(db, threadId, siteId);
	const ids = claimed.map((e) => e.message_id);
	if (claimed.length > 0) acknowledgeBatch(db, claimed);
	return ids;
}

describe("ThreadExecutor", () => {
	describe("lock prevents concurrent execution", () => {
		it("returns immediately if thread is already locked", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let concurrentRan = false;

			await executor.execute(threadId, async () => {
				// While we hold the lock, try a concurrent execute
				await executor.execute(threadId, async () => {
					concurrentRan = true;
					drainOnce(threadId);
					return {};
				});
				drainOnce(threadId);
				return {};
			});

			expect(concurrentRan).toBe(false);
		});

		it("allows execution on different threads concurrently", async () => {
			const thread1 = randomUUID();
			const thread2 = randomUUID();
			enqueueMessage(db, randomUUID(), thread1);
			enqueueMessage(db, randomUUID(), thread2);

			const order: string[] = [];

			await Promise.all([
				executor.execute(thread1, async () => {
					order.push("thread1");
					drainOnce(thread1);
					return {};
				}),
				executor.execute(thread2, async () => {
					order.push("thread2");
					drainOnce(thread2);
					return {};
				}),
			]);

			expect(order).toContain("thread1");
			expect(order).toContain("thread2");
		});
	});

	describe("drain loop", () => {
		it("runs once when no new messages arrive", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let iterations = 0;

			await executor.execute(threadId, async () => {
				iterations++;
				drainOnce(threadId);
				return {};
			});

			expect(iterations).toBe(1);
		});

		it("continues draining when new messages arrive between iterations", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let iterations = 0;

			await executor.execute(threadId, async () => {
				iterations++;
				drainOnce(threadId);
				if (iterations === 1) {
					// Simulate new message arriving during inference
					enqueueMessage(db, randomUUID(), threadId);
				}
				return {};
			});

			// Two iterations: original message, then the new one
			expect(iterations).toBe(2);
		});
	});

	describe("yielded result", () => {
		it("releases the thread's dispatch claims and continues", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let iterations = 0;

			await executor.execute(threadId, async () => {
				iterations++;
				if (iterations === 1) {
					// Claim but don't acknowledge — yield resets them to pending
					claimPending(db, threadId, siteId);
					return { yielded: true };
				}
				// Second iteration: message was reset to pending, drain it
				drainOnce(threadId);
				return {};
			});

			expect(iterations).toBe(2);
		});
	});

	describe("error handling", () => {
		it("error in runFn exits the loop and releases the lock", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let errorLogged = false;
			const errorLogger: Logger = {
				...noopLogger,
				error() {
					errorLogged = true;
				},
			};
			const errorExecutor = new ThreadExecutor(db, errorLogger);

			await errorExecutor.execute(threadId, async () => {
				throw new Error("inference failed");
			});

			expect(errorLogged).toBe(true);

			// Lock should be released — can execute again
			let ranAgain = false;
			enqueueMessage(db, randomUUID(), threadId);
			await errorExecutor.execute(threadId, async () => {
				ranAgain = true;
				drainOnce(threadId);
				return {};
			});
			expect(ranAgain).toBe(true);
		});
	});

	describe("onComplete callback", () => {
		it("is called on successful runFn", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let completeCalled = false;
			let completeResult: ExecutorRunResult | null = null;

			await executor.execute(
				threadId,
				async () => {
					drainOnce(threadId);
					return { messagesCreated: 3 } as ExecutorRunResult;
				},
				async (result) => {
					completeCalled = true;
					completeResult = result;
				},
			);

			expect(completeCalled).toBe(true);
			expect(completeResult).toEqual({ messagesCreated: 3 });
		});

		it("is skipped when runFn yields", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let completeCallCount = 0;
			let iterations = 0;

			await executor.execute(
				threadId,
				async () => {
					iterations++;
					if (iterations === 1) {
						claimPending(db, threadId, siteId);
						return { yielded: true };
					}
					drainOnce(threadId);
					return {};
				},
				async () => {
					completeCallCount++;
				},
			);

			// onComplete called only for the non-yielded second iteration
			expect(iterations).toBe(2);
			expect(completeCallCount).toBe(1);
		});

		it("is not called when runFn throws", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let completeCalled = false;
			const silentExecutor = new ThreadExecutor(db, noopLogger);

			await silentExecutor.execute(
				threadId,
				async () => {
					throw new Error("boom");
				},
				async () => {
					completeCalled = true;
				},
			);

			expect(completeCalled).toBe(false);
		});
	});

	describe("isActive", () => {
		it("returns true when a thread is being executed", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let wasActive = false;

			await executor.execute(threadId, async () => {
				wasActive = executor.isActive(threadId);
				drainOnce(threadId);
				return {};
			});

			expect(wasActive).toBe(true);
			expect(executor.isActive(threadId)).toBe(false);
		});
	});

	describe("runFn timeout", () => {
		it("requests cancellation at the configured deadline when runFn remains pending", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let errorLogged = false;
			const errorLogger: Logger = {
				...noopLogger,
				error(msg: string) {
					if (msg.includes("timeout")) errorLogged = true;
				},
			};
			const timeoutExecutor = new ThreadExecutor(db, errorLogger, {
				runTimeoutMs: 100,
			});
			let aborted = false;

			const startedAt = performance.now();
			await timeoutExecutor.execute(
				threadId,
				(_shouldYield, abortSignal) =>
					new Promise<ExecutorRunResult>((resolve) => {
						abortSignal.addEventListener(
							"abort",
							() => {
								aborted = true;
								resolve({});
							},
							{ once: true },
						);
					}),
			);
			const elapsedMs = performance.now() - startedAt;

			expect(errorLogged).toBe(true);
			expect(aborted).toBe(true);
			expect(elapsedMs).toBeGreaterThanOrEqual(90);
			expect(timeoutExecutor.isActive(threadId)).toBe(false);
		});

		it("resets processing entries on timeout so they can be re-claimed", async () => {
			const threadId = randomUUID();
			const msgId = randomUUID();
			enqueueMessage(db, msgId, threadId);

			const timeoutExecutor = new ThreadExecutor(db, noopLogger, {
				runTimeoutMs: 100,
			});
			await timeoutExecutor.execute(
				threadId,
				(_shouldYield, abortSignal) =>
					new Promise<ExecutorRunResult>((resolve) => {
						// Claim the message (sets it to processing) before remaining pending.
						claimPending(db, threadId, siteId);
						abortSignal.addEventListener("abort", () => resolve({}), { once: true });
					}),
			);

			// The processing durable dispatch entry should have been reset to pending.
			const row = db
				.query(
					"SELECT claim_state FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.message_id') = ?",
				)
				.get(msgId) as { claim_state: string };
			expect(row.claim_state).toBe("pending");
		});

		it("keeps the lock until a timed-out callback settles", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);

			let timeoutLogged = false;
			const timeoutLogger: Logger = {
				...noopLogger,
				error(message: string) {
					if (message.includes("cancellation requested, lock retained")) timeoutLogged = true;
				},
			};

			let started!: () => void;
			const startedPromise = new Promise<void>((resolve) => {
				started = resolve;
			});
			let releaseCallback!: () => void;
			let abortObserved = false;
			let replacementRan = false;
			const timeoutExecutor = new ThreadExecutor(db, timeoutLogger, { runTimeoutMs: 25 });

			const firstRun = timeoutExecutor.execute(threadId, async (_shouldYield, abortSignal) => {
				claimPending(db, threadId, siteId);
				started();
				await new Promise<void>((resolve) => {
					releaseCallback = resolve;
					abortSignal.addEventListener(
						"abort",
						() => {
							abortObserved = true;
						},
						{ once: true },
					);
				});
				return {};
			});

			await startedPromise;
			await new Promise((resolve) => setTimeout(resolve, 60));
			expect(abortObserved).toBe(true);
			expect(timeoutLogged).toBe(true);
			expect(timeoutExecutor.isActive(threadId)).toBe(true);
			expect(timeoutExecutor.activeThreads.has(threadId)).toBe(true);

			const replacementResult = await timeoutExecutor.execute(threadId, async () => {
				replacementRan = true;
				return {};
			});
			expect(replacementResult).toBe(false);
			expect(replacementRan).toBe(false);

			releaseCallback();
			await firstRun;
			expect(timeoutExecutor.isActive(threadId)).toBe(false);

			enqueueMessage(db, randomUUID(), threadId);
			await timeoutExecutor.execute(threadId, async () => {
				replacementRan = true;
				drainOnce(threadId);
				return {};
			});
			expect(replacementRan).toBe(true);
		});
	});
});

describe("ThreadExecutor drain mode (#530)", () => {
	it("refuses new threads while draining and leaves their work pending", async () => {
		const threadId = randomUUID();
		enqueueMessage(db, randomUUID(), threadId);
		executor.beginDrain();
		expect(executor.isDraining).toBe(true);

		let ran = false;
		const retrigger = await executor.execute(threadId, async () => {
			ran = true;
			return {};
		});

		expect(ran).toBe(false);
		expect(retrigger).toBe(false);
		expect(executor.isActive(threadId)).toBe(false);
		// The durable entry survives for the respawned daemon to dispatch.
		expect(claimPending(db, threadId, siteId)).toHaveLength(1);
	});

	it("lets an in-flight run finish its turn without yielding, then stops draining the thread", async () => {
		const threadId = randomUUID();
		enqueueMessage(db, randomUUID(), threadId);

		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let runs = 0;
		let yieldSeen: boolean | null = null;
		const execution = executor.execute(threadId, async (shouldYield) => {
			runs++;
			drainOnce(threadId);
			await gate;
			yieldSeen = shouldYield();
			return {};
		});

		// A new message lands mid-turn, then a restart starts draining.
		await Promise.resolve();
		enqueueMessage(db, randomUUID(), threadId);
		executor.beginDrain();
		const idle = executor.waitForIdle(5_000);
		release();

		const retrigger = await execution;
		expect(await idle).toBe(true);
		expect(runs).toBe(1);
		expect(yieldSeen).toBe(false);
		expect(retrigger).toBe(false);
		expect(claimPending(db, threadId, siteId)).toHaveLength(1);
	});

	it("waitForIdle resolves false when a run outlives the timeout", async () => {
		const threadId = randomUUID();
		enqueueMessage(db, randomUUID(), threadId);
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const execution = executor.execute(threadId, async () => {
			drainOnce(threadId);
			await gate;
			return {};
		});
		executor.beginDrain();
		expect(await executor.waitForIdle(20)).toBe(false);
		release();
		await execution;
		expect(await executor.waitForIdle(20)).toBe(true);
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Logger, type NumberedMessage, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createDatabase } from "../database";
import { acknowledgeBatch, claimPending, enqueueMessage } from "../dispatch";
import { applySchema } from "../schema";
import type { ExecutorRunResult, ExecutorTimers } from "../thread-executor";
import {
	ExecutorTimeoutError,
	ThreadExecutor,
	UNWATCHED_RUN_DEADLINE_MS,
} from "../thread-executor";

/** Manual clock for deterministic executor deadlines. */
function manualTimers(): ExecutorTimers & { advance(ms: number): void; pending(): number } {
	let now = 0;
	let nextId = 0;
	const timers = new Map<number, { due: number; callback: () => void }>();
	return {
		setTimeout(callback, delayMs) {
			const id = ++nextId;
			timers.set(id, { due: now + delayMs, callback });
			return id;
		},
		clearTimeout(handle) {
			timers.delete(handle as number);
		},
		advance(ms) {
			now += ms;
			for (const [id, timer] of [...timers]) {
				if (timer.due <= now) {
					timers.delete(id);
					timer.callback();
				}
			}
		},
		pending: () => timers.size,
	};
}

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
	cleanupTmpDirSync(dbPath);
});

/** Helper: claim and acknowledge all pending messages for a thread */
function drainOnce(threadId: string): string[] {
	const claimed = claimPending(db, threadId, siteId);
	const ids = claimed.map((e) => e.message_id);
	if (claimed.length > 0) acknowledgeBatch(db, claimed);
	return ids;
}

describe("ThreadExecutor", () => {
	describe("runStartedAt (#1077)", () => {
		it("keeps the turn's start across a yield, so a late stop still reaches it", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);
			const seen: Array<number | undefined> = [];
			let calls = 0;
			await executor.execute(threadId, async () => {
				seen.push(executor.runStartedAt(threadId));
				calls++;
				drainOnce(threadId);
				if (calls === 1) {
					await new Promise((r) => setTimeout(r, 20));
					return { yielded: true };
				}
				return {};
			});
			expect(calls).toBe(2);
			expect(seen[0]).toBeNumber();
			expect(seen[1]).toBe(seen[0]);
			expect(executor.runStartedAt(threadId)).toBeUndefined();
		});
	});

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
			const timeoutExecutor = new ThreadExecutor(db, errorLogger);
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
				undefined,
				undefined,
				{ runTimeoutMs: 100 },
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

			const timeoutExecutor = new ThreadExecutor(db, noopLogger);
			await timeoutExecutor.execute(
				threadId,
				(_shouldYield, abortSignal) =>
					new Promise<ExecutorRunResult>((resolve) => {
						// Claim the message (sets it to processing) before remaining pending.
						claimPending(db, threadId, siteId);
						abortSignal.addEventListener("abort", () => resolve({}), { once: true });
					}),
				undefined,
				undefined,
				{ runTimeoutMs: 100 },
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
			const timeoutExecutor = new ThreadExecutor(db, timeoutLogger);

			const firstRun = timeoutExecutor.execute(
				threadId,
				async (_shouldYield, abortSignal) => {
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
				},
				undefined,
				undefined,
				{ runTimeoutMs: 25 },
			);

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

		it("applies no absolute deadline when the caller selects none", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);
			const timers = manualTimers();
			const uncapped = new ThreadExecutor(db, noopLogger, { timers });
			let seenSignal: AbortSignal | undefined;

			const result = await uncapped.execute(threadId, async (_shouldYield, abortSignal) => {
				seenSignal = abortSignal;
				// Eight hours of (manual) wall time inside one run.
				timers.advance(8 * 60 * 60 * 1000);
				drainOnce(threadId);
				return {};
			});

			expect(result).toBe(false);
			expect(timers.pending()).toBe(0);
			expect(seenSignal?.aborted).toBe(false);
		});

		it("cancels an opted-in run at its deadline and preserves the timeout as the abort reason", async () => {
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId);
			const timers = manualTimers();
			const capped = new ThreadExecutor(db, noopLogger, { timers });
			let seenSignal: AbortSignal | undefined;
			let handlerError: Error | undefined;
			let releaseRun!: () => void;
			const released = new Promise<void>((resolve) => {
				releaseRun = resolve;
			});

			const run = capped.execute(
				threadId,
				async (_shouldYield, abortSignal) => {
					seenSignal = abortSignal;
					claimPending(db, threadId, siteId);
					await released;
					return {};
				},
				undefined,
				(error) => {
					handlerError = error;
					return false;
				},
				{ runTimeoutMs: UNWATCHED_RUN_DEADLINE_MS },
			);
			await Promise.resolve();
			await Promise.resolve();

			timers.advance(UNWATCHED_RUN_DEADLINE_MS - 1);
			expect(seenSignal?.aborted).toBe(false);
			timers.advance(1);
			expect(seenSignal?.aborted).toBe(true);
			const reason = seenSignal?.reason;
			expect(reason).toBeInstanceOf(ExecutorTimeoutError);
			expect((reason as ExecutorTimeoutError).deadlineMs).toBe(UNWATCHED_RUN_DEADLINE_MS);
			expect((reason as ExecutorTimeoutError).message).toContain(
				`run deadline of ${UNWATCHED_RUN_DEADLINE_MS}ms exceeded`,
			);
			expect(handlerError).toBe(reason as Error);
			// Lock retained until the cancelled callback settles.
			expect(capped.isActive(threadId)).toBe(true);
			releaseRun();
			await run;
			expect(capped.isActive(threadId)).toBe(false);
		});

		it("settles a cancelled run at once, keeps its lock, and ignores its deadline (#987)", async () => {
			const threadId = randomUUID();
			const timers = manualTimers();
			const executor = new ThreadExecutor(db, noopLogger, { timers });
			expect(executor.cancel(threadId)).toBe(false);
			let seenSignal: AbortSignal | undefined;
			let releaseRun!: () => void;
			const released = new Promise<void>((resolve) => {
				releaseRun = resolve;
			});
			const calls: string[] = [];
			const run = executor.execute(
				threadId,
				async (_shouldYield, abortSignal, onCancel) => {
					seenSignal = abortSignal;
					onCancel(() => calls.push("settled"));
					await released;
					return {};
				},
				undefined,
				() => {
					calls.push("timed out");
					return true;
				},
				{ runTimeoutMs: 100 },
			);
			await Promise.resolve();
			await Promise.resolve();

			expect(executor.cancel(threadId)).toBe(true);
			expect(seenSignal?.aborted).toBe(true);
			timers.advance(100);
			expect(calls).toEqual(["settled"]);
			expect(executor.isActive(threadId)).toBe(true);
			releaseRun();
			expect(await run).toBe(false);
			expect(executor.cancel(threadId)).toBe(false);
		});
	});
});

describe("ThreadExecutor onQuiet that throws (#981)", () => {
	function setup() {
		const timers = manualTimers();
		const quiet: string[] = [];
		const errors: string[] = [];
		const backing = new ThreadExecutor(
			db,
			{ ...noopLogger, error: (message: string) => void errors.push(message) },
			{
				timers,
				onQuiet: (threadId) => {
					quiet.push(threadId);
					throw new Error("listener failed");
				},
			},
		);
		return { backing, timers, quiet, errors };
	}

	it("does not make drive reject", async () => {
		const { backing, quiet, errors } = setup();
		await backing.drive("a", async () => false);
		backing.beginDrain();
		await backing.drive("b", async () => false);
		expect(quiet).toEqual(["a", "b"]);
		expect(errors).toHaveLength(2);
		expect(errors[0]).toContain("listener failed");
	});

	it("does not stop the other threads' callbacks or the final settling", async () => {
		const { backing, timers, quiet } = setup();
		const fail = async () => {
			throw new Error("disk full");
		};
		await backing.drive("a", fail);
		await backing.drive("b", fail);
		expect(timers.pending()).toBe(2);
		let writable = false;
		let settled = false;
		backing.settle("c", () => {
			if (!writable) throw new Error("disk full");
			settled = true;
		});
		writable = true;
		backing.stop();
		expect(quiet).toEqual(["a", "b"]);
		expect(settled).toBe(true);
	});
});

describe("ThreadExecutor backoff (#963)", () => {
	it("does not retry once draining has started", async () => {
		const threadId = randomUUID();
		const timers = manualTimers();
		const backing = new ThreadExecutor(db, noopLogger, { timers });
		let attempts = 0;
		const fail = async () => {
			attempts++;
			throw new Error("disk full");
		};
		await backing.drive(threadId, fail);
		expect(timers.pending()).toBe(1);
		backing.beginDrain();
		expect(timers.pending()).toBe(0);
		await backing.drive(threadId, fail);
		expect(attempts).toBe(1);
		expect(await backing.waitForIdle(0)).toBe(true);
	});

	it("counts failures in a row while the check for more work keeps failing", async () => {
		const threadId = randomUUID();
		const unreadable = new Proxy(db, {
			get(target, key) {
				if (key === "query")
					return (sql: string) => {
						if (sql.includes("COUNT(*) AS c")) throw new Error("disk I/O error");
						return target.query(sql);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const logged: unknown[] = [];
		const backing = new ThreadExecutor(unreadable, {
			...noopLogger,
			error: (_message, context) => logged.push(context),
		});
		for (let i = 0; i < 4; i++) {
			expect(await backing.execute(threadId, async () => ({}))).toBe(true);
		}
		expect(logged).toMatchObject([
			{ failures: 1, retryDelayMs: 250 },
			{ failures: 2, retryDelayMs: 500 },
			{ failures: 4, retryDelayMs: 2000 },
		]);
	});

	it("settles a finished claim before it releases the rest of a failed run", async () => {
		const threadId = randomUUID();
		const timers = manualTimers();
		const backing = new ThreadExecutor(db, noopLogger, { timers });
		enqueueMessage(db, "finished", threadId);
		enqueueMessage(db, "unfinished", threadId);
		let writable = false;
		const again = await backing.execute(threadId, async () => {
			const [finished] = claimPending(db, threadId, siteId);
			backing.settle(threadId, () => {
				if (!writable) throw new Error("disk full");
				if (finished) acknowledgeBatch(db, [finished]);
			});
			throw new Error("read failed");
		});
		expect(again).toBe(true);
		expect(claimPending(db, threadId, siteId)).toEqual([]);
		writable = true;
		let claimed: string[] = [];
		await backing.execute(threadId, async () => {
			claimed = drainOnce(threadId);
			return {};
		});
		expect(claimed).toEqual(["unfinished"]);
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

describe("ThreadExecutor turn end of a route-host stop (#1085 D9-3)", () => {
	const message = (n: number): NumberedMessage => ({ client_id: "c", client_seq: n });
	const stopped = { outcome: "aborted", abortReason: "external turn stopped" };
	const cases: Array<[ExecutorRunResult, string]> = [
		[{ ...stopped, noticeAlreadyWritten: true }, "cancelled"],
		[stopped, "failed"],
	];
	for (const [result, outcome] of cases) {
		it(`ends ${JSON.stringify(result)} as ${outcome}`, async () => {
			const eventBus = new TypedEventEmitter();
			const ended: string[] = [];
			eventBus.on("turn:ended", (e) => {
				ended.push(e.outcome);
			});
			const reporting = new ThreadExecutor(db, noopLogger, { eventBus });
			const threadId = randomUUID();
			enqueueMessage(db, randomUUID(), threadId, message(1));
			await reporting.execute(threadId, async () => {
				drainOnce(threadId);
				return result;
			});
			expect(ended).toEqual([outcome]);
		});
	}
});

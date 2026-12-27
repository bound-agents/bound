import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Logger, type NumberedMessage, TypedEventEmitter } from "@bound/shared";
import {
	acknowledgeBatch,
	claimPending,
	enqueueClientToolCall,
	enqueueMessage,
	enqueueToolResult,
	expireClientToolCalls,
} from "../dispatch";
import { applySchema } from "../schema";
import { type ExecutorTimers, ThreadExecutor } from "../thread-executor";
import { findTurnState, reportsTurns } from "../turn-reports";

const logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;
const T = "t";
const message = (n: number): NumberedMessage => ({ client_id: "c", client_seq: n });

describe("turn reports (#986)", () => {
	let db: Database;
	let seen: string[];
	let executor: ThreadExecutor;

	const newExecutor = (timers?: ExecutorTimers) => {
		const eventBus = new TypedEventEmitter();
		const ids = (messages: NumberedMessage[]) => messages.map((m) => m.client_seq).join(",");
		eventBus.on("turn:started", (e) => {
			seen.push(`started ${ids(e.messages)}`);
		});
		eventBus.on("turn:ended", (e) => {
			seen.push(`${e.outcome} ${ids(e.messages)}${e.error ? `: ${e.error}` : ""}`);
		});
		return new ThreadExecutor(db, logger, { eventBus, timers });
	};
	const send = (n: number) => enqueueMessage(db, `m${n}`, T, message(n));
	const run = (result: Record<string, unknown> = {}, during = () => {}) =>
		executor.execute(T, async () => {
			const claimed = claimPending(db, T, "site");
			if (claimed.length === 0) return { noTurn: true };
			during();
			acknowledgeBatch(db, claimed);
			return result;
		});
	const callTool = () =>
		enqueueClientToolCall(db, T, { call_id: "x", tool_name: "read", arguments: {} }, "conn");

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		seen = [];
		executor = newExecutor();
	});
	afterEach(() => db.close());

	it("reports nothing without an event bus", async () => {
		const other = new Database(":memory:");
		applySchema(other);
		new ThreadExecutor(other, logger);
		expect(reportsTurns(other)).toBe(false);
		enqueueMessage(other, "m1", T, message(1));
		expect(claimPending(other, T, "site")).toHaveLength(1);
		other.close();
	});

	it("maps each way a loop ends to an outcome", async () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ outcome: "completed" }, "completed"],
			[{ outcome: "parked" }, "parked"],
			[{ outcome: "aborted" }, "cancelled"],
			[{ outcome: "aborted", abortReason: "stalled" }, "failed"],
			[{ outcome: "completed", refusal: "filtered" }, "failed"],
			[{ outcome: "model-failed", error: "no" }, "failed"],
		];
		for (const [index, [result, outcome]] of cases.entries()) {
			send(index + 1);
			await run(result);
			expect(findTurnState(db, T, message(index + 1))).toMatchObject({ outcome });
		}
		expect(seen).toContain("failed 5: filtered");
		expect(seen.at(-1)).toBe("failed 6: no");
	});

	it("tells a queued message from an unknown one", () => {
		send(1);
		expect(findTurnState(db, T, message(1))).toBe("queued");
		expect(findTurnState(db, T, message(2))).toBe("unknown");
	});

	it("ends a turn cancelled while it runs, and starts a new one for a later message", async () => {
		send(1);
		let first = true;
		await executor.execute(T, async () => {
			const claimed = claimPending(db, T, "site");
			acknowledgeBatch(db, claimed);
			if (!first) return {};
			first = false;
			executor.cancel(T);
			send(2);
			return { yielded: true };
		});
		expect(seen).toEqual(["started 1", "cancelled 1", "started 2", "completed 2"]);
	});

	it("ends a turn whose run timed out for good", async () => {
		let expire = () => {};
		executor = newExecutor({
			setTimeout: (callback) => {
				expire = callback;
			},
			clearTimeout: () => {},
		});
		send(1);
		const stopped = Promise.withResolvers<void>();
		await executor.execute(
			T,
			async (_yield, signal) => {
				const claimed = claimPending(db, T, "site");
				signal.addEventListener("abort", () => stopped.resolve());
				expire();
				await stopped.promise;
				acknowledgeBatch(db, claimed);
				return {};
			},
			undefined,
			() => false,
			{ runTimeoutMs: 1 },
		);
		expect(seen[1]).toContain("failed 1: thread executor run deadline");
	});

	it("rejoins a prompt to a turn that waits for a client tool after a restart", async () => {
		send(1);
		await run({}, callTool);
		expect(seen).toEqual(["started 1"]);
		executor = newExecutor();
		expect(findTurnState(db, T, message(1))).toBe("running");
		expireClientToolCalls(db, -60_000);
		enqueueToolResult(db, T, "x");
		await run();
		expect(seen).toEqual(["started 1", "started 1", "completed 1"]);
	});

	it("rejoins it also when the turn has already resumed", async () => {
		send(1);
		await run({}, callTool);
		executor = newExecutor();
		expireClientToolCalls(db, -60_000);
		enqueueToolResult(db, T, "x");
		await run({}, () => expect(findTurnState(db, T, message(1))).toBe("running"));
		expect(seen.at(-1)).toBe("completed 1");
	});

	const prune = () => db.run("DELETE FROM durable_work WHERE claim_state = 'consumed'");

	it("rejoins a waiting or resumed turn after its message's row was pruned", async () => {
		send(1);
		await run({}, callTool);
		prune();
		executor = newExecutor();
		expect(findTurnState(db, T, message(1))).toBe("running");

		executor = newExecutor();
		expireClientToolCalls(db, -60_000);
		enqueueToolResult(db, T, "x");
		prune();
		expect(findTurnState(db, T, message(1))).toBe("running");

		executor = newExecutor();
		await run({}, () => expect(findTurnState(db, T, message(1))).toBe("running"));
		expect(seen.at(-1)).toBe("completed 1");
	});

	it("does not join a lost message to a turn whose messages it knows", async () => {
		send(1);
		await run({}, callTool);
		expect(findTurnState(db, T, message(2))).toBe("unknown");
	});

	describe("a message queued by a daemon older than #993", () => {
		beforeEach(() => {
			enqueueMessage(db, "old", T);
			db.run("UPDATE durable_work SET created_at = '2026-01-01T00:00:00.000Z'");
		});

		it("is queued, and ends with the turn that takes it", async () => {
			expect(findTurnState(db, T, message(1))).toBe("queued");
			await run();
			expect(seen).toEqual(["started 1", "completed 1"]);
		});

		it("is running when the client asks during its turn", async () => {
			await run({}, () => expect(findTurnState(db, T, message(1))).toBe("running"));
			expect(seen).toEqual(["completed 1"]);
		});

		it("ends when the thread is cancelled", () => {
			findTurnState(db, T, message(1));
			executor.cancel(T);
			expect(seen).toEqual(["cancelled 1"]);
		});

		it("is not confused with a message that arrived since", () => {
			db.run("DELETE FROM durable_work");
			enqueueMessage(db, "new", T);
			db.run("UPDATE durable_work SET created_at = '2999-01-01T00:00:00.000Z'");
			expect(findTurnState(db, T, message(1))).toBe("unknown");
		});
	});

	it("stays open when the tool result is queued before the run ends", async () => {
		send(1);
		let runs = 0;
		await executor.execute(T, async () => {
			acknowledgeBatch(db, claimPending(db, T, "site"));
			if (++runs === 1) enqueueToolResult(db, T, "x");
			return {};
		});
		expect(runs).toBe(2);
		expect(seen).toEqual(["started 1", "started 1", "completed 1"]);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { type Logger, type NumberedMessage, TypedEventEmitter } from "@bound/shared";
import {
	acknowledgeBatch,
	acknowledgeClientToolCall,
	cancelQueuedWork,
	claimPending,
	enqueueClientToolCall,
	enqueueMessage,
	enqueueNotification,
	enqueueToolResult,
	expireClientToolCalls,
	findResumedCalls,
	findWaitingTurnMessages,
	hasPending,
	isMessageCancelled,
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

	const newExecutor = (timers?: ExecutorTimers, log = logger) => {
		const eventBus = new TypedEventEmitter();
		const ids = (messages: NumberedMessage[]) => messages.map((m) => m.client_seq).join(",");
		eventBus.on("turn:started", (e) => {
			seen.push(`started ${ids(e.messages)}`);
		});
		eventBus.on("turn:ended", (e) => {
			seen.push(`${e.outcome} ${ids(e.messages)}${e.error ? `: ${e.error}` : ""}`);
		});
		return new ThreadExecutor(db, log, { eventBus, timers });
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
	const callTool = (callId = "x") =>
		enqueueClientToolCall(db, T, { call_id: callId, tool_name: "read", arguments: {} }, "conn");
	/** Set to queue results as a daemon older than #1006 did: without the row of their call. */
	let unlabelled = false;
	/** Each answer has its own millisecond: a restart matches an unlabelled result by time. */
	const answer = (entryId: string, callId: string) => {
		setSystemTime(new Date(Date.now() + 1));
		acknowledgeClientToolCall(db, entryId);
		enqueueToolResult(db, T, callId, unlabelled ? undefined : entryId);
	};
	/** Run a turn that stops for these client calls. Returns their row ids. */
	const runWithCalls = async (...callIds: string[]) => {
		let entryIds: string[] = [];
		await run({}, () => {
			entryIds = callIds.map(callTool);
		});
		return entryIds;
	};
	const ends = () => seen.filter((line) => !line.startsWith("started"));
	const failure = { outcome: "model-failed", error: "no" };

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		seen = [];
		unlabelled = false;
		executor = newExecutor();
	});
	afterEach(() => {
		setSystemTime();
		db.close();
	});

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

	for (const result of [
		{ outcome: "model-failed", error: "" },
		{ outcome: "model-failed", error: " \n" },
		{ error: "" },
		{ outcome: "completed", refusal: "" },
	]) {
		it(`fails a turn whose failure has no text: ${JSON.stringify(result)} (#1002)`, async () => {
			send(1);
			await run(result);
			expect(seen).toEqual(["started 1", "failed 1: The turn failed without an error message."]);
			expect(hasPending(db, T)).toBe(false);
		});
	}

	it("prefers a reason that has a text, and leaves a clean or cancelled turn alone (#1002)", async () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ error: "", refusal: "filtered" }, "failed 1: filtered"],
			[{ outcome: "completed", error: undefined, refusal: undefined }, "completed 2"],
			[{}, "completed 3"],
			[{ outcome: "aborted", error: undefined, abortReason: undefined }, "cancelled 4"],
			[{ outcome: "parked", error: undefined }, "parked 5"],
		];
		for (const [index, [result]] of cases.entries()) {
			send(index + 1);
			await run(result);
		}
		expect(ends()).toEqual(cases.map(([, expected]) => expected));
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

	it("does not join another message to a turn that waits, also after a restart", async () => {
		send(1);
		await run();
		send(2);
		await run({}, callTool);
		for (const restarted of [false, true]) {
			if (restarted) executor = newExecutor();
			expect(findTurnState(db, T, message(1))).toEqual({ outcome: "completed" });
			expect(findTurnState(db, T, message(3))).toBe("unknown");
			expect(findTurnState(db, T, message(2))).toBe("running");
		}
	});

	it("does not join another message to a turn that has resumed after a restart", async () => {
		send(2);
		await run({}, callTool);
		executor = newExecutor();
		expireClientToolCalls(db, -60_000);
		enqueueToolResult(db, T, "x");
		await run({}, () => {
			expect(findTurnState(db, T, message(3))).toBe("unknown");
			expect(findTurnState(db, T, message(2))).toBe("running");
		});
		expect(seen.at(-1)).toBe("completed 2");
	});

	it("still joins the message asked about to a call that does not name its messages", async () => {
		send(1);
		await run({}, callTool);
		db.run("UPDATE durable_work SET payload = json_remove(payload, '$.turn_messages')");
		executor = newExecutor();
		expect(findTurnState(db, T, message(1))).toBe("running");
	});

	it("takes both turns when a message is claimed with the result of a waiting one", async () => {
		send(1);
		await run({}, callTool);
		expireClientToolCalls(db, -60_000);
		enqueueToolResult(db, T, "x");
		send(2);
		await run();
		expect(seen).toEqual(["started 1", "started 1,2", "completed 1,2"]);
	});

	it("cancels a waiting turn at once, and the live one when it stops", async () => {
		send(1);
		await run({}, callTool);
		send(2);
		await run({}, () => {
			executor.cancel(T);
			seen.push("stopping");
		});
		expect(seen.slice(1)).toEqual(["started 2", "cancelled 1", "stopping", "cancelled 2"]);
	});

	it("remembers across a restart that a turn failed or was parked", async () => {
		send(1);
		await run({ outcome: "model-failed", error: "no" });
		send(2);
		await run({ outcome: "parked" });
		executor = newExecutor();
		expect(findTurnState(db, T, message(1))).toMatchObject({ outcome: "failed" });
		expect(findTurnState(db, T, message(2))).toEqual({ outcome: "parked" });
	});

	it("does not join a lost message to a turn whose messages it knows", async () => {
		send(1);
		await run({}, callTool);
		expect(findTurnState(db, T, message(2))).toBe("unknown");
	});

	describe("a message queued by a daemon older than #993", () => {
		beforeEach(() => {
			enqueueMessage(db, "old", T);
			db.run(
				"UPDATE durable_work SET created_at = '2026-01-01T00:00:00.000Z', payload = json_remove(payload, '$.no_client')",
			);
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

	describe("a result and the waiting turns it belongs to (#1002)", () => {
		/** Turn 1 is answered, but turn 2's call holds the result back until its call row is pruned. */
		const answerAndPrune = async () => {
			send(1);
			const [first] = await runWithCalls("a");
			send(2);
			await runWithCalls("b");
			answer(first, "a");
			prune();
			await run();
			expect(ends()).toEqual([]);
			send(3);
		};

		it("fails the waiting turn whose call row was pruned with the run that took its result", async () => {
			await answerAndPrune();
			await run(failure);
			expect(ends()).toEqual(["failed 1,3: no"]);
			expect(findTurnState(db, T, message(2))).toBe("running");
		});

		it("keeps that turn open when the run makes another client call", async () => {
			await answerAndPrune();
			const [next] = await runWithCalls("c");
			expect(ends()).toEqual([]);
			answer(next, "c");
			send(4);
			await run();
			expect(ends()).toEqual(["completed 1,3,4"]);
		});

		it("does not hold an unrelated turn for a pruned call's result", async () => {
			send(1);
			const [first] = await runWithCalls("a");
			send(2);
			await runWithCalls("b");
			send(3);
			await run({}, () => {
				answer(first, "a");
				prune();
			});
			expect(ends()).toEqual(["completed 3"]);
		});

		const shareCallId = async () => {
			send(1);
			const [first] = await runWithCalls("x");
			send(2);
			const [second] = await runWithCalls("x");
			return { first, second };
		};

		for (const restarted of [false, true]) {
			const when = restarted ? " after a restart" : "";
			const restart = () => {
				if (restarted) executor = newExecutor();
			};
			const ask = (...numbers: number[]) => {
				for (const n of numbers) expect(findTurnState(db, T, message(n))).toBe("running");
			};

			it(`fails both turns that used one call ID${when}`, async () => {
				const { first, second } = await shareCallId();
				answer(first, "x");
				answer(second, "x");
				restart();
				await run(failure, () => ask(1, 2));
				expect(ends()).toEqual(["failed 1,2: no"]);
			});

			it(`keeps both open when the run makes another call${when}`, async () => {
				const { first, second } = await shareCallId();
				answer(first, "x");
				answer(second, "x");
				restart();
				let next = "";
				await run({}, () => {
					ask(1, 2);
					next = callTool("y");
				});
				expect(ends()).toEqual([]);
				answer(next, "y");
				await run();
				expect(ends()).toEqual(["completed 1,2"]);
			});

			it(`resumes only the older turn when only its call is answered${when}`, async () => {
				const { first, second } = await shareCallId();
				answer(first, "x");
				restart();
				ask(1, 2);
				await run();
				expect(ends()).toEqual([]);
				send(3);
				await run(failure);
				expect(ends()).toEqual(["failed 1,3: no"]);
				ask(2);
				answer(second, "x");
				expect(hasPending(db, T)).toBe(true);
				await run();
				expect(ends().at(-1)).toBe("completed 2");
			});

			it(`resumes a turn whose call row was pruned before its result was taken${when}`, async () => {
				send(1);
				const [first] = await runWithCalls("a");
				send(2);
				await runWithCalls("b");
				answer(first, "a");
				prune();
				restart();
				expect(findTurnState(db, T, message(9))).toBe("unknown");
				ask(1, 2);
				send(3);
				await run(failure);
				expect(ends()).toEqual(["failed 1,3: no"]);
				ask(2);
			});

			it(`resumes both turns when the clock stepped back between their answers${when}`, async () => {
				const { first, second } = await shareCallId();
				answer(second, "x");
				setSystemTime(new Date(Date.now() - 60_000));
				answer(first, "x");
				restart();
				ask(1, 2);
				await run();
				expect(ends()).toHaveLength(1);
				expect(findTurnState(db, T, message(1))).toEqual({ outcome: "completed" });
				expect(findTurnState(db, T, message(2))).toEqual({ outcome: "completed" });
			});

			it(`fails both turns that share a result queued before the upgrade${when}`, async () => {
				unlabelled = true;
				const { first, second } = await shareCallId();
				answer(first, "x");
				answer(second, "x");
				restart();
				await run(failure, () => ask(1, 2));
				expect(ends()).toEqual(["failed 1,2: no"]);
			});
		}

		it("does not give a result queued before the upgrade to a call that has its own", () => {
			const [before, after] = [callTool(), callTool()];
			unlabelled = true;
			answer(before, "x");
			unlabelled = false;
			answer(after, "x");
			const resumed = (results: Array<{ callId: string; entryId?: string }>) =>
				findResumedCalls(db, T, results).map((call) => call.id);
			expect(resumed([{ callId: "x" }])).toEqual([before]);
			expect(resumed([{ callId: "x", entryId: after }])).toEqual([after]);
		});

		it("queues a repeated result once, also after it was taken and after a restart", async () => {
			const { first, second } = await shareCallId();
			answer(first, "x");
			answer(second, "x");
			answer(second, "x");
			await run({}, () => answer(first, "x"));
			expect(hasPending(db, T)).toBe(false);
			executor = newExecutor();
			answer(first, "x");
			answer(second, "x");
			expect(hasPending(db, T)).toBe(false);
		});

		it("does not resume a turn for an ID whose result it has already taken", async () => {
			send(1);
			const [a] = await runWithCalls("a", "b");
			answer(a, "a");
			send(2);
			await run();
			prune();
			send(3);
			const [reused] = await runWithCalls("a");
			answer(reused, "a");
			send(4);
			await run();
			expect(ends()).toEqual(["completed 3,4"]);
			expect(findTurnState(db, T, message(1))).toBe("running");
		});

		for (const restarted of [false, true]) {
			it(`remembers a message that joined a waiting turn${restarted ? " after a restart" : ""}`, async () => {
				send(1);
				const [a] = await runWithCalls("a", "b");
				if (restarted) executor = newExecutor();
				answer(a, "a");
				send(2);
				await run();
				expect(ends()).toEqual([]);
				executor = newExecutor();
				expect(findTurnState(db, T, message(2))).toBe("running");
				expect(findTurnState(db, T, message(1))).toBe("running");
				expect(findTurnState(db, T, message(3))).toBe("unknown");
			});
		}

		for (const drained of [false, true]) {
			it(`remembers a message that joined a turn whose next result is queued${drained ? " as the daemon drains" : ""}`, async () => {
				send(1);
				const [a, b, c] = await runWithCalls("a", "b", ...(drained ? [] : ["c"]));
				answer(a, "a");
				send(2);
				await run({}, () => {
					answer(b, "b");
					if (drained) executor.beginDrain();
				});
				expect(ends()).toEqual([]);
				const toCancel = () =>
					[...new Set(findWaitingTurnMessages(db, T).map((m) => m.client_seq))].sort();
				expect(toCancel()).toEqual([1, 2]);

				executor = newExecutor();
				expect(findTurnState(db, T, message(2))).toBe("running");
				expect(findTurnState(db, T, message(1))).toBe("running");
				expect(findTurnState(db, T, message(3))).toBe("unknown");
				expect(toCancel()).toEqual([1, 2]);
				if (c) answer(c, "c");
				await run(failure);
				expect(ends()).toEqual(["failed 2,1: no"]);
			});
		}

		for (const restarted of [false, true]) {
			it(`does not hold a later prompt for a call that a failed turn left${restarted ? ", after a restart" : ""}`, async () => {
				send(1);
				let first = "";
				await run(failure, () => {
					first = callTool("c1");
					callTool("c2");
				});
				if (restarted) executor = newExecutor();
				answer(first, "c1");
				send(2);
				await run();
				expect(ends()).toEqual(["failed 1: no", "completed 2"]);
			});
		}

		it("reads the same after a restart for any order of events", async () => {
			for (let seed = 1; seed <= 60; seed++) {
				db.run("DELETE FROM durable_work");
				executor = newExecutor();
				let state = seed;
				const pick = (n: number) => {
					state = (state * 48271) % 2147483647;
					return state % n;
				};
				const log: string[] = [];
				const open: Array<{ id: string; callId: string }> = [];
				let sent = 0;
				let made = 0;
				const answerOne = () => {
					const [call] = open.splice(pick(open.length || 1), 1);
					if (!call) return;
					log.push(`answer ${call.callId}`);
					// The clock can step back, and call IDs repeat.
					if (pick(3) === 0) setSystemTime(new Date(Date.now() - 5));
					answer(call.id, call.callId);
				};
				const sendOne = () => {
					log.push(`send ${++sent}`);
					send(sent);
				};
				const states = () =>
					Array.from({ length: sent }, (_, i) => {
						const found = findTurnState(db, T, message(i + 1));
						return typeof found === "string" ? found : found.outcome;
					});
				for (let step = 0; step < 12; step++) {
					if (pick(2)) sendOne();
					if (pick(2)) answerOne();
					let drained = false;
					const result = pick(5) ? {} : failure;
					await run(result, () => {
						log.push(result === failure ? "run fails" : "run");
						for (let n = made < 20 ? pick(4) : 0; n > 0; n--) {
							made++;
							const callId = `k${pick(4)}`;
							log.push(`call ${callId}`);
							open.push({ id: callTool(callId), callId });
						}
						if (pick(2)) answerOne();
						if (pick(4) === 0) sendOne();
						if (pick(3) > 0) return;
						log.push("drain");
						drained = true;
						executor.beginDrain();
					});
					if (!drained && pick(2)) continue;
					const before = states();
					log.push("restart");
					executor = newExecutor();
					expect({ seed, log, states: states() }).toEqual({ seed, log, states: before });
				}
			}
		});

		for (const restarted of [false, true]) {
			const when = restarted ? " after a restart" : "";
			it(`keeps a notification turn's other calls with a prompt claimed with one of its results${when} (#1010 item 6)`, async () => {
				enqueueNotification(db, T, { type: "notice" });
				const [a, b] = await runWithCalls("a", "b");
				if (restarted) executor = newExecutor();
				answer(a, "a");
				send(1);
				await run();
				expect(ends()).toEqual([]);
				executor = newExecutor();
				expect(findTurnState(db, T, message(1))).toBe("running");
				answer(b, "b");
				await run();
				expect(ends()).toEqual(["completed 1"]);
			});

			it(`leaves a failed or parked message alone on a later plain cancel${when} (#1010 item 7)`, async () => {
				send(1);
				await run(failure, () => callTool("c1"));
				send(2);
				await run({ outcome: "parked" }, () => callTool("c2"));
				send(3);
				await runWithCalls("c3");
				if (restarted) executor = newExecutor();
				const waiting = findWaitingTurnMessages(db, T);
				executor.cancel(T);
				cancelQueuedWork(db, T, { client_id: "c", last_seq: 3 }, waiting);
				const cancelled = [1, 2, 3].map((n) => isMessageCancelled(db, T, message(n)));
				expect(cancelled).toEqual([false, false, true]);
				executor = newExecutor();
				expect(findTurnState(db, T, message(1))).toMatchObject({ outcome: "failed" });
				expect(findTurnState(db, T, message(2))).toEqual({ outcome: "parked" });
			});
		}

		it("does not hold a later prompt for a failed turn's call after its message's row was pruned (#1010 item 5)", async () => {
			send(1);
			let first = "";
			await run(failure, () => {
				first = callTool("c1");
				callTool("c2");
			});
			prune();
			executor = newExecutor();
			answer(first, "c1");
			send(2);
			await run();
			expect(ends()).toEqual(["failed 1: no", "completed 2"]);
		});

		it("does not hold a later prompt for an upgraded call whose turn then failed (#1010 item 5)", async () => {
			send(1);
			const [c1, , c3] = await runWithCalls("c1", "c2", "c3");
			// Queued by a daemon that did not store what its turn had taken.
			db.run(
				"UPDATE durable_work SET payload = json_remove(payload, '$.turn_messages', '$.turn_key')",
			);
			executor = newExecutor();
			answer(c1, "c1");
			enqueueNotification(db, T, { type: "notice" });
			await run(failure);
			answer(c3, "c3");
			send(2);
			await run();
			expect(ends().at(-1)).toBe("completed 2");
			executor = newExecutor();
			expect(findTurnState(db, T, message(2))).toEqual({ outcome: "completed" });
		});

		it("holds a prompt's own answered result while another run's call is open (#947, #1010 item 4)", async () => {
			send(1);
			await runWithCalls("a");
			send(2);
			const [own] = await runWithCalls("b");
			answer(own, "b");
			expect(hasPending(db, T)).toBe(false);
			expect(findTurnState(db, T, message(2))).toBe("running");
		});
	});

	for (const other of [false, true]) {
		it(`reports a failed turn when the queue cannot be read as it ends${other ? ", with another waiting" : ""}`, async () => {
			if (other) {
				send(1);
				await runWithCalls("a");
			}
			send(2);
			const query = db.query;
			await executor.execute(T, async () => {
				acknowledgeBatch(db, claimPending(db, T, "site"));
				db.query = () => {
					throw new Error("disk I/O error");
				};
				return failure;
			});
			db.query = query;
			await run();
			expect(ends()).toEqual(["failed 2: no"]);
			if (other) expect(findTurnState(db, T, message(1))).toBe("running");
		});
	}

	it("warns when it cannot store how a turn ended", async () => {
		const warnings: string[] = [];
		const warn = (text: string) => warnings.push(text);
		executor = newExecutor(undefined, { ...logger, warn } as unknown as Logger);
		db.run(`CREATE TRIGGER refuse BEFORE UPDATE ON durable_work
			WHEN json_extract(NEW.payload, '$.turn_outcome') IS NOT NULL
			BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
		send(1);
		await run(failure);
		expect(ends()).toEqual(["failed 1: no"]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("disk full");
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

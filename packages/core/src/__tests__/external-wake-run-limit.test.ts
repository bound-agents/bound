import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { applySchema, awaitExternalWakeRun, readExternalWakeSend } from "../index";

// Step 7 (R-ET73): the time limit of a task or aux run stays on the starting host.

const logger = { warn: () => {} };

function setup(turnKind = "task", state = "accepted") {
	const db = new Database(":memory:");
	applySchema(db);
	db.run(
		"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES ('w-1', 't-1', ?, NULL, ?, 0, 'route', 'x', 'x')",
		[turnKind, state],
	);
	return db;
}

const answer = (db: Database, status = "ok", acceptedAt = new Date().toISOString()) =>
	db.run(
		"UPDATE external_wake_sends SET state = 'result_received', answer_kind = 'result', turn_id = 'turn-1', answer_status = ?, modified_at = ? WHERE wake_id = 'w-1'",
		[status, acceptedAt],
	);

const stateOf = (db: Database) => readExternalWakeSend(db, "w-1")?.state;

function stopper(result: boolean | "hang", onCall?: () => void) {
	const calls: Array<{ threadId: string; routeSiteId: string | null; wakeId: string }> = [];
	const requestStop = (target: {
		threadId: string;
		routeSiteId: string | null;
		wakeId: string;
	}) => {
		calls.push(target);
		onCall?.();
		return result === "hang" ? new Promise<boolean>(() => {}) : Promise.resolve(result);
	};
	return { calls, requestStop };
}

const base = { leaderLive: () => true, pollMs: 1, stopWaitMs: 200 };

describe("awaitExternalWakeRun", () => {
	it("returns an answer that arrives before the limit and asks no stop", async () => {
		const db = setup();
		const stop = stopper(true);
		const waiting = awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 60_000,
			requestStop: stop.requestStop,
		});
		answer(db);
		expect((await waiting).outcome).toBe("result");
		expect(stop.calls).toHaveLength(0);
		expect(stateOf(db)).toBe("result_received");
	});

	it("asks the route host to stop at the limit and reports a confirmed stop as timed out", async () => {
		const db = setup();
		const stop = stopper(true);
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 20,
			requestStop: stop.requestStop,
		});
		expect(outcome).toEqual({ outcome: "timed_out" });
		expect(stop.calls).toEqual([{ threadId: "t-1", routeSiteId: "route", wakeId: "w-1" }]);
		expect(stateOf(db)).toBe("stopped");
	});

	it("reports an unconfirmed stop as interrupted", async () => {
		const db = setup();
		const stop = stopper(false);
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 20,
			requestStop: stop.requestStop,
		});
		expect(outcome).toEqual({ outcome: "interrupted" });
		expect(stateOf(db)).toBe("interrupted");
	});

	it("waits for the stop's answer only for stopWaitMs", async () => {
		const db = setup();
		const stop = stopper("hang");
		const started = Date.now();
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			stopWaitMs: 30,
			deadline: Date.now() + 10,
			requestStop: stop.requestStop,
		});
		expect(outcome).toEqual({ outcome: "interrupted" });
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(stateOf(db)).toBe("interrupted");
	});

	it("treats a stop that throws as unconfirmed", async () => {
		const db = setup();
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 10,
			requestStop: () => Promise.reject(new Error("boom")),
		});
		expect(outcome).toEqual({ outcome: "interrupted" });
	});

	it("lets an answer accepted while the stop was asked win", async () => {
		const db = setup();
		const stop = stopper(true, () => answer(db));
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 10,
			requestStop: stop.requestStop,
		});
		expect(outcome.outcome).toBe("result");
		expect(stateOf(db)).toBe("result_received");
	});

	it("does not stop a turn whose answer came in time but whose final message is still syncing", async () => {
		const db = setup();
		answer(db);
		db.run("UPDATE external_wake_sends SET final_message_id = 'm-1' WHERE wake_id = 'w-1'");
		const stop = stopper(true);
		const waiting = awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			messageWaitMs: 50,
			deadline: Date.now() + 5,
			requestStop: stop.requestStop,
		});
		expect((await waiting).outcome).toBe("interrupted");
		expect(stop.calls).toHaveLength(0);
		expect(stateOf(db)).toBe("result_received");
	});

	it("sends the caller's own stop the same way and reports it as stopped", async () => {
		const db = setup();
		const stop = stopper(true);
		const cancel = new AbortController();
		const waiting = awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 60_000,
			stopSignal: cancel.signal,
			requestStop: stop.requestStop,
		});
		cancel.abort();
		expect(await waiting).toEqual({ outcome: "stopped" });
		expect(stop.calls).toHaveLength(1);
		expect(stateOf(db)).toBe("stopped");
	});

	it("leaves the turn running when the starting host only releases the waiter (restart)", async () => {
		const db = setup();
		const stop = stopper(true);
		const release = new AbortController();
		const waiting = awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 60_000,
			releaseSignal: release.signal,
			requestStop: stop.requestStop,
		});
		release.abort();
		expect(await waiting).toEqual({ outcome: "aborted" });
		expect(stop.calls).toHaveLength(0);
		expect(stateOf(db)).toBe("accepted");
	});

	it("never asks a second stop for a record already settled", async () => {
		const db = setup("task", "stopped");
		const stop = stopper(true);
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() - 1,
			requestStop: stop.requestStop,
		});
		expect(outcome).toEqual({ outcome: "stopped" });
		expect(stop.calls).toHaveLength(0);
	});

	it("settles a wake that never left as stopped without asking the route host", async () => {
		const db = setup("task", "queued");
		const stop = stopper(true);
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 5,
			requestStop: stop.requestStop,
		});
		expect(outcome).toEqual({ outcome: "timed_out" });
		expect(stop.calls).toHaveLength(0);
		expect(stateOf(db)).toBe("stopped");
	});

	it("gives a message turn no time limit", async () => {
		const db = setup("message");
		const stop = stopper(true);
		const waiting = awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() - 1,
			requestStop: stop.requestStop,
		});
		let settled = false;
		waiting.then(() => {
			settled = true;
		});
		const until = Date.now() + 100;
		while (Date.now() < until && !settled) await Bun.sleep(5);
		expect(settled).toBe(false);
		answer(db);
		expect((await waiting).outcome).toBe("result");
		expect(stop.calls).toHaveLength(0);
	});

	it("bounds the final-message wait from the answer's acceptance, even when the limit fires during it", async () => {
		const db = setup();
		answer(db);
		db.run("UPDATE external_wake_sends SET final_message_id = 'm-1' WHERE wake_id = 'w-1'");
		const started = Date.now();
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			pollMs: 5,
			messageWaitMs: 400,
			deadline: Date.now() + 300,
			requestStop: stopper(true).requestStop,
		});
		expect(outcome.outcome).toBe("interrupted");
		// One window of 400 ms from acceptance, not a fresh one after the limit (about 700 ms).
		expect(Date.now() - started).toBeLessThan(600);
	});

	it("counts the final-message window from the stored acceptance time", async () => {
		const db = setup();
		answer(db, "ok", new Date(Date.now() - 10 * 60 * 1000).toISOString());
		db.run("UPDATE external_wake_sends SET final_message_id = 'm-1' WHERE wake_id = 'w-1'");
		const started = Date.now();
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 60_000,
			requestStop: stopper(true).requestStop,
		});
		expect(outcome.outcome).toBe("interrupted");
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	it("reports the stop when the stopped turn's aborted answer arrives before the confirmation", async () => {
		const db = setup();
		const stop = stopper(true, () => answer(db, "aborted"));
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 10,
			requestStop: stop.requestStop,
		});
		expect(outcome).toEqual({ outcome: "timed_out" });
		expect(stop.calls).toHaveLength(1);
	});

	it("reports the caller's stop when the aborted answer arrives before the confirmation", async () => {
		const db = setup();
		const cancel = new AbortController();
		const stop = stopper(true, () => answer(db, "aborted"));
		const waiting = awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 60_000,
			stopSignal: cancel.signal,
			requestStop: stop.requestStop,
		});
		cancel.abort();
		expect(await waiting).toEqual({ outcome: "stopped" });
	});

	it("reports the stop when the aborted answer arrives after the confirmation", async () => {
		const db = setup();
		const stop = stopper(true);
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 10,
			requestStop: stop.requestStop,
		});
		answer(db, "aborted");
		expect(outcome).toEqual({ outcome: "timed_out" });
	});

	it("keeps a turn aborted for another reason interrupted", async () => {
		const db = setup();
		const stop = stopper(true);
		const waiting = awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 60_000,
			requestStop: stop.requestStop,
		});
		answer(db, "aborted");
		expect(await waiting).toEqual({ outcome: "interrupted" });
		expect(stop.calls).toHaveLength(0);
	});

	it("asks the route host once when its settle CAS is lost", async () => {
		const db = setup();
		db.run("CREATE TABLE lost (n INTEGER)");
		db.run("INSERT INTO lost VALUES (0)");
		db.run(
			`CREATE TRIGGER lose_once BEFORE UPDATE OF state ON external_wake_sends
			 WHEN NEW.state = 'stopped' AND (SELECT n FROM lost) = 0
			 BEGIN UPDATE lost SET n = 1; SELECT RAISE(IGNORE); END`,
		);
		const stop = stopper(true);
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 10,
			requestStop: stop.requestStop,
		});
		expect(db.query("SELECT n FROM lost").get()).toEqual({ n: 1 });
		expect(outcome).toEqual({ outcome: "timed_out" });
		expect(stop.calls).toHaveLength(1);
	});

	it("removes its listeners from the caller's signals when it returns", async () => {
		const db = setup();
		const removed: string[] = [];
		const spy = (signal: AbortSignal, name: string) => {
			const original = signal.removeEventListener.bind(signal);
			signal.removeEventListener = ((type: string, ...rest: [never]) => {
				removed.push(`${name}:${type}`);
				original(type, ...rest);
			}) as AbortSignal["removeEventListener"];
			return signal;
		};
		const waiting = awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 60_000,
			stopSignal: spy(new AbortController().signal, "stop"),
			releaseSignal: spy(new AbortController().signal, "release"),
			requestStop: stopper(true).requestStop,
		});
		answer(db);
		expect((await waiting).outcome).toBe("result");
		expect(removed).toEqual(expect.arrayContaining(["stop:abort", "release:abort"]));
	});

	it("treats a truthy answer that is not true as unconfirmed", async () => {
		const db = setup();
		const outcome = await awaitExternalWakeRun(db, "w-1", "me", logger, {
			...base,
			deadline: Date.now() + 10,
			requestStop: () => Promise.resolve("yes" as unknown as boolean),
		});
		expect(outcome).toEqual({ outcome: "interrupted" });
		expect(stateOf(db)).toBe("interrupted");
	});
});

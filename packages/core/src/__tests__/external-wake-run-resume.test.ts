import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { ExternalWakeUnstartedAsker } from "../external-wake-answers";
import { awaitRunExternalWake, startOrResumeRunExternalWake } from "../external-wake-run-resume";
import {
	markExternalWakeOutcomeTaken,
	queueExternalWake,
	readExternalWakeSend,
	retireRunExternalWakes,
} from "../external-wake-sends";
import { createCoreTestDb } from "./test-database";

let db: Database;
const ROUTE = "route-host";
const SITE = "start-host";
const GATE = { hubSiteId: null, minVersion: "0.0.391" };
const logger = { info() {}, warn() {}, error() {}, debug() {} };

beforeEach(() => {
	db = createCoreTestDb();
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, 0, 1)",
		[ROUTE, ROUTE, "0.0.391", new Date().toISOString()],
	);
});

const queue = (
	id: string,
	opts: {
		deadline?: string | null;
		expiresAt?: string;
		owner?: string;
		kind?: "task" | "aux";
	} = {},
) => {
	expect(
		queueExternalWake(
			db,
			{
				id,
				target_site_id: ROUTE,
				kind: "notify_wakeup",
				payload: JSON.stringify({ thread_id: "t-1" }),
				idempotency_key: `notify:${id}`,
				expires_at: opts.expiresAt ?? new Date(Date.now() + 60_000).toISOString(),
			},
			{
				thread_id: "t-1",
				turn_kind: opts.kind ?? "aux",
				owner_id: opts.owner ?? "seed-1",
				run_deadline_at: opts.deadline ?? null,
			},
			GATE,
		),
	).toBe(true);
	db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [id]);
};

const answer = (id: string) =>
	db.run(
		"UPDATE external_wake_sends SET state = 'result_received', answer_kind = 'result', turn_id = 'turn-1', answer_status = 'ok', modified_at = ? WHERE wake_id = ?",
		[new Date().toISOString(), id],
	);

const until = async (cond: () => boolean) => {
	const stop = Date.now() + 5_000;
	while (!cond()) {
		if (Date.now() > stop) throw new Error("condition not met");
		await new Promise((r) => setTimeout(r, 5));
	}
};

const base = (stops: string[]) => ({
	leaderLive: () => true,
	pollMs: 5,
	requestStop: async ({ wakeId }: { wakeId: string }) => {
		stops.push(wakeId);
		return true;
	},
});

describe("step 9 S3: guard against a second wake", () => {
	it("resumes the run's existing wake and never builds a second one", () => {
		queue("w-1");
		let built = 0;
		const r = startOrResumeRunExternalWake(db, "aux", "seed-1", () => {
			built++;
			return "new";
		});
		expect(built).toBe(0);
		expect(r).toMatchObject({ resumed: { wake_id: "w-1" } });
	});

	it("builds when the run has no wake, or only one whose outcome was taken", async () => {
		let built = 0;
		expect(startOrResumeRunExternalWake(db, "task", "task-1", () => ++built)).toEqual({
			built: 1,
		});
		queue("w-1", { owner: "task-1", kind: "task" });
		answer("w-1");
		await awaitRunExternalWake(db, "w-1", SITE, logger, base([]));
		markExternalWakeOutcomeTaken(db, "w-1");
		expect(startOrResumeRunExternalWake(db, "task", "task-1", () => ++built)).toEqual({
			built: 2,
		});
	});

	it("an outcome returned but not yet marked (crash before the run ended) is resumed, never rebuilt", async () => {
		queue("w-1", { owner: "task-1", kind: "task" });
		answer("w-1");
		expect((await awaitRunExternalWake(db, "w-1", SITE, logger, base([]))).outcome).toBe("result");
		expect(readExternalWakeSend(db, "w-1")?.outcome_taken_at).toBeNull();
		let built = 0;
		const r = startOrResumeRunExternalWake(db, "task", "task-1", () => ++built);
		expect(built).toBe(0);
		expect(r).toMatchObject({ resumed: { wake_id: "w-1", state: "result_received" } });
	});

	it("marking joins the caller's transaction and rolls back with it", () => {
		queue("w-1", { owner: "task-1", kind: "task" });
		answer("w-1");
		expect(() =>
			db.transaction(() => {
				expect(markExternalWakeOutcomeTaken(db, "w-1")).toBe(true);
				throw new Error("crash before the run's end commits");
			})(),
		).toThrow();
		expect(readExternalWakeSend(db, "w-1")?.outcome_taken_at).toBeNull();
		expect(startOrResumeRunExternalWake(db, "task", "task-1", () => 0)).toMatchObject({
			resumed: { wake_id: "w-1" },
		});
		db.transaction(() => {
			markExternalWakeOutcomeTaken(db, "w-1");
		})();
		expect(readExternalWakeSend(db, "w-1")?.outcome_taken_at).not.toBeNull();
	});
});

describe("step 9 S3: older records of one owner never resurface", () => {
	it("a refused wake before a redirect is retired when the new one is queued", () => {
		queue("w-1", { owner: "task-1", kind: "task" });
		db.run("UPDATE external_wake_sends SET state = 'refused' WHERE wake_id = 'w-1'");
		queue("w-2", { owner: "task-1", kind: "task" });
		expect(readExternalWakeSend(db, "w-1")?.outcome_taken_at).not.toBeNull();
		expect(readExternalWakeSend(db, "w-2")?.outcome_taken_at).toBeNull();
		answer("w-2");
		markExternalWakeOutcomeTaken(db, "w-2");
		let built = 0;
		expect(startOrResumeRunExternalWake(db, "task", "task-1", () => ++built)).toEqual({
			built: 1,
		});
	});

	it("leaves an older unsettled record and another owner's or kind's records alone", () => {
		queue("w-1", { owner: "task-1", kind: "task" });
		queue("o-1", { owner: "task-2", kind: "task" });
		queue("a-1", { owner: "task-1", kind: "aux" });
		db.run("UPDATE external_wake_sends SET state = 'stale' WHERE wake_id IN ('o-1', 'a-1')");
		queue("w-2", { owner: "task-1", kind: "task" });
		expect(readExternalWakeSend(db, "w-1")?.outcome_taken_at).toBeNull();
		expect(readExternalWakeSend(db, "o-1")?.outcome_taken_at).toBeNull();
		expect(readExternalWakeSend(db, "a-1")?.outcome_taken_at).toBeNull();
	});

	it("two occurrences of one task: the second never takes what the first left", async () => {
		// Occurrence 1: a stale wake, rebuilt, the rebuild answered and taken.
		queue("w-1", { owner: "task-1", kind: "task" });
		db.run("UPDATE external_wake_sends SET state = 'stale' WHERE wake_id = 'w-1'");
		queue("w-2", { owner: "task-1", kind: "task" });
		answer("w-2");
		await awaitRunExternalWake(db, "w-2", SITE, logger, base([]));
		db.transaction(() => {
			markExternalWakeOutcomeTaken(db, "w-2");
		})();
		// Occurrence 2 builds afresh.
		let built = 0;
		expect(startOrResumeRunExternalWake(db, "task", "task-1", () => ++built)).toEqual({
			built: 1,
		});
	});

	it("a run ended by cancellation retires its settled records; an unsettled one is reported", () => {
		queue("w-1", { owner: "task-1", kind: "task" });
		expect(db.transaction(() => retireRunExternalWakes(db, "task", "task-1"))()).toEqual({
			retired: 0,
			unsettled: ["w-1"],
		});
		expect(startOrResumeRunExternalWake(db, "task", "task-1", () => 0)).toMatchObject({
			resumed: { wake_id: "w-1" },
		});
		db.run("UPDATE external_wake_sends SET state = 'stopped' WHERE wake_id = 'w-1'");
		expect(db.transaction(() => retireRunExternalWakes(db, "task", "task-1"))()).toEqual({
			retired: 1,
			unsettled: [],
		});
		let built = 0;
		expect(startOrResumeRunExternalWake(db, "task", "task-1", () => ++built)).toEqual({
			built: 1,
		});
	});

	it("retiring rolls back with the finishing transaction", () => {
		queue("w-1", { owner: "task-1", kind: "task" });
		db.run("UPDATE external_wake_sends SET state = 'interrupted' WHERE wake_id = 'w-1'");
		expect(() =>
			db.transaction(() => {
				retireRunExternalWakes(db, "task", "task-1");
				throw new Error("crash");
			})(),
		).toThrow();
		expect(readExternalWakeSend(db, "w-1")?.outcome_taken_at).toBeNull();
	});
});

describe("step 9 S3: resume the wait with the stored deadline", () => {
	it("waits with the time that remains and takes an answer that arrives", async () => {
		queue("w-1", { deadline: new Date(Date.now() + 10_000).toISOString() });
		const stops: string[] = [];
		const waiting = awaitRunExternalWake(db, "w-1", SITE, logger, base(stops));
		answer("w-1");
		expect((await waiting).outcome).toBe("result");
		expect(stops).toEqual([]);
		expect(readExternalWakeSend(db, "w-1")?.outcome_taken_at).toBeNull();
	});

	it("logs an unreadable stored deadline and waits without a limit", async () => {
		queue("w-1", { deadline: "not-a-date" });
		const warned: unknown[] = [];
		const release = new AbortController();
		const stops: string[] = [];
		const waiting = awaitRunExternalWake(
			db,
			"w-1",
			SITE,
			{ ...logger, warn: (_m: string, c?: unknown) => warned.push(c) },
			{ ...base(stops), releaseSignal: release.signal },
		);
		await new Promise((r) => setTimeout(r, 20));
		release.abort();
		expect((await waiting).outcome).toBe("aborted");
		expect(stops).toEqual([]);
		expect(warned).toEqual([{ wakeId: "w-1", runDeadlineAt: "not-a-date" }]);
	});

	it("a deadline that passed while the host was down takes the stop path at once", async () => {
		queue("w-1", { deadline: new Date(Date.now() - 1_000).toISOString() });
		const stops: string[] = [];
		const outcome = await awaitRunExternalWake(db, "w-1", SITE, logger, base(stops));
		expect(outcome.outcome).toBe("timed_out");
		expect(stops).toEqual(["w-1"]);
		expect(readExternalWakeSend(db, "w-1")?.state).toBe("stopped");
	});

	it("an answer that arrived meanwhile wins over the passed deadline", async () => {
		queue("w-1", { deadline: new Date(Date.now() - 1_000).toISOString() });
		answer("w-1");
		const stops: string[] = [];
		expect((await awaitRunExternalWake(db, "w-1", SITE, logger, base(stops))).outcome).toBe(
			"result",
		);
		expect(stops).toEqual([]);
	});

	it("a released wait leaves the record for the restarted host", async () => {
		queue("w-1");
		const release = new AbortController();
		const waiting = awaitRunExternalWake(db, "w-1", SITE, logger, {
			...base([]),
			releaseSignal: release.signal,
		});
		release.abort();
		expect((await waiting).outcome).toBe("aborted");
		expect(readExternalWakeSend(db, "w-1")).toMatchObject({
			state: "accepted",
			outcome_taken_at: null,
		});
	});

	it("a release during the final-message wait leaves the outcome for the restarted run", async () => {
		queue("w-1", { owner: "task-1", kind: "task" });
		answer("w-1");
		db.run("UPDATE external_wake_sends SET final_message_id = 'm-final' WHERE wake_id = 'w-1'");
		const release = new AbortController();
		const waiting = awaitRunExternalWake(db, "w-1", SITE, logger, {
			...base([]),
			releaseSignal: release.signal,
		});
		await new Promise((r) => setTimeout(r, 20));
		release.abort();
		expect((await waiting).outcome).toBe("aborted");
		expect(readExternalWakeSend(db, "w-1")).toMatchObject({
			state: "result_received",
			outcome_taken_at: null,
		});
		// The restarted run resumes the same wake and takes the result once the message syncs.
		const r = startOrResumeRunExternalWake(db, "task", "task-1", () => "new");
		expect(r).toMatchObject({ resumed: { wake_id: "w-1" } });
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m-final', 't-1', 'assistant', 'done', 'x', 'x', ?, 0)",
			[ROUTE],
		);
		const outcome = await awaitRunExternalWake(db, "w-1", SITE, logger, base([]));
		expect(outcome).toMatchObject({
			outcome: "result",
			message: { state: "present", text: "done" },
		});
	});
});

describe("step 9 S3: a dead-lettered accepted wake does not wait forever", () => {
	const expired = () => new Date(Date.now() - 1_000).toISOString();

	it("a confirmed void ends the run interrupted", async () => {
		queue("w-1", { expiresAt: expired() });
		const asked: string[] = [];
		const outcome = await awaitRunExternalWake(db, "w-1", SITE, logger, {
			...base([]),
			probeCheckMs: 5,
			probe: async ({ wakeId }) => {
				asked.push(wakeId);
				return "void";
			},
		});
		expect(outcome.outcome).toBe("interrupted");
		expect(asked).toEqual(["w-1"]);
		expect(readExternalWakeSend(db, "w-1")?.state).toBe("interrupted");
	});

	it("a running turn is left alone, asked at most once per interval, one in flight", async () => {
		queue("w-1", { expiresAt: expired() });
		const asked: string[] = [];
		const release = new AbortController();
		let inFlight = 0;
		let maxInFlight = 0;
		const waiting = awaitRunExternalWake(db, "w-1", SITE, logger, {
			...base([]),
			releaseSignal: release.signal,
			probeCheckMs: 5,
			probe: async ({ wakeId }) => {
				asked.push(wakeId);
				maxInFlight = Math.max(maxInFlight, ++inFlight);
				await new Promise((r) => setTimeout(r, 30));
				inFlight--;
				return "running";
			},
		});
		await until(() => asked.length === 1 && inFlight === 0);
		await new Promise((r) => setTimeout(r, 40));
		release.abort();
		expect((await waiting).outcome).toBe("aborted");
		expect(asked).toEqual(["w-1"]);
		expect(maxInFlight).toBe(1);
		expect(readExternalWakeSend(db, "w-1")?.state).toBe("accepted");
	});

	it("an answer stored meanwhile wins over the void", async () => {
		queue("w-1", { expiresAt: expired() });
		const outcome = await awaitRunExternalWake(db, "w-1", SITE, logger, {
			...base([]),
			probeCheckMs: 5,
			probe: async () => {
				answer("w-1");
				return "void";
			},
		});
		expect(outcome.outcome).toBe("result");
	});

	it("never asks about a wake that has not expired", async () => {
		queue("w-1");
		const asked: string[] = [];
		const release = new AbortController();
		const waiting = awaitRunExternalWake(db, "w-1", SITE, logger, {
			...base([]),
			releaseSignal: release.signal,
			probeCheckMs: 5,
			probe: async ({ wakeId }) => {
				asked.push(wakeId);
				return "void";
			},
		});
		await new Promise((r) => setTimeout(r, 30));
		release.abort();
		await waiting;
		expect(asked).toEqual([]);
	});

	it("one question in flight per wake even with no rate limit", async () => {
		queue("w-1", { expiresAt: expired() });
		const entry = readExternalWakeSend(db, "w-1");
		if (!entry) throw new Error("no entry");
		let calls = 0;
		let finish: (a: "running") => void = () => {};
		const probe = () => {
			calls++;
			return new Promise<"running">((r) => (finish = r));
		};
		const asker = new ExternalWakeUnstartedAsker(db, SITE, logger, 0);
		asker.ask(probe, entry);
		asker.ask(probe, entry);
		expect(calls).toBe(1);
		finish("running");
		await new Promise((r) => setTimeout(r, 10));
		asker.ask(probe, entry);
		expect(calls).toBe(2);
		finish("running");
		await new Promise((r) => setTimeout(r, 10));
	});

	it("a question that returns after the database closed does not throw", async () => {
		queue("w-1", { expiresAt: expired() });
		const entry = readExternalWakeSend(db, "w-1");
		if (!entry) throw new Error("no entry");
		let finish: (a: "running") => void = () => {};
		const asker = new ExternalWakeUnstartedAsker(db, SITE, logger, 0);
		asker.ask(() => new Promise((r) => (finish = r)), entry);
		db.close();
		finish("running");
		await new Promise((r) => setTimeout(r, 20));
		db = createCoreTestDb();
	});
});

/**
 * #1085 S5g: a message turn's external-turn hook. No owner, no limit, no stop signal; a
 * user's cancel names the wake for the thread_cancel forwarder; drain releases the wait.
 */

import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { assembleContext, frozenClock } from "@bound/agent";
import { applyMetricsSchema, applySchema, insertDurableWork, insertMessage } from "@bound/core";
import { HLC_ZERO } from "@bound/shared";
import { createExternalTurnDeps } from "../external-turn-deps";
import { createMessageExternalTurn } from "../message-external-turn";

const SITE = "site-a";
const ROUTE_ID = "route:antigravity:m";

function setup(minVersion?: string | null) {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('route', 'route', '0.0.391', ?, 0, 1)",
		[new Date().toISOString()],
	);
	const deps = createExternalTurnDeps({
		db,
		siteId: SITE,
		hubSiteId: undefined,
		...(minVersion !== undefined && { minVersion }),
	});
	const forwarded: unknown[][] = [];
	deps.attachForwarder(async (...args) => {
		forwarded.push(args);
		return [];
	});
	const logger = { debug() {}, info() {}, warn() {}, error() {} };
	let forRuns = 0;
	const forRun = deps.forRun.bind(deps);
	deps.forRun = (s) => {
		forRuns++;
		return forRun(s);
	};
	const make = (threadId: string) =>
		createMessageExternalTurn({
			deps,
			db,
			siteId: SITE,
			logger,
			threadId,
			ownerUserId: "u",
			triggerMessageIds: ["m1"],
			fileReadScope: ["u"],
			pollMs: 20,
		});
	return { db, deps, make, forwarded, forRuns: () => forRuns };
}

function runInput(db: Database, threadId: string, callers: unknown[] = []) {
	return {
		resolution: {} as never,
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
				agent: { kind: "main" },
				tools: [{ name: "memory" }],
				nowMs,
				confirmedWatermark: HLC_ZERO,
			} as never;
		},
	};
}

const wakes = (db: Database) =>
	db
		.query(
			"SELECT wake_id, thread_id, turn_kind, owner_id, state, run_deadline_at, outcome_taken_at FROM external_wake_sends ORDER BY rowid",
		)
		.all() as Array<Record<string, string | null>>;

async function until(cond: () => boolean, ms = 3000) {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("until timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}

function answer(db: Database, threadId: string, wakeId: string, status = "ok") {
	const final = insertMessage(
		db,
		{ threadId, role: "assistant", content: "routed reply", hostOrigin: "route" },
		"route",
	);
	db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [wakeId]);
	insertDurableWork(db, {
		id: `answer-${wakeId}`,
		target_site_id: SITE,
		kind: "result",
		payload: JSON.stringify({ wake_id: wakeId, turn_id: "t1", status, final_message_id: final }),
		idempotency_key: `response:answer-${wakeId}`,
		ref_id: wakeId,
		source_site: "route",
	});
}

/** The route host refuses the wake: `stale` asks for a rebuild, anything else a redirect. */
function refuse(db: Database, wakeId: string, reason?: "stale") {
	db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [wakeId]);
	insertDurableWork(db, {
		id: `refusal-${wakeId}`,
		target_site_id: SITE,
		kind: "error",
		payload: JSON.stringify({
			error: "refused",
			retriable: false,
			code: "external_wake_refused",
			...(reason && { reason }),
		}),
		idempotency_key: `response:refusal-${wakeId}`,
		ref_id: wakeId,
		source_site: "route",
	});
}

/** The run input, draining `deps` on its `drainOn`th assembly (before that wake is queued). */
function drainingInput(
	db: Database,
	threadId: string,
	drain: () => void,
	drainOn: number,
	redirected = false,
) {
	const input = runInput(db, threadId);
	let n = 0;
	const assemble = input.assemble;
	return {
		...input,
		redirected,
		assemble: (caller: Record<string, unknown>) => {
			if (++n === drainOn) drain();
			return assemble(caller);
		},
	};
}

describe("message external turn (#1085 S5g)", () => {
	it("the shipped gate admits, but refuses the 0.0.391 route host (below 0.0.399)", () => {
		const { make } = setup();
		const hook = make("t").hook(() => {});
		expect(hook.admits()).toBe(true);
		expect(hook.pathSupported("route")).toBe(false);
	});

	it("with a null minimum admits nothing and never calls forRun", () => {
		const { make, forRuns } = setup(null);
		const turn = make("t");
		const hook = turn.hook(() => {});
		expect(hook.admits()).toBe(false);
		expect(hook.pathSupported("route")).toBe(false);
		expect(hook.resume).toBeUndefined();
		expect(turn.stopScope()).toBeNull();
		expect(forRuns()).toBe(0);
	});

	it("with an injected minimum sends one message wake (no owner, no limit) and returns its result", async () => {
		const { db, make } = setup("0.0.1");
		const callers: Array<Record<string, unknown>> = [];
		const run = make("t")
			.hook()
			.run(runInput(db, "t", callers));
		await until(() => wakes(db).length === 1);
		const [w] = wakes(db);
		expect(w).toMatchObject({ turn_kind: "message", owner_id: null, run_deadline_at: null });
		answer(db, "t", w?.wake_id as string);
		const r = await run;
		expect(r.kind).toBe("result");
		expect(wakes(db)).toHaveLength(1);
		expect(callers[0]).toMatchObject({
			triggers: [{ message_id: "m1" }],
			triggerCount: 1,
			ownerUserId: "u",
			fileReadScope: ["u"],
		});
	});

	it("names only its own waiting wake for a user's cancel; another thread is untouched", async () => {
		const { db, make } = setup("0.0.1");
		const a = make("ta");
		const b = make("tb");
		const runA = a.hook().run(runInput(db, "ta"));
		await until(() => wakes(db).length === 1);
		const wakeId = wakes(db)[0]?.wake_id as string;
		expect(a.stopScope()).toEqual({ wakeId, targetSiteId: "route" });
		expect(b.stopScope()).toBeNull();
		answer(db, "ta", wakeId, "aborted");
		const r = await runA;
		// The route host's stopped turn ends the wait; nothing is waiting afterwards.
		expect(r.kind).toBe("interrupted");
		expect(a.stopScope()).toBeNull();
	});

	it("a drain releases the wait and leaves the send record as it was", async () => {
		const { db, deps, make } = setup("0.0.1");
		const turn = make("t");
		const run = turn.hook().run(runInput(db, "t"));
		await until(() => wakes(db).length === 1);
		const before = wakes(db)[0];
		expect(turn.sent()).toBe(true);
		deps.drain();
		const r = await run;
		expect(r.kind).toBe("released");
		expect(r.take).toBeNull();
		expect(wakes(db)[0]).toEqual(before as never);
		// Still unsettled, but nothing here waits on it: a cancel has nothing to stop.
		expect(turn.stopScope()).toBeNull();
	});

	it("feeds the watchdog on progress only, never on idle polls", async () => {
		const { db, deps, make } = setup("0.0.1");
		let fed = 0;
		const run = make("t")
			.hook(() => fed++)
			.run(runInput(db, "t"));
		await until(() => fed >= 1);
		// Idle: many polls, nothing changes.
		await new Promise((r) => setTimeout(r, 200));
		expect(fed).toBe(1);
		db.run("UPDATE hosts SET modified_at = ? WHERE site_id = 'route'", [
			new Date(Date.now() + 1000).toISOString(),
		]);
		await until(() => fed === 2);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		await until(() => fed === 3);
		await new Promise((r) => setTimeout(r, 200));
		expect(fed).toBe(3);
		deps.close();
		expect((await run).kind).toBe("released");
	});

	it("a stale wake then a drain before the rebuild: sent() is false, the turn never ran", async () => {
		const { db, deps, make } = setup("0.0.1");
		const turn = make("t");
		const run = turn.hook().run(drainingInput(db, "t", () => deps.drain(), 2));
		await until(() => wakes(db).length === 1);
		refuse(db, wakes(db)[0]?.wake_id as string, "stale");
		const r = await run;
		expect(r.kind).toBe("released");
		expect(wakes(db).map((w) => w.state)).toEqual(["stale"]);
		expect(turn.sent()).toBe(false);
	});

	it("a refused wake then a drain before the redirect: sent() is false, the turn never ran", async () => {
		const { db, deps, make } = setup("0.0.1");
		const turn = make("t");
		const hook = turn.hook();
		const first = hook.run(runInput(db, "t"));
		await until(() => wakes(db).length === 1);
		const wakeId = wakes(db)[0]?.wake_id as string;
		refuse(db, wakeId);
		const r1 = await first;
		expect(r1.kind).toBe("redirect");
		const r2 = await hook.run({
			...drainingInput(db, "t", () => deps.drain(), 1, true),
			redirectedFrom: r1.take ?? undefined,
		});
		expect(r2.kind).toBe("released");
		expect(wakes(db).map((w) => w.state)).toEqual(["refused"]);
		expect(turn.sent()).toBe(false);
	});

	it("ends `stale` after a second stale, and `cancelled` only after a forwarded stop", async () => {
		const { db, make } = setup("0.0.1");
		const stale = make("ts");
		const staleRun = stale.hook().run(runInput(db, "ts"));
		await until(() => wakes(db).length === 1);
		refuse(db, wakes(db)[0]?.wake_id as string, "stale");
		await until(() => wakes(db).length === 2);
		refuse(db, wakes(db)[1]?.wake_id as string, "stale");
		expect(await staleRun).toMatchObject({ kind: "failed", reason: "stale" });
		expect(stale.endedAs()).toBe("stale");

		for (const forwarded of [false, true]) {
			const threadId = `t-${forwarded}`;
			const turn = make(threadId);
			const run = turn.hook().run(runInput(db, threadId));
			await until(() => wakes(db).some((w) => w.thread_id === threadId));
			const scope = turn.stopScope();
			if (forwarded && scope) turn.markStopForwarded(scope.wakeId);
			answer(db, threadId, scope?.wakeId as string, "aborted");
			expect((await run).kind).toBe("interrupted");
			expect(turn.endedAs()).toBe(forwarded ? "cancelled" : null);
		}
	});
});

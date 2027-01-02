import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, createDatabase, readExternalWakeTurn } from "@bound/core";
import {
	createExternalWakeEvictionProbe,
	createPeerExternalWakeProbeAsker,
	decideFromProbeAnswer,
	parseTaskExternalWakeMark,
} from "../external-wake-eviction";

// #1085 R-ET178 to R-ET184, R-ET200: the evicting host's question before it evicts a task
// whose record carries an external wake mark.

const SITE = "evictor";
const ROUTE = "route";
let db: Database;

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
});

const mark = (routeSiteId = ROUTE) => ({ wakeId: "w1", routeSiteId });

function probe(opts: { askPeer?: () => Promise<unknown>; asked?: string[] }) {
	return createExternalWakeEvictionProbe({
		db,
		siteId: SITE,
		askPeer: async (input) => {
			opts.asked?.push(input.routeSiteId);
			return opts.askPeer ? opts.askPeer() : { status: "running" };
		},
	});
}

describe("parseTaskExternalWakeMark", () => {
	it("reads the wake and route host, and rejects anything else", () => {
		expect(parseTaskExternalWakeMark(JSON.stringify({ wakeId: "w", routeSiteId: "r" }))).toEqual({
			wakeId: "w",
			routeSiteId: "r",
		});
		for (const bad of [null, "", "nope", JSON.stringify({ wakeId: "w" }), 7]) {
			expect(parseTaskExternalWakeMark(bad)).toBeNull();
		}
	});
});

describe("decideFromProbeAnswer", () => {
	it("maps each answer", () => {
		expect(decideFromProbeAnswer({ status: "running" }).kind).toBe("hold");
		expect(decideFromProbeAnswer({ status: "declined" }).kind).toBe("hold");
		expect(decideFromProbeAnswer({ status: "voided" })).toEqual({
			kind: "evict",
			reason: "voided",
		});
		expect(decideFromProbeAnswer({ status: "refused" })).toEqual({
			kind: "evict",
			reason: "refused",
		});
		expect(
			decideFromProbeAnswer({
				status: "ended",
				turn_id: "t",
				turn_status: "completed",
				final_message_id: "m",
			}),
		).toEqual({ kind: "finish", turnId: "t", turnStatus: "completed", finalMessageId: "m" });
		expect(decideFromProbeAnswer({ status: "bogus" }).kind).toBe("hold");
		expect(decideFromProbeAnswer(null).kind).toBe("hold");
	});
});

describe("createExternalWakeEvictionProbe", () => {
	it("a peer answering running holds the task (R-ET184)", async () => {
		const asked: string[] = [];
		expect(await probe({ asked })({ taskId: "task-1", mark: mark() })).toMatchObject({
			kind: "hold",
		});
		expect(asked).toEqual([ROUTE]);
	});

	it("a peer error, timeout or unsupported kind holds the task (R-ET184, R-ET200)", async () => {
		for (const message of ["Timeout waiting", "unsupported_relay_kind", "boom"]) {
			const decision = await probe({
				askPeer: async () => {
					throw new Error(message);
				},
			})({ taskId: "task-1", mark: mark() });
			expect(decision.kind).toBe("hold");
		}
	});

	it("a route host that does not answer is still asked and holds the task, never evicted (R-ET184, §7.14)", async () => {
		const asked: string[] = [];
		const decision = await probe({
			asked,
			askPeer: async () => {
				throw new Error("Timeout waiting for route host");
			},
		})({ taskId: "task-1", mark: mark() });
		expect(decision.kind).toBe("hold");
		expect(asked).toEqual([ROUTE]);
	});

	it("a route that is this host is answered in process and voids the unseen wake", async () => {
		const asked: string[] = [];
		expect(await probe({ asked })({ taskId: "task-1", mark: mark(SITE) })).toEqual({
			kind: "evict",
			reason: "voided",
		});
		expect(asked).toEqual([]);
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({ state: "voided", task_id: "task-1" });
	});

	it("a route that is this host holds a claimed wake", async () => {
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at, task_id) VALUES ('w1', 'th', ?, 'claimed', 'x', 'task-1')",
			[SITE],
		);
		expect((await probe({})({ taskId: "task-1", mark: mark(SITE) })).kind).toBe("hold");
	});
});

describe("createPeerExternalWakeProbeAsker", () => {
	it("routes external_wake_probe to the route host and awaits its answer", async () => {
		const routed: Array<Record<string, unknown>> = [];
		const ask = createPeerExternalWakeProbeAsker({
			db,
			siteId: SITE,
			topologyRole: "spoke",
			route: ((_db: Database, params: Record<string, unknown>) => {
				routed.push(params);
				return { path: "durable", id: "req-1", inserted: true };
			}) as never,
			awaitResponse: (async (_deps: unknown, refId: string, opts: { targetSiteId: string }) => {
				expect(refId).toBe("req-1");
				expect(opts.targetSiteId).toBe(ROUTE);
				return { status: "voided" };
			}) as never,
		});
		expect(await ask({ taskId: "task-1", wakeId: "w1", routeSiteId: ROUTE })).toEqual({
			status: "voided",
		});
		expect(routed[0]).toMatchObject({
			kind: "external_wake_probe",
			targetSiteId: ROUTE,
			sourceSiteId: SITE,
		});
		expect(JSON.parse(String(routed[0]?.payload))).toEqual({ wake_id: "w1", task_id: "task-1" });
	});

	it("rejects when the route cannot be reached", async () => {
		const ask = createPeerExternalWakeProbeAsker({
			db,
			siteId: SITE,
			topologyRole: undefined,
			route: (() => ({ path: "error", targetSiteId: ROUTE, reason: "no spool" })) as never,
		});
		await expect(ask({ taskId: "task-1", wakeId: "w1", routeSiteId: ROUTE })).rejects.toThrow(
			"no spool",
		);
	});
});

// #954: a returning spoke holds due tasks until a backfill has covered `tasks`,
// for at most 5 minutes. After days offline the full backfill can outlast that
// bound, so a peer's takeover would land after the task had already fired here.
// `tasks` is pulled on its own first, so the signal does not wait for the rest.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { TypedEventEmitter } from "@bound/shared";
import { clearColumnCache } from "../reducers.js";
import { WsTransport } from "../ws-transport.js";
import { createSyncTestSchema } from "./test-harness.js";

type Remote = Map<string, { count: number; pks: string[] }>;

interface Internals {
	addPeer(peerSiteId: string, sendFrame: (f: Uint8Array) => boolean, symKey: Uint8Array): void;
	requestConsistency: (tables: string[]) => Promise<Remote>;
}

function tasksOnly(): Remote {
	return new Map([["tasks", { count: 0, pks: [] }]]);
}

describe("a spoke's tasks catch-up does not wait for the full backfill (#954)", () => {
	let db: Database;
	let transport: WsTransport;
	let requests: string[][];
	let finishFull: (() => void) | null;
	let tasksFails: boolean;
	/** When set, the tasks-only request stays open until the test settles it. */
	let holdTasks: boolean;
	let settleTasks: ((ok: boolean) => void) | null;

	beforeEach(() => {
		db = new Database(":memory:");
		createSyncTestSchema(db);
		transport = new WsTransport({
			db,
			siteId: "spoke",
			eventBus: new TypedEventEmitter(),
			isHub: false,
		});
		transport.start();
		requests = [];
		finishFull = null;
		tasksFails = false;
		holdTasks = false;
		settleTasks = null;
		const internals = transport as unknown as Internals;
		internals.addPeer("hub", () => true, randomBytes(32));
		internals.requestConsistency = (tables) => {
			requests.push(tables);
			if (tables.length === 1 && tables[0] === "tasks") {
				if (holdTasks) {
					return new Promise((resolve, reject) => {
						settleTasks = (ok) =>
							ok ? resolve(tasksOnly()) : reject(new Error("Consistency request abandoned"));
					});
				}
				return tasksFails ? Promise.reject(new Error("timed out")) : Promise.resolve(tasksOnly());
			}
			// The full backfill stays open until the test lets it finish.
			return new Promise((resolve) => {
				finishFull = () => resolve(tasksOnly());
			});
		};
	});

	afterEach(() => {
		clearColumnCache();
		transport.stop?.();
		db.close();
	});

	async function waitFor(cond: () => boolean): Promise<void> {
		for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
	}

	it("reports tasks caught up while the rest of the first backfill is still running", async () => {
		const backfill = transport.runBackfill({ isFirstConnect: true });
		await waitFor(() => finishFull !== null);
		expect(finishFull).not.toBeNull();
		expect(transport.hasCaughtUpTasks()).toBe(true);
		finishFull?.();
		await backfill;
		expect(requests[0]).toEqual(["tasks"]);
	});

	it("still catches up from the full backfill when the tasks-only pass fails", async () => {
		tasksFails = true;
		const backfill = transport.runBackfill({ isFirstConnect: true });
		await waitFor(() => finishFull !== null);
		expect(transport.hasCaughtUpTasks()).toBe(false);
		finishFull?.();
		await backfill;
		expect(transport.hasCaughtUpTasks()).toBe(true);
	});

	it("pulls tasks on its own only until they are caught up", async () => {
		const first = transport.runBackfill({ isFirstConnect: true });
		await waitFor(() => finishFull !== null);
		finishFull?.();
		await first;
		(transport as unknown as { lastBackfillAt: number }).lastBackfillAt = 0;
		const second = transport.runBackfill();
		await waitFor(() => requests.length === 3);
		finishFull?.();
		await second;
		expect(requests.filter((t) => t.length === 1 && t[0] === "tasks")).toHaveLength(1);
	});

	it("stops without a full exchange when the transport stops during the tasks-only pass", async () => {
		holdTasks = true;
		const backfill = transport.runBackfill({ isFirstConnect: true });
		await waitFor(() => settleTasks !== null);
		transport.stop();
		settleTasks?.(true);
		await expect(backfill).rejects.toThrow("interrupted by transport stop");
		expect(transport.hasCaughtUpTasks()).toBe(false);
		expect(requests).toEqual([["tasks"]]);
	});

	it("fails without a full exchange when the hub disconnects during the tasks-only pass", async () => {
		holdTasks = true;
		const backfill = transport.runBackfill({ isFirstConnect: true });
		await waitFor(() => settleTasks !== null);
		transport.removePeer("hub");
		settleTasks?.(false);
		await expect(backfill).rejects.toThrow("abandoned");
		expect(transport.hasCaughtUpTasks()).toBe(false);
		expect(requests).toEqual([["tasks"]]);
		// The next connection's backfill pulls tasks on their own again.
		holdTasks = false;
		(transport as unknown as Internals).addPeer("hub", () => true, randomBytes(32));
		const retry = transport.runBackfill({ trigger: "reconnect" });
		await waitFor(() => finishFull !== null);
		expect(transport.hasCaughtUpTasks()).toBe(true);
		finishFull?.();
		await retry;
	});

	it("leaves the hold to its bound while the hub never answers the tasks-only pass", async () => {
		holdTasks = true;
		void transport.runBackfill({ isFirstConnect: true }).catch(() => {});
		await waitFor(() => settleTasks !== null);
		await new Promise((r) => setTimeout(r, 20));
		expect(transport.hasCaughtUpTasks()).toBe(false);
		// The full exchange does not start ahead of it.
		expect(requests).toEqual([["tasks"]]);
		settleTasks?.(false);
	});
});

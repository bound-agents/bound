import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { applySchema } from "@bound/core";
import type { PlatformConnectorConfig } from "@bound/shared";
import { PlatformLeaderElection } from "../leader-election.js";

// Leadership candidacy (antigravity spec R-ET57, R-ET59; hooks for R-ET60, R-ET61).
const noHeartbeatFloor = { hostHeartbeatIntervalMs: 0 };
const config: PlatformConnectorConfig = {
	platform: "svc",
	failover_threshold_ms: 60,
	allowed_users: [],
};
const KEY = "platform_leader:svc";

let db: Database;

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
});

afterEach(() => {
	try {
		db.close();
	} catch {
		// already closed
	}
});

function seat(): { value: string; deleted: number } | null {
	return db
		.query<{ value: string; deleted: number }, [string]>(
			"SELECT value, deleted FROM cluster_config WHERE key = ?",
		)
		.get(KEY);
}

function setSeat(siteId: string): void {
	db.run(
		"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, ?, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value, deleted = 0",
		[KEY, siteId, new Date().toISOString()],
	);
}

function changeLogFor(key: string): number {
	return (
		db
			.query<{ n: number }, [string]>(
				"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config' AND row_id = ?",
			)
			.get(key)?.n ?? 0
	);
}

function recordingService(events: string[]) {
	return {
		platform: "svc",
		connect: async () => {
			events.push("connect");
		},
		disconnect: async () => {
			events.push("disconnect");
		},
	};
}

describe("leadership candidacy", () => {
	it("a non-candidate never claims an empty seat", async () => {
		const events: string[] = [];
		const timers = spyOn(globalThis, "setInterval");
		const election = new PlatformLeaderElection(
			recordingService(events),
			config,
			db,
			"site-a",
			undefined,
			undefined,
			{ ...noHeartbeatFloor, isCandidate: () => false },
		);
		try {
			await election.start();
			expect(election.isLeader()).toBe(false);
			expect(events).toEqual([]);
			expect(seat()).toBeNull();
			// It does not poll for a stale leader either.
			expect(timers).not.toHaveBeenCalled();
		} finally {
			election.stop();
			timers.mockRestore();
		}
	});

	it("a non-candidate never promotes over a stale leader", async () => {
		const events: string[] = [];
		setSeat("site-dead");
		db.run("INSERT INTO hosts (site_id, host_name, modified_at) VALUES (?, ?, ?)", [
			"site-dead",
			"dead",
			new Date(Date.now() - 60_000).toISOString(),
		]);
		const election = new PlatformLeaderElection(
			recordingService(events),
			config,
			db,
			"site-a",
			undefined,
			undefined,
			{ ...noHeartbeatFloor, isCandidate: () => false },
		);
		try {
			await election.start();
			await Bun.sleep(150);
			expect(election.isLeader()).toBe(false);
			expect(seat()?.value).toBe("site-dead");
			expect(events).toEqual([]);
		} finally {
			election.stop();
		}
	});

	it("a non-candidate incumbent clears its seat at startup without starting the service", async () => {
		const events: string[] = [];
		setSeat("site-a");
		const ended: string[] = [];
		const election = new PlatformLeaderElection(
			{
				...recordingService(events),
				afterLeadershipEnded: async (reason) => {
					ended.push(reason);
				},
			},
			config,
			db,
			"site-a",
			undefined,
			undefined,
			{ ...noHeartbeatFloor, isCandidate: () => false },
		);
		try {
			await election.start();
			expect(election.isLeader()).toBe(false);
			expect(events).toEqual([]);
			expect(seat()).toEqual({ value: "site-a", deleted: 1 });
			// The clear is replicated, so peers see the empty seat.
			expect(changeLogFor(KEY)).toBe(1);
			expect(ended).toEqual(["relinquished"]);
		} finally {
			election.stop();
		}
	});

	it("on reload, a leader that stops being a candidate drains, stops, then clears its seat", async () => {
		const events: string[] = [];
		let candidate = true;
		const openWork = Promise.withResolvers<void>();
		const election = new PlatformLeaderElection(
			{
				...recordingService(events),
				drain: async () => {
					events.push("drain-start");
					await openWork.promise;
					events.push("drain-done");
				},
				afterLeadershipEnded: async (reason) => {
					events.push(`ended:${reason}`);
				},
			},
			config,
			db,
			"site-a",
			undefined,
			undefined,
			{ ...noHeartbeatFloor, isCandidate: () => candidate },
		);
		try {
			await election.start();
			expect(election.isLeader()).toBe(true);
			candidate = false;
			const reconciled = election.reconcileCandidacy();
			await Bun.sleep(5);
			// Routes stop at once (isLeader false), but the seat and the service
			// stay until the open work is done.
			expect(election.isLeader()).toBe(false);
			expect(events).toEqual(["connect", "drain-start"]);
			expect(seat()).toEqual({ value: "site-a", deleted: 0 });
			openWork.resolve();
			await reconciled;
			expect(events).toEqual([
				"connect",
				"drain-start",
				"drain-done",
				"disconnect",
				"ended:relinquished",
			]);
			expect(seat()).toEqual({ value: "site-a", deleted: 1 });
			// It stays out: no reclaim at later checks.
			await Bun.sleep(100);
			expect(seat()?.deleted).toBe(1);
			expect(events.filter((e) => e === "connect")).toHaveLength(1);
		} finally {
			election.stop();
		}
	});

	it("a candidate standby takes the seat once the incumbent clears it", async () => {
		const a: string[] = [];
		const b: string[] = [];
		let aCandidate = true;
		for (const site of ["site-a", "site-b"]) {
			db.run("INSERT INTO hosts (site_id, host_name, modified_at) VALUES (?, ?, ?)", [
				site,
				site,
				new Date(Date.now() + 60_000).toISOString(),
			]);
		}
		const leader = new PlatformLeaderElection(
			recordingService(a),
			config,
			db,
			"site-a",
			undefined,
			undefined,
			{
				...noHeartbeatFloor,
				isCandidate: () => aCandidate,
			},
		);
		const standby = new PlatformLeaderElection(
			recordingService(b),
			config,
			db,
			"site-b",
			undefined,
			undefined,
			{
				...noHeartbeatFloor,
				isCandidate: () => true,
			},
		);
		try {
			await leader.start();
			await standby.start();
			expect(leader.isLeader()).toBe(true);
			expect(standby.isLeader()).toBe(false);
			aCandidate = false;
			await leader.reconcileCandidacy();
			await Bun.sleep(120);
			expect(standby.isLeader()).toBe(true);
			expect(seat()).toEqual({ value: "site-b", deleted: 0 });
			expect(b).toEqual(["connect"]);
			expect(a).toEqual(["connect", "disconnect"]);
		} finally {
			leader.stop();
			standby.stop();
		}
	});

	it("a host that becomes a candidate on reload joins the election", async () => {
		const events: string[] = [];
		let candidate = false;
		const election = new PlatformLeaderElection(
			recordingService(events),
			config,
			db,
			"site-a",
			undefined,
			undefined,
			{ ...noHeartbeatFloor, isCandidate: () => candidate },
		);
		try {
			await election.start();
			expect(election.isLeader()).toBe(false);
			candidate = true;
			await election.reconcileCandidacy();
			expect(election.isLeader()).toBe(true);
			expect(events).toEqual(["connect"]);
			expect(seat()).toEqual({ value: "site-a", deleted: 0 });
		} finally {
			election.stop();
		}
	});

	it("a deposed leader drains before stopping and reports the loss", async () => {
		const events: string[] = [];
		const timers = spyOn(globalThis, "setInterval");
		const election = new PlatformLeaderElection(
			{
				...recordingService(events),
				drain: async () => {
					events.push("drain");
				},
				afterLeadershipEnded: async (reason) => {
					events.push(`ended:${reason}`);
				},
			},
			config,
			db,
			"site-a",
			undefined,
			undefined,
			noHeartbeatFloor,
		);
		try {
			await election.start();
			const [watch] = timers.mock.calls[0];
			setSeat("rival");
			await watch();
			expect(events).toEqual(["connect", "drain", "disconnect", "ended:lost"]);
			// The rival's seat is left alone.
			expect(seat()).toEqual({ value: "rival", deleted: 0 });
		} finally {
			election.stop();
			timers.mockRestore();
		}
	});

	it("reconciling a candidate leader changes nothing", async () => {
		const events: string[] = [];
		const election = new PlatformLeaderElection(
			recordingService(events),
			config,
			db,
			"site-a",
			undefined,
			undefined,
			noHeartbeatFloor,
		);
		try {
			await election.start();
			await election.reconcileCandidacy();
			expect(election.isLeader()).toBe(true);
			expect(events).toEqual(["connect"]);
			expect(changeLogFor(KEY)).toBe(1);
		} finally {
			election.stop();
		}
	});
});

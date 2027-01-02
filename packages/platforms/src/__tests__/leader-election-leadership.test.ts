import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { applySchema } from "@bound/core";
import type { PlatformConnectorConfig } from "@bound/shared";
import { PlatformLeaderElection } from "../leader-election.js";

// The `leadership` connector setting (#1064).
const noHeartbeatFloor = { hostHeartbeatIntervalMs: 0 };
const KEY = "platform_leader:svc";

function config(leadership: PlatformConnectorConfig["leadership"]): PlatformConnectorConfig {
	return { platform: "svc", failover_threshold_ms: 60, allowed_users: [], leadership };
}

let db: Database;
const elections: PlatformLeaderElection[] = [];

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
});

afterEach(() => {
	for (const election of elections.splice(0)) election.stop();
	db.close();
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

function host(siteId: string, ageMs: number): void {
	db.run("INSERT INTO hosts (site_id, host_name, modified_at) VALUES (?, ?, ?)", [
		siteId,
		siteId,
		new Date(Date.now() - ageMs).toISOString(),
	]);
}

function election(
	siteId: string,
	leadership: PlatformConnectorConfig["leadership"],
	events: string[],
	isCandidate?: () => boolean,
): PlatformLeaderElection {
	const e = new PlatformLeaderElection(
		{
			platform: "svc",
			connect: async () => {
				events.push("connect");
			},
			disconnect: async () => {
				events.push("disconnect");
			},
			afterLeadershipEnded: async (reason) => {
				events.push(`ended:${reason}`);
			},
		},
		config(leadership),
		db,
		siteId,
		undefined,
		undefined,
		{ ...noHeartbeatFloor, ...(isCandidate ? { isCandidate } : {}) },
	);
	elections.push(e);
	return e;
}

describe("leadership: standby", () => {
	it("never claims an empty seat and does not poll", async () => {
		const events: string[] = [];
		const timers = spyOn(globalThis, "setInterval");
		try {
			const e = election("site-a", "standby", events);
			await e.start();
			expect(e.isLeader()).toBe(false);
			expect(seat()).toBeNull();
			expect(events).toEqual([]);
			expect(timers).not.toHaveBeenCalled();
		} finally {
			timers.mockRestore();
		}
	});

	it("never claims even when the isCandidate option says yes", async () => {
		const events: string[] = [];
		const e = election("site-a", "standby", events, () => true);
		await e.start();
		await e.reconcileCandidacy();
		expect(e.isLeader()).toBe(false);
		expect(seat()).toBeNull();
		expect(events).toEqual([]);
	});

	it("never promotes over a stale leader", async () => {
		const events: string[] = [];
		host("site-dead", 60_000);
		setSeat("site-dead");
		const e = election("site-a", "standby", events);
		await e.start();
		await Bun.sleep(120);
		expect(e.isLeader()).toBe(false);
		expect(seat()).toEqual({ value: "site-dead", deleted: 0 });
		expect(events).toEqual([]);
	});

	it("clears a seat it still holds from an earlier run, without connecting", async () => {
		const events: string[] = [];
		setSeat("site-a");
		const e = election("site-a", "standby", events);
		await e.start();
		expect(e.isLeader()).toBe(false);
		expect(seat()).toEqual({ value: "site-a", deleted: 1 });
		expect(events).toEqual(["ended:relinquished"]);
	});

	it("two hosts: the standby leaves an empty seat to the auto host", async () => {
		const a: string[] = [];
		const b: string[] = [];
		host("site-a", -60_000);
		host("site-b", -60_000);
		const standby = election("site-a", "standby", a);
		await standby.start();
		expect(seat()).toBeNull();
		const auto = election("site-b", "auto", b);
		await auto.start();
		await Bun.sleep(80);
		expect(auto.isLeader()).toBe(true);
		expect(standby.isLeader()).toBe(false);
		expect(seat()).toEqual({ value: "site-b", deleted: 0 });
		expect(a).toEqual([]);
		expect(b).toEqual(["connect"]);
	});

	it("two hosts: the standby does not take the seat the auto leader went stale on", async () => {
		const a: string[] = [];
		const b: string[] = [];
		host("site-a", -60_000);
		host("site-b", -60_000);
		const auto = election("site-b", "auto", b);
		await auto.start();
		expect(auto.isLeader()).toBe(true);
		const standby = election("site-a", "standby", a);
		await standby.start();
		// The leader dies: its process stops and its heartbeat goes stale.
		auto.stop();
		db.run("UPDATE hosts SET modified_at = ? WHERE site_id = 'site-b'", [
			new Date(Date.now() - 60_000).toISOString(),
		]);
		await Bun.sleep(120);
		expect(standby.isLeader()).toBe(false);
		expect(seat()).toEqual({ value: "site-b", deleted: 0 });
		expect(a).toEqual([]);
	});
});

describe("leadership: auto", () => {
	it("claims an empty seat", async () => {
		const events: string[] = [];
		const e = election("site-a", "auto", events);
		await e.start();
		expect(e.isLeader()).toBe(true);
		expect(seat()).toEqual({ value: "site-a", deleted: 0 });
		expect(events).toEqual(["connect"]);
	});

	it("waits behind a live leader and promotes once it is stale", async () => {
		const events: string[] = [];
		host("site-b", -60_000);
		setSeat("site-b");
		const e = election("site-a", "auto", events);
		await e.start();
		await Bun.sleep(50);
		expect(e.isLeader()).toBe(false);
		expect(seat()?.value).toBe("site-b");
		db.run("UPDATE hosts SET modified_at = ? WHERE site_id = 'site-b'", [
			new Date(Date.now() - 60_000).toISOString(),
		]);
		await Bun.sleep(80);
		expect(e.isLeader()).toBe(true);
		expect(seat()).toEqual({ value: "site-a", deleted: 0 });
	});
});

describe("leadership: leader", () => {
	it("takes the seat from a live auto leader, which steps down", async () => {
		const a: string[] = [];
		const b: string[] = [];
		host("site-a", -60_000);
		host("site-b", -60_000);
		const auto = election("site-b", "auto", b);
		await auto.start();
		expect(auto.isLeader()).toBe(true);
		const preferred = election("site-a", "leader", a);
		await preferred.start();
		expect(preferred.isLeader()).toBe(true);
		expect(seat()).toEqual({ value: "site-a", deleted: 0 });
		await Bun.sleep(80);
		expect(auto.isLeader()).toBe(false);
		expect(b).toEqual(["connect", "disconnect", "ended:lost"]);
		expect(a).toEqual(["connect"]);
	});

	it("once replaced, waits for staleness instead of taking the seat back", async () => {
		const a: string[] = [];
		const b: string[] = [];
		host("site-a", -60_000);
		host("site-b", -60_000);
		const first = election("site-a", "leader", a);
		await first.start();
		const second = election("site-b", "leader", b);
		await second.start();
		expect(seat()?.value).toBe("site-b");
		await Bun.sleep(120);
		// The two preferred leaders settle instead of trading the seat.
		expect(seat()).toEqual({ value: "site-b", deleted: 0 });
		expect(second.isLeader()).toBe(true);
		expect(first.isLeader()).toBe(false);
		expect(a).toEqual(["connect", "disconnect", "ended:lost"]);
		expect(b).toEqual(["connect"]);
	});

	it("still defers to the isCandidate option", async () => {
		const events: string[] = [];
		host("site-b", -60_000);
		setSeat("site-b");
		const e = election("site-a", "leader", events, () => false);
		await e.start();
		expect(e.isLeader()).toBe(false);
		expect(seat()?.value).toBe("site-b");
		expect(events).toEqual([]);
	});
});

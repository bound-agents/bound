import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	CONNECTED_PEERS_KEY,
	isHostReachable,
	listHubConnectedPeers,
	publishConnectedPeers,
	readPublishedConnectedPeers,
} from "../connected-peers";
import { applySchema } from "../schema";

const NOW = Date.parse("2026-12-29T06:00:00.000Z");
const GRACE = 5 * 60_000;
const fresh = new Date(NOW - 30_000).toISOString();
const late = new Date(NOW - 2 * 60 * 60_000).toISOString();

describe("connected peers (#1042)", () => {
	let db: Database;

	function insertHost(siteId: string, modifiedAt: string) {
		db.run(
			"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
			[siteId, siteId, modifiedAt, modifiedAt],
		);
	}

	const changeLogCount = () =>
		(
			db
				.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config'")
				.get() as { n: number }
		).n;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		insertHost("hub", fresh);
		insertHost("spoke-a", late);
	});

	afterEach(() => db.close());

	it("publishes each peer's horizon through the changelog and never re-asserts an empty set", () => {
		publishConnectedPeers(db, "hub", { "spoke-a": NOW + GRACE, hub: NOW + GRACE }, NOW);
		expect(changeLogCount()).toBe(1);
		const row = db
			.query("SELECT value FROM cluster_config WHERE key = ?")
			.get(CONNECTED_PEERS_KEY) as { value: string };
		expect(JSON.parse(row.value)).toEqual({
			hub: "hub",
			at: new Date(NOW).toISOString(),
			until: { "spoke-a": new Date(NOW + GRACE).toISOString() },
		});

		publishConnectedPeers(db, "hub", {}, NOW);
		expect(changeLogCount()).toBe(2);
		expect(listHubConnectedPeers(db, NOW).size).toBe(0);
		publishConnectedPeers(db, "hub", {}, NOW + 10 * 60_000);
		expect(changeLogCount()).toBe(2);
	});

	it("rewrites an unchanged set on every call, so a refresh always moves the horizon", () => {
		// Defect 1: a rewrite skipped because the stamp was young left it to age
		// another full refresh interval.
		publishConnectedPeers(db, "hub", { "spoke-a": NOW + GRACE }, NOW);
		publishConnectedPeers(db, "hub", { "spoke-a": NOW + 59_000 + GRACE }, NOW + 59_000);
		expect(changeLogCount()).toBe(2);
		expect(listHubConnectedPeers(db, NOW + 59_000 + GRACE - 1).has("spoke-a")).toBe(true);
	});

	it("lists a peer until its horizon and not at it", () => {
		publishConnectedPeers(db, "hub", { "spoke-a": NOW + GRACE }, NOW);
		expect(isHostReachable(db, "spoke-a", NOW + GRACE - 1)).toBe(true);
		expect(isHostReachable(db, "spoke-a", NOW + GRACE)).toBe(false);
	});

	it("treats a listed host with a late heartbeat as reachable", () => {
		expect(isHostReachable(db, "spoke-a", NOW)).toBe(false);
		publishConnectedPeers(db, "hub", { "spoke-a": NOW + GRACE }, NOW);
		expect(isHostReachable(db, "spoke-a", NOW)).toBe(true);
	});

	it("keeps trusting the list while the hub's own heartbeat is late, as during a hub freeze", () => {
		publishConnectedPeers(db, "hub", { "spoke-a": NOW + GRACE }, NOW);
		db.run("UPDATE hosts SET modified_at = ? WHERE site_id = 'hub'", [late]);
		expect(isHostReachable(db, "spoke-a", NOW + GRACE - 1)).toBe(true);
	});

	it("ignores a horizon further ahead than the staleness window", () => {
		publishConnectedPeers(db, "hub", { "spoke-a": NOW + 2 * GRACE }, NOW);
		expect(isHostReachable(db, "spoke-a", NOW)).toBe(false);
		expect(isHostReachable(db, "spoke-a", NOW + GRACE)).toBe(true);
	});

	it("ignores an unreadable value, an older build's value and an unknown host", () => {
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, 'nope', ?, 0)",
			[CONNECTED_PEERS_KEY, fresh],
		);
		expect(listHubConnectedPeers(db, NOW).size).toBe(0);
		db.run("UPDATE cluster_config SET value = ? WHERE key = ?", [
			JSON.stringify({ hub: "hub", peers: ["spoke-a"], at: fresh }),
			CONNECTED_PEERS_KEY,
		]);
		expect(listHubConnectedPeers(db, NOW).size).toBe(0);
		expect(isHostReachable(db, "missing", NOW)).toBe(false);
	});

	it("ignores a list published by a host cluster_hub no longer names", () => {
		insertHost("new-hub", fresh);
		publishConnectedPeers(db, "hub", { "spoke-a": NOW + GRACE }, NOW);
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('cluster_hub', 'hub', ?, 0)",
			[fresh],
		);
		expect(isHostReachable(db, "spoke-a", NOW)).toBe(true);
		db.run("UPDATE cluster_config SET value = 'new-hub' WHERE key = 'cluster_hub'");
		expect(isHostReachable(db, "spoke-a", NOW)).toBe(false);
	});

	it("reads back only its own publication, with each peer's horizon", () => {
		publishConnectedPeers(db, "hub", { "spoke-a": NOW + GRACE }, NOW);
		expect(readPublishedConnectedPeers(db, "hub")).toEqual({ "spoke-a": NOW + GRACE });
		expect(readPublishedConnectedPeers(db, "other")).toEqual({});
	});

	it("ignores a list the hub stopped refreshing once its horizons pass", () => {
		// A hub rolled back to a build that does not maintain the list keeps
		// heartbeating; the list it last wrote must age out on its own.
		publishConnectedPeers(db, "hub", { "spoke-a": NOW - 6 * 60_000 + GRACE }, NOW - 6 * 60_000);
		expect(listHubConnectedPeers(db, NOW).size).toBe(0);
		expect(isHostReachable(db, "spoke-a", NOW)).toBe(false);
	});
});

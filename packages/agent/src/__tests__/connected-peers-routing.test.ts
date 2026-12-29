import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applySchema,
	insertRow,
	listRemoteClientToolsForThreads,
	listSatelliteSessionsForThreads,
	publishConnectedPeers,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { getClientSessions, isClientSessionLive, resolveClientSessionHost } from "../delegation.js";
import { findAnyRemoteModel, findEligibleHostsByModel } from "../relay-router";
import { routeNotificationWakeup } from "../wakeup-routing";

// #1045: a host whose heartbeat is behind in the changelog but which the hub
// lists as connected still serves model calls and client tools for its peers.
const LOCAL = "local-site";
const REMOTE = "remote-site";
const THREAD = "thread-1045";
const GRACE = 5 * 60_000;

let db: Database;

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
	// Heartbeat two hours late.
	const late = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
	db.run(
		`INSERT INTO hosts (site_id, host_name, sync_url, models, online_at, modified_at, deleted)
		 VALUES (?, ?, NULL, ?, ?, ?, 0)`,
		[REMOTE, REMOTE, JSON.stringify(["model-x"]), late, late],
	);
	const now = new Date().toISOString();
	insertRow(
		db,
		"client_sessions",
		{
			id: `conn::${THREAD}`,
			connection_id: "conn",
			thread_id: THREAD,
			site_id: REMOTE,
			created_at: now,
			deleted: 0,
			modified_at: now,
		},
		"test-writer-site",
	);
});

afterEach(() => db.close());

function listRemote(): void {
	publishConnectedPeers(db, "hub", { [REMOTE]: Date.now() + GRACE });
}

describe("late heartbeat, hub-listed host (#1045)", () => {
	it("model routes accept a listed host and skip an unlisted one", () => {
		expect(findEligibleHostsByModel(db, "model-x", LOCAL).ok).toBe(false);
		expect(findAnyRemoteModel(db, LOCAL).ok).toBe(false);
		listRemote();
		const result = findEligibleHostsByModel(db, "model-x", LOCAL);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.hosts[0]?.site_id).toBe(REMOTE);
		expect(findAnyRemoteModel(db, LOCAL).ok).toBe(true);
	});

	it("client sessions on a listed host are live and routable", () => {
		expect(isClientSessionLive(db, THREAD)).toBe(false);
		expect(resolveClientSessionHost(db, THREAD, LOCAL)).toBeNull();
		expect(getClientSessions(db)[0]?.live).toBe(false);
		listRemote();
		expect(isClientSessionLive(db, THREAD)).toBe(true);
		expect(resolveClientSessionHost(db, THREAD, LOCAL)?.site_id).toBe(REMOTE);
		expect(getClientSessions(db)[0]?.live).toBe(true);
	});

	it("a local session keeps its thread unless a remote session host has a fresh heartbeat", () => {
		const now = new Date().toISOString();
		insertRow(
			db,
			"client_sessions",
			{
				id: `local-conn::${THREAD}`,
				connection_id: "local-conn",
				thread_id: THREAD,
				site_id: LOCAL,
				created_at: now,
				deleted: 0,
				modified_at: now,
			},
			"test-writer-site",
		);
		listRemote();
		expect(resolveClientSessionHost(db, THREAD, LOCAL)).toBeNull();
		const payload = { type: "proactive", content: "hello", source_thread: null };
		expect(
			routeNotificationWakeup(db, new TypedEventEmitter(), LOCAL, THREAD, payload).delivery,
		).toBe("local");

		db.run("UPDATE hosts SET modified_at = ? WHERE site_id = ?", [now, REMOTE]);
		expect(resolveClientSessionHost(db, THREAD, LOCAL)?.site_id).toBe(REMOTE);
	});

	it("a listing whose horizon has passed no longer counts", () => {
		publishConnectedPeers(db, "hub", { [REMOTE]: Date.now() - 1 });
		expect(findEligibleHostsByModel(db, "model-x", LOCAL).ok).toBe(false);
		expect(resolveClientSessionHost(db, THREAD, LOCAL)).toBeNull();
	});

	it("client tool discovery and satellites follow the hub listing", () => {
		db.run("UPDATE client_sessions SET client_tools = ?, satellite_ref = ? WHERE thread_id = ?", [
			"[]",
			`bound@${REMOTE}`,
			THREAD,
		]);
		expect(listRemoteClientToolsForThreads(db, [THREAD], LOCAL)).toEqual([]);
		expect(listSatelliteSessionsForThreads(db, [THREAD])[0]?.live).toBe(false);
		listRemote();
		expect(listRemoteClientToolsForThreads(db, [THREAD], LOCAL)).toEqual(["[]"]);
		expect(listSatelliteSessionsForThreads(db, [THREAD])[0]?.live).toBe(true);
	});
});

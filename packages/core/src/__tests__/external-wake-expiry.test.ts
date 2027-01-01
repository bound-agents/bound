import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import {
	applyExternalWakeSendKeysSchema,
	applyExternalWakeSendsSchema,
	queueExternalWake,
	readExternalWakeSend,
} from "../external-wake-sends";
import { createCoreTestDb } from "./test-database";

const ROUTE = "route-host";
let db: Database;

beforeEach(() => {
	db = createCoreTestDb();
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
		[ROUTE, ROUTE, new Date().toISOString()],
	);
});

const queue = (expiresAt: string | null) =>
	queueExternalWake(
		db,
		{
			id: "wake-1",
			target_site_id: ROUTE,
			kind: "notify_wakeup",
			payload: JSON.stringify({ thread_id: "t-1" }),
			idempotency_key: "notify:wake-1",
			expires_at: expiresAt,
		},
		{ thread_id: "t-1", turn_kind: "message", owner_id: null },
		{ hubSiteId: null, minVersion: "0.0.391" },
	);

describe("external wake expiry on the send record", () => {
	it("records the wake's expiry when it is queued", () => {
		const expiry = new Date(Date.now() + 60_000).toISOString();
		expect(queue(expiry)).toBe(true);
		expect(readExternalWakeSend(db, "wake-1")?.expires_at).toBe(expiry);
	});

	it("records null for a wake queued without an expiry", () => {
		expect(queue(null)).toBe(true);
		expect(readExternalWakeSend(db, "wake-1")?.expires_at).toBeNull();
	});

	it("rebuilds a step 6 table: rows, key rows and triggers kept, expiry null", () => {
		db.run("PRAGMA legacy_alter_table = OFF");
		db.run("DROP TABLE external_wake_sends");
		db.run(`CREATE TABLE external_wake_sends (
			wake_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
			turn_kind TEXT NOT NULL CHECK (turn_kind IN ('message', 'task', 'event', 'aux')),
			owner_id TEXT,
			state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'accepted', 'withdrawn', 'uncertain', 'refused', 'result_received', 'stopped', 'erased', 'stale', 'interrupted')),
			transfer_token TEXT, left_host INTEGER NOT NULL DEFAULT 0, route_site_id TEXT,
			answer_kind TEXT, turn_id TEXT, answer_status TEXT, final_message_id TEXT,
			created_at TEXT NOT NULL, modified_at TEXT NOT NULL) STRICT`);
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, state, left_host, route_site_id, created_at, modified_at) VALUES ('old', 't-1', 'message', 'accepted', 0, 'route-host', 'c', 'm')",
		);
		db.run(
			"INSERT INTO external_wake_send_keys (wake_id, kind, source_id) VALUES ('old', 'message', 'm-1')",
		);
		applyExternalWakeSendsSchema(db);
		applyExternalWakeSendKeysSchema(db);
		applyExternalWakeSendsSchema(db);
		expect(readExternalWakeSend(db, "old")).toMatchObject({
			state: "accepted",
			route_site_id: "route-host",
			expires_at: null,
		});
		expect(
			db.query("SELECT source_id FROM external_wake_send_keys WHERE wake_id = 'old'").all(),
		).toEqual([{ source_id: "m-1" }]);
		const triggers = db
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('external_wake_send_keys_entry_deleted', 'external_wake_sends_thread_deleted') ORDER BY name",
			)
			.all()
			.map((t) => t.name);
		expect(triggers).toEqual([
			"external_wake_send_keys_entry_deleted",
			"external_wake_sends_thread_deleted",
		]);
		db.run("DELETE FROM external_wake_sends WHERE wake_id = 'old'");
		expect(db.query("SELECT 1 FROM external_wake_send_keys WHERE wake_id = 'old'").all()).toEqual(
			[],
		);
	});
});

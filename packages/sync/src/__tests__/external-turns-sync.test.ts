import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	endExternalTurn,
	insertDurableWork,
	openExternalTurn,
} from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { applySnapshotRows, clearColumnCache, replayEvents } from "../reducers.js";

// turns.session_id (2026-12-29-antigravity-external-turns.md §4.1) between a
// current host and a peer whose turns table lacks the column.

const SITE = "site-leader";

function host(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function changes(db: Database): ChangeLogEntry[] {
	return db
		.query(
			"SELECT hlc, table_name, row_id, site_id, timestamp, row_data FROM change_log WHERE table_name = 'turns' ORDER BY hlc",
		)
		.all() as ChangeLogEntry[];
}

describe("external turn record sync", () => {
	let leader: Database;
	let current: Database;
	let older: Database;
	let turnId: string;

	beforeEach(() => {
		clearColumnCache();
		leader = host();
		current = host();
		older = host();
		older.run("ALTER TABLE turns DROP COLUMN session_id");
		insertDurableWork(leader, {
			id: "w1",
			target_site_id: "local",
			kind: "dispatch_message",
			payload: "{}",
			idempotency_key: "w1",
		});
		leader.run(
			"UPDATE durable_work SET claim_state = 'processing', claim_token = 't' WHERE id = 'w1'",
		);
		const id = openExternalTurn(
			leader,
			[{ id: "w1", claimToken: "t" }],
			{ thread_id: "th1", model_id: "m", route_id: null, session_id: "sess-1" },
			SITE,
		);
		if (!id) throw new Error("open failed");
		turnId = id;
		endExternalTurn(
			leader,
			turnId,
			{ status: "ok", prompts: [{ outcome: "resolved", usage: { tokens_in: 9, tokens_out: 3 } }] },
			SITE,
		);
	});

	afterEach(() => {
		leader.close();
		current.close();
		older.close();
		clearColumnCache();
	});

	it("replays the open and end to a current peer with the session id", () => {
		const result = replayEvents(current, changes(leader));
		expect(result.applied).toBe(2);
		expect(
			current.query("SELECT status, tokens_in, session_id FROM turns WHERE id = ?").get(turnId),
		).toEqual({
			status: "ok",
			tokens_in: 9,
			session_id: "sess-1",
		});
	});

	it("replays to a peer without the column by dropping it", () => {
		const result = replayEvents(older, changes(leader));
		expect(result.applied).toBe(2);
		expect(older.query("SELECT status, tokens_in FROM turns WHERE id = ?").get(turnId)).toEqual({
			status: "ok",
			tokens_in: 9,
		});
	});

	it("applies a snapshot row to a peer without the column", () => {
		const rows = leader.query("SELECT * FROM turns").all() as Array<Record<string, unknown>>;
		applySnapshotRows(older, "turns", rows);
		expect(older.query("SELECT status, tokens_out FROM turns WHERE id = ?").get(turnId)).toEqual({
			status: "ok",
			tokens_out: 3,
		});
	});

	it("accepts a row from a peer without the column, leaving session_id NULL", () => {
		older.run(
			"INSERT INTO turns (id, model_id, tokens_in, tokens_out, created_at, modified_at, deleted, status) VALUES ('native', 'm', 1, 1, '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00.000Z', 0, 'ok')",
		);
		const rows = older.query("SELECT * FROM turns WHERE id = 'native'").all() as Array<
			Record<string, unknown>
		>;
		applySnapshotRows(current, "turns", rows);
		expect(current.query("SELECT session_id, status FROM turns WHERE id = 'native'").get()).toEqual(
			{
				session_id: null,
				status: "ok",
			},
		);
	});
});

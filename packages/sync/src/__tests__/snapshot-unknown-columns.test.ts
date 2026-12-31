// #1068: snapshot and row-pull apply take whole row images from a peer whose
// schema can be newer than this host's. Columns this host lacks are dropped and
// the rest stored, as the incremental reducers do.

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import {
	applySchema,
	getBackfillableEntriesSorted,
	installRowHashInvalidationTriggers,
	mergeDiffEntries,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { applySnapshotRowsWithCounts, clearColumnCache } from "../reducers.js";
import { WsTransport } from "../ws-transport.js";

const at = (n: number) => `2026-12-01T00:00:0${n}.000Z`;

// The reducer column cache is keyed by table name, not by database.
beforeEach(() => clearColumnCache());

function user(id: string, version: number, extra: Record<string, unknown> = {}) {
	return {
		id,
		display_name: `name-${id}-${version}`,
		first_seen_at: at(0),
		modified_at: at(version),
		deleted: 0,
		...extra,
	};
}

function host(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

/** A host on a build that has migrated a column the others lack. */
function newerHost(): Database {
	const db = host();
	db.run("ALTER TABLE users ADD COLUMN future_column TEXT");
	installRowHashInvalidationTriggers(db);
	return db;
}

function readUser(db: Database, id: string) {
	return db
		.query("SELECT id, display_name, platform_ids, modified_at FROM users WHERE id = ?")
		.get(id);
}

describe("snapshot apply with a column this host lacks (#1068)", () => {
	it("stores the known columns of a new row and drops the unknown one", () => {
		using db = host();
		const counts = applySnapshotRowsWithCounts(db, "users", [
			user("a", 1, { platform_ids: '{"d":"1"}', future_column: "x" }),
		]);
		expect(counts).toEqual({ applied: 1, skipped: 0, failed: 0 });
		expect(readUser(db, "a")).toEqual({
			id: "a",
			display_name: "name-a-1",
			platform_ids: '{"d":"1"}',
			modified_at: at(1),
		});
	});

	it("updates a stored row from a newer image that carries an unknown column", () => {
		using db = host();
		applySnapshotRowsWithCounts(db, "users", [user("a", 1)]);
		const counts = applySnapshotRowsWithCounts(db, "users", [user("a", 2, { future_column: "x" })]);
		expect(counts).toEqual({ applied: 1, skipped: 0, failed: 0 });
		expect(readUser(db, "a")).toMatchObject({ display_name: "name-a-2", modified_at: at(2) });
	});

	it("takes each row's own columns when rows in one batch differ", () => {
		using db = host();
		applySnapshotRowsWithCounts(db, "users", [user("kept", 1, { platform_ids: "keep" })]);
		const counts = applySnapshotRowsWithCounts(db, "users", [
			user("narrow", 1),
			user("wide", 1, { platform_ids: "wide-ids", future_column: "x" }),
			// No platform_ids: the stored value must survive, not turn NULL.
			user("kept", 2),
		]);
		expect(counts).toEqual({ applied: 3, skipped: 0, failed: 0 });
		expect(readUser(db, "narrow")).toMatchObject({ platform_ids: null });
		expect(readUser(db, "wide")).toMatchObject({ platform_ids: "wide-ids" });
		expect(readUser(db, "kept")).toMatchObject({
			display_name: "name-kept-2",
			platform_ids: "keep",
		});
	});

	it("does not reject a snapshot chunk or a column chunk for an unknown column", () => {
		using db = host();
		const transport = new WsTransport({
			db,
			siteId: "local",
			eventBus: new TypedEventEmitter(),
			isHub: false,
		});
		expect(transport.applySnapshotChunk("users", [user("a", 1, { future_column: "" })])).toBe(1);
		expect(transport.takeSnapshotRowsRejected()).toBe(false);
		expect(() => transport.applyColumnChunk("users", "a", "future_column", 0, "big")).not.toThrow();
		expect(() => transport.applyColumnChunk("users", "a", "future_column", 1, "ger")).not.toThrow();
		expect(readUser(db, "a")).toMatchObject({ display_name: "name-a-1" });
	});
});

describe("backfill across a column-adding upgrade (#1068)", () => {
	function pull(from: Database, to: Database): number {
		const diff = mergeDiffEntries(
			getBackfillableEntriesSorted(to, "users"),
			getBackfillableEntriesSorted(from, "users"),
		);
		expect(diff.localNewerMismatch).toEqual([]);
		const pks = diff.remoteOnly.concat(diff.remoteNewerMismatch);
		if (pks.length === 0) return 0;
		const rows = from
			.query(`SELECT * FROM users WHERE id IN (${pks.map(() => "?").join(", ")})`)
			.all(...pks) as Array<Record<string, unknown>>;
		expect(applySnapshotRowsWithCounts(to, "users", rows).failed).toBe(0);
		return pks.length;
	}
	it("re-pulls the skewed rows each cycle until the older host migrates, then converges", () => {
		using hub = newerHost();
		using spoke = host();
		hub.run(
			"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted, future_column) VALUES (?, ?, ?, ?, 0, ?)",
			["a", "name-a-1", at(0), at(1), "x"],
		);
		applySnapshotRowsWithCounts(spoke, "users", [user("a", 1)]);

		// The row hashes cover every column, so the older host never matches.
		expect([pull(hub, spoke), pull(hub, spoke), pull(hub, spoke)]).toEqual([1, 1, 1]);

		// Its upgrade adds the column and discards its cached hashes.
		spoke.run("ALTER TABLE users ADD COLUMN future_column TEXT");
		installRowHashInvalidationTriggers(spoke);
		// Startup clears the reducer column cache after migrating (bootstrap.ts).
		clearColumnCache();
		expect([pull(hub, spoke), pull(hub, spoke)]).toEqual([1, 0]);
		expect(spoke.query("SELECT future_column FROM users WHERE id = 'a'").get()).toEqual({
			future_column: "x",
		});
	});

	it("mismatches every row while schemas differ, even where the new column is NULL", () => {
		using hub = newerHost();
		using spoke = host();
		const rows = [user("a", 1), user("b", 1)];
		// Raw insert: the reducer column cache is per table name, so applying to the
		// newer host first would cache its columns for the older one too.
		for (const row of rows) {
			hub.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
				[row.id, row.display_name, row.first_seen_at, row.modified_at],
			);
		}
		applySnapshotRowsWithCounts(spoke, "users", rows);
		// The hash covers `future_column: null`, which the older host's row has no key for.
		expect([pull(hub, spoke), pull(hub, spoke)]).toEqual([2, 2]);
	});
});

// #1083: while two hosts disagree on a table's columns, every row of it
// mismatches by hash. A row whose pull changed nothing here must not be pulled
// again until either side's hash moves.

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import {
	applySchema,
	getBackfillableEntriesSorted,
	installRowHashInvalidationTriggers,
	loadRowEquivalences,
	mergeDiffEntries,
	recordNoOpPulls,
} from "@bound/core";
import { PartialWedgeDetector } from "../partial-wedge.js";
import { applySnapshotRowsWithCounts, clearColumnCache } from "../reducers.js";

const at = (n: number) => `2026-12-01T00:00:0${n}.000Z`;

beforeEach(() => clearColumnCache());

function host(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

function addColumn(db: Database): void {
	db.run("ALTER TABLE users ADD COLUMN future_column TEXT");
	installRowHashInvalidationTriggers(db);
	clearColumnCache();
}

function newerHost(): Database {
	const db = host();
	addColumn(db);
	return db;
}

function insert(db: Database, id: string, version: number, name = `name-${id}`, future?: string) {
	const columns = ["id", "display_name", "first_seen_at", "modified_at", "deleted"];
	const values: unknown[] = [id, name, at(0), at(version), 0];
	if (future !== undefined) {
		columns.push("future_column");
		values.push(future);
	}
	db.run(
		`INSERT INTO users (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		values as string[],
	);
}

/** One backfill pass of `to` against `from` for `users`, as runBackfill will do it. */
async function pass(from: Database, to: Database, peer = "hub"): Promise<number> {
	const local = getBackfillableEntriesSorted(to, "users");
	const remote = getBackfillableEntriesSorted(from, "users");
	const diff = mergeDiffEntries(local, remote, loadRowEquivalences(to, peer, "users"));
	expect(diff.localNewerMismatch).toEqual([]);
	const pks = diff.remoteOnly.concat(diff.remoteNewerMismatch);
	if (pks.length === 0) return 0;
	const wanted = new Set(pks);
	const before = new Map(local.filter((e) => wanted.has(e.pk)).map((e) => [e.pk, e.hash]));
	const rows = from
		.query(`SELECT * FROM users WHERE id IN (${pks.map(() => "?").join(", ")})`)
		.all(...pks) as Array<Record<string, unknown>>;
	clearColumnCache();
	expect(applySnapshotRowsWithCounts(to, "users", rows).failed).toBe(0);
	await recordNoOpPulls(
		to,
		peer,
		"users",
		before,
		remote.filter((e) => wanted.has(e.pk)),
	);
	return pks.length;
}

describe("backfill with a column only one host has (#1083)", () => {
	it("hub newer: pulls each skewed row once, used column or not", async () => {
		using hub = newerHost();
		using spoke = host();
		insert(hub, "nullcol", 1);
		insert(hub, "usedcol", 1, "name-usedcol", "x");
		insert(spoke, "nullcol", 1);
		insert(spoke, "usedcol", 1);
		expect([await pass(hub, spoke), await pass(hub, spoke), await pass(hub, spoke)]).toEqual([
			2, 0, 0,
		]);
	});

	it("spoke newer: pulls each skewed row once and keeps the spoke's own value", async () => {
		using hub = host();
		using spoke = newerHost();
		insert(hub, "a", 1);
		insert(spoke, "a", 1, "name-a", "mine");
		expect([await pass(hub, spoke), await pass(hub, spoke)]).toEqual([1, 0]);
		expect(spoke.query("SELECT future_column FROM users WHERE id = 'a'").get()).toEqual({
			future_column: "mine",
		});
	});

	it("a later change on either side is pulled again, even on a modified_at tie", async () => {
		using hub = newerHost();
		using spoke = host();
		insert(hub, "a", 1);
		insert(spoke, "a", 1);
		expect([await pass(hub, spoke), await pass(hub, spoke)]).toEqual([1, 0]);
		// Same modified_at, different content: the hub's hash moves.
		hub.run("UPDATE users SET display_name = 'renamed' WHERE id = 'a'");
		expect(await pass(hub, spoke)).toBe(1);
		expect(spoke.query("SELECT display_name FROM users WHERE id = 'a'").get()).toEqual({
			display_name: "renamed",
		});
		// A local change that loses the tie is also diffed again.
		spoke.run("UPDATE users SET display_name = 'local' WHERE id = 'a'");
		expect(await pass(hub, spoke)).toBe(1);
	});

	it("converges once the older host migrates, taking the values it could not store", async () => {
		using hub = newerHost();
		using spoke = host();
		insert(hub, "a", 1, "name-a", "x");
		insert(spoke, "a", 1);
		expect([await pass(hub, spoke), await pass(hub, spoke)]).toEqual([1, 0]);
		addColumn(spoke);
		expect([await pass(hub, spoke), await pass(hub, spoke)]).toEqual([1, 0]);
		expect(spoke.query("SELECT future_column FROM users WHERE id = 'a'").get()).toEqual({
			future_column: "x",
		});
	});

	it("does not reuse one hub's equivalences against another hub", async () => {
		using hub = newerHost();
		using other = newerHost();
		using spoke = host();
		insert(hub, "a", 1);
		insert(other, "a", 1);
		insert(spoke, "a", 1);
		expect(await pass(hub, spoke, "hub")).toBe(1);
		expect(await pass(other, spoke, "other")).toBe(1);
		expect(await pass(other, spoke, "other")).toBe(0);
	});

	it("mixed builds: the responder's hashes are unchanged, so only the requester needs the fix", async () => {
		// The responder side of `pass` is plain getBackfillableEntriesSorted, the
		// same entries an older hub advertises; nothing about it changes here.
		using hub = newerHost();
		using spoke = host();
		insert(hub, "a", 1);
		insert(spoke, "a", 1);
		const advertised = getBackfillableEntriesSorted(hub, "users");
		expect(await pass(hub, spoke)).toBe(1);
		expect(getBackfillableEntriesSorted(hub, "users")).toEqual(advertised);
		expect(await pass(hub, spoke)).toBe(0);
	});
});

describe("partial-wedge detector during column skew (#1083)", () => {
	it("does not reconnect while the hub's heartbeats keep the changelog cursor moving", () => {
		const detector = new PartialWedgeDetector();
		detector.reset("hlc-0");
		// Every pass pulls the skewed table; a hub heartbeat (every 2 min) lands
		// between passes (every 5 min), so the cursor differs each time.
		const verdicts = [1, 2, 3, 4, 5].map(
			(n) => detector.observe({ remoteDrift: true, changelogCursor: `hlc-${n}` }).action,
		);
		expect(verdicts).toEqual(["none", "none", "none", "none", "none"]);
	});

	it("reconnects on the third drifting pass only if the cursor is frozen", () => {
		const detector = new PartialWedgeDetector();
		detector.reset("hlc-0");
		const verdicts = [1, 2, 3].map(
			() => detector.observe({ remoteDrift: true, changelogCursor: "hlc-0" }).action,
		);
		expect(verdicts).toEqual(["none", "none", "reconnect"]);
	});
});

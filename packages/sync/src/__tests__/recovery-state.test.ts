import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	CONSISTENCY_TABLES,
	insertRow,
	softDelete,
} from "@bound/core";
import { updatePeerCursor } from "../peer-cursor.js";
import { getRecoveryObligation } from "../recovery-obligation.js";
import { readRecoveryState } from "../recovery-state.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";

const OLD = "2026-01-01T00:00:00.000Z";

function database() {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function putUser(db: Database, id: string, site: string, deleted = 0) {
	insertRow(
		db,
		"users",
		{ id, display_name: id, first_seen_at: OLD, modified_at: OLD, deleted },
		site,
	);
	const last = db
		.query<{ hlc: string }, []>("SELECT hlc FROM change_log ORDER BY hlc DESC LIMIT 1")
		.get();
	if (!last) throw new Error("Expected outbox entry");
	return last.hlc;
}

test("scans the full table set in bounded keyset pages, including tombstones after a gap", async () => {
	using hub = database();
	const before = putUser(hub, "gone", "hub");
	updatePeerCursor(hub, "peer", { last_confirmed: before, last_sent: before });
	softDelete(hub, "users", "gone", "hub");
	putUser(hub, "", "hub");
	putUser(hub, "\u{10000}", "hub");
	const through = putUser(hub, "\uE000", "hub");
	expect(pruneWithRecoveryForTest(hub, through, () => true).deleted).toBe(5);
	let timerRan = false;
	setImmediate(() => {
		timerRan = true;
	});
	const tables = new Set();
	const users: Array<[unknown, unknown]> = [];
	for await (const page of readRecoveryState(hub, { pageSize: 1 })) {
		expect(page.rows.length).toBeLessThanOrEqual(1);
		tables.add(page.table);
		if (page.table === "users") {
			for (const row of page.rows) users.push([row.id, row.deleted]);
		}
	}
	expect([...tables]).toEqual(CONSISTENCY_TABLES);
	expect(users).toEqual([
		["", 0],
		["gone", 1],
		["\uE000", 0],
		["\u{10000}", 0],
	]);
	expect(timerRan).toBe(true);
	expect(getRecoveryObligation(hub, "peer")?.pruned_through_hlc).toBe(through);
});

test("a write behind the keyset position invalidates a scan rather than proving a mixed state", async () => {
	using db = database();
	putUser(db, "z", "hub");
	const scan = readRecoveryState(db, { pageSize: 1 });
	expect((await scan.next()).value).toMatchObject({ table: "users", rows: [{ id: "z" }] });
	putUser(db, "a", "hub");
	await expect(scan.next()).rejects.toThrow("Recovery state changed during scan");
});

test("the transfer reader rejects writes by another SQLite connection", async () => {
	// Named shared in-memory database so PRAGMA data_version can see another writer.
	const name = `file:recovery-${crypto.randomUUID()}?mode=memory&cache=shared`;
	using reader = new Database(name);
	using writer = new Database(name);
	applySchema(reader);
	putUser(reader, "z", "hub");
	const scan = readRecoveryState(reader, { pageSize: 1 });
	await scan.next();
	putUser(writer, "a", "hub");
	await expect(scan.next()).rejects.toThrow("Recovery state changed during scan");
});

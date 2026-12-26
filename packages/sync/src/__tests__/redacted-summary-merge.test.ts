/** #914: a host that missed a redaction must not restore a thread summary built from the text. */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	getSiteId,
	insertRow,
	readRedactionMark,
	setChangelogEventBus,
	updateRow,
} from "@bound/core";
import { type ChangeLogEntry, type SyncedTableName, TypedEventEmitter } from "@bound/shared";
import { mergeRecoveryPage } from "../recovery-merge.js";
import { readRecoveryState } from "../recovery-state.js";
import { applyColumnChunk, applyLWWReducer, applySnapshotRows, replayEvents } from "../reducers.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

type Row = Record<string, unknown>;

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const SECRET = "recap of the secret";
const CLEAN = "recap without it";
const THROUGH = at(5);

const open: Database[] = [];
let sites = 0;
let cluster: WsTestCluster | undefined;

afterEach(async () => {
	await cluster?.cleanup();
	cluster = undefined;
	for (const db of open.splice(0)) db.close();
});

const nameSite = (db: Database, siteId: string) =>
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);

function database(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	open.push(db);
	nameSite(db, `site-${++sites}`);
	return db;
}

const thread = (db: Database) => db.query("SELECT * FROM threads WHERE id = 't'").get() as Row;
const all = (db: Database, table: SyncedTableName) =>
	db.query(`SELECT * FROM ${table} ORDER BY id`).all() as Row[];
const log = (db: Database) =>
	db.query("SELECT * FROM change_log ORDER BY hlc").all() as ChangeLogEntry[];

const message = (id: string, seconds: number): Row => ({
	id,
	thread_id: "t",
	role: "user",
	content: "the secret",
	model_id: null,
	tool_name: null,
	created_at: at(seconds),
	modified_at: at(seconds),
	host_origin: "h",
	deleted: 0,
	exit_code: null,
	metadata: null,
});

/** Summary columns as extraction writes them, with the redactions this host knows. */
const summaryColumns = (db: Database, summary: string) => ({
	summary,
	summary_through: THROUGH,
	summary_model_id: "default",
	summary_coverage: JSON.stringify({
		v: 1,
		status: "ok",
		throughCreatedAt: THROUGH,
		throughId: "m2",
		redactions: readRedactionMark(db, "t", THROUGH),
		failures: 0,
	}),
});

/** A thread with two messages and a summary of both. */
function seed(db: Database): void {
	insertRow(db, "messages", message("m1", 1) as never, getSiteId(db));
	insertRow(db, "messages", message("m2", 2) as never, getSiteId(db));
	insertRow(
		db,
		"threads",
		{
			id: "t",
			user_id: "u",
			interface: "web",
			host_origin: "h",
			color: 0,
			title: "a title",
			created_at: at(0),
			last_message_at: at(2),
			modified_at: at(6),
			deleted: 0,
			...summaryColumns(db, SECRET),
		} as never,
		getSiteId(db),
	);
}

const change = (db: Database, updates: Row, seconds: number) =>
	updateRow(db, "threads", "t", updates as never, getSiteId(db), { modifiedAt: at(seconds) });

const redactOnly = (db: Database, id: string, seconds: number) =>
	updateRow(db, "messages", id, { content: "[redacted]" } as never, getSiteId(db), {
		modifiedAt: at(seconds),
	});

/** What redaction does on the host that runs it. */
function redact(db: Database, id = "m1", seconds = 10): void {
	redactOnly(db, id, seconds);
	const none = {
		summary: null,
		summary_through: null,
		summary_model_id: null,
		summary_coverage: null,
	};
	change(db, none, seconds);
}

/** The routine update after every agent run. */
const bump = (db: Database, seconds = 20) => change(db, { last_message_at: at(seconds) }, seconds);

function pair() {
	const a = database();
	const b = database();
	for (const db of [a, b]) seed(db);
	return { a, b };
}

/** A redacted while B, which had not heard, finished a run. */
function diverged() {
	const { a, b } = pair();
	redact(a);
	bump(b);
	return { a, b };
}

const expectCleared = (db: Database, seconds = 20) =>
	expect(thread(db)).toMatchObject({
		summary: null,
		summary_through: null,
		summary_model_id: null,
		last_message_at: at(seconds),
	});

function permutations<T>(items: T[]): T[][] {
	if (items.length < 2) return [items];
	return items.flatMap((item, i) =>
		permutations(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest]),
	);
}

/** Deliver each host's own entries over a hub until nothing new is written. */
function syncAll(hub: Database, spokes: Database[]): number {
	const sent = new Map(spokes.map((spoke) => [spoke, new Set<string>()]));
	const hubSent = new Map(spokes.map((spoke) => [spoke, new Set<string>()]));
	for (let round = 1; round <= 10; round++) {
		let delivered = 0;
		for (const spoke of spokes) {
			const done = sent.get(spoke) as Set<string>;
			const own = log(spoke).filter((e) => e.site_id === getSiteId(spoke) && !done.has(e.hlc));
			for (const entry of own) done.add(entry.hlc);
			delivered += replayEvents(hub, own).applied;
		}
		for (const spoke of spokes) {
			const done = hubSent.get(spoke) as Set<string>;
			const due = log(hub).filter((e) => e.site_id !== getSiteId(spoke) && !done.has(e.hlc));
			for (const entry of due) done.add(entry.hlc);
			delivered += replayEvents(spoke, due).applied;
		}
		if (delivered === 0) return round;
	}
	throw new Error("Hosts kept resending");
}

function expectSame(databases: Database[]): void {
	for (const table of ["threads", "messages"] as const)
		for (const db of databases) expect(all(db, table)).toEqual(all(databases[0], table));
}

describe("a summary from a host that missed a redaction", () => {
	it("is dropped while the rest of its row merges, whichever arrives last", () => {
		const { a, b } = diverged();
		const fromA = log(a);
		replayEvents(a, log(b));
		replayEvents(b, fromA);
		for (const db of [a, b]) expectCleared(db);
		expectSame([a, b]);
	});

	it("is not copied into the change log of a host that knows better", () => {
		const { a, b } = diverged();
		const before = log(a).length;
		replayEvents(a, log(b));
		const added = log(a).slice(before);
		expect(added.map((entry) => entry.site_id)).toEqual([getSiteId(a)]);
		expect(added[0]?.row_data).not.toContain(SECRET);
	});

	it("ends at the same rows in every arrival order", () => {
		const { a, b } = diverged();
		// The log order of the inserts is irrelevant, so they arrive as one event each.
		const events = [...log(a), ...log(b).slice(-1)];
		expect(events.length).toBe(6);
		const db = database();
		const ends = permutations(events).map((order) => {
			for (const table of ["threads", "messages", "change_log"]) db.run(`DELETE FROM ${table}`);
			for (const event of order) replayEvents(db, [event]);
			return JSON.stringify([all(db, "threads"), all(db, "messages")]);
		});
		expect(ends.length).toBe(720);
		expectCleared(db);
		expect(new Set(ends).size).toBe(1);
	});

	it("ends at the same rows when the order varies inside one batch", () => {
		const { a, b } = diverged();
		const db = database();
		const ends = permutations([...log(a), ...log(b).slice(-1)]).map((order) => {
			for (const table of ["threads", "messages", "change_log"]) db.run(`DELETE FROM ${table}`);
			replayEvents(db, order);
			return JSON.stringify([all(db, "threads"), all(db, "messages")]);
		});
		expectCleared(db);
		expect(new Set(ends).size).toBe(1);
	});

	it("converges three hosts without resending forever", () => {
		const { a, b } = diverged();
		const hub = database();
		expect(syncAll(hub, [b, a])).toBeLessThan(6);
		expectCleared(hub);
		expectSame([hub, a, b]);
	});

	it("converges three hosts that each redact, write or summarize", () => {
		for (const order of permutations([0, 1, 2])) {
			const { a, b } = pair();
			const c = database();
			seed(c);
			redact(a, "m1", 10);
			redact(b, "m2", 11);
			change(b, summaryColumns(b, CLEAN), 12);
			bump(c, 20);
			const hub = database();
			expect(
				syncAll(
					hub,
					order.map((i) => [a, b, c][i] as Database),
				),
			).toBeLessThan(7);
			expectCleared(hub);
			expectSame([hub, a, b, c]);
		}
	});

	it("loses on an older build, which has only the per-table reducer", () => {
		const { a, b } = diverged();
		replayEvents(a, log(b));
		const last = log(a).at(-1) as ChangeLogEntry;
		expect(last.site_id).toBe(getSiteId(a));
		expect(applyLWWReducer(b, last).applied).toBe(true);
		expect(thread(b)).toEqual(thread(a));
		// Its next routine write no longer carries the text, and is taken as it is.
		bump(b, 30);
		replayEvents(a, log(b).slice(-1));
		expect(thread(a)).toEqual(thread(b));
		expect(log(a).at(-1)?.site_id).toBe(getSiteId(b));
	});

	it("is dropped from a snapshot or row pull, and the result is queued once", () => {
		const { a, b } = diverged();
		const outdated = thread(b);
		const count = log(a).length;
		applySnapshotRows(a, "threads", [outdated]);
		expectCleared(a);
		expect(JSON.parse(log(a).at(-1)?.row_data ?? "{}")).toEqual(thread(a));
		expect(log(a).length).toBe(count + 1);
		applySnapshotRows(a, "threads", [outdated]);
		applySnapshotRows(a, "threads", [thread(a)]);
		expect(log(a).length).toBe(count + 1);
	});

	it("is dropped from a snapshot of a thread this host does not have yet", () => {
		const { a, b } = diverged();
		const outdated = thread(b);
		a.run("DELETE FROM threads");
		applySnapshotRows(a, "threads", [outdated]);
		expectCleared(a);
	});

	it("is not restored by the pieces of a large value", () => {
		const { a, b } = diverged();
		const { summary_coverage } = thread(b);
		applySnapshotRows(a, "threads", [{ ...thread(b), summary: "", summary_coverage: "" }]);
		applyColumnChunk(a, "threads", "t", "summary_coverage", 0, String(summary_coverage));
		applyColumnChunk(a, "threads", "t", "summary", 0, SECRET);
		applyColumnChunk(a, "threads", "t", "summary", 1, SECRET);
		expect(thread(a).summary).toBeNull();
		// Other large values still arrive.
		applyColumnChunk(a, "threads", "t", "title", 0, "long title");
		expect(thread(a).title).toBe("long title");
	});

	it("is dropped from recovery pages, from the hub and from a spoke", async () => {
		for (const role of ["hub", "spoke"] as const) {
			using wal = recoveryWalFixture();
			using a = wal.open("a");
			using b = wal.open("b");
			nameSite(a, "a");
			nameSite(b, "b");
			for (const db of [a, b]) seed(db);
			redact(a);
			bump(b);
			for await (const page of readRecoveryState(b))
				if (page.table === "threads") mergeRecoveryPage(a, page, { role, siteId: "b" });
			expectCleared(a);
			expect(log(a).at(-1)?.site_id).toBe("a");
			expect(log(a).filter((entry) => entry.site_id === "b")).toEqual([]);
			const count = log(a).length;
			for await (const page of readRecoveryState(b))
				if (page.table === "threads") mergeRecoveryPage(a, page, { role, siteId: "b" });
			expect(log(a).length).toBe(count);
		}
	});

	it("is dropped when an older peer sends the row without its coverage", () => {
		const { a, b } = diverged();
		change(a, summaryColumns(a, CLEAN), 12);
		const { summary_coverage: _, ...row } = thread(b);
		replayEvents(a, [{ ...(log(b).at(-1) as ChangeLogEntry), row_data: JSON.stringify(row) }]);
		expectCleared(a);
	});

	it("leaves the same row whether or not an older peer's row kept earlier coverage", () => {
		const { a, b } = diverged();
		const c = database();
		seed(c);
		redact(c);
		// The older peer wrote a longer summary beside the coverage of the previous one.
		change(b, { summary: SECRET, summary_through: at(8) }, 25);
		const entry = log(b).at(-1) as ChangeLogEntry;
		const { summary_coverage: _, ...row } = thread(b);
		replayEvents(a, [entry]);
		replayEvents(c, [{ ...entry, row_data: JSON.stringify(row) }]);
		expect(thread(a)).toEqual(thread(c));
		expect(thread(a).summary).toBeNull();
	});

	it("records where the dropped summary ended, so older builds see it as outdated", () => {
		const { a, b } = diverged();
		replayEvents(a, log(b));
		expect(JSON.parse(String(thread(a).summary_coverage))).toEqual({
			outdated: true,
			throughCreatedAt: THROUGH,
		});
	});

	it("converges when its writer wrote again exactly one millisecond later", () => {
		const { a, b } = diverged();
		const next = new Date(Date.parse(at(20)) + 1).toISOString();
		updateRow(b, "threads", "t", { title: "renamed" } as never, getSiteId(b), {
			modifiedAt: next,
		});
		const [first, second] = log(b).slice(-2);
		replayEvents(a, [first as ChangeLogEntry]);
		expect(thread(a).modified_at).toBe(next);
		// Equal timestamps: neither side takes the other's row yet.
		replayEvents(a, [second as ChangeLogEntry]);
		expect(thread(a).summary).toBeNull();
		syncAll(database(), [a, b]);
		for (const db of [a, b]) expectCleared(db);
		expectSame([a, b]);
	});

	it("can reach a host as an already dropped row before the redaction does", () => {
		const { a, b } = diverged();
		replayEvents(a, log(b));
		const c = database();
		seed(c);
		replayEvents(c, log(a).slice(-1));
		expect(thread(c)).toEqual(thread(a));
		const count = log(c).filter((entry) => entry.site_id === getSiteId(c)).length;
		replayEvents(c, log(a));
		expectSame([a, c]);
		expect(log(c).filter((entry) => entry.site_id === getSiteId(c)).length).toBe(count);
	});
});

describe("a redaction that arrives after the summary", () => {
	it("clears it during replay and announces the write", () => {
		const { a, b } = pair();
		redactOnly(a, "m1", 10);
		const eventBus = new TypedEventEmitter();
		const heard: string[] = [];
		eventBus.on("changelog:written", (event) => heard.push(`${event.tableName} ${event.siteId}`));
		replayEvents(b, log(a).slice(-1), { eventBus });
		expectCleared(b, 2);
		expect(heard).toEqual([`messages ${getSiteId(a)}`, `threads ${getSiteId(b)}`]);
		expect(JSON.parse(log(b).at(-1)?.row_data ?? "{}")).toEqual(thread(b));
	});

	it("clears it in a snapshot", () => {
		const { a, b } = pair();
		redactOnly(a, "m1", 10);
		applySnapshotRows(b, "messages", all(a, "messages"));
		expectCleared(b, 2);
		expect(log(b).at(-1)?.table_name).toBe("threads");
	});

	it("clears it in a recovery page", async () => {
		using wal = recoveryWalFixture();
		using a = wal.open("a");
		using b = wal.open("b");
		nameSite(a, "a");
		nameSite(b, "b");
		for (const db of [a, b]) seed(db);
		redactOnly(a, "m1", 10);
		for await (const page of readRecoveryState(a))
			if (page.table === "messages") mergeRecoveryPage(b, page, { role: "hub", siteId: "a" });
		expectCleared(b, 2);
		expect(log(b).at(-1)).toMatchObject({ table_name: "threads", site_id: "b" });
	});

	it("leaves a summary that does not cover the message", () => {
		const { a, b } = pair();
		insertRow(a, "messages", message("m9", 9) as never, getSiteId(a));
		redactOnly(a, "m9", 10);
		replayEvents(b, log(a));
		expect(thread(b).summary).toBe(SECRET);
	});
});

describe("a summary that accounts for every redaction its reader knows", () => {
	it("is accepted unchanged", () => {
		const { a, b } = diverged();
		syncAll(database(), [a, b]);
		change(b, summaryColumns(b, CLEAN), 30);
		replayEvents(a, log(b).slice(-1));
		expect(thread(a)).toEqual(thread(b));
		expect(thread(a).summary).toBe(CLEAN);
	});

	it("is accepted by a host that has not received the redaction", () => {
		const { a, b } = pair();
		redact(a);
		change(a, summaryColumns(a, CLEAN), 12);
		replayEvents(b, log(a).slice(-1));
		expect(thread(b)).toEqual(thread(a));
		expect(thread(b).summary).toBe(CLEAN);
		replayEvents(b, log(a));
		expect(thread(b).summary).toBe(CLEAN);
	});
});

it("converges over a live connection and backfill with two spokes", async () => {
	cluster = await createWsTestCluster({
		spokeCount: 2,
		basePort: 0,
		testRunId: `redacted-summary-${process.pid}-${Date.now()}`,
		inMemoryDb: true,
		initializeDb: (db) => {
			applySchema(db);
			applyMetricsSchema(db);
		},
	});
	const [first, second] = cluster.spokes;
	const backfillState = first.wsTransport as unknown as {
		lastBackfillAt: number;
		backfillRunning: boolean;
	};
	await waitFor({
		description: "the backfill on connect to finish",
		observe: () => backfillState,
		isReady: (state) => state.lastBackfillAt > 0 && !state.backfillRunning,
		timeoutMs: 10_000,
	});
	const nodes = [cluster.hub, first, second];
	for (const node of nodes) {
		nameSite(node.db, node.siteId);
		seed(node.db);
	}
	redact(first.db);
	bump(cluster.hub.db);
	// Without log entries, only backfill can find the difference.
	for (const node of nodes) node.db.run("DELETE FROM change_log");
	setChangelogEventBus(cluster.hub.eventBus);
	// The backfill on connect started the cooldown, which would skip this one.
	backfillState.lastBackfillAt = 0;
	expect((await first.wsTransport.runBackfill()).skipped).toBeUndefined();
	await waitFor({
		description: "every host to hold the cleared row",
		observe: () => nodes.map((node) => thread(node.db)),
		isReady: (rows) => rows.every((r) => r.summary === null && r.last_message_at === at(20)),
		timeoutMs: 5_000,
		intervalMs: 5,
	});
	expect(new Set(nodes.map((node) => thread(node.db).modified_at)).size).toBe(1);
});

/** #914: a write from a host that has not seen a redaction must not restore the text. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	getSiteId,
	insertRow,
	setChangelogEventBus,
	updateRow,
} from "@bound/core";
import { type ChangeLogEntry, type SyncedTableName, TypedEventEmitter } from "@bound/shared";
import { mergeRecoveryPage } from "../recovery-merge.js";
import { readRecoveryState } from "../recovery-state.js";
import {
	applyAppendOnlyReducer,
	applyColumnChunk,
	applyLWWReducer,
	applySnapshotRows,
	clearColumnCache,
	replayEvents,
} from "../reducers.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const SECRET = "the secret";
const RESULT = "/home/user/.tool-results/t/call.txt";

type Row = Record<string, unknown>;

const TABLES = {
	messages: {
		text: "content",
		row: {
			id: "x",
			thread_id: "t",
			role: "user",
			content: SECRET,
			model_id: null,
			tool_name: null,
			created_at: at(0),
			modified_at: at(0),
			host_origin: "h",
			deleted: 0,
			exit_code: null,
			metadata: null,
		},
		redaction: { content: "[redacted]" },
		other: { metadata: '{"b":1}' },
	},
	files: {
		text: "content",
		row: {
			id: "x",
			path: RESULT,
			content: SECRET,
			is_binary: 0,
			size_bytes: SECRET.length,
			created_at: at(0),
			modified_at: at(0),
			deleted: 0,
			created_by: null,
			host_origin: "h",
		},
		redaction: { content: "[redacted]", size_bytes: 10, deleted: 1 },
		other: { created_by: "someone" },
	},
	semantic_memory: {
		text: "value",
		row: {
			id: "x",
			key: "k",
			value: SECRET,
			source: "t",
			created_at: at(0),
			modified_at: at(0),
			last_accessed_at: at(0),
			deleted: 0,
			tier: "default",
			agent_id: "aux",
		},
		redaction: { value: "[redacted]", deleted: 1 },
		other: { tier: "summary" },
	},
} as const;

type Table = keyof typeof TABLES;

const open: Database[] = [];
let sites = 0;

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

const read = (db: Database, table: SyncedTableName) =>
	db.query(`SELECT * FROM ${table} WHERE id = 'x'`).get() as Row;

const log = (db: Database) =>
	db.query("SELECT * FROM change_log ORDER BY hlc").all() as ChangeLogEntry[];

const put = (db: Database, table: Table) =>
	insertRow(db, table, { ...TABLES[table].row } as never, getSiteId(db));

const redact = (db: Database, table: Table, seconds = 1) =>
	updateRow(db, table, "x", TABLES[table].redaction as never, getSiteId(db), {
		modifiedAt: at(seconds),
	});

const touch = (db: Database, table: Table, seconds = 2) =>
	updateRow(db, table, "x", TABLES[table].other as never, getSiteId(db), {
		modifiedAt: at(seconds),
	});

/** Two hosts that both hold the original, one of which then redacts and the other writes. */
function diverged(table: Table) {
	const a = database();
	const b = database();
	for (const db of [a, b]) put(db, table);
	redact(a, table);
	touch(b, table);
	return { a, b };
}

function permutations<T>(items: T[]): T[][] {
	if (items.length < 2) return [items];
	return items.flatMap((item, i) =>
		permutations(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest]),
	);
}

/** Deliver each host's own entries over a hub until nothing new is written. */
function syncAll(hub: Database, spokes: Database[]): number {
	const sent = new Map<Database, Set<string>>();
	for (const db of [hub, ...spokes]) sent.set(db, new Set());
	const hubSent = new Map(spokes.map((spoke) => [spoke, new Set<string>()]));
	for (let round = 1; round <= 10; round++) {
		let delivered = 0;
		for (const spoke of spokes) {
			const done = sent.get(spoke) ?? new Set();
			const own = log(spoke).filter((e) => e.site_id === getSiteId(spoke) && !done.has(e.hlc));
			for (const entry of own) done.add(entry.hlc);
			delivered += replayEvents(hub, own).applied;
		}
		for (const spoke of spokes) {
			const done = hubSent.get(spoke) ?? new Set();
			const due = log(hub).filter((e) => e.site_id !== getSiteId(spoke) && !done.has(e.hlc));
			for (const entry of due) done.add(entry.hlc);
			delivered += replayEvents(spoke, due).applied;
		}
		if (delivered === 0) return round;
	}
	throw new Error("Hosts kept resending");
}

let cluster: WsTestCluster | undefined;

// Other files in the same process build older tables, and the cache is process-wide.
beforeEach(() => clearColumnCache());

afterEach(async () => {
	await cluster?.cleanup();
	cluster = undefined;
	for (const db of open.splice(0)) db.close();
});

for (const table of ["messages", "files", "semantic_memory"] as const) {
	const { redaction, other, text } = TABLES[table];
	const expectMerged = (db: Database) =>
		expect(read(db, table)).toMatchObject({ ...redaction, ...other });

	describe(`a redacted row in ${table}`, () => {
		it("survives a newer write of another column, whichever arrives last", () => {
			const { a, b } = diverged(table);
			const toB = log(a);
			replayEvents(a, log(b));
			replayEvents(b, toB);
			expectMerged(a);
			expect(read(b, table)).toEqual(read(a, table));
		});

		it("reaches the same row in every arrival order", () => {
			const { a, b } = diverged(table);
			touch(b, table, 3);
			const events = [...log(a), ...log(b)];
			const db = database();
			const rows = permutations(events).map((order) => {
				db.run(`DELETE FROM ${table}`);
				db.run("DELETE FROM change_log");
				replayEvents(db, order);
				return JSON.stringify(read(db, table));
			});
			expect(rows.length).toBe(120);
			expectMerged(db);
			expect(new Set(rows).size).toBe(1);
		});

		it("converges three hosts without resending forever", () => {
			const { a, b } = diverged(table);
			const hub = database();
			expect(syncAll(hub, [b, a])).toBeLessThan(6);
			for (const db of [hub, a, b]) {
				expectMerged(db);
				expect(read(db, table)).toEqual(read(hub, table));
			}
		});

		it("outranks the text it was merged with, so a host on an older build takes it", () => {
			const { a, b } = diverged(table);
			replayEvents(a, log(b));
			const last = log(a).at(-1);
			expect(last?.site_id).toBe(getSiteId(a));
			expect(String(read(a, table).modified_at) > String(read(b, table).modified_at)).toBe(true);
			expect(JSON.parse(last?.row_data ?? "{}")).toEqual(read(a, table));
			// The per-table reducers are all an older build has.
			const olderReducer = table === "messages" ? applyAppendOnlyReducer : applyLWWReducer;
			expect(olderReducer(b, last as ChangeLogEntry).applied).toBe(true);
			expect(read(b, table)).toEqual(read(a, table));
		});

		it("survives a snapshot or row pull in either direction, and queues the result", () => {
			const { a, b } = diverged(table);
			const original = read(b, table);
			const redacted = read(a, table);
			applySnapshotRows(a, table, [original]);
			applySnapshotRows(b, table, [redacted]);
			for (const db of [a, b]) {
				expectMerged(db);
				expect(JSON.parse(log(db).at(-1)?.row_data ?? "{}")).toEqual(read(db, table));
			}
			expect(read(b, table)).toEqual(read(a, table));
			const before = log(a).length;
			applySnapshotRows(a, table, [read(b, table)]);
			expect(log(a).length).toBe(before);
		});

		it("ignores a large value that a snapshot sends in pieces", () => {
			const { a } = diverged(table);
			applyColumnChunk(a, table, "x", text, 0, SECRET);
			applyColumnChunk(a, table, "x", text, 1, SECRET);
			expect(read(a, table)[text]).toBe("[redacted]");
		});

		it("survives recovery pages from the hub and from a spoke", async () => {
			using wal = recoveryWalFixture();
			using a = wal.open("a");
			using b = wal.open("b");
			nameSite(a, "a");
			nameSite(b, "b");
			for (const db of [a, b]) put(db, table);
			redact(a, table);
			touch(b, table);
			using redactedCopy = wal.open("redacted");
			replayEvents(redactedCopy, log(a));
			for await (const page of readRecoveryState(b))
				if (page.table === table) mergeRecoveryPage(a, page, { role: "hub", siteId: "b" });
			for await (const page of readRecoveryState(redactedCopy))
				if (page.table === table) mergeRecoveryPage(b, page, { role: "spoke", siteId: "a" });
			for (const db of [a, b]) {
				expectMerged(db);
				expect(log(db).at(-1)?.site_id).toBe(getSiteId(db));
			}
			expect(read(b, table)).toEqual(read(a, table));
		});

		it("does not take text again from a local write", () => {
			const { a } = diverged(table);
			const refill = { [text]: "new text", deleted: 0, ...other };
			updateRow(a, table, "x", refill as never, getSiteId(a));
			expectMerged(a);
		});
	});
}

describe("a redacted memory", () => {
	/** Another writer's whole-row version, as an older build stores it. */
	const refill = (db: Database, seconds: number, columns: Row) => {
		db.run(
			"UPDATE semantic_memory SET value = 'reused', deleted = 0, modified_at = ? WHERE id = 'x'",
			[at(seconds)],
		);
		updateRow(db, "semantic_memory", "x", columns as never, getSiteId(db), {
			modifiedAt: at(seconds),
		});
	};

	it("converges a redaction, a reuse and an edit on three hosts in every order", () => {
		const results = new Set<string>();
		for (const order of permutations([0, 1, 2])) {
			const hosts = [database(), database(), database()];
			const [a, b, c] = hosts as [Database, Database, Database];
			for (const db of hosts) put(db, "semantic_memory");
			redact(a, "semantic_memory");
			refill(b, 3, { source: "b" });
			touch(c, "semantic_memory", 2);
			const hub = database();
			expect(
				syncAll(
					hub,
					order.map((i) => hosts[i] as Database),
				),
			).toBeLessThan(7);
			for (const db of [hub, ...hosts]) results.add(JSON.stringify(read(db, "semantic_memory")));
		}
		expect(results.size).toBe(1);
		expect(JSON.parse([...results][0] ?? "{}")).toMatchObject({
			value: "[redacted]",
			deleted: 1,
			source: "b",
		});
	});

	it("answers an older host's reuse once and keeps its other columns", () => {
		const { a, b: older } = diverged("semantic_memory");
		for (const seconds of [3, 4]) {
			refill(older, seconds, { tier: "detail", source: `reuse ${seconds}` });
			const before = log(a).length;
			replayEvents(a, [log(older).at(-1) as ChangeLogEntry]);
			expect(log(a).length).toBe(before + 1);
			const reply = log(a).at(-1) as ChangeLogEntry;
			expect(applyLWWReducer(older, reply).applied).toBe(true);
			expect(read(older, "semantic_memory")).toMatchObject({
				value: "[redacted]",
				deleted: 1,
				tier: "detail",
				source: `reuse ${seconds}`,
			});
			// An older host relays what it applied; that says nothing new.
			expect(replayEvents(a, [reply]).applied).toBe(0);
		}
	});

	it("merges alike although each host tracks reads of its own copy", () => {
		const { a, b } = diverged("semantic_memory");
		b.run("UPDATE semantic_memory SET last_accessed_at = ?", [at(50)]);
		const toB = log(a);
		replayEvents(a, log(b));
		replayEvents(b, toB);
		expect(read(b, "semantic_memory")).toEqual(read(a, "semantic_memory"));
	});

	it("does not make a forgotten one permanent", () => {
		const db = database();
		put(db, "semantic_memory");
		updateRow(db, "semantic_memory", "x", { deleted: 1 }, getSiteId(db), { modifiedAt: at(1) });
		applySnapshotRows(db, "semantic_memory", [
			{ ...TABLES.semantic_memory.row, value: "again", modified_at: at(2) },
		]);
		expect(read(db, "semantic_memory")).toMatchObject({ value: "again", deleted: 0 });
	});
});

it("keeps a file redacted when an event names the row only by row_id", () => {
	const { a, b } = diverged("files");
	const last = log(b).at(-1) as ChangeLogEntry;
	replayEvents(a, [{ ...last, row_data: JSON.stringify({ ...read(b, "files"), id: null }) }]);
	expect(read(a, "files")).toMatchObject({
		id: "x",
		...TABLES.files.redaction,
		...TABLES.files.other,
	});
});

it("applies a whole recovery page when a changelog listener throws", async () => {
	using wal = recoveryWalFixture();
	using a = wal.open("a");
	using b = wal.open("b");
	nameSite(a, "a");
	nameSite(b, "b");
	for (const db of [a, b]) put(db, "messages");
	redact(a, "messages");
	touch(b, "messages");
	insertRow(b, "messages", { ...TABLES.messages.row, id: "y" } as never, "b");
	const eventBus = new TypedEventEmitter();
	let heard = 0;
	eventBus.on("changelog:written", () => {
		heard++;
		throw new Error("listener failed");
	});
	setChangelogEventBus(eventBus);
	try {
		for await (const page of readRecoveryState(b))
			if (page.table === "messages")
				mergeRecoveryPage(a, page, { role: "spoke", siteId: "b", eventBus });
	} finally {
		setChangelogEventBus(new TypedEventEmitter());
	}
	expect(heard).toBe(2);
	expect(read(a, "messages").content).toBe("[redacted]");
});

// Only messages can lack a version: files.modified_at is NOT NULL.
it("sends a redaction to a peer whose pulled copy of the message has no version", () => {
	const { a, b } = diverged("messages");
	b.run("UPDATE messages SET modified_at = NULL");
	applySnapshotRows(a, "messages", [read(b, "messages")]);
	const last = log(a).at(-1) as ChangeLogEntry;
	expect(log(a).length).toBe(3);
	expect(JSON.parse(last.row_data)).toEqual(read(a, "messages"));
	replayEvents(b, [last]);
	expect(read(b, "messages")).toEqual(read(a, "messages"));

	// Without a version of its own the redaction could not win there, so it is not resent.
	a.run("UPDATE messages SET modified_at = NULL");
	applySnapshotRows(a, "messages", [
		{ ...read(b, "messages"), content: SECRET, modified_at: null },
	]);
	expect(log(a).length).toBe(3);
});

it("leaves a deleted file outside .tool-results alone", () => {
	const db = database();
	const row = {
		...TABLES.files.row,
		path: "/home/user/note.txt",
		content: "[redacted]",
		deleted: 1,
	};
	insertRow(db, "files", row as never, "s");
	applySnapshotRows(db, "files", [{ ...row, content: "new", deleted: 0, modified_at: at(2) }]);
	expect(read(db, "files")).toMatchObject({ content: "new", deleted: 0, modified_at: at(2) });
});

it("converges over a live connection and backfill with two spokes", async () => {
	cluster = await createWsTestCluster({
		spokeCount: 2,
		basePort: 0,
		testRunId: `redaction-${process.pid}-${Date.now()}`,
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
	for (const node of nodes) nameSite(node.db, node.siteId);
	setChangelogEventBus(cluster.hub.eventBus);
	// Raw rows, so only backfill can find the difference.
	const insert = (db: Database, row: Row) =>
		db.run(
			`INSERT INTO messages (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
				.map(() => "?")
				.join(", ")})`,
			Object.values(row) as string[],
		);
	const { row, redaction, other } = TABLES.messages;
	insert(cluster.hub.db, { ...row, ...other, modified_at: at(2) });
	insert(first.db, { ...row, ...redaction, modified_at: at(1) });
	insert(second.db, row);
	// The backfill on connect started the cooldown, which would skip this one.
	backfillState.lastBackfillAt = 0;
	expect((await first.wsTransport.runBackfill()).skipped).toBeUndefined();
	await waitFor({
		description: "every host to hold the merged row",
		observe: () => nodes.map((node) => read(node.db, "messages")),
		isReady: (rows) =>
			rows.every((r) => r.content === "[redacted]" && r.metadata === other.metadata),
		timeoutMs: 5_000,
		intervalMs: 5,
	});
	expect(new Set(nodes.map((n) => read(n.db, "messages").modified_at)).size).toBe(1);
});

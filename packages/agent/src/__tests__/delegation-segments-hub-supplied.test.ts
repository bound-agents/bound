import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	insertRow,
	prepareRecoveryTable,
	softDelete,
	updateRow,
} from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import { getConfirmedSyncWatermark, updatePeerCursor } from "@bound/sync";
import { mergeRecoveryPage } from "../../../sync/src/recovery-merge";
import { applySnapshotRows } from "../../../sync/src/reducers";
import { resolveSegments, segmentConfirmedMessages } from "../delegation-segments";
import { recordMessageSourceId } from "../source-locator";

const THREAD = "thread";
const TARGET = "former-hub";
const SECRET = "secret text";
const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";
const T2 = "2026-01-03T00:00:00.000Z";

type Row = Record<string, unknown>;

function database(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function message(id: string, content: string, createdAt: string) {
	return {
		id,
		thread_id: THREAD,
		role: "assistant" as const,
		content,
		created_at: createdAt,
		modified_at: T0,
		host_origin: "peer",
		deleted: 0,
	};
}

const HISTORY = [
	message("a", "first", "2026-01-01T00:00:01.000Z"),
	message("b", SECRET, "2026-01-01T00:00:02.000Z"),
	message("c", "third", "2026-01-01T00:00:03.000Z"),
];

/** Hub-supplied writes: neither path adds a change_log row. */
const DELIVER = {
	recovery(db: Database, rows: Row[]) {
		const { columns } = prepareRecoveryTable(db, "messages");
		mergeRecoveryPage(
			db,
			{ table: "messages", columns, rows } as Parameters<typeof mergeRecoveryPage>[1],
			{ role: "hub", siteId: "new-hub" },
		);
	},
	"row pull"(db: Database, rows: Row[]) {
		applySnapshotRows(db, "messages", rows);
	},
};

function confirmAll(db: Database): void {
	const { hlc } = db.query("SELECT max(hlc) AS hlc FROM change_log").get() as { hlc: string };
	updatePeerCursor(db, TARGET, { last_confirmed: hlc });
}

function allRows(db: Database): Row[] {
	return db.query("SELECT * FROM messages ORDER BY created_at, rowid").all() as Row[];
}

/** `stubs` replaces a row's assembled content, as compaction does. */
function delegate(db: Database, stubs: Record<string, string> = {}) {
	const producerMessages = allRows(db)
		.filter((row) => row.deleted === 0)
		.map((row) => {
			const out: LLMMessage = {
				role: "assistant",
				content: stubs[row.id as string] ?? (row.content as string),
				host_origin: "peer",
			};
			recordMessageSourceId(out, row.id as string);
			return out;
		});
	const segments = segmentConfirmedMessages(
		{ db, threadId: THREAD, producerMessages, nowMs: 0 },
		getConfirmedSyncWatermark(db, TARGET),
	);
	return {
		producerMessages,
		segments,
		covered: segments[0]?.kind === "range" ? segments[0].count : 0,
	};
}

/** Producer, stale target and new hub start equal; the target confirmed everything. */
function cluster() {
	const producer = database();
	const target = database();
	const hub = database();
	for (const db of [producer, target, hub])
		for (const row of HISTORY) insertRow(db, "messages", row, "peer");
	confirmAll(producer);
	return {
		producer,
		target,
		hub,
		[Symbol.dispose]() {
			for (const db of [producer, target, hub]) db.close();
		},
	};
}

for (const [path, deliver] of Object.entries(DELIVER)) {
	describe(`history supplied by a new hub through ${path} (#911)`, () => {
		test("a redaction is sent inline, never filled from the stale target's copy", () => {
			using hosts = cluster();
			const { producer, target, hub } = hosts;
			expect(delegate(producer).covered).toBe(3);
			updateRow(hub, "messages", "b", { content: "[redacted]" }, "hub", { modifiedAt: T1 });
			deliver(producer, allRows(hub));
			const { producerMessages, segments, covered } = delegate(producer);
			expect(resolveSegments(segments, target, 0)).toEqual(producerMessages);
			expect(covered).toBe(1);
		});

		test("a confirmed later local edit is coverable again, even at the supplied version", () => {
			for (const modifiedAt of [T1, T2]) {
				using hosts = cluster();
				const { producer, hub } = hosts;
				updateRow(hub, "messages", "b", { content: "[redacted]" }, "hub", { modifiedAt: T1 });
				deliver(producer, allRows(hub));
				updateRow(producer, "messages", "b", { content: "edited" }, "peer", { modifiedAt });
				expect(delegate(producer).covered).toBe(1);
				confirmAll(producer);
				expect(delegate(producer).covered).toBe(3);
			}
		});

		test("a deletion ends the range before the row the stale target still counts", () => {
			using hosts = cluster();
			const { producer, target, hub } = hosts;
			softDelete(hub, "messages", "b", "hub", { modifiedAt: T1 });
			deliver(producer, allRows(hub));
			const { producerMessages, segments, covered } = delegate(producer);
			expect(resolveSegments(segments, target, 0)).toEqual(producerMessages);
			expect(covered).toBe(1);
		});

		test("rows inserted already redacted or deleted are not covered", () => {
			using hosts = cluster();
			const { producer, target } = hosts;
			for (const [id, at] of [
				["d", "2026-01-01T00:00:04.000Z"],
				["e", "2026-01-01T00:00:05.000Z"],
				["f", "2026-01-01T00:00:06.000Z"],
			])
				insertRow(target, "messages", message(id, `${SECRET} ${id}`, at), "peer");
			deliver(producer, [
				{
					...allRows(target)[3],
					content: "[redacted]",
					modified_at: T1,
				},
			]);
			let result = delegate(producer);
			expect(resolveSegments(result.segments, target, 0)).toEqual(result.producerMessages);
			expect(result.covered).toBe(3);

			using second = cluster();
			deliver(second.producer, [{ ...allRows(target)[4], deleted: 1, modified_at: T1 }]);
			insertRow(
				second.producer,
				"messages",
				message("f", "last", "2026-01-01T00:00:06.000Z"),
				"peer",
			);
			confirmAll(second.producer);
			result = delegate(second.producer);
			expect(result.covered).toBe(3);
		});

		test("an identical copy from the hub leaves the segments unchanged", () => {
			using hosts = cluster();
			const { producer, hub } = hosts;
			const before = delegate(producer).segments;
			deliver(producer, allRows(hub));
			expect(delegate(producer).segments).toEqual(before);
		});
	});
}

test("a local deletion the target has not confirmed ends the range until it is", () => {
	using hosts = cluster();
	const { producer, target } = hosts;
	softDelete(producer, "messages", "b", "peer", { modifiedAt: T1 });
	const { producerMessages, segments, covered } = delegate(producer);
	expect(resolveSegments(segments, target, 0)).toEqual(producerMessages);
	expect(covered).toBe(1);
	confirmAll(producer);
	expect(delegate(producer).covered).toBe(2);
});

test("a pruned deletion was confirmed by every peer and does not block the range", () => {
	using db = database();
	for (const row of HISTORY) insertRow(db, "messages", row, "peer");
	softDelete(db, "messages", "a", "peer", { modifiedAt: T1 });
	confirmAll(db);
	db.run("DELETE FROM change_log WHERE row_id = 'a'");
	expect(delegate(db).covered).toBe(2);
});

test("a deletion sharing the last row's timestamp cannot displace it", () => {
	using producer = database();
	using target = database();
	for (const db of [producer, target])
		for (const row of [
			message("x", "kept", "2026-01-01T00:00:01.000Z"),
			message("y", SECRET, "2026-01-01T00:00:01.000Z"),
		])
			insertRow(db, "messages", row, "peer");
	confirmAll(producer);
	softDelete(producer, "messages", "y", "peer", { modifiedAt: T1 });
	// Insertion order differs between hosts, so a tie proves nothing about position.
	expect(delegate(producer).covered).toBe(0);
});

for (const [name, stubs] of Object.entries({
	ordinary: {},
	"compacted, in the candidate read": { b: "stub of the redacted row" },
	"compacted, past the candidate read": { b: "-" },
} as Record<string, Record<string, string>>)) {
	test(`a range never ends between live rows with one timestamp (${name})`, () => {
		using producer = database();
		using target = database();
		const lead = message("lead", "lead", "2026-01-01T00:00:01.000Z");
		const a = message("a", "first", "2026-01-01T00:00:02.000Z");
		const b = message("b", SECRET, "2026-01-01T00:00:02.000Z");
		for (const row of [lead, a, b]) insertRow(producer, "messages", row, "peer");
		for (const row of [lead, b, a]) insertRow(target, "messages", row, "peer");
		confirmAll(producer);
		updateRow(producer, "messages", "b", { content: "[redacted]" }, "peer", { modifiedAt: T1 });
		const { producerMessages, segments, covered } = delegate(producer, stubs);
		expect(resolveSegments(segments, target, 0)).toEqual(producerMessages);
		expect(covered).toBe(1);
	});
}

test("a fully confirmed timestamp group still travels inline", () => {
	using db = database();
	for (const id of ["a", "b"])
		insertRow(db, "messages", message(id, id, "2026-01-01T00:00:01.000Z"), "peer");
	insertRow(db, "messages", message("c", "c", "2026-01-01T00:00:02.000Z"), "peer");
	confirmAll(db);
	updateRow(db, "messages", "c", { content: "edited" }, "peer", { modifiedAt: T1 });
	expect(delegate(db).covered).toBe(0);
});

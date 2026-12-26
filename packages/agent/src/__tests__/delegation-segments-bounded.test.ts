import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import { __tokenCacheStats, HLC_ZERO } from "@bound/shared";
import { updatePeerCursor } from "@bound/sync";
import { assembleContext, frozenClock } from "../context-assembly";
import {
	getCandidateConfirmedWatermark,
	resolveSegments,
	segmentConfirmedMessages,
} from "../delegation-segments";
import { recordMessageSourceId } from "../source-locator";

for (const { rows, bytes } of [
	{ rows: 12000, bytes: 128 },
	{ rows: 12, bytes: 500000 },
]) {
	test(`delegation does not read or tokenize omitted content (${rows} rows, ${bytes} bytes)`, () => {
		using db = new Database(":memory:");
		db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, content TEXT,
			model_id TEXT, tool_name TEXT, created_at TEXT, modified_at TEXT, host_origin TEXT, deleted INTEGER, metadata TEXT);
			CREATE INDEX idx_messages_live_thread_created ON messages(thread_id, created_at) WHERE deleted = 0;
			CREATE INDEX idx_messages_thread ON messages(thread_id, created_at);
			CREATE TABLE snapshot_applied_rows (table_name TEXT, row_id TEXT, modified_at TEXT);
			CREATE TABLE change_log (table_name TEXT, row_id TEXT, hlc TEXT);
			CREATE INDEX idx_change_log_entity_hlc ON change_log(table_name, row_id, hlc);`);
		const threadId = `bounded-${rows}`;
		const insert = db.prepare(
			"INSERT INTO messages VALUES (?, ?, 'assistant', ?, NULL, NULL, ?, '', 'peer', 0, NULL)",
		);
		const log = db.prepare("INSERT INTO change_log VALUES ('messages', ?, '1')");
		db.transaction(() => {
			const omitted = "abc ".repeat(bytes / 4);
			for (let i = 0; i < rows; i++) {
				insert.run(
					`${threadId}-${i}`,
					threadId,
					i === 0 && rows > 12 ? "hello" : omitted,
					String(i).padStart(8, "0"),
				);
				log.run(`${threadId}-${i}`);
			}
		})();

		const query = db.query.bind(db);
		let rowsRead = 0;
		let contentRead = 0;
		let hlcIds = 0;
		db.query = ((sql: string) => {
			const stmt = query(sql);
			const all = stmt.all.bind(stmt);
			stmt.all = (...params) => {
				if (sql.includes('from "change_log"')) hlcIds += params.length - 1;
				const result = all(...params) as Array<{ content?: string }>;
				rowsRead += result.length;
				for (const row of result) contentRead += Buffer.byteLength(row.content ?? "");
				return result;
			};
			return stmt;
		}) as typeof db.query;

		const producerMessages: LLMMessage[] = [
			{ role: "assistant", content: "hello", host_origin: "peer" },
		];
		recordMessageSourceId(producerMessages[0], `${threadId}-0`);
		const before = __tokenCacheStats();
		const segments = segmentConfirmedMessages({ db, threadId, producerMessages, nowMs: 0 }, "1");
		const compressible = rows > 12;
		expect(rowsRead).toBeLessThanOrEqual(compressible ? 3 : 1);
		expect(contentRead).toBe(compressible ? 5 : 0);
		expect(hlcIds).toBe(compressible ? 1 : 0);
		expect(__tokenCacheStats().idMisses - before.idMisses).toBe(compressible ? 1 : 0);
		expect(segments[0]?.kind).toBe(compressible ? "range" : "inline");
		expect(resolveSegments(segments, db, 0)).toEqual(producerMessages);
		if (compressible) {
			db.run("INSERT INTO change_log VALUES ('messages', ?, '2')", [`${threadId}-0`]);
			const params = { db, threadId, producerMessages, nowMs: 0 };
			expect(segmentConfirmedMessages(params, "1")[0]?.kind).toBe("inline");
			expect(segmentConfirmedMessages(params, "2")[0]?.kind).toBe("range");
			const readsBeforeZero = rowsRead;
			expect(segmentConfirmedMessages(params, HLC_ZERO)[0]?.kind).toBe("inline");
			expect(rowsRead).toBe(readsBeforeZero);
		}
	});
}

test("range stops at a compacted row and reproduces the tied, filtered prefix", () => {
	using db = new Database(":memory:");
	db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, content TEXT,
		model_id TEXT, tool_name TEXT, created_at TEXT, modified_at TEXT, host_origin TEXT, deleted INTEGER, metadata TEXT);
		CREATE TABLE snapshot_applied_rows (table_name TEXT, row_id TEXT, modified_at TEXT);
		CREATE TABLE change_log (table_name TEXT, row_id TEXT, hlc TEXT);
		INSERT INTO messages VALUES
			('z-first', 'mixed', 'assistant', 'first', 'a', NULL, 't', '', 'peer', 0, NULL),
			('deleted', 'mixed', 'assistant', 'deleted', 'c', NULL, 't', '', 'peer', 1, NULL),
			('yard', 'mixed', 'tool_result', 'bookkeeping', NULL, 'yard-client-id', 't', '', 'peer', 0, NULL),
			('a-second', 'mixed', 'assistant', 'second', 'b', NULL, 't', '', 'peer', 0, NULL),
			('compacted', 'mixed', 'assistant', 'a long original', 'b', NULL, 'u', '', 'peer', 0, NULL);
		INSERT INTO change_log SELECT 'messages', id, '1' FROM messages;`);
	const producerMessages: LLMMessage[] = [
		{ role: "assistant", content: "first", model_id: "a", host_origin: "peer" },
		{ role: "developer", content: "Model switched from a to b" },
		{ role: "assistant", content: "second", model_id: "b", host_origin: "peer" },
		{ role: "assistant", content: "stub", model_id: "b", host_origin: "peer" },
	];
	recordMessageSourceId(producerMessages[0], "z-first");
	recordMessageSourceId(producerMessages[2], "a-second");
	recordMessageSourceId(producerMessages[3], "compacted");
	const params = { db, threadId: "mixed", producerMessages, nowMs: 0 };
	const segments = segmentConfirmedMessages(params, "1");
	expect(segments).toEqual([
		{ kind: "range", thread_id: "mixed", anchor_created_at: "t", count: 2 },
		{ kind: "inline", message: producerMessages[3] },
	]);
	expect(JSON.stringify(resolveSegments(segments, db, 0))).toBe(JSON.stringify(producerMessages));
	const folded: LLMMessage[] = [{ role: "developer", content: "fold" }, ...producerMessages];
	expect(segmentConfirmedMessages({ ...params, producerMessages: folded }, "1")).toEqual(
		folded.map((message) => ({ kind: "inline", message })),
	);
});

test("the slowest candidate's confirmed watermark caps the range regardless of route order", () => {
	using db = new Database(":memory:");
	applySchema(db);
	db.run(`INSERT INTO messages (id, thread_id, role, content, created_at, host_origin) VALUES
		('first', 'thread', 'assistant', 'first', '1', 'peer'),
		('second', 'thread', 'assistant', 'second', '2', 'peer');
		INSERT INTO change_log (table_name, row_id, hlc, site_id, timestamp, row_data)
		VALUES ('messages', 'first', '1', 'peer', '1', '{}'),
		       ('messages', 'second', '2', 'peer', '2', '{}');`);
	const producerMessages: LLMMessage[] = [
		{ role: "assistant", content: "first", host_origin: "peer" },
		{ role: "assistant", content: "second", host_origin: "peer" },
	];
	recordMessageSourceId(producerMessages[0], "first");
	recordMessageSourceId(producerMessages[1], "second");
	const params = { db, threadId: "thread", producerMessages, nowMs: 0 };
	const fast = { site_id: "peer-a" };
	const slow = { site_id: "peer-b" };
	updatePeerCursor(db, fast.site_id, { last_confirmed: "2" });
	updatePeerCursor(db, slow.site_id, { last_confirmed: "1", last_sent: "2", last_received: "2" });
	for (const candidates of [
		[fast, slow],
		[slow, fast],
	]) {
		const segments = segmentConfirmedMessages(
			params,
			getCandidateConfirmedWatermark(db, candidates),
		);
		expect(segments).toEqual([
			{ kind: "range", thread_id: "thread", anchor_created_at: "1", count: 1 },
			{ kind: "inline", message: producerMessages[1] },
		]);
		expect(resolveSegments(segments, db, 0)).toEqual(producerMessages);
	}
	const watermark = getCandidateConfirmedWatermark(db, [fast, slow, { site_id: "cold-peer" }]);
	expect(watermark).toBe(HLC_ZERO);
	expect(segmentConfirmedMessages(params, watermark).every(({ kind }) => kind === "inline")).toBe(
		true,
	);
});

test("a backdated row arriving after history retrieval cannot replace the assembled head", () => {
	using db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const threadId = "thread";
	const userId = "user";
	const createdAt = "2026-01-02T00:00:00.000Z";
	db.run("INSERT INTO users (id, display_name, first_seen_at, modified_at) VALUES (?, ?, ?, ?)", [
		userId,
		"Operator",
		createdAt,
		createdAt,
	]);
	db.run(
		`INSERT INTO threads (id, user_id, interface, host_origin, created_at, modified_at, last_message_at)
		VALUES (?, ?, 'web', 'peer', ?, ?, ?)`,
		[threadId, userId, createdAt, createdAt, createdAt],
	);
	const message = {
		thread_id: threadId,
		role: "assistant" as const,
		content: "same bytes",
		host_origin: "peer",
		modified_at: createdAt,
		deleted: 0,
	};
	insertRow(db, "messages", { ...message, id: "assembled", created_at: createdAt }, "peer");

	const query = db.query.bind(db);
	let arrived = false;
	db.query = ((sql: string) => {
		const statement = query(sql);
		if (
			!sql.includes('"content"') ||
			!sql.includes('from "messages"') ||
			!sql.includes('order by "created_at" desc, rowid desc')
		)
			return statement;
		const all = statement.all.bind(statement);
		statement.all = (...args) => {
			const history = all(...args);
			if (!arrived) {
				arrived = true;
				insertRow(
					db,
					"messages",
					{
						...message,
						id: "arrived-late",
						created_at: "2026-01-01T00:00:00.000Z",
					},
					"peer",
				);
			}
			return history;
		};
		return statement;
	}) as typeof db.query;
	const clock = frozenClock(Date.parse(createdAt));
	const { messages: producerMessages } = assembleContext({ db, threadId, userId, clock });
	db.query = query;
	expect(arrived).toBe(true);
	expect(producerMessages[0]?.content).toBe(message.content);
	// The watermark itself permits both rows. Identity, not just equal content,
	// must prevent the late row from being used as the range anchor.
	const segments = segmentConfirmedMessages(
		{ db, threadId, producerMessages, nowMs: clock.nowMs() },
		"~",
	);
	expect(segments).toEqual(producerMessages.map((message) => ({ kind: "inline", message })));
});

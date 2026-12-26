/**
 * Old-vs-new reconstruction for range pointers (#856).
 *
 * The legacy consumer loaded the newest 100,000 live rows with content, then
 * reversed, Yard-filtered, anchor-filtered (JS string order), and sliced. The
 * bounded reader must return the same rows and throw the same error.
 */

import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { listLiveMessageProjectionRange } from "@bound/core";
import type { ContextSegment, Message } from "@bound/shared";
import fc from "fast-check";
import { annotateMessages } from "../annotation/annotate";
import { resolveSegments } from "../delegation-segments";
import { isYardClientBookkeepingRow } from "../yard-client-rows";

const LEGACY_HARD_LIMIT = 100000;

function createDb(): Database {
	const db = new Database(":memory:");
	db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL,
		content TEXT NOT NULL, model_id TEXT, tool_name TEXT, created_at TEXT NOT NULL, modified_at TEXT,
		host_origin TEXT NOT NULL, deleted INTEGER DEFAULT 0, metadata TEXT) STRICT`);
	db.run(
		"CREATE INDEX idx_messages_live_thread_created ON messages(thread_id, created_at) WHERE deleted = 0",
	);
	return db;
}

/** The pre-#856 `loadRowsAsc` + range branch of `resolveSegments`, verbatim in effect. */
function legacyWindow(
	db: Database,
	threadId: string,
	anchor: string,
	count: number,
	limit: number,
): { upToAnchor: Message[]; window: Message[] } {
	const newestFirst = db
		.query(
			"SELECT id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, CASE WHEN role = 'user' THEN metadata END AS metadata FROM messages WHERE thread_id = ? AND deleted = 0 ORDER BY created_at DESC, rowid DESC LIMIT ?",
		)
		.all(threadId, limit) as Message[];
	const rowsAsc = newestFirst.reverse().filter((row) => !isYardClientBookkeepingRow(row));
	const upToAnchor = rowsAsc.filter((r) => r.created_at <= anchor);
	return { upToAnchor, window: upToAnchor.slice(0, count) };
}

function legacyResolve(segments: ContextSegment[], db: Database, nowMs: number): unknown[] {
	const out: unknown[] = [];
	for (const segment of segments) {
		if (segment.kind === "inline") {
			out.push(segment.message);
			continue;
		}
		const { upToAnchor, window } = legacyWindow(
			db,
			segment.thread_id,
			segment.anchor_created_at,
			segment.count,
			LEGACY_HARD_LIMIT,
		);
		if (upToAnchor.length < segment.count) {
			throw new Error(
				`resolveSegments: range for thread ${segment.thread_id} expects ${segment.count} rows up to ${segment.anchor_created_at} but only ${upToAnchor.length} are present (the confirmed-synced history prefix has not reached this host yet)`,
			);
		}
		out.push(...annotateMessages({ messages: window, nowMs }));
	}
	return out;
}

function outcome(run: () => unknown): string {
	try {
		return `ok:${JSON.stringify(run())}`;
	} catch (error) {
		return `error:${(error as Error).message}`;
	}
}

// UTF-8 byte order puts U+FF01 before U+1F600; UTF-16 string order reverses them.
const stamp = fc.constantFrom(
	"a",
	"b",
	"b",
	"c",
	"ab",
	"b~",
	"é",
	"日",
	"\uFF01",
	"\u{1F600}",
	"z",
);
const rowSeed = fc.record({
	thread: fc.constantFrom("t", "t", "t", "other"),
	createdAt: stamp,
	deleted: fc.boolean({ freq: 4 }),
	kind: fc.constantFrom("user", "assistant", "tool", "yard"),
	content: fc.string({ maxLength: 12 }).filter((s) => !s.includes(String.fromCharCode(0))),
});

type RowSeed = {
	thread: string;
	createdAt: string;
	deleted: boolean;
	kind: string;
	content: string;
};

function seed(db: Database, rows: RowSeed[]): void {
	const insert = db.prepare(
		"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'host', ?)",
	);
	rows.forEach((row, i) => {
		const role =
			row.kind === "user" ? "user" : row.kind === "assistant" ? "assistant" : "tool_result";
		const toolName =
			row.kind === "yard" ? "yard-client-x" : row.kind === "tool" ? `call-${i}` : null;
		insert.run(
			`m${i}`,
			row.thread,
			role,
			row.content,
			row.kind === "assistant" ? (i % 2 ? "model-a" : "model-b") : null,
			toolName,
			row.createdAt,
			row.createdAt,
			row.deleted ? 1 : 0,
		);
	});
	insert.finalize();
}

describe("range pointer reconstruction (#856)", () => {
	it("the bounded reader matches the legacy window for any window size", () => {
		fc.assert(
			fc.property(
				fc.array(rowSeed, { maxLength: 24 }),
				fc.integer({ min: 1, max: 20 }),
				stamp,
				fc.integer({ min: 0, max: 20 }),
				(rows, limit, anchor, count) => {
					using db = createDb();
					seed(db, rows);
					const expected = legacyWindow(db, "t", anchor, count, limit).window;
					const actual = listLiveMessageProjectionRange(
						db,
						"t",
						{ anchorCreatedAt: anchor, count },
						limit,
						isYardClientBookkeepingRow,
					);
					expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
				},
			),
			{ numRuns: 500 },
		);
	});

	it("resolveSegments matches the legacy consumer, including the missing-row error", () => {
		const segment = fc.oneof(
			fc.record({
				kind: fc.constant("range" as const),
				thread_id: fc.constantFrom("t", "other", "absent"),
				anchor_created_at: stamp,
				count: fc.integer({ min: 0, max: 20 }),
			}),
			fc.record({
				kind: fc.constant("inline" as const),
				message: fc.record({ role: fc.constant("developer"), content: fc.string() }),
			}),
		);
		fc.assert(
			fc.property(
				fc.array(rowSeed, { maxLength: 24 }),
				fc.array(segment, { maxLength: 3 }),
				fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
				(rows, segments, nowMs) => {
					using db = createDb();
					seed(db, rows);
					expect(outcome(() => resolveSegments(segments, db, nowMs))).toBe(
						outcome(() => legacyResolve(segments, db, nowMs)),
					);
				},
			),
			{ numRuns: 500 },
		);
	});
});

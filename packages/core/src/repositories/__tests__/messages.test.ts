import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Message } from "@bound/shared";
import { createCoreTestDb } from "../../__tests__/test-database";
import { applyMetricsSchema, insertRow, softDelete } from "../../index";
import {
	countAssistantMessages,
	countBackgroundToolCallsByThread,
	countLiveAssistantMessagesByThread,
	countLiveMessageProjectionAt,
	countLiveMessagesByThread,
	countSummaryDeltaByThread,
	countToolResultRows,
	findBackgroundAuxSeed,
	findFirstLiveUserMessageByThreadSince,
	findFirstMessageContentByThreadAndRole,
	findIntrospectRequestByCorrelationId,
	findLatestLiveAssistantMessageCreatedAtByThread,
	findLatestLiveMessageCreatedAtByThread,
	findLatestLiveUserMessageByThread,
	findLatestThreadCancelNoticeAt,
	findLiveMessageByIdAndThread,
	findMessageById,
	findToolResultByThreadAndCallId,
	findUnresolvedBackgroundPlaceholder,
	getLatestChangeLogHlcForRows,
	isThreadHistoryUnchanged,
	listConfirmedMessageIds,
	listDeletedMessagesThrough,
	listLiveMainSenderUserMessageIdsByThread,
	listLiveMainSenderUserMessagesByThread,
	listLiveMessageDeltaByThreadSince,
	listLiveMessageProjectionByThreadNewestFirst,
	listLiveMessageProjectionByThreadSince,
	listLiveMessagesByThreadNewestFirst,
	listMessagesByThread,
	listRecentLiveMessageContentByThread,
	listSummaryDeltaByThread,
	listUnresolvedBackgroundToolPlaceholders,
	listUserMessageEnvelopeInputs,
	readThreadHistoryMark,
	type ThreadHistoryMark,
	threadCancelNoticeMetadata,
} from "../messages";

const SITE = "site-A";
const THREAD = "thread-1";
const OTHER_THREAD = "thread-2";

/** Build a fully-populated messages row; override what the test cares about. */
function makeMessage(overrides: Partial<Message> & { id: string }): Message {
	return {
		id: overrides.id,
		thread_id: THREAD,
		role: "user",
		content: "hello",
		model_id: null,
		tool_name: null,
		created_at: "2026-01-01T00:00:00.000Z",
		modified_at: null,
		host_origin: "host-a",
		deleted: 0,
		exit_code: null,
		metadata: null,
		...overrides,
	};
}

function seed(db: Database, overrides: Partial<Message> & { id: string }): void {
	insertRow(db, "messages", makeMessage(overrides), SITE);
}

describe("messages repository finders", () => {
	let db: Database;

	beforeEach(() => {
		db = createCoreTestDb({ metrics: true });
	});

	afterEach(() => {
		db.close();
	});

	describe("findLatestThreadCancelNoticeAt (#1057)", () => {
		const notice = (id: string, at: string, extra: Partial<Message> = {}) =>
			seed(db, {
				id,
				role: "developer",
				content: "Agent cancelled by user on host h. 1 queued notification waits.",
				created_at: at,
				metadata: threadCancelNoticeMetadata(SITE),
				...extra,
			});

		it("returns the newest live cancel notice on the thread only", () => {
			expect(findLatestThreadCancelNoticeAt(db, THREAD, SITE)).toBeNull();
			notice("n1", "2026-01-01T00:00:01.000Z");
			notice("n2", "2026-01-01T00:00:02.000Z");
			notice("gone", "2026-01-01T00:00:05.000Z");
			softDelete(db, "messages", "gone", SITE);
			notice("other", "2026-01-01T00:00:06.000Z", { thread_id: OTHER_THREAD });
			notice("user", "2026-01-01T00:00:07.000Z", { role: "user" });
			seed(db, {
				id: "dev",
				role: "developer",
				content: "something else",
				created_at: "2026-01-01T00:00:08.000Z",
				metadata: threadCancelNoticeMetadata(SITE),
			});
			expect(findLatestThreadCancelNoticeAt(db, THREAD, SITE)).toBe("2026-01-01T00:00:02.000Z");
		});

		it("counts only notices stored by this site, whatever host name they carry", () => {
			notice("mine", "2026-01-01T00:00:01.000Z", { host_origin: "old-container-name" });
			notice("peer", "2026-01-01T00:00:03.000Z", {
				metadata: threadCancelNoticeMetadata("site-B"),
			});
			// Written before notices recorded their site: not attributable, so not counted.
			notice("legacy", "2026-01-01T00:00:04.000Z", { metadata: null });
			expect(findLatestThreadCancelNoticeAt(db, THREAD, SITE)).toBe("2026-01-01T00:00:01.000Z");
			expect(findLatestThreadCancelNoticeAt(db, THREAD, "site-B")).toBe("2026-01-01T00:00:03.000Z");
		});

		it("skips a notice with malformed metadata instead of throwing", () => {
			notice("broken", "2026-01-01T00:00:02.000Z", { metadata: "{bad" });
			expect(findLatestThreadCancelNoticeAt(db, THREAD, SITE)).toBeNull();
			notice("mine", "2026-01-01T00:00:01.000Z");
			expect(findLatestThreadCancelNoticeAt(db, THREAD, SITE)).toBe("2026-01-01T00:00:01.000Z");
		});
	});

	describe("findMessageById (by-id; ignores deleted)", () => {
		it("happy: returns the row including soft-deleted ones", () => {
			seed(db, { id: "m1", content: "the body" });
			const row = findMessageById(db, "m1");
			expect(row).not.toBeNull();
			expect(row?.id).toBe("m1");
			expect(row?.content).toBe("the body");
		});

		it("returns a soft-deleted row too (no deleted filter)", () => {
			seed(db, { id: "m1" });
			softDelete(db, "messages", "m1", SITE);
			const row = findMessageById(db, "m1");
			expect(row).not.toBeNull();
			expect(row?.deleted).toBe(1);
		});

		it("miss: returns null for an absent id", () => {
			expect(findMessageById(db, "nope")).toBeNull();
		});
	});

	describe("findIntrospectRequestByCorrelationId (#739)", () => {
		const LEGACY = "00000000-0000-4000-8000-000000000001";
		const metadata = JSON.stringify({ introspect_id: "corr-1" });

		it("finds only a live legacy request with the same thread and correlation", () => {
			seed(db, { id: LEGACY, role: "developer", metadata });
			expect(findIntrospectRequestByCorrelationId(db, THREAD, "corr-1")).toEqual({ id: LEGACY });
			expect(findIntrospectRequestByCorrelationId(db, THREAD, "corr-2")).toBeNull();
			expect(findIntrospectRequestByCorrelationId(db, OTHER_THREAD, "corr-1")).toBeNull();
			softDelete(db, "messages", LEGACY, SITE);
			expect(findIntrospectRequestByCorrelationId(db, THREAD, "corr-1")).toBeNull();
		});

		it("never adopts a stable-ID row, another role, or malformed metadata", () => {
			seed(db, { id: "00000000-0000-5000-8000-000000000001", role: "developer", metadata });
			seed(db, { id: "00000000-0000-4000-8000-000000000002", role: "user", metadata });
			seed(db, {
				id: "00000000-0000-4000-8000-000000000003",
				role: "developer",
				metadata: "{not json",
			});
			expect(findIntrospectRequestByCorrelationId(db, THREAD, "corr-1")).toBeNull();
		});
	});

	// AC.4 / R-UD6 — the delegation segmenter's confirmed-sync gate. A range may
	// cover a row only if its latest change_log HLC is <= the consumer's confirmed
	// watermark, so this finder must report each row's HIGHEST HLC and the gate
	// `hlc <= watermark` must never admit a row whose latest write outran it.
	describe("getLatestChangeLogHlcForRows (segmenter confirmed-sync gate)", () => {
		it("maps each row id to its change_log HLC, ordered by write time", () => {
			seed(db, { id: "m1" });
			seed(db, { id: "m2" });
			const map = getLatestChangeLogHlcForRows(db, ["m1", "m2"]);
			const m1Hlc = map.get("m1");
			const m2Hlc = map.get("m2");
			expect(m1Hlc).toBeDefined();
			expect(m2Hlc).toBeDefined();
			// m2 was inserted after m1, so its HLC is strictly greater — the gate
			// relies on this monotonic ordering to decide range coverage.
			expect((m2Hlc as string) > (m1Hlc as string)).toBe(true);
		});

		it("omits rows with no change_log entry", () => {
			seed(db, { id: "m1" });
			const map = getLatestChangeLogHlcForRows(db, ["m1", "ghost"]);
			expect(map.has("m1")).toBe(true);
			expect(map.has("ghost")).toBe(false);
		});

		it("returns an empty map for no row ids", () => {
			expect(getLatestChangeLogHlcForRows(db, []).size).toBe(0);
		});

		it("the gate `hlc <= watermark` never admits a row whose latest HLC exceeds it (AC.4)", () => {
			seed(db, { id: "old" });
			seed(db, { id: "newer" });
			const map = getLatestChangeLogHlcForRows(db, ["old", "newer"]);
			const oldHlc = map.get("old");
			const newerHlc = map.get("newer");
			expect(oldHlc).toBeDefined();
			expect(newerHlc).toBeDefined();
			// Pick the watermark exactly at the older row: the older row is
			// coverable, the newer row (HLC > watermark) is NOT.
			const watermark = oldHlc as string;
			expect((oldHlc as string) <= watermark).toBe(true);
			expect((newerHlc as string) <= watermark).toBe(false);
		});
	});

	describe("listConfirmedMessageIds (#911)", () => {
		const mark = (id: string, modifiedAt: string | null) =>
			db.run("INSERT OR REPLACE INTO snapshot_applied_rows VALUES ('messages', ?, ?)", [
				id,
				modifiedAt,
			]);
		const confirmed = (id: string) => listConfirmedMessageIds(db, [id], "~").has(id);

		it("a supplied version counts only while the logged image matches it", () => {
			seed(db, { id: "m1", metadata: '{"a":1}' });
			expect(confirmed("m1")).toBe(true);
			mark("m1", null);
			expect(confirmed("m1")).toBe(true);
			for (const change of ["content = 'x'", "deleted = 1", "metadata = NULL"]) {
				db.run("SAVEPOINT edit");
				db.run(`UPDATE messages SET ${change}`);
				expect(confirmed("m1")).toBe(false);
				db.run("ROLLBACK TO edit");
			}
		});

		it("requires a log entry at or below the watermark", () => {
			seed(db, { id: "m1" });
			const hlc = getLatestChangeLogHlcForRows(db, ["m1"]).get("m1") as string;
			expect([...listConfirmedMessageIds(db, ["m1", "ghost"], hlc)]).toEqual(["m1"]);
			expect(listConfirmedMessageIds(db, ["m1"], "0").size).toBe(0);
		});
	});

	describe("listDeletedMessagesThrough (#911)", () => {
		it("lists only this thread's deleted rows up to the bound, from the indexes", () => {
			const at = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
			seed(db, { id: "live", created_at: at(1) });
			for (const [id, n] of [
				["late", 4],
				["second", 3],
				["first", 2],
			] as const) {
				seed(db, { id, created_at: at(n), deleted: 1 });
			}
			seed(db, { id: "other", thread_id: OTHER_THREAD, created_at: at(2), deleted: 1 });
			let statement = "";
			const query = db.query.bind(db);
			db.query = ((text: string) => {
				statement = text;
				return query(text);
			}) as typeof db.query;
			const rows = listDeletedMessagesThrough(db, THREAD, at(3));
			db.query = query;
			expect(rows).toEqual([
				{ id: "first", created_at: at(2) },
				{ id: "second", created_at: at(3) },
			]);
			const plan = (
				db.query(`EXPLAIN QUERY PLAN ${statement}`).all(THREAD, at(3), THREAD, at(3)) as Array<{
					detail: string;
				}>
			).map(({ detail }) => detail);
			expect(plan).toContainEqual(
				expect.stringContaining("USING COVERING INDEX idx_messages_thread (thread_id=?"),
			);
			expect(plan).toContainEqual(
				expect.stringContaining("USING COVERING INDEX idx_messages_live_thread_created"),
			);
		});
	});

	it("countLiveMessageProjectionAt counts live non-Yard rows at one instant, up to the limit (#911)", () => {
		const at = "2026-01-02T00:00:00.000Z";
		seed(db, { id: "a", created_at: at });
		seed(db, { id: "tool", created_at: at, role: "tool_result", tool_name: "call-1" });
		seed(db, { id: "yard", created_at: at, role: "tool_result", tool_name: "yard-client-1" });
		seed(db, { id: "gone", created_at: at, deleted: 1 });
		seed(db, { id: "other", created_at: at, thread_id: OTHER_THREAD });
		seed(db, { id: "later", created_at: "2026-01-03T00:00:00.000Z" });
		expect(countLiveMessageProjectionAt(db, THREAD, at, 9)).toBe(2);
		expect(countLiveMessageProjectionAt(db, THREAD, at, 1)).toBe(1);
	});

	describe("findLiveMessageByIdAndThread (deleted=0)", () => {
		it("happy: returns the live row matching id + thread", () => {
			seed(db, { id: "m1" });
			const row = findLiveMessageByIdAndThread(db, "m1", THREAD);
			expect(row?.id).toBe("m1");
		});

		it("miss: null when thread does not match", () => {
			seed(db, { id: "m1" });
			expect(findLiveMessageByIdAndThread(db, "m1", OTHER_THREAD)).toBeNull();
		});

		it("miss: null when the row is soft-deleted", () => {
			seed(db, { id: "m1" });
			softDelete(db, "messages", "m1", SITE);
			expect(findLiveMessageByIdAndThread(db, "m1", THREAD)).toBeNull();
		});
	});

	describe("listLiveMainSenderUserMessagesByThread", () => {
		const metadata = JSON.stringify({ sender_role: "main" });

		it("ignores malformed and NULL metadata, other senders, roles, threads, and deleted rows", () => {
			seed(db, { id: "malformed", metadata: "{not json" });
			seed(db, { id: "no-metadata", metadata: null });
			seed(db, { id: "operator", metadata: JSON.stringify({ sender_role: "user" }) });
			seed(db, { id: "not-user", role: "developer", metadata });
			seed(db, { id: "other-thread", thread_id: OTHER_THREAD, metadata });
			seed(db, { id: "deleted", metadata });
			softDelete(db, "messages", "deleted", SITE);
			seed(db, { id: "errand", content: "full\nbody", metadata });

			expect(listLiveMainSenderUserMessagesByThread(db, THREAD)).toEqual([
				{
					id: "errand",
					content: "full\nbody",
					created_at: makeMessage({ id: "errand" }).created_at,
				},
			]);
		});

		it("orders by timestamp then persisted id, independently of replica insertion order", () => {
			seed(db, { id: "b", metadata });
			seed(db, { id: "a", metadata });
			seed(db, { id: "z", created_at: "2025-12-31T23:59:59.000Z", metadata });
			expect(listLiveMainSenderUserMessagesByThread(db, THREAD).map((row) => row.id)).toEqual([
				"z",
				"a",
				"b",
			]);
		});
	});

	describe("listLiveMainSenderUserMessageIdsByThread", () => {
		const metadata = JSON.stringify({ sender_role: "main" });

		it("returns bare ids of the errands after the summary cursor", () => {
			const at = "2026-01-01T00:00:02.000Z";
			seed(db, { id: "before", created_at: "2026-01-01T00:00:01.000Z", metadata });
			seed(db, { id: "a", created_at: at, metadata });
			seed(db, { id: "b", created_at: at, metadata });
			seed(db, { id: "later", created_at: "2026-01-01T00:00:03.000Z", metadata });
			seed(db, { id: "operator", created_at: "2026-01-01T00:00:03.000Z" });

			expect(
				listLiveMainSenderUserMessageIdsByThread(db, THREAD, { createdAt: at, id: "a" }),
			).toEqual([{ id: "b" }, { id: "later" }]);
			expect(listLiveMainSenderUserMessageIdsByThread(db, THREAD, null)).toHaveLength(4);
		});
	});

	describe("listMessagesByThread (live, ASC)", () => {
		it("returns only live rows of the thread, oldest first", () => {
			seed(db, { id: "b", created_at: "2026-01-01T00:00:02.000Z" });
			seed(db, { id: "a", created_at: "2026-01-01T00:00:01.000Z" });
			seed(db, { id: "dead", created_at: "2026-01-01T00:00:03.000Z" });
			seed(db, { id: "other", thread_id: OTHER_THREAD });
			softDelete(db, "messages", "dead", SITE);

			const rows = listMessagesByThread(db, THREAD);
			expect(rows.map((r) => r.id)).toEqual(["a", "b"]);
		});

		it("returns [] for an unknown thread", () => {
			expect(listMessagesByThread(db, "ghost")).toEqual([]);
		});
	});

	describe("count finders", () => {
		beforeEach(() => {
			seed(db, { id: "u1", role: "user" });
			seed(db, { id: "a1", role: "assistant" });
			seed(db, { id: "a2", role: "assistant" });
			seed(db, { id: "dead", role: "assistant" });
			softDelete(db, "messages", "dead", SITE);
			seed(db, { id: "other-a", role: "assistant", thread_id: OTHER_THREAD });
		});

		it("countLiveMessagesByThread excludes deleted and other threads", () => {
			expect(countLiveMessagesByThread(db, THREAD)).toBe(3);
		});

		it("countLiveAssistantMessagesByThread counts live assistant only", () => {
			expect(countLiveAssistantMessagesByThread(db, THREAD)).toBe(2);
		});

		it("countAssistantMessages counts assistants across all threads, ignoring deleted", () => {
			// a1, a2, dead (in THREAD) + other-a = 4
			expect(countAssistantMessages(db)).toBe(4);
		});

		it("countAssistantMessages is 0 with no assistant rows", () => {
			const fresh = createCoreTestDb();
			applyMetricsSchema(fresh);
			insertRow(fresh, "messages", makeMessage({ id: "only-user", role: "user" }), SITE);
			expect(countAssistantMessages(fresh)).toBe(0);
			fresh.close();
		});
	});

	describe("listLiveMessagesByThreadNewestFirst (LIMIT, returned ASC)", () => {
		it("keeps the newest N live rows but returns them chronologically", () => {
			seed(db, { id: "m1", created_at: "2026-01-01T00:00:01.000Z" });
			seed(db, { id: "m2", created_at: "2026-01-01T00:00:02.000Z" });
			seed(db, { id: "m3", created_at: "2026-01-01T00:00:03.000Z" });
			seed(db, { id: "m4", created_at: "2026-01-01T00:00:04.000Z" });
			seed(db, { id: "dead", created_at: "2026-01-01T00:00:05.000Z" });
			softDelete(db, "messages", "dead", SITE);

			// 4 live rows, cap 2 → newest two (m3, m4), returned ASC.
			const rows = listLiveMessagesByThreadNewestFirst(db, THREAD, 2);
			expect(rows.map((r) => r.id)).toEqual(["m3", "m4"]);
		});
	});

	describe("findFirstMessageContentByThreadAndRole (LIMIT 1; ignores deleted)", () => {
		it("returns the earliest message content of the role, even if soft-deleted", () => {
			seed(db, {
				id: "u-old",
				role: "user",
				content: "first",
				created_at: "2026-01-01T00:00:01.000Z",
			});
			seed(db, {
				id: "u-new",
				role: "user",
				content: "second",
				created_at: "2026-01-01T00:00:02.000Z",
			});
			softDelete(db, "messages", "u-old", SITE);
			// Still returns u-old because the finder ignores deleted.
			expect(findFirstMessageContentByThreadAndRole(db, THREAD, "user")).toEqual({
				content: "first",
			});
		});

		it("miss: null when no message of that role exists", () => {
			seed(db, { id: "u1", role: "user" });
			expect(findFirstMessageContentByThreadAndRole(db, THREAD, "assistant")).toBeNull();
		});
	});

	describe("listSummaryDeltaByThread / countSummaryDeltaByThread (#480 composite cursor)", () => {
		const T = "2026-01-01T00:00:02.000Z";
		beforeEach(() => {
			seed(db, { id: "before", content: "old", created_at: "2026-01-01T00:00:01.000Z" });
			seed(db, { id: "b-at", content: "boundary", created_at: T });
			seed(db, { id: "a-at", content: "same-ts-earlier-id", created_at: T });
			seed(db, { id: "c-at", content: "same-ts-later-id", created_at: T });
			seed(db, {
				id: "after",
				role: "assistant",
				content: "new",
				created_at: "2026-01-01T00:00:03.000Z",
			});
			seed(db, {
				id: "dead",
				role: "tool_call",
				content: "x",
				created_at: "2026-01-01T00:00:04.000Z",
			});
			softDelete(db, "messages", "dead", SITE);
			seed(db, { id: "other", thread_id: OTHER_THREAD, created_at: "2026-01-01T00:00:05.000Z" });
		});

		it("null cursor reads the whole live thread ordered by (created_at, id)", () => {
			const ids = listSummaryDeltaByThread(db, THREAD, null).map((r) => r.id);
			expect(ids).toEqual(["before", "a-at", "b-at", "c-at", "after"]);
			expect(countSummaryDeltaByThread(db, THREAD, null)).toBe(5);
		});

		it("equal-timestamp rows sorting after the cursor id are still delivered; deleted rows never are", () => {
			const rows = listSummaryDeltaByThread(db, THREAD, { createdAt: T, id: "b-at" });
			expect(rows.map((r) => r.id)).toEqual(["c-at", "after"]);
			expect(rows[0]).toEqual({
				id: "c-at",
				role: "user",
				content: "same-ts-later-id",
				created_at: T,
			});
			expect(countSummaryDeltaByThread(db, THREAD, { createdAt: T, id: "b-at" })).toBe(2);
		});

		it("an empty-id legacy cursor admits every row sharing the watermark timestamp", () => {
			const ids = listSummaryDeltaByThread(db, THREAD, { createdAt: T, id: "" }).map((r) => r.id);
			expect(ids).toEqual(["a-at", "b-at", "c-at", "after"]);
		});
	});

	describe("findLatestLiveUserMessageByThread", () => {
		it("returns the newest live user row, the later insert winning a timestamp tie", () => {
			const at = "2026-01-01T00:00:03.000Z";
			seed(db, { id: "u-old", role: "user", created_at: "2026-01-01T00:00:01.000Z" });
			seed(db, { id: "z-first", role: "user", content: "first", created_at: at });
			seed(db, { id: "a-second", role: "user", content: "second", created_at: at });
			seed(db, { id: "dead", role: "user", content: "x", created_at: "2026-01-01T00:00:05.000Z" });
			softDelete(db, "messages", "dead", SITE);
			seed(db, { id: "a1", role: "assistant", created_at: "2026-01-01T00:00:09.000Z" });

			expect(findLatestLiveUserMessageByThread(db, THREAD)).toEqual({
				content: "second",
				created_at: at,
			});
		});

		it("miss: null with no live user messages", () => {
			seed(db, { id: "a1", role: "assistant" });
			expect(findLatestLiveUserMessageByThread(db, THREAD)).toBeNull();
		});
	});

	describe("listRecentLiveMessageContentByThread (LIMIT, DESC)", () => {
		it("returns newest N live contents, newest first", () => {
			seed(db, { id: "m1", content: "one", created_at: "2026-01-01T00:00:01.000Z" });
			seed(db, { id: "m2", content: "two", created_at: "2026-01-01T00:00:02.000Z" });
			seed(db, { id: "m3", content: "three", created_at: "2026-01-01T00:00:03.000Z" });
			seed(db, { id: "dead", content: "X", created_at: "2026-01-01T00:00:09.000Z" });
			softDelete(db, "messages", "dead", SITE);

			const rows = listRecentLiveMessageContentByThread(db, THREAD, 2);
			expect(rows.map((r) => r.content)).toEqual(["three", "two"]);
		});
	});

	describe("findLatestLiveAssistantMessageCreatedAtByThread", () => {
		it("returns latest live assistant timestamp", () => {
			seed(db, { id: "a1", role: "assistant", created_at: "2026-01-01T00:00:02.000Z" });
			seed(db, { id: "a2", role: "assistant", created_at: "2026-01-01T00:00:04.000Z" });
			seed(db, { id: "u1", role: "user", created_at: "2026-01-01T00:00:09.000Z" });
			expect(findLatestLiveAssistantMessageCreatedAtByThread(db, THREAD)).toEqual({
				created_at: "2026-01-01T00:00:04.000Z",
			});
		});

		it("miss: null with no live assistant messages", () => {
			seed(db, { id: "u1", role: "user" });
			expect(findLatestLiveAssistantMessageCreatedAtByThread(db, THREAD)).toBeNull();
		});
	});

	describe("findFirstLiveUserMessageByThreadSince (> since, ASC LIMIT 1)", () => {
		it("returns the earliest live user message strictly after the cutoff", () => {
			seed(db, {
				id: "at",
				role: "user",
				content: "boundary",
				created_at: "2026-01-01T00:00:02.000Z",
			});
			seed(db, {
				id: "next",
				role: "user",
				content: "earliest-after",
				created_at: "2026-01-01T00:00:03.000Z",
			});
			seed(db, {
				id: "later",
				role: "user",
				content: "later",
				created_at: "2026-01-01T00:00:04.000Z",
			});

			// strict > "...02" excludes "at"; earliest after is "next"
			expect(findFirstLiveUserMessageByThreadSince(db, THREAD, "2026-01-01T00:00:02.000Z")).toEqual(
				{ id: "next", content: "earliest-after", role: "user" },
			);
		});

		it("miss: null when no live user message follows the cutoff", () => {
			seed(db, { id: "u1", role: "user", created_at: "2026-01-01T00:00:01.000Z" });
			expect(
				findFirstLiveUserMessageByThreadSince(db, THREAD, "2026-01-01T00:00:05.000Z"),
			).toBeNull();
		});
	});

	describe("findLatestLiveMessageCreatedAtByThread (any role)", () => {
		it("returns latest live timestamp regardless of role", () => {
			seed(db, { id: "u1", role: "user", created_at: "2026-01-01T00:00:02.000Z" });
			seed(db, { id: "tc", role: "tool_call", created_at: "2026-01-01T00:00:05.000Z" });
			seed(db, { id: "dead", role: "assistant", created_at: "2026-01-01T00:00:09.000Z" });
			softDelete(db, "messages", "dead", SITE);
			expect(findLatestLiveMessageCreatedAtByThread(db, THREAD)).toEqual({
				created_at: "2026-01-01T00:00:05.000Z",
			});
		});

		it("miss: null for an empty thread", () => {
			expect(findLatestLiveMessageCreatedAtByThread(db, "ghost")).toBeNull();
		});
	});

	describe("listLiveMessageDeltaByThreadSince (> since; ASC, rowid tiebreak)", () => {
		it("returns live rows strictly after the cutoff, stable by rowid on ties", () => {
			seed(db, { id: "before", created_at: "2026-01-01T00:00:01.000Z" });
			// three identical timestamps after the cutoff → insertion-order tiebreak
			seed(db, { id: "d1", created_at: "2026-01-01T00:00:03.000Z" });
			seed(db, { id: "d2", created_at: "2026-01-01T00:00:03.000Z" });
			seed(db, { id: "d3", created_at: "2026-01-01T00:00:03.000Z" });
			seed(db, { id: "dead", created_at: "2026-01-01T00:00:04.000Z" });
			softDelete(db, "messages", "dead", SITE);

			const rows = listLiveMessageDeltaByThreadSince(db, THREAD, "2026-01-01T00:00:02.000Z");
			expect(rows.map((r) => r.id)).toEqual(["d1", "d2", "d3"]);
			// projection includes the deleted column
			expect(rows[0].deleted).toBe(0);
		});
	});

	describe("listLiveMessageProjectionByThreadNewestFirst (DESC, rowid DESC, LIMIT)", () => {
		it("returns newest-first live rows, rowid DESC tiebreak, capped", () => {
			seed(db, { id: "p1", created_at: "2026-01-01T00:00:01.000Z" });
			// identical timestamps → newest by rowid DESC = p3, p2
			seed(db, { id: "p2", created_at: "2026-01-01T00:00:02.000Z" });
			seed(db, { id: "p3", created_at: "2026-01-01T00:00:02.000Z" });
			seed(db, { id: "dead", created_at: "2026-01-01T00:00:09.000Z" });
			softDelete(db, "messages", "dead", SITE);

			const rows = listLiveMessageProjectionByThreadNewestFirst(db, THREAD, 2);
			expect(rows.map((r) => r.id)).toEqual(["p3", "p2"]);
		});
	});

	describe("listLiveMessageProjectionByThreadSince (>= since; ASC, rowid tiebreak)", () => {
		it("returns live rows at/after the inclusive cutoff", () => {
			seed(db, { id: "before", created_at: "2026-01-01T00:00:01.000Z" });
			seed(db, { id: "at", created_at: "2026-01-01T00:00:02.000Z" });
			seed(db, { id: "after", created_at: "2026-01-01T00:00:03.000Z" });

			const rows = listLiveMessageProjectionByThreadSince(db, THREAD, "2026-01-01T00:00:02.000Z");
			// >= includes "at"
			expect(rows.map((r) => r.id)).toEqual(["at", "after"]);
		});

		// #936: clock comparison picks the wrong rows when host clocks differ.
		const SINCE = "2026-01-01T00:00:10.000Z";
		const marked = (run: string) => JSON.stringify({ agent_run: { id: run } });
		const wakeupMeta = JSON.stringify({ source: "scheduler", task_id: "t" });
		const ids = (rows: Message[]) => rows.map((r) => r.id);

		it("keeps this run's rows written by a host whose clock is behind (#936)", () => {
			// The run starts at SINCE on the claiming host; the loop's host runs 5 s behind.
			seed(db, {
				id: "wake",
				role: "developer",
				created_at: "2026-01-01T00:00:05.000Z",
				modified_at: "2026-01-01T00:00:05.000Z",
				metadata: wakeupMeta,
			});
			seed(db, {
				id: "call",
				role: "tool_call",
				created_at: "2026-01-01T00:00:06.000Z",
				modified_at: "2026-01-01T00:00:06.000Z",
				metadata: marked("R"),
			});
			seed(db, {
				id: "result",
				role: "tool_result",
				created_at: "2026-01-01T00:00:07.000Z",
				modified_at: "2026-01-01T00:00:07.000Z",
				metadata: JSON.stringify({ call_message: "call" }),
			});
			const rows = listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, {
				runId: "R",
				wakeupMessageId: "wake",
			});
			expect(ids(rows)).toEqual(["wake", "call", "result"]);
		});

		it("leaves out an earlier run's rows dated or edited past the start on a host ahead (#936)", () => {
			// An earlier run on a host a day ahead; its reply was redacted during this run.
			seed(db, {
				id: "old-wake",
				role: "developer",
				created_at: "2026-01-02T00:00:00.000Z",
				modified_at: "2026-01-02T00:00:00.000Z",
				metadata: wakeupMeta,
			});
			seed(db, {
				id: "old-reply",
				role: "assistant",
				created_at: "2026-01-02T00:00:01.000Z",
				modified_at: "2026-01-01T00:00:11.000Z",
				metadata: marked("OLD"),
			});
			seed(db, {
				id: "wake",
				role: "developer",
				created_at: "2026-01-02T00:00:02.000Z",
				modified_at: "2026-01-02T00:00:02.000Z",
				metadata: wakeupMeta,
			});
			seed(db, {
				id: "reply",
				role: "assistant",
				created_at: "2026-01-02T00:00:03.000Z",
				modified_at: "2026-01-02T00:00:03.000Z",
				metadata: marked("R"),
			});
			const rows = listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, {
				runId: "R",
				wakeupMessageId: "wake",
			});
			expect(ids(rows)).toEqual(["wake", "reply"]);
		});

		it("falls back to the clock for rows that name no run (#936)", () => {
			seed(db, { id: "old-note", role: "developer", created_at: "2026-01-01T00:00:05.000Z" });
			seed(db, { id: "note", role: "developer", created_at: "2026-01-01T00:00:11.000Z" });
			seed(db, {
				id: "legacy",
				role: "assistant",
				created_at: "2026-01-01T00:00:12.000Z",
				modified_at: "2026-01-01T00:00:12.000Z",
			});
			const rows = listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, { runId: "R" });
			expect(ids(rows)).toEqual(["note", "legacy"]);
			expect(ids(listLiveMessageProjectionByThreadSince(db, THREAD, SINCE))).toEqual([
				"note",
				"legacy",
			]);
		});

		// The review of 910612b0 (#936): a note with NULL, invalid or unrelated metadata
		// must stay when the run is named, as it does without a run identity.
		const NOTE_METADATA: Array<[name: string, metadata: string | null]> = [
			["null", null],
			["invalid", "{not json"],
			["unrelated", JSON.stringify({ foo: 1 })],
			["array", "[1]"],
			["string", JSON.stringify("scheduler")],
			["run-not-object", JSON.stringify({ agent_run: "R", source: 7 })],
		];
		for (const [name, metadata] of NOTE_METADATA) {
			it(`keeps a note with ${name} metadata when the run and its wakeup are named (#936)`, () => {
				seed(db, {
					id: "wake",
					role: "developer",
					created_at: "2026-01-01T00:00:10.000Z",
					metadata: wakeupMeta,
				});
				seed(db, {
					id: "early",
					role: "developer",
					created_at: "2026-01-01T00:00:05.000Z",
					metadata,
				});
				seed(db, {
					id: "note",
					role: "developer",
					created_at: "2026-01-01T00:00:11.000Z",
					metadata,
				});
				seed(db, { id: "user", role: "user", created_at: "2026-01-01T00:00:12.000Z", metadata });
				// Storage rejects a tool result whose metadata is not JSON.
				const storable = name !== "invalid";
				if (storable) {
					seed(db, {
						id: "result",
						role: "tool_result",
						created_at: "2026-01-01T00:00:13.000Z",
						metadata,
					});
				}
				const named = listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, {
					runId: "R",
					wakeupMessageId: "wake",
				});
				expect(ids(named)).toEqual(["wake", "note", "user", ...(storable ? ["result"] : [])]);
				expect(ids(listLiveMessageProjectionByThreadSince(db, THREAD, SINCE))).toEqual(ids(named));
			});
		}

		it("falls back to the clock for a result whose call has invalid or no metadata (#936)", () => {
			seed(db, {
				id: "wake",
				role: "developer",
				created_at: "2026-01-01T00:00:10.000Z",
				metadata: wakeupMeta,
			});
			seed(db, {
				id: "bad-call",
				role: "tool_call",
				created_at: "2026-01-01T00:00:05.000Z",
				metadata: "{oops",
			});
			seed(db, { id: "bare-call", role: "tool_call", created_at: "2026-01-01T00:00:05.000Z" });
			for (const [id, call, at] of [
				["r-bad-early", "bad-call", "2026-01-01T00:00:06.000Z"],
				["r-bad", "bad-call", "2026-01-01T00:00:11.000Z"],
				["r-bare", "bare-call", "2026-01-01T00:00:12.000Z"],
				["r-gone", "no-such-call", "2026-01-01T00:00:13.000Z"],
			] as const) {
				seed(db, {
					id,
					role: "tool_result",
					created_at: at,
					metadata: JSON.stringify({ call_message: call }),
				});
			}
			const rows = listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, {
				runId: "R",
				wakeupMessageId: "wake",
			});
			expect(ids(rows)).toEqual(["wake", "r-bad", "r-bare", "r-gone"]);
		});

		it("leaves out only scheduler wakeups other than the run's own (#936)", () => {
			seed(db, {
				id: "other-wake",
				role: "developer",
				created_at: "2026-01-01T00:00:11.000Z",
				metadata: wakeupMeta,
			});
			seed(db, {
				id: "wake",
				role: "developer",
				created_at: "2026-01-01T00:00:12.000Z",
				metadata: wakeupMeta,
			});
			seed(db, {
				id: "user-scheduler",
				role: "user",
				created_at: "2026-01-01T00:00:13.000Z",
				metadata: wakeupMeta,
			});
			const rows = listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, {
				runId: "R",
				wakeupMessageId: "wake",
			});
			expect(ids(rows)).toEqual(["wake", "user-scheduler"]);
		});

		// The wakeup's host dates each row after every row it already holds in the thread
		// (insertMessageRow), so its rows order against the wakeup by created_at. Their
		// modified_at stays on that host's clock.
		it("keeps this run's notes when a future-dated row pushed the wakeup ahead (#936)", () => {
			seed(db, {
				id: "peer-future",
				role: "assistant",
				created_at: "2026-01-02T00:00:00.000Z",
				host_origin: "peer",
				metadata: marked("OLD"),
			});
			// An earlier run's note on this host, redacted during this run.
			seed(db, {
				id: "old-note",
				role: "developer",
				created_at: "2026-01-02T00:00:00.001Z",
				modified_at: "2026-01-01T00:00:11.000Z",
			});
			seed(db, {
				id: "wake",
				role: "developer",
				created_at: "2026-01-02T00:00:00.002Z",
				modified_at: SINCE,
				metadata: wakeupMeta,
			});
			seed(db, {
				id: "note",
				role: "developer",
				created_at: "2026-01-02T00:00:00.003Z",
				modified_at: SINCE,
			});
			const rows = listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, {
				runId: "R",
				wakeupMessageId: "wake",
			});
			expect(ids(rows)).toEqual(["wake", "note"]);
		});

		it("times another host's unnamed rows against the run start when its clock is behind (#936)", () => {
			seed(db, {
				id: "old-note",
				role: "developer",
				created_at: "2026-01-01T00:00:09.000Z",
				modified_at: "2026-01-01T00:00:12.000Z",
			});
			seed(db, { id: "wake", role: "developer", created_at: SINCE, metadata: wakeupMeta });
			seed(db, { id: "note", role: "developer", created_at: "2026-01-01T00:00:10.001Z" });
			// A peer 5 s behind: an unnamed row it wrote during the run but dated before
			// the start is left out; the clock is all such a row has.
			seed(db, {
				id: "peer-early",
				role: "user",
				created_at: "2026-01-01T00:00:06.000Z",
				host_origin: "peer",
			});
			seed(db, {
				id: "peer-late",
				role: "user",
				created_at: "2026-01-01T00:00:11.000Z",
				host_origin: "peer",
			});
			const rows = listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, {
				runId: "R",
				wakeupMessageId: "wake",
			});
			expect(ids(rows)).toEqual(["wake", "note", "peer-late"]);
		});

		// Sync and snapshot reseeds store rows in any order; selection must not depend on it.
		it("keeps unnamed rows from the wakeup's host when that host's clock is behind (#936)", () => {
			seed(db, { id: "old-note", role: "developer", created_at: "2026-01-01T00:00:04.000Z" });
			seed(db, {
				id: "wake",
				role: "developer",
				created_at: "2026-01-01T00:00:05.000Z",
				metadata: wakeupMeta,
			});
			seed(db, { id: "note", role: "developer", created_at: "2026-01-01T00:00:06.000Z" });
			seed(db, {
				id: "peer-early",
				role: "user",
				created_at: "2026-01-01T00:00:06.000Z",
				host_origin: "peer",
			});
			const rows = listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, {
				runId: "R",
				wakeupMessageId: "wake",
			});
			expect(ids(rows)).toEqual(["wake", "note"]);
		});

		for (const order of ["wakeup-last", "reversed", "shuffled"] as const) {
			it(`selects this run's rows whatever order they were stored in: ${order} (#936)`, () => {
				const all: Array<Partial<Message> & { id: string }> = [
					{
						id: "old-reply",
						role: "assistant",
						created_at: "2026-01-01T00:00:01.000Z",
						metadata: marked("OLD"),
					},
					{
						id: "wake",
						role: "developer",
						created_at: "2026-01-01T00:00:04.000Z",
						metadata: wakeupMeta,
					},
					{
						id: "call",
						role: "tool_call",
						created_at: "2026-01-01T00:00:05.000Z",
						metadata: marked("R"),
					},
					// A relayed client result, written by the session host with no run marker.
					{
						id: "result",
						role: "tool_result",
						created_at: "2026-01-01T00:00:06.000Z",
						host_origin: "session",
						metadata: JSON.stringify({ call_message: "call" }),
					},
					{
						id: "reply",
						role: "assistant",
						created_at: "2026-01-01T00:00:07.000Z",
						metadata: marked("R"),
					},
				];
				const stored =
					order === "wakeup-last"
						? [...all.filter((r) => r.id !== "wake"), all[1]]
						: order === "reversed"
							? [...all].reverse()
							: [all[3], all[4], all[0], all[2], all[1]];
				for (const row of stored) if (row) seed(db, row);
				const rows = listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, {
					runId: "R",
					wakeupMessageId: "wake",
				});
				expect(ids(rows)).toEqual(["wake", "call", "result", "reply"]);
			});
		}

		// The review of 34bce417 (#936): an intake turn on a task's thread loads what the clock
		// selection loads, rows naming another run included.
		const intake = (id: string) => ({ runId: "R", intakeMessageId: id });

		it("keeps a task's wakeup and report in an intake turn that answers it (#936)", () => {
			seed(db, {
				id: "wake",
				role: "developer",
				created_at: "2026-01-01T00:00:10.000Z",
				metadata: wakeupMeta,
			});
			seed(db, {
				id: "report",
				role: "assistant",
				created_at: "2026-01-01T00:00:40.000Z",
				metadata: marked("TASK-RUN"),
			});
			seed(db, { id: "reply", role: "user", created_at: "2026-01-01T00:05:10.000Z" });
			const clock = ids(listLiveMessageProjectionByThreadSince(db, THREAD, SINCE));
			expect(clock).toEqual(["wake", "report", "reply"]);
			expect(
				ids(listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, intake("reply"))),
			).toEqual(clock);
		});

		it("keeps an earlier intake run's reply in a later intake turn (#936)", () => {
			seed(db, { id: "u1", role: "user", created_at: "2026-01-01T00:00:11.000Z" });
			seed(db, {
				id: "a1",
				role: "assistant",
				created_at: "2026-01-01T00:00:12.000Z",
				metadata: marked("R1"),
			});
			seed(db, { id: "u2", role: "user", created_at: "2026-01-01T00:00:13.000Z" });
			const clock = ids(listLiveMessageProjectionByThreadSince(db, THREAD, SINCE));
			expect(clock).toEqual(["u1", "a1", "u2"]);
			expect(ids(listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, intake("u2")))).toEqual(
				clock,
			);
		});

		it("adds an intake turn's own message and run rows that skew dates before the start (#936)", () => {
			// What the clock keeps, an earlier run's row edited during this run included.
			seed(db, {
				id: "old-reply",
				role: "assistant",
				created_at: "2026-01-02T00:00:00.000Z",
				modified_at: "2026-01-01T00:00:11.000Z",
				metadata: marked("OLD"),
			});
			seed(db, { id: "old-user", role: "user", created_at: "2026-01-01T00:00:01.000Z" });
			// Written on hosts behind the run start.
			seed(db, {
				id: "msg",
				role: "user",
				created_at: "2026-01-01T00:00:05.000Z",
				host_origin: "peer",
			});
			seed(db, {
				id: "call",
				role: "tool_call",
				created_at: "2026-01-01T00:00:06.000Z",
				metadata: marked("R"),
			});
			seed(db, {
				id: "result",
				role: "tool_result",
				created_at: "2026-01-01T00:00:07.000Z",
				host_origin: "session",
				metadata: JSON.stringify({ call_message: "call" }),
			});
			expect(ids(listLiveMessageProjectionByThreadSince(db, THREAD, SINCE))).toEqual(["old-reply"]);
			expect(ids(listLiveMessageProjectionByThreadSince(db, THREAD, SINCE, intake("msg")))).toEqual(
				["msg", "call", "result", "old-reply"],
			);
		});
	});

	describe("metadata for the user-message envelope", () => {
		it("reaches the projections and envelope reader for user rows only", () => {
			const metadata = JSON.stringify({ user_name: "Alice" });
			const since = "2025-01-01T00:00:00.000Z";
			seed(db, { id: "stamped", metadata });
			seed(db, { id: "plain" });
			seed(db, { id: "reply", role: "assistant", metadata });
			for (const rows of [
				listLiveMessageDeltaByThreadSince(db, THREAD, since),
				listLiveMessageProjectionByThreadSince(db, THREAD, since),
				listLiveMessageProjectionByThreadNewestFirst(db, THREAD, 10).reverse(),
			]) {
				expect(rows.map((row) => row.metadata)).toEqual([metadata, null, null]);
			}
			expect(listUserMessageEnvelopeInputs(db, ["stamped", "plain", "reply", "absent"])).toEqual([
				{ id: "stamped", created_at: "2026-01-01T00:00:00.000Z", metadata },
			]);
			expect(listUserMessageEnvelopeInputs(db, [])).toEqual([]);
		});
	});

	describe("thread history mark (#884)", () => {
		const t = (s: number) => `2026-01-01T00:00:0${s}.000Z`;
		const unchanged = (mark: ThreadHistoryMark) => isThreadHistoryUnchanged(db, THREAD, mark);

		it("changes for edits, removals and late rows, but not for newer rows or metadata", () => {
			seed(db, { id: "a", created_at: t(1) });
			seed(db, { id: "b", created_at: t(5) });
			const mark = readThreadHistoryMark(db, THREAD);
			expect(mark).toEqual({ lastMessageCreatedAt: t(5), liveCount: 2, editSeq: 0 });

			seed(db, { id: "newer", created_at: t(6) });
			db.run("UPDATE messages SET content = 'edited' WHERE id = 'newer'");
			db.run("UPDATE messages SET metadata = '{}', modified_at = ? WHERE id = 'a'", [t(9)]);
			db.run("UPDATE messages SET content = content WHERE id = 'a'");
			expect(unchanged(mark)).toBe(true);

			db.run("UPDATE messages SET content = '[redacted]' WHERE id = 'a'");
			expect(unchanged(mark)).toBe(false);
			const edited = readThreadHistoryMark(db, THREAD);
			expect(unchanged(edited)).toBe(true);
			// A second edit of the same row is a new change.
			db.run("UPDATE messages SET content = 'again' WHERE id = 'a'");
			expect(unchanged(edited)).toBe(false);

			const beforeLate = readThreadHistoryMark(db, THREAD);
			seed(db, { id: "late", created_at: t(2) });
			expect(unchanged(beforeLate)).toBe(false);
			const beforeTie = readThreadHistoryMark(db, THREAD);
			seed(db, { id: "tie", created_at: t(6) });
			expect(unchanged(beforeTie)).toBe(false);
		});

		it("sees a removal hidden by a late arrival, hard deletes and upserts", () => {
			seed(db, { id: "a", created_at: t(1) });
			seed(db, { id: "b", created_at: t(5) });
			let mark = readThreadHistoryMark(db, THREAD);
			softDelete(db, "messages", "a", SITE);
			seed(db, { id: "late", created_at: t(2) });
			expect(unchanged(mark)).toBe(false);

			mark = readThreadHistoryMark(db, THREAD);
			db.run("DELETE FROM messages WHERE id = 'late'");
			seed(db, { id: "late-2", created_at: t(2) });
			expect(unchanged(mark)).toBe(false);

			mark = readThreadHistoryMark(db, THREAD);
			db.run(
				"INSERT INTO messages (id,thread_id,role,content,created_at,host_origin) VALUES ('b',?,'user','[redacted]',?,'h') ON CONFLICT(id) DO UPDATE SET content = excluded.content",
				[THREAD, t(5)],
			);
			expect(unchanged(mark)).toBe(false);
		});

		it("answers from covering indexes, never message rows", () => {
			const plan = (query: string) =>
				(db.query(`EXPLAIN QUERY PLAN ${query}`).all() as Array<{ detail: string }>)
					.map((row) => row.detail)
					.join("\n");
			expect(
				plan(
					"SELECT count(*) FROM messages WHERE thread_id = 'x' AND deleted = 0 AND created_at <= 'y'",
				),
			).toContain("USING COVERING INDEX idx_messages_live_thread_created");
			expect(
				plan(
					"SELECT seq FROM message_edits WHERE thread_id = 'x' AND seq > 1 AND created_at <= 'y' LIMIT 1",
				),
			).toContain("USING COVERING INDEX idx_message_edits_thread");
		});
	});

	it("countToolResultRows counts live and deleted results of one call only (#884)", () => {
		seed(db, { id: "r1", role: "tool_result", tool_name: "call_1" });
		seed(db, { id: "r2", role: "tool_result", tool_name: "call_1" });
		seed(db, { id: "other", role: "tool_result", tool_name: "call_2" });
		seed(db, { id: "not-a-result", role: "tool_call", tool_name: "call_1" });
		softDelete(db, "messages", "r2", SITE);
		expect(countToolResultRows(db, THREAD, "call_1", null)).toBe(2);
		expect(countToolResultRows(db, "another-thread", "call_1", null)).toBe(0);
	});

	// #201 — the inline client-tool resolver an aux (nested) loop uses. The WS
	// layer persists a client tool result as role='tool_result' with
	// tool_name=call_id, so this is the lookup that stands in for a loop re-wake.
	describe("findToolResultByThreadAndCallId", () => {
		it("finds the result for a (thread, call_id) pair", () => {
			seed(db, {
				id: "tr1",
				role: "tool_result",
				tool_name: "call_1",
				content: "file contents",
			});
			expect(findToolResultByThreadAndCallId(db, THREAD, "call_1")).toEqual({
				content: "file contents",
				exit_code: null,
			});
		});

		it("carries a non-zero exit_code through so callers can flag an error", () => {
			seed(db, {
				id: "tr-err",
				role: "tool_result",
				tool_name: "call_2",
				content: "Error: nope",
				exit_code: 1,
			});
			expect(findToolResultByThreadAndCallId(db, THREAD, "call_2")?.exit_code).toBe(1);
		});

		// call_ids are only unique WITHIN a turn — boundless reuses call_1, call_2,
		// … every turn — so the newest row is the live one.
		it("returns the newest row when a call_id was reused across turns", () => {
			seed(db, {
				id: "tr-old",
				role: "tool_result",
				tool_name: "call_1",
				content: "stale turn",
				created_at: "2026-01-01T00:00:00.000Z",
			});
			seed(db, {
				id: "tr-new",
				role: "tool_result",
				tool_name: "call_1",
				content: "current turn",
				created_at: "2026-06-01T00:00:00.000Z",
			});
			expect(findToolResultByThreadAndCallId(db, THREAD, "call_1")?.content).toBe("current turn");
		});

		it("ignores rows of other roles that share the tool_name", () => {
			seed(db, { id: "tc1", role: "tool_call", tool_name: "call_1", content: "the call" });
			expect(findToolResultByThreadAndCallId(db, THREAD, "call_1")).toBeNull();
		});

		it("ignores soft-deleted rows", () => {
			seed(db, { id: "tr-del", role: "tool_result", tool_name: "call_1", content: "gone" });
			softDelete(db, "messages", "tr-del", SITE);
			expect(findToolResultByThreadAndCallId(db, THREAD, "call_1")).toBeNull();
		});

		it("scopes to the owning thread", () => {
			seed(db, {
				id: "tr-other",
				thread_id: OTHER_THREAD,
				role: "tool_result",
				tool_name: "call_1",
				content: "other thread",
			});
			expect(findToolResultByThreadAndCallId(db, THREAD, "call_1")).toBeNull();
			expect(findToolResultByThreadAndCallId(db, OTHER_THREAD, "call_1")?.content).toBe(
				"other thread",
			);
		});

		it("misses cleanly when no result exists yet", () => {
			expect(findToolResultByThreadAndCallId(db, THREAD, "never")).toBeNull();
		});

		describe("countBackgroundToolCallsByThread", () => {
			it("counts live tool_result rows still carrying the background marker", () => {
				seed(db, {
					id: "bg1",
					role: "tool_result",
					metadata: JSON.stringify({ background: true }),
				});
				seed(db, {
					id: "bg2",
					role: "tool_result",
					metadata: JSON.stringify({ background: true }),
				});
				expect(countBackgroundToolCallsByThread(db, THREAD)).toBe(2);
			});

			it("ignores resolved tool_result rows whose background marker was stripped", () => {
				seed(db, {
					id: "resolved",
					role: "tool_result",
					metadata: JSON.stringify({ other: 1 }),
				});
				expect(countBackgroundToolCallsByThread(db, THREAD)).toBe(0);
			});

			it("ignores soft-deleted background placeholders", () => {
				seed(db, {
					id: "bg1",
					role: "tool_result",
					metadata: JSON.stringify({ background: true }),
				});
				softDelete(db, "messages", "bg1", SITE);
				expect(countBackgroundToolCallsByThread(db, THREAD)).toBe(0);
			});

			it("returns 0 for a thread with no background placeholders", () => {
				expect(countBackgroundToolCallsByThread(db, "thread-empty")).toBe(0);
			});
		});

		describe("findBackgroundAuxSeed", () => {
			it("returns the parent thread/call ids and instructions for the oldest seed user message", () => {
				seed(db, {
					id: "seed",
					role: "user",
					host_origin: "owner-site",
					content: "do the thing",
					created_at: "2026-01-01T00:00:00.000Z",
					metadata: JSON.stringify({
						background_parent: { thread_id: "parent-t", call_id: "call-9" },
					}),
				});
				expect(findBackgroundAuxSeed(db, THREAD)).toEqual({
					seedMessageId: "seed",
					hostOrigin: "owner-site",
					parentThreadId: "parent-t",
					parentCallId: "call-9",
					seededAt: "2026-01-01T00:00:00.000Z",
					instructions: "do the thing",
					timeoutAttempts: 0,
				});
			});

			it("reads persisted timeout attempts from the seed metadata", () => {
				seed(db, {
					id: "seed",
					role: "user",
					content: "do the thing",
					metadata: JSON.stringify({
						background_parent: { thread_id: "parent-t", call_id: "call-9" },
						background_timeout_attempts: 2,
					}),
				});
				expect(findBackgroundAuxSeed(db, THREAD)?.timeoutAttempts).toBe(2);
			});

			it("ignores non-numeric timeout attempts in seed metadata", () => {
				seed(db, {
					id: "seed",
					role: "user",
					content: "do the thing",
					metadata: JSON.stringify({
						background_parent: { thread_id: "parent-t", call_id: "call-9" },
						background_timeout_attempts: "2",
					}),
				});
				expect(findBackgroundAuxSeed(db, THREAD)?.timeoutAttempts).toBe(0);
			});

			it("returns null for a foreground thread whose user message has no background_parent", () => {
				seed(db, { id: "plain", role: "user", content: "hi" });
				expect(findBackgroundAuxSeed(db, THREAD)).toBeNull();
			});

			it("picks the earliest seed when several carry the marker", () => {
				seed(db, {
					id: "later",
					role: "user",
					content: "second",
					created_at: "2026-01-02T00:00:00.000Z",
					metadata: JSON.stringify({
						background_parent: { thread_id: "p", call_id: "c-late" },
					}),
				});
				seed(db, {
					id: "earlier",
					role: "user",
					content: "first",
					created_at: "2026-01-01T00:00:00.000Z",
					metadata: JSON.stringify({
						background_parent: { thread_id: "p", call_id: "c-early" },
					}),
				});
				expect(findBackgroundAuxSeed(db, THREAD)?.parentCallId).toBe("c-early");
			});
		});

		describe("findUnresolvedBackgroundPlaceholder", () => {
			it("returns the placeholder id while it still carries the background marker", () => {
				seed(db, {
					id: "ph1",
					role: "tool_result",
					tool_name: "call-1",
					metadata: JSON.stringify({ background: true }),
				});
				expect(findUnresolvedBackgroundPlaceholder(db, THREAD, "call-1")).toEqual({ id: "ph1" });
			});

			it("returns null once the marker has been stripped (resolved)", () => {
				seed(db, {
					id: "ph1",
					role: "tool_result",
					tool_name: "call-1",
					metadata: JSON.stringify({ resolved: true }),
				});
				expect(findUnresolvedBackgroundPlaceholder(db, THREAD, "call-1")).toBeNull();
			});

			it("returns null for a call id with no placeholder", () => {
				expect(findUnresolvedBackgroundPlaceholder(db, THREAD, "never")).toBeNull();
			});
		});
	});

	describe("listUnresolvedBackgroundToolPlaceholders (boot-time orphan reap)", () => {
		const backgroundMeta = (executionId: string) =>
			JSON.stringify({ background: true, background_tool: { execution_id: executionId } });

		it("returns only this host's live unresolved background tool placeholders", () => {
			seed(db, {
				id: "ph1",
				role: "tool_result",
				tool_name: "call-1",
				metadata: backgroundMeta("ex-1"),
			});
			seed(db, {
				id: "other-host",
				role: "tool_result",
				tool_name: "call-2",
				host_origin: "host-b",
				metadata: backgroundMeta("ex-2"),
			});
			seed(db, {
				id: "resolved",
				role: "tool_result",
				tool_name: "call-3",
				metadata: JSON.stringify({ resolved: true }),
			});
			seed(db, {
				id: "no-execution",
				role: "tool_result",
				tool_name: "call-4",
				metadata: JSON.stringify({ background: true }),
			});
			seed(db, {
				id: "deleted",
				role: "tool_result",
				tool_name: "call-5",
				metadata: backgroundMeta("ex-5"),
			});
			softDelete(db, "messages", "deleted", SITE);

			expect(listUnresolvedBackgroundToolPlaceholders(db, "host-a")).toEqual([
				{
					id: "ph1",
					thread_id: THREAD,
					call_id: "call-1",
					execution_id: "ex-1",
					created_at: "2026-01-01T00:00:00.000Z",
				},
			]);
		});

		it("searches the partial background-placeholder index instead of scanning messages", () => {
			// Capture the exact SQL the finder prepares so the plan check follows the
			// real compiled query, bound-parameter shape included.
			const captured: string[] = [];
			const spy = new Proxy(db, {
				get(target, prop) {
					if (prop === "query") {
						return (sqlText: string) => {
							captured.push(sqlText);
							return target.query(sqlText);
						};
					}
					const value = Reflect.get(target, prop);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			listUnresolvedBackgroundToolPlaceholders(spy, "host-a");
			expect(captured).toHaveLength(1);

			const plan = db
				.query(`EXPLAIN QUERY PLAN ${captured[0]}`)
				.all("tool_result", 0, "host-a", 1) as Array<{ detail: string }>;
			const details = plan.map((row) => row.detail);
			expect(details).toContain(
				"SEARCH messages USING INDEX idx_messages_background_placeholders (host_origin=?)",
			);
			expect(details.some((detail) => detail.startsWith("SCAN messages"))).toBe(false);
		});
	});
});

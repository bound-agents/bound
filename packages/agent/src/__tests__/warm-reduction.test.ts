/**
 * #484 / #482 / #483 warm-path contract tests.
 *
 * Pre-fix: cold Stage 5b ran `substituteUnsupportedBlocks` over history, but
 * warm deltas were converted and appended without it — an image delta on a
 * non-vision model, or a `file_ref` image/document, reached the driver
 * unprojected. Warm stubs queried `tool_name` without thread scope, so a
 * reused call id could resolve to another thread's or a newer turn's row.
 */

import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type { BackendCapabilities, LLMMessage } from "@bound/llm";
import { convertDeltaMessages } from "../agent-loop-utils";
import { getMessageSourceId, recordMessageSourceId } from "../source-locator";
import { compactStoredMessagesInPlace } from "../warm-compaction";
import { buildWarmReductionReport, substituteWarmDelta } from "../warm-reduction";

const NO_VISION = { vision: false } as BackendCapabilities;
const VISION = { vision: true } as BackendCapabilities;

function freshDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

function insertFile(db: Database, id: string, content: string): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO files (id, path, size_bytes, is_binary, content, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		[id, `/f/${id}`, content.length, 1, content, now, now, 0],
	);
}

function row(id: string, role: string, content: string, toolName: string | null = null) {
	return {
		id,
		thread_id: "t",
		role,
		content,
		model_id: null,
		tool_name: toolName,
		created_at: "2026-01-01T00:00:00.000Z",
		modified_at: null,
		host_origin: "h",
		deleted: 0,
	};
}

const imageBlocks = (source: Record<string, unknown>) =>
	JSON.stringify([
		{ type: "text", text: "look" },
		{ type: "image", source, description: "screenshot" },
	]);

describe("#484 warm delta receives cold-equivalent capability treatment", () => {
	it("an inline image delta on a non-vision model becomes a text placeholder and keeps its locator", () => {
		const db = freshDb();
		const delta = convertDeltaMessages([
			row(
				"u1",
				"user",
				imageBlocks({ type: "base64", media_type: "image/png", data: "AAAA" }),
			) as never,
		]);
		const { messages, substituted } = substituteWarmDelta({
			delta,
			carried: [],
			targetCapabilities: NO_VISION,
			db,
			caller: { threadId: null },
		});
		expect(substituted).toBe(1);
		const blocks = messages[0].content as Array<{ type: string; text?: string }>;
		expect(blocks.some((b) => b.type === "image")).toBe(false);
		expect(blocks.some((b) => b.text === "[Image: screenshot]")).toBe(true);
		expect(getMessageSourceId(messages[0])).toBe("u1");
	});

	it("file_ref images hydrate on vision models; missing and oversized files degrade explicitly", () => {
		const db = freshDb();
		insertFile(db, "f-ok", "QUJD");
		insertFile(db, "f-big", "x".repeat(5 * 1024 * 1024 + 10));
		const delta = convertDeltaMessages([
			row(
				"a",
				"user",
				imageBlocks({ type: "file_ref", file_id: "f-ok", media_type: "image/png" }),
			) as never,
			row("b", "user", imageBlocks({ type: "file_ref", file_id: "missing" })) as never,
			row("c", "user", imageBlocks({ type: "file_ref", file_id: "f-big" })) as never,
		]);
		const { messages } = substituteWarmDelta({
			delta,
			carried: [],
			targetCapabilities: VISION,
			db,
			caller: { threadId: null },
		});
		const flat = messages.map((m) => JSON.stringify(m.content));
		expect(flat[0]).toContain('"type":"base64"');
		expect(flat[0]).toContain("QUJD");
		expect(flat[1]).toContain("[Image file unavailable: missing]");
		expect(flat[2]).toContain("exceeds the provider 5 MB image limit");
	});

	it("file_ref documents hydrate, and fall back to text_representation when the file is gone", () => {
		const db = freshDb();
		insertFile(db, "doc1", "UERG");
		const doc = (file_id: string) =>
			JSON.stringify([
				{
					type: "document",
					source: { type: "file_ref", file_id, media_type: "application/pdf" },
					text_representation: "doc text",
				},
			]);
		const delta = convertDeltaMessages([
			row("d1", "user", doc("doc1")) as never,
			row("d2", "user", doc("gone")) as never,
		]);
		const { messages } = substituteWarmDelta({
			delta,
			carried: [],
			targetCapabilities: NO_VISION,
			db,
			caller: { threadId: null },
		});
		expect(JSON.stringify(messages[0].content)).toContain("UERG");
		expect(JSON.stringify(messages[1].content)).toContain("doc text");
		expect(JSON.stringify(messages[1].content)).not.toContain("file_ref");
	});

	it("carried messages are never re-substituted or mutated, and charge the request-wide image budget", () => {
		const db = freshDb();
		const bigInline = "B".repeat(2 * 1024 * 1024 - 512);
		const carried: LLMMessage[] = [
			{
				role: "user",
				content: [
					{ type: "image", source: { type: "base64", media_type: "image/png", data: bigInline } },
				] as never,
			},
			{
				role: "user",
				content: [
					{ type: "image", source: { type: "base64", media_type: "image/png", data: bigInline } },
				] as never,
			},
		];
		const snapshot = JSON.stringify(carried);
		const delta = convertDeltaMessages([
			row(
				"old",
				"user",
				imageBlocks({ type: "base64", media_type: "image/png", data: "C".repeat(3 * 1024 * 1024) }),
			) as never,
			row(
				"new",
				"user",
				imageBlocks({ type: "base64", media_type: "image/png", data: "D".repeat(1024) }),
			) as never,
		]);
		const { messages } = substituteWarmDelta({
			delta,
			carried,
			targetCapabilities: VISION,
			db,
			caller: { threadId: null },
		});
		expect(JSON.stringify(carried)).toBe(snapshot);
		// The newest delta image fits exactly; the older one no longer fits.
		expect(JSON.stringify(messages[1].content)).toContain('"type":"image"');
		expect(JSON.stringify(messages[0].content)).toContain(
			"Image omitted to stay within request size limit",
		);
	});

	it("no capabilities → delta passes through untouched (same objects)", () => {
		const db = freshDb();
		const delta = convertDeltaMessages([row("x", "user", "plain") as never]);
		const out = substituteWarmDelta({
			delta,
			carried: [],
			targetCapabilities: undefined,
			db,
			caller: { threadId: null },
		});
		expect(out.messages).toBe(delta);
		expect(out.substituted).toBe(0);
	});
});

describe("#482 warm stubs resolve the exact historical row", () => {
	const big = `line1\tcol\nline2 ${"p".repeat(800)}`;

	it("a stub for a message with a known source row names that row and the thread", () => {
		const msgs: LLMMessage[] = [
			{ role: "tool_call", content: "[]" },
			{ role: "tool_result", content: big, tool_use_id: "call-1" },
			{ role: "user", content: "next" },
		];
		recordMessageSourceId(msgs[1], "row-historical");
		const r = compactStoredMessagesInPlace(msgs, {
			recentWindow: 4,
			contextWindow: 100_000,
			truncationTargetTokens: 1_000_000,
			threadId: "thread-A",
		});
		expect(r.stubbedToolResults).toBe(1);
		expect(String(msgs[1].content)).toContain(
			"WHERE thread_id = 'thread-A' AND id = 'row-historical'",
		);
		// Idempotent: the stub is never re-stubbed.
		const again = compactStoredMessagesInPlace(msgs, {
			recentWindow: 4,
			contextWindow: 100_000,
			truncationTargetTokens: 1_000_000,
			threadId: "thread-A",
		});
		expect(again.compacted).toBe(false);
	});

	it("without a known row the stub is thread-scoped and lists every reuse of the call id", () => {
		const msgs: LLMMessage[] = [
			{ role: "tool_result", content: big, tool_use_id: "call-1" },
			{ role: "user", content: "next" },
		];
		compactStoredMessagesInPlace(msgs, {
			recentWindow: 4,
			contextWindow: 100_000,
			truncationTargetTokens: 1_000_000,
			threadId: "thread-A",
		});
		const stub = String(msgs[0].content);
		expect(stub).toContain(
			"thread_id = 'thread-A' AND role = 'tool_result' AND tool_name = 'call-1'",
		);
		expect(stub).toContain("ORDER BY created_at");
		expect(stub).toContain("call ids can repeat across turns");
	});

	it("following the stub locator against the DB returns the historical bytes, not a newer reuse", () => {
		const db = freshDb();
		const now = "2026-01-01T00:00:00.000Z";
		const insert = (id: string, thread: string, content: string, at: string) =>
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, host_origin, deleted) VALUES (?, ?, 'tool_result', ?, 'call-1', ?, 'h', 0)",
				[id, thread, content, at],
			);
		insert("hist", "thread-A", big, now);
		insert("newer", "thread-A", "newer result", "2026-01-02T00:00:00.000Z");
		insert("other", "thread-B", "other thread", "2026-01-03T00:00:00.000Z");
		const msgs: LLMMessage[] = [
			{ role: "tool_result", content: big, tool_use_id: "call-1" },
			{ role: "user", content: "next" },
		];
		recordMessageSourceId(msgs[0], "hist");
		compactStoredMessagesInPlace(msgs, {
			recentWindow: 4,
			contextWindow: 100_000,
			truncationTargetTokens: 1_000_000,
			threadId: "thread-A",
		});
		const sql = String(msgs[0].content).match(/query "([^"]+)"/)?.[1];
		expect(sql).toBeDefined();
		const got = db.query(sql as string).get() as Record<string, string>;
		// #482: the body comes back as a JSON string literal (json_quote) so it
		// survives the query tool's TSV framing; decoding yields the exact bytes.
		expect(JSON.parse(got.body_json)).toBe(big);
	});
});

describe("#483 warm reduction report shares the cold vocabulary", () => {
	it("carries the cold tier partition forward and records warm-only reductions", () => {
		const report = buildWarmReductionReport({
			cachedReduction: {
				path: "cold",
				reason: "tiered",
				retrievedRows: 500,
				retrievalCapOmitted: 3,
				tiers: { ancientDropped: 300, middleFolded: 150, middleSkipped: 4, recentKept: 50 },
				summaryState: "stale: x",
				effectiveTarget: 1000,
				exceptions: ["recent-floor"],
			},
			storedMessageCount: 60,
			deltaMessages: 2,
			deltaSubstituted: 1,
			stubbedToolResults: 5,
			thinkingStripped: 0,
			effectiveTarget: 900,
			fixedCostTokens: 120,
		});
		expect(report).toMatchObject({
			path: "warm",
			reason: "warm-compacted",
			retrievedRows: 502,
			retrievalCapOmitted: 3,
			tiers: { ancientDropped: 300 },
			summaryState: "stale: x",
			warm: { stubbedToolResults: 5, deltaMessages: 2, deltaSubstituted: 1 },
			exceptions: ["recent-floor"],
		});
	});
});

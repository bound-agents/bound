import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema, insertRow, listLiveMessageProjectionByThreadNewestFirst } from "@bound/core";
import type { ContextSegment, Message } from "@bound/shared";
import { toModelMessages } from "../../../llm/src/bridge/messages";
import { annotateMessages } from "../annotation/annotate";
import { resolveSegments, segmentConfirmedMessages } from "../delegation-segments";
import { recordMessageSourceId } from "../source-locator";
import { isYardClientBookkeepingRow } from "../yard-client-rows";

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
function row(
	id: string,
	role: Message["role"],
	content: string,
	created_at = "2",
	tool_name: string | null = null,
) {
	return {
		id,
		thread_id: "thread",
		role,
		content,
		created_at,
		modified_at: created_at,
		host_origin: "peer",
		tool_name,
		model_id: null,
		metadata: null,
		deleted: 0,
	};
}
function call(id: string, created_at = "2") {
	return row(
		`call-${id}`,
		"tool_call",
		JSON.stringify([{ type: "tool_use", id, name: "lookup", input: {} }]),
		created_at,
	);
}
function calls(...ids: string[]) {
	const blocks = ids.map((id) => ({ type: "tool_use", id, name: "lookup", input: {} }));
	return row(`call-${ids.join("-")}`, "tool_call", JSON.stringify(blocks), "1");
}
function result(id: string, tool_name: string | null = id) {
	return row(`result-${id}`, "tool_result", `answer-${id}`, "2", tool_name);
}
function segment(db: Database, watermark = "~") {
	const producerMessages = assembled(db);
	const segments = segmentConfirmedMessages(
		{ db, threadId: "thread", producerMessages, nowMs: NOW },
		watermark,
	);
	return { producerMessages, segments };
}
function seed(db: Database, rows: ReturnType<typeof row>[]) {
	applySchema(db);
	for (const message of rows) insertRow(db, "messages", message, "peer");
}
function assembled(db: Database) {
	const rows = listLiveMessageProjectionByThreadNewestFirst(db, "thread", 100000)
		.reverse()
		.filter((message) => !isYardClientBookkeepingRow(message));
	const messages = annotateMessages({ messages: rows, nowMs: NOW });
	messages.forEach((message, i) => {
		recordMessageSourceId(message, rows[i].id);
	});
	return messages;
}
// v0.0.349's range semantics: newest live window, rowid order on ties,
// Yard filtering, timestamp anchor, count, then annotation. Inline is trusted.
function legacyResolve(segments: ContextSegment[], db: Database) {
	return segments.flatMap((segment) =>
		segment.kind === "inline"
			? [segment.message]
			: annotateMessages({
					messages: listLiveMessageProjectionByThreadNewestFirst(db, segment.thread_id, 100000)
						.reverse()
						.filter(
							(message) =>
								!isYardClientBookkeepingRow(message) &&
								message.created_at <= segment.anchor_created_at,
						)
						.slice(0, segment.count),
					nowMs: NOW,
				}),
	);
}
for (const [name, group] of Object.entries({
	pair: [call("a"), result("a")],
	"several pairs": [call("a"), call("b"), result("b"), result("a")],
	"user text": [call("a"), result("a"), row("user", "user", "follow-up")],
	"assistant text": [call("a"), result("a"), row("assistant", "assistant", "explanation")],
})) {
	test(`producer/target reversed insertion retains ${name} (#917)`, () => {
		using producer = new Database(":memory:");
		using target = new Database(":memory:");
		const lead = row("lead", "assistant", "unchanged cached prefix", "1");
		const tail = row("tail", "assistant", "later", "3");
		seed(producer, [lead, ...group, tail]);
		seed(target, [lead, ...group.toReversed(), tail]);
		const producerMessages = assembled(producer);
		const segments = segmentConfirmedMessages(
			{ db: producer, threadId: "thread", producerMessages, nowMs: NOW },
			"~",
		);
		for (const resolved of [
			resolveSegments(segments, target, NOW),
			legacyResolve(segments, target),
		]) {
			const wire = JSON.stringify(toModelMessages(resolved));
			for (const message of group) {
				if (message.role === "tool_result") expect(wire).toContain(message.content);
			}
			expect(wire).not.toContain("no tool result recorded");
			expect(resolved).toEqual(producerMessages);
		}
		expect(segments[0]).toEqual({
			kind: "range",
			thread_id: "thread",
			anchor_created_at: "1",
			count: 1,
		});
	});
}

test("tied results of an earlier call stay in the range in any target order", () => {
	using producer = new Database(":memory:");
	using target = new Database(":memory:");
	const head = calls("a", "b", "c");
	const group = [result("a"), result("b"), result("c")];
	const tail = row("tail", "assistant", "later", "3");
	seed(producer, [head, ...group, tail]);
	seed(target, [head, ...group.toReversed(), tail]);
	const { producerMessages, segments } = segment(producer);
	expect(segments).toEqual([
		{ kind: "range", thread_id: "thread", anchor_created_at: "3", count: 5 },
	]);
	for (const resolved of [
		resolveSegments(segments, target, NOW),
		legacyResolve(segments, target),
	]) {
		// Same messages with each answer on its own call; only the tied results moved.
		expect(resolved).toEqual([
			producerMessages[0],
			...producerMessages.slice(1, 4).reverse(),
			producerMessages[4],
		]);
		const pairs = resolved.slice(1, 4).map((m) => [m.tool_use_id, m.content]);
		expect(Object.fromEntries(pairs)).toEqual({ a: "answer-a", b: "answer-b", c: "answer-c" });
		expect(JSON.stringify(toModelMessages(resolved))).not.toContain("no tool result recorded");
	}
});

for (const [name, rows] of Object.entries({
	"a result without a call ID": [calls("a", "b"), result("a"), result("b", null)],
	"a result whose call is unknown": [calls("a"), result("a"), result("b")],
	"two results for one call": [calls("a"), result("a"), result("again", "a")],
	"a result tied with text": [calls("a"), result("a"), row("text", "assistant", "text")],
	"text only": [calls("a"), row("one", "assistant", "one"), row("two", "assistant", "two")],
})) {
	test(`the range stops before a tied group with ${name}`, () => {
		using db = new Database(":memory:");
		seed(db, rows);
		const { producerMessages, segments } = segment(db);
		expect(segments).toEqual([
			{ kind: "range", thread_id: "thread", anchor_created_at: "1", count: 1 },
			...producerMessages.slice(1).map((message) => ({ kind: "inline" as const, message })),
		]);
	});
}

test("a tied result group is never split when only part of it is confirmed", () => {
	using db = new Database(":memory:");
	seed(db, [calls("a", "b"), result("a"), result("b")]);
	const { hlc } = db.query("SELECT hlc FROM change_log WHERE row_id = 'result-a'").get() as {
		hlc: string;
	};
	const { segments } = segment(db, hlc);
	expect(segments.map(({ kind }) => kind)).toEqual(["range", "inline", "inline"]);
	expect(segments[0]).toMatchObject({ anchor_created_at: "1", count: 1 });
});

test("a row tied only with Yard bookkeeping rows stays in the range", () => {
	using producer = new Database(":memory:");
	using target = new Database(":memory:");
	const rows = [
		row("yard-before", "tool_result", "bookkeeping", "2", "yard-client-1"),
		row("real", "assistant", "real"),
		row("yard-after", "tool_result", "bookkeeping", "2", "yard-client-2"),
		row("tail", "assistant", "later", "3"),
	];
	seed(producer, rows);
	seed(target, rows.toReversed());
	const { producerMessages, segments } = segment(producer);
	expect(segments).toEqual([
		{ kind: "range", thread_id: "thread", anchor_created_at: "3", count: 2 },
	]);
	expect(resolveSegments(segments, target, NOW)).toEqual(producerMessages);
	expect(legacyResolve(segments, target)).toEqual(producerMessages);
});

test("unique timestamps keep the exact range and cached prefix bytes", () => {
	using producer = new Database(":memory:");
	using target = new Database(":memory:");
	const rows = [row("a", "assistant", "first", "1"), row("b", "assistant", "second", "2")];
	seed(producer, rows);
	seed(target, rows.toReversed());
	const producerMessages = assembled(producer);
	const segments = segmentConfirmedMessages(
		{ db: producer, threadId: "thread", producerMessages, nowMs: NOW },
		"~",
	);
	expect(segments).toEqual([
		{ kind: "range", thread_id: "thread", anchor_created_at: "2", count: 2 },
	]);
	expect(JSON.stringify(resolveSegments(segments, target, NOW))).toBe(
		JSON.stringify(producerMessages),
	);
});

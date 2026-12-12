import { describe, expect, it } from "bun:test";
import { groupMessages } from "../../lib/message-grouping";
import { findTranscriptHits, isSearchShortcut, wrapHitIndex } from "../../lib/transcript-search";

// #631: transcript search over message text, reasoning, and tool calls.

const msgs = [
	{ id: "u1", role: "user", content: "Find the flaky deploy" },
	{
		id: "tc1",
		role: "tool_call",
		content: JSON.stringify([
			{ type: "thinking", thinking: "Check the deploy logs first" },
			{ type: "tool_use", id: "t1", name: "boundless_bash", input: { command: "cat deploy.log" } },
			{ type: "tool_use", id: "t2", name: "query", input: { sql: "SELECT 1" } },
		]),
	},
	{ id: "tr1", role: "tool_result", tool_name: "t1", content: "ERROR: timeout on host-7" },
	{ id: "tr2", role: "tool_result", tool_name: "t2", content: "1\n1" },
	{ id: "a1", role: "assistant", content: "The deploy failed on host-7." },
];

const results = { t1: { content: "ERROR: timeout on host-7" }, t2: { content: "1\n1" } };

describe("findTranscriptHits", () => {
	const items = groupMessages(msgs);

	it("finds hits in messages, reasoning, and tool inputs/results", () => {
		const hits = findTranscriptHits(items, results, "deploy");
		// user msg, tool-group reasoning, t1 input, assistant msg.
		expect(hits.map((h) => h.toolUseId)).toEqual([null, null, "t1", null]);
	});

	it("matches inside a collapsed tool result and is case-insensitive", () => {
		const hits = findTranscriptHits(items, results, "HOST-7");
		expect(hits.some((h) => h.toolUseId === "t1")).toBe(true);
		expect(hits.at(-1)?.toolUseId).toBeNull();
	});

	it("matches tool names", () => {
		expect(findTranscriptHits(items, results, "query").map((h) => h.toolUseId)).toEqual(["t2"]);
	});

	it("returns nothing for blank or absent queries", () => {
		expect(findTranscriptHits(items, results, "  ")).toEqual([]);
		expect(findTranscriptHits(items, results, "zebra")).toEqual([]);
	});
});

describe("navigation helpers", () => {
	it("wraps prev/next indexes", () => {
		expect(wrapHitIndex(3, 3)).toBe(0);
		expect(wrapHitIndex(-1, 3)).toBe(2);
		expect(wrapHitIndex(5, 0)).toBe(0);
	});

	it("opens on Ctrl/Cmd+F anywhere and / outside text fields", () => {
		expect(isSearchShortcut({ key: "f", ctrlKey: true })).toBe(true);
		expect(isSearchShortcut({ key: "F", metaKey: true })).toBe(true);
		expect(isSearchShortcut({ key: "f" })).toBe(false);
		const div = { tagName: "DIV", isContentEditable: false } as unknown as EventTarget;
		const textarea = { tagName: "TEXTAREA" } as unknown as EventTarget;
		expect(isSearchShortcut({ key: "/", target: div })).toBe(true);
		expect(isSearchShortcut({ key: "/", target: textarea })).toBe(false);
		expect(isSearchShortcut({ key: "/", ctrlKey: true, target: div })).toBe(false);
	});
});

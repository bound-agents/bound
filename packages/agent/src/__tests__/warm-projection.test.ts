import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { applySchema } from "@bound/core";
import type { Message } from "@bound/shared";
import { toModelMessages } from "../../../llm/src/bridge/messages";
import {
	convertDeltaMessages,
	deltaRequiresColdReassembly,
	hasOrphanedToolCall,
} from "../agent-loop-utils";
import { annotateMessages, createAnnotationState } from "../annotation/annotate";
import { substitutePurgedMessages } from "../purge-substitution";
import { sanitizeToolPairs } from "../tool-pair-sanitize";
import { MISSING_RESULT_TEXT } from "../tool-pair-sanitize/sanitize";
import { buildOffloadMessage } from "../tool-result-offload";

const nowMs = Date.parse("2026-12-31T23:59:59Z");
function row(
	id: string,
	role: Message["role"],
	content: string,
	tool_name: string | null = null,
): Message {
	return {
		id,
		role,
		content,
		tool_name,
		thread_id: "t",
		model_id: "model-a",
		host_origin: "h",
		created_at: "2026-01-01T00:00:00Z",
		modified_at: null,
		deleted: 0,
		metadata: null,
		exit_code: null,
	};
}
const call = row(
	"call",
	"tool_call",
	JSON.stringify([{ type: "tool_use", id: "c", name: "read", input: {} }]),
);

test("B2 thinking is structured, not literal JSON", () => {
	const rows = [
		row(
			"a",
			"assistant",
			JSON.stringify([
				{ type: "thinking", thinking: "reason", signature: "sig" },
				{ type: "text", text: "answer" },
			]),
		),
	];
	expect(JSON.stringify(convertDeltaMessages(rows, { nowMs }))).toBe(
		JSON.stringify(annotateMessages({ messages: rows, nowMs })),
	);
});
test("B2 user envelope uses the cached assembly year", () => {
	const rows = [row("u", "user", "hello")];
	expect(JSON.stringify(convertDeltaMessages(rows, { nowMs }))).toBe(
		JSON.stringify(annotateMessages({ messages: rows, nowMs })),
	);
});
test("B2 tool-result serialization has cold key order", () => {
	const rows = [call, row("r", "tool_result", "ok", "c")];
	expect(JSON.stringify(convertDeltaMessages(rows, { nowMs }))).toBe(
		JSON.stringify(annotateMessages({ messages: rows, nowMs })),
	);
});
test("B2 oversized warm results have an exact recovery route", () => {
	const db = new Database(":memory:");
	applySchema(db);
	try {
		const out = convertDeltaMessages([call, row("big", "tool_result", "x".repeat(50_001), "c")], {
			db,
			nowMs,
		});
		expect(String(out[1].content)).toContain("Tool result truncated");
		expect(String(out[1].content)).toContain("WHERE id = 'big'");
	} finally {
		db.close();
	}
});
test("B2 missing offloads become explicit unavailable results", () => {
	const db = new Database(":memory:");
	applySchema(db);
	try {
		const pointer = buildOffloadMessage("/home/user/.tool-results/missing.txt", 60_000, "read");
		const out = convertDeltaMessages([call, row("r", "tool_result", pointer, "c")], { db, nowMs });
		expect(String(out[1].content)).toContain("cannot be recovered");
	} finally {
		db.close();
	}
});
test.each([
	["alice", undefined, true],
	["bob", undefined, false],
	[null, undefined, false],
	[null, "alice", true],
] as const)(
	"#865 warm recovery follows the file owner %p (operator %p)",
	(owner, operator, offered) => {
		const db = new Database(":memory:");
		applySchema(db);
		try {
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at) VALUES ('t', 'alice', 'web', 'h', 'n', 'n', 'n')",
			);
			const path = "/home/user/.tool-results/t/c.txt";
			db.run(
				"INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, created_by) VALUES ('f', ?, 'x', 1, 'n', 'n', ?)",
				[path, owner],
			);
			const pointer = buildOffloadMessage(path, 60_000, "read");
			const out = convertDeltaMessages([call, row("r", "tool_result", pointer, "c")], {
				db,
				nowMs,
				operatorUserId: operator,
			});
			expect(String(out[1].content).includes("FROM files WHERE path")).toBe(offered);
		} finally {
			db.close();
		}
	},
);
test("B3 a late result forces cold even when the prefix has a synthetic result", () => {
	const prefix = annotateMessages({
		messages: [call, row("synthetic", "tool_result", MISSING_RESULT_TEXT, "c")],
		nowMs,
	});
	expect(
		deltaRequiresColdReassembly([row("late", "tool_result", "real result", "c")], prefix),
	).toBe(true);
});

test("B2 annotation continues tool identity and the capped model-switch history", () => {
	const state = createAnnotationState();
	const prefixRows = [
		row("a", "assistant", "a"),
		{ ...row("b", "assistant", "b"), model_id: "model-b" },
		{ ...row("c", "assistant", "c"), model_id: "model-c" },
		{ ...row("d", "assistant", "d"), model_id: "model-d" },
		call,
	];
	const prefix = annotateMessages({ messages: prefixRows, nowMs, state });
	const snapshot = JSON.stringify(prefix);
	const deltaRows = [row("r", "tool_result", "legacy result", null), row("e", "assistant", "e")];
	const delta = convertDeltaMessages(deltaRows, { nowMs, state: structuredClone(state) });
	expect(delta[0].tool_use_id).toBe("c");
	expect(delta.some((m) => m.role === "developer")).toBe(false);
	expect(JSON.stringify([...prefix, ...delta])).toBe(
		JSON.stringify(annotateMessages({ messages: [...prefixRows, ...deltaRows], nowMs })),
	);
	expect(JSON.stringify(prefix)).toBe(snapshot);
});

test("warm reasoning follows the same signature and encrypted-origin replay policy as cold", () => {
	const rows = [
		row(
			"reasoning",
			"assistant",
			JSON.stringify([
				{ type: "thinking", thinking: "signed", signature: "signature-fixture" },
				{ type: "thinking", thinking: "unsigned" },
				{
					type: "thinking",
					thinking: "encrypted-a",
					reasoning_encrypted_content: "blob-a",
					reasoning_origin: "origin-a",
				},
				{
					type: "thinking",
					thinking: "encrypted-b",
					reasoning_encrypted_content: "blob-b",
					reasoning_origin: "origin-b",
				},
				{ type: "text", text: "visible" },
			]),
		),
	];
	const warm = convertDeltaMessages(rows, { nowMs });
	const cold = annotateMessages({ messages: rows, nowMs });
	const scenarios = [
		{ reasoningProviderOptions: "anthropic" as const },
		{ reasoningProviderOptions: "bedrock" as const },
		{ reasoningProviderOptions: null },
		{ reasoningProviderOptions: "openai" as const, reasoningOrigin: "origin-a" },
		{ reasoningProviderOptions: "openai" as const, reasoningOrigin: "origin-b" },
		{
			reasoningProviderOptions: "openai" as const,
			reasoningOrigin: "origin-a",
			stripEncryptedReasoning: true,
		},
		{ reasoningProviderOptions: "anthropic" as const, stripThinking: true },
	];
	for (const options of scenarios) {
		expect(JSON.stringify(toModelMessages(warm, options))).toBe(
			JSON.stringify(toModelMessages(cold, options)),
		);
	}
	const anthropic = JSON.stringify(toModelMessages(warm, scenarios[0]));
	expect(anthropic).toContain("signature-fixture");
	expect(anthropic).not.toContain("unsigned");
	const openai = JSON.stringify(toModelMessages(warm, scenarios[3]));
	expect(openai).toContain("blob-a");
	expect(openai).not.toContain("blob-b");
	expect(openai).not.toContain("signature-fixture");
	const stripped = JSON.stringify(toModelMessages(warm, scenarios[5]));
	expect(stripped).not.toContain("blob-a");
	expect(stripped).toContain("visible");
});

test("reused call IDs stay warm over consecutive deltas, but a result before redeclaration is late", () => {
	const state = createAnnotationState();
	const rows = [call, row("initial-result", "tool_result", "initial", "c")];
	const carried = annotateMessages({ messages: rows, nowMs, state });
	for (let turn = 0; turn < 4; turn++) {
		const delta = [
			{ ...call, id: `call-${turn}` },
			row(`result-${turn}`, "tool_result", `turn ${turn}`, "c"),
		];
		expect(deltaRequiresColdReassembly(delta, carried, state)).toBe(false);
		carried.push(...convertDeltaMessages(delta, { nowMs, state }));
	}
	expect(
		deltaRequiresColdReassembly([row("late", "tool_result", "late", "c"), call], carried, state),
	).toBe(true);
});

test("a folded-away call still forces a rebuild for a late result inside a newer call window", () => {
	const state = createAnnotationState();
	annotateMessages({ messages: [call], nowMs, state });
	const delta = [
		row(
			"new",
			"tool_call",
			JSON.stringify([{ type: "tool_use", id: "new", name: "read", input: {} }]),
		),
		row("late", "tool_result", "late", "c"),
		row("new-result", "tool_result", "new", "new"),
	];
	expect(deltaRequiresColdReassembly(delta, [], state)).toBe(true);
	const redeclared = [{ ...call, id: "redeclared" }, row("r", "tool_result", "current", "c")];
	expect(deltaRequiresColdReassembly(redeclared, [], state)).toBe(false);
});

test("a late result after every call with its ID was purged forces cold, which hides it (#1028)", () => {
	const late = row("late", "tool_result", "text of the purged call", "c");
	const purge = row(
		"p",
		"purge",
		JSON.stringify({ target_ids: ["call"], summary: "s", pairing: "order" }),
	);
	// Cold assembly hides the late result with its purged call.
	const cold = substitutePurgedMessages({ messages: [call, purge, late], threadId: "t" });
	expect(cold.map((m) => m.id)).not.toContain("late");
	// The warm prefix knows no call with the ID, so the result must not be appended as is.
	const state = createAnnotationState();
	const carried = annotateMessages({
		messages: substitutePurgedMessages({ messages: [call, purge], threadId: "t" }),
		nowMs,
		state,
	});
	expect(deltaRequiresColdReassembly([late], carried, state)).toBe(true);
	const unnamed = { ...late, tool_name: null };
	expect(
		substitutePurgedMessages({ messages: [call, purge, unnamed], threadId: "t" }).map((m) => m.id),
	).not.toContain("late");
	expect(deltaRequiresColdReassembly([unnamed], carried, state)).toBe(true);
});

describe("a parallel batch with a repeated result (#896)", () => {
	const batch = row(
		"batch",
		"tool_call",
		JSON.stringify([
			{ type: "tool_use", id: "A", name: "read", input: {} },
			{ type: "tool_use", id: "B", name: "read", input: {} },
		]),
	);
	const cold = (rows: Message[]) =>
		annotateMessages({
			messages: sanitizeToolPairs({
				messages: rows,
				threadId: "t",
				nowIso: "2026-01-01T00:00:00Z",
			}),
			nowMs,
		});

	test("goes cold, where only the first result for each call is kept", () => {
		const rows = [
			batch,
			row("a1", "tool_result", "first", "A"),
			row("a2", "tool_result", "second", "A"),
			row("b", "tool_result", "bee", "B"),
		];
		const results = cold(rows).filter((m) => m.role === "tool_result");
		expect(results.map((m) => m.tool_use_id)).toEqual(["A", "B"]);
		expect(JSON.stringify(results)).not.toContain("second");
		// The warm delta would send both results for A, so the turn must not stay warm.
		const warm = convertDeltaMessages(rows, { nowMs });
		expect(deltaRequiresColdReassembly(rows) || hasOrphanedToolCall(warm)).toBe(true);
	});

	test("stays warm and matches cold when each call has one result", () => {
		const rows = [
			row("u", "user", "go"),
			batch,
			row("b", "tool_result", "bee", "B"),
			row("a1", "tool_result", "first", "A"),
		];
		const warm = convertDeltaMessages(rows, { nowMs });
		expect(deltaRequiresColdReassembly(rows)).toBe(false);
		expect(hasOrphanedToolCall(warm)).toBe(false);
		expect(JSON.stringify(warm)).toBe(JSON.stringify(cold(rows)));
	});
});

describe("an unnamed result after a newer call that reused its ID (#896)", () => {
	const cold = (rows: Message[]) =>
		annotateMessages({
			messages: sanitizeToolPairs({
				messages: rows,
				threadId: "t",
				nowIso: "2026-01-01T00:00:00Z",
			}),
			nowMs,
		});
	test.each([
		["two uses", ["old", "new"]],
		["three uses", ["one", "two", "three"]],
	])("%s: cold gives it to the newest call, and warm goes cold", (_name, ids) => {
		const rows = [
			row("u", "user", "go"),
			...ids.map((id) => ({ ...call, id })),
			row("r", "tool_result", "real result", "c"),
		];
		const out = cold(rows).filter((m) => m.role === "tool_call" || m.role === "tool_result");
		const text = out.map((m) => (m.role === "tool_call" ? "call" : String(m.content)));
		expect(text.at(-1)).toContain("real result");
		expect(text.slice(0, -2).filter((t) => t !== "call")).toEqual(
			ids.slice(0, -1).map(() => expect.stringContaining("not recorded")),
		);
		// The warm delta leaves the older calls open, so the turn must not stay warm.
		const warm = convertDeltaMessages(rows, { nowMs });
		expect(hasOrphanedToolCall(warm)).toBe(true);
	});
});

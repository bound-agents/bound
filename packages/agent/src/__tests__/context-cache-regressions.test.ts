import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applyMetricsSchema, applySchema, recordTurn, softDelete } from "@bound/core";
import { type LLMMessage, PROVIDER_REQUEST_IMAGE_BASE64_MAX_BYTES } from "@bound/llm";
import { predictCacheState } from "../cache-prediction";
import { coerceArgsFromSchema } from "../mcp-arg-coercion";
import { foldMessages } from "../progressive-fidelity/tool-cycle-fold";
import { StableSubsectionCache } from "../stable-prefix/cache";
import { collectStableVolatileInputs } from "../stable-prefix/collect";
import { hashStableVolatileInputs } from "../stable-prefix/hash";
import { stripThinkingFromToolCall } from "../warm-compaction";
import { substituteWarmDelta } from "../warm-reduction";

const now = 1_800_000_000_000;

test("same-millisecond cache prediction chooses the later local turn", () => {
	using db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const turn = {
		thread_id: "t",
		model_id: "m",
		tokens_in: 1,
		tokens_out: 1,
		created_at: new Date(now).toISOString(),
	};
	recordTurn(db, turn);
	recordTurn(db, { ...turn, tokens_cache_write: 1 });
	expect(predictCacheState(db, "t", 1, now)).toBe("warm");
});

test("cache prediction ignores a soft-deleted turn", () => {
	using db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const id = recordTurn(
		db,
		{
			thread_id: "t",
			model_id: "m",
			tokens_in: 1,
			tokens_out: 1,
			created_at: new Date(now).toISOString(),
			tokens_cache_read: 1,
		},
		"site",
	);
	softDelete(db, "turns", id, "site");
	expect(predictCacheState(db, "t", 1, now)).toBe("cold");
});

test("changing budget pressure refreshes the stable snapshot within TTL", () => {
	using db = new Database(":memory:");
	applySchema(db);
	const cache = new StableSubsectionCache();
	cache.getSnapshot({ db, threadId: "t", budgetPressure: false, nowMs: now });
	const next = cache.getSnapshot({ db, threadId: "t", budgetPressure: true, nowMs: now + 1 });
	expect(next.inputFingerprint).toBe(
		hashStableVolatileInputs(collectStableVolatileInputs(db, true)),
	);
	expect(next.renderedAtMs).toBe(now + 1);
});

test("folding matches the result ID even when the first parallel result belongs to the second call", () => {
	const messages: LLMMessage[] = [
		{
			role: "tool_call",
			content: [
				{ type: "tool_use", id: "a", name: "a", input: {} },
				{ type: "tool_use", id: "b", name: "b", input: {} },
			],
		},
		{ role: "tool_result", tool_use_id: "b", content: "output" },
	];
	expect(foldMessages(messages, 0, 2).map((l) => l.text)).toEqual([
		"[tool] a(…) → (no result)",
		"[tool] b(…) → output",
	]);
});

test("file body text resembling exit metadata does not turn a read into a failure", () => {
	const call: LLMMessage = {
		role: "tool_call",
		content: [{ type: "tool_use", id: "a", name: "read", input: { path: "x" } }],
	};
	const body: LLMMessage = {
		role: "tool_result",
		tool_use_id: "a",
		content: "1:abcd|Exit code: 1",
	};
	expect(foldMessages([call, body], 0, 2)[0].text).toBe("[read] x");
	expect(foldMessages([body], 0, 1)[0].text).toBe("[tool result] 1:abcd|Exit code: 1");
});

test("thinking stripping handles an escaped block type", () => {
	const call = '{"type":"tool_use","id":"a","name":"probe","input":{}}';
	expect(stripThinkingFromToolCall(`[{"type":"\\u0074hinking"},${call}]`)).toBe(`[${call}]`);
});

test("a full carried image budget does not grant another single-image exception", () => {
	using db = new Database(":memory:");
	const image = (size: number): LLMMessage => ({
		role: "user",
		content: [
			{
				type: "image",
				source: { type: "base64", media_type: "image/png", data: "A".repeat(size) },
			},
		],
	});
	const result = substituteWarmDelta({
		db,
		caller: { threadId: null },
		carried: [image(PROVIDER_REQUEST_IMAGE_BASE64_MAX_BYTES)],
		delta: [image(4)],
		targetCapabilities: { vision: true } as NonNullable<
			Parameters<typeof substituteWarmDelta>[0]["targetCapabilities"]
		>,
	});
	expect(result.messages[0].content[0]).toMatchObject({ type: "text" });
});

test("an undeclared own proto-named flag is not coerced", () => {
	const args = JSON.parse('{"__proto__":"[1]"}');
	expect(coerceArgsFromSchema(args, { type: "object", properties: {} })).toEqual(args);
});

test("string enum matching tolerates JSON null before a string member", () => {
	expect(
		coerceArgsFromSchema({ x: "a" }, { type: "object", properties: { x: { enum: [null, "A"] } } }),
	).toEqual({ x: "A" });
});

test("repeated object flags use the final parsed object", () => {
	expect(
		coerceArgsFromSchema(
			{ x: ["{}", '{"a":1}'] },
			{ type: "object", properties: { x: { type: "object" } } },
		),
	).toEqual({ x: { a: 1 } });
});

test("blank and non-finite numeric flag text is not converted to a different JSON value", () => {
	const schema = { type: "object" as const, properties: { x: { type: "number" } } };
	expect(coerceArgsFromSchema({ x: "" }, schema)).toEqual({ x: "" });
	expect(coerceArgsFromSchema({ x: "Infinity" }, schema)).toEqual({ x: "Infinity" });
});

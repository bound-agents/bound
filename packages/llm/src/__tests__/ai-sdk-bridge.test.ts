/**
 * Bridge layer tests — these are the correctness floor for the AI SDK
 * migration. If one of these changes unexpectedly, the relay/agent-loop
 * plumbing downstream of the drivers is likely about to behave differently.
 *
 * Grouped by function: toModelMessages, toToolSet, mapChunks, mapError.
 */

import { describe, expect, it } from "bun:test";
import { generateText, modelMessageSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
	ANTHROPIC_ENVELOPE,
	BEDROCK_PERMISSIVE_ENVELOPE,
	MAX_TOOL_USE_ID_LENGTH,
	mapChunks,
	mapError,
	OPENAI_RESPONSES_ENVELOPE,
	PERMISSIVE_ENVELOPE,
	sanitizeToolNameForEnvelope,
	sanitizeToolUseId,
	toModelMessages,
	toToolSet,
} from "../bridge";
import type { LLMMessage, StreamChunk } from "../types";
import { LLMError } from "../types";

// Helper to drain an async iterable into an array.
async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const x of iter) out.push(x);
	return out;
}

// Helper: AI SDK fullStream is an AsyncIterable of events; synthesize one.
async function* events(...parts: Array<Record<string, unknown>>): AsyncIterable<unknown> {
	for (const p of parts) yield p;
}

describe("toModelMessages — basic role mapping", () => {
	it("passes string user content through", () => {
		const out = toModelMessages([{ role: "user", content: "hello" }]);
		expect(out).toEqual([{ role: "user", content: "hello" }]);
	});

	it("passes string assistant content through", () => {
		// Prefix with a user message — the conversation-start invariant
		// (covered in its own describe block below) would otherwise prepend
		// a placeholder. We want to isolate the assistant-passthrough behavior.
		const out = toModelMessages([
			{ role: "user", content: "hi there" },
			{ role: "assistant", content: "hi" },
		]);
		expect(out).toEqual([
			{ role: "user", content: "hi there" },
			{ role: "assistant", content: "hi" },
		]);
	});

	it("replays a media-only reply marker as non-empty assistant text (#458)", () => {
		// The agent loop persists `[showed: …]` for a reply that is only shown
		// media; an empty string here would become an empty text part, which
		// Anthropic and Bedrock reject on the next turn.
		const out = toModelMessages([
			{ role: "user", content: "show me the clip" },
			{ role: "assistant", content: "[showed: clip.mp3]" },
			{ role: "user", content: "thanks" },
		]);
		const texts = out.flatMap((m) =>
			typeof m.content === "string"
				? [m.content]
				: m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])),
		);
		expect(texts.every((t) => t.trim().length > 0)).toBe(true);
		expect(out[1]).toEqual({ role: "assistant", content: "[showed: clip.mp3]" });
		expect(modelMessageSchema.array().safeParse(out).success).toBe(true);
	});

	it("keeps adjacent persisted tool calls in one parallel batch", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{ role: "tool_call", content: [{ type: "tool_use", id: "a", name: "first", input: {} }] },
			{ role: "tool_call", content: [{ type: "tool_use", id: "b", name: "second", input: {} }] },
			{ role: "tool_result", tool_use_id: "a", content: "first result" },
			{ role: "tool_result", tool_use_id: "b", content: "second result" },
		]);

		expect(out).toHaveLength(3);
		expect(out[1]).toMatchObject({
			role: "assistant",
			content: [
				{ type: "tool-call", toolCallId: "a", toolName: "first" },
				{ type: "tool-call", toolCallId: "b", toolName: "second" },
			],
		});
		expect(out[2]).toMatchObject({
			role: "tool",
			content: [
				{ type: "tool-result", toolCallId: "a", output: { type: "text", value: "first result" } },
				{ type: "tool-result", toolCallId: "b", output: { type: "text", value: "second result" } },
			],
		});
	});

	it("passes string system content through", () => {
		const out = toModelMessages([
			{ role: "user", content: "hi" },
			{ role: "system", content: "sys" },
		]);
		expect(out).toEqual([
			{ role: "user", content: "hi" },
			{ role: "system", content: "sys" },
		]);
	});

	// developer-role messages carry volatile context (enrichment, platform
	// context, model switches). They are emitted interleaved with history —
	// the agent loop always appends one at the tail before calling the LLM,
	// so they can appear between user/assistant turns. Bedrock rejects
	// multiple system messages separated by user/assistant, so we merge
	// developer content into the neighboring user message, wrapped in a
	// <system-context> tag so the model can tell it apart from user input.
	// Contract: "mapped by drivers to <system-context>-wrapped text prepended
	// to the next user message" (CLAUDE.md).

	it("prepends developer content to the next user message", () => {
		const out = toModelMessages([
			{ role: "developer", content: "dev note" },
			{ role: "user", content: "hi" },
		]);
		expect(out).toEqual([
			{ role: "user", content: "<system-context>\ndev note\n</system-context>\n\nhi" },
		]);
	});

	it("emits a trailing user message when developer content follows an assistant turn (was: merged into earlier user, ended with assistant)", () => {
		// Regression, observed live. The introspect
		// tool injects a developer-role message into the target thread AFTER
		// the trailing assistant turn. The bridge used to walk back to the
		// most recent user message and merge dev content into it, leaving
		// the conversation ending with the assistant — which Anthropic
		// strict mode rejects as "This model does not support assistant
		// message prefill. The conversation must end with a user message."
		//
		// New contract: dev content that arrives after an assistant turn
		// becomes a fresh trailing user message. This places it positionally
		// correct (after the assistant turn it followed in history) AND
		// satisfies the "must end with user" provider rule.
		const out = toModelMessages([
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "there" },
			{ role: "developer", content: "enrichment tail" },
		]);
		expect(out).toEqual([
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "there" },
			{ role: "user", content: "<system-context>\nenrichment tail\n</system-context>" },
		]);
	});

	it("merges multiple developer messages into one wrapped block", () => {
		const out = toModelMessages([
			{ role: "developer", content: "first" },
			{ role: "developer", content: "second" },
			{ role: "user", content: "hi" },
		]);
		expect(out).toEqual([
			{ role: "user", content: "<system-context>\nfirst\n\nsecond\n</system-context>\n\nhi" },
		]);
	});

	it("extracts text from developer block content before merging", () => {
		const out = toModelMessages([
			{
				role: "developer",
				content: [
					{ type: "text", text: "part-a " },
					{ type: "text", text: "part-b" },
				],
			},
			{ role: "user", content: "hi" },
		]);
		expect(out).toEqual([
			{
				role: "user",
				content: "<system-context>\npart-a part-b\n</system-context>\n\nhi",
			},
		]);
	});

	it("wraps developer-only input as a user message (conversation-start invariant)", () => {
		// Scheduler wakeup threads can have no pre-existing user message in
		// history; the bridge promotes the developer content into a synthetic
		// user-role message so the provider accepts the request. See the
		// "conversation-start invariant" describe block below for full coverage.
		const out = toModelMessages([{ role: "developer", content: "orphan" }]);
		expect(out.length).toBe(1);
		expect(out[0].role).toBe("user");
		expect(out[0].content).toEqual("<system-context>\norphan\n</system-context>");
	});

	it("merges developer into a user message that has content blocks", () => {
		const out = toModelMessages([
			{ role: "developer", content: "dev note" },
			{
				role: "user",
				content: [
					{ type: "text", text: "keep" },
					{ type: "text", text: "also" },
				],
			},
		]);
		expect(out).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "<system-context>\ndev note\n</system-context>" },
					{ type: "text", text: "keep" },
					{ type: "text", text: "also" },
				],
			},
		]);
	});
});

// Bedrock (and most providers) require the conversation to start with a
// user-role message. The scheduler produces wakeup threads shaped as
// [developer(wakeup), tool_call(retrieve_task), tool_result(payload)] with
// NO user message in history (by design — the task payload rides on the
// synthetic tool_result). The bridge must guarantee the resulting AI SDK
// ModelMessage[] starts with a user message, otherwise Bedrock returns
// "A conversation must start with a user message".
//
// This is the layer where the provider contract is enforced — individual
// drivers (bedrock-driver, openai-compatible-driver) both route through
// toModelMessages and share this invariant.
describe("toModelMessages — conversation-start invariant", () => {
	it("prepends a user message wrapping dev content when history starts with non-user (scheduler wakeup shape)", () => {
		const out = toModelMessages([
			{ role: "developer", content: "[Task wakeup] task triggered." },
			{
				role: "tool_call",
				content: [{ type: "tool_use", id: "tc1", name: "retrieve_task", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "tc1",
				content: [{ type: "text", text: "payload" }],
			},
		]);
		expect(out.length).toBe(3);
		expect(out[0].role).toBe("user");
		// Developer wakeup content survives — wrapped in <system-context>
		// so the model can distinguish it from user-authored input.
		expect(out[0].content).toEqual(
			"<system-context>\n[Task wakeup] task triggered.\n</system-context>",
		);
		expect(out[1].role).toBe("assistant");
		expect(out[2].role).toBe("tool");
	});

	it("prepends a neutral placeholder when no dev content and first message is non-user", () => {
		// Defense-in-depth: even without developer content, if the history
		// happens to lead with assistant/tool/system, the bridge must still
		// produce a user-starting conversation. The old toBedrockMessages
		// used "<system-notification />" for this; we preserve that shape.
		const out = toModelMessages([
			{
				role: "tool_call",
				content: [{ type: "tool_use", id: "tc1", name: "x", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "tc1",
				content: [{ type: "text", text: "r" }],
			},
		]);
		expect(out[0].role).toBe("user");
	});

	it("does nothing when the first message is already user", () => {
		const out = toModelMessages([
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "hello" },
		]);
		expect(out.length).toBe(2);
		expect(out[0]).toEqual({ role: "user", content: "hi" });
	});

	it("wraps a developer-only input as a sendable user message (was: silently dropped)", () => {
		// Previously this returned [] — sendable nowhere. With the invariant
		// enforced, we produce a single user message carrying the dev content
		// so the model at least sees the context.
		const out = toModelMessages([{ role: "developer", content: "orphan dev" }]);
		expect(out.length).toBe(1);
		expect(out[0].role).toBe("user");
		expect(out[0].content).toEqual("<system-context>\norphan dev\n</system-context>");
	});
});

// Companion invariant to the conversation-start guard above: many providers
// (Anthropic strict, some GLM endpoints) ALSO require the conversation to
// END with a user-role message. A trailing assistant message gets rejected
// with "This model does not support assistant message prefill. The
// conversation must end with a user message."
//
// The introspect-into-claude-opus incident was a direct hit on this constraint: the introspect tool injects
// a developer-role message AFTER the existing trailing assistant, and the
// bridge's old behavior buried the dev content into an earlier user message,
// leaving `assistant` as the last message. Both introspect attempts hit the
// adapter rejection with the prefill error.
describe("toModelMessages — conversation-end invariant (developer injection after assistant)", () => {
	it("introspect-shape: [user, assistant, developer] becomes a conversation ending with user", () => {
		const out = toModelMessages([
			{ role: "user", content: "original question" },
			{ role: "assistant", content: "original reply" },
			{
				role: "developer",
				content: "[introspect request from thread X] please review Y",
			},
		]);
		// Conversation must END with a user-role message.
		expect(out[out.length - 1].role).toBe("user");
		// The dev content is positionally AFTER the assistant turn it followed
		// in history (not buried into the earlier user).
		expect(out).toEqual([
			{ role: "user", content: "original question" },
			{ role: "assistant", content: "original reply" },
			{
				role: "user",
				content:
					"<system-context>\n[introspect request from thread X] please review Y\n</system-context>",
			},
		]);
	});

	it("notify-shape: [user, assistant, tool_call, tool_result, developer] also ends with user", () => {
		// Notification injection can land after a tool round-trip too. The
		// last assistant-side activity is the tool_result (which maps to a
		// `tool`-role message in result), so the dev still needs to become a
		// trailing user.
		const out = toModelMessages([
			{ role: "user", content: "kick off" },
			{
				role: "tool_call",
				content: [{ type: "tool_use", id: "tc1", name: "x", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "tc1",
				content: [{ type: "text", text: "result" }],
			},
			{
				role: "developer",
				content: "[notification from background task] heads up",
			},
		]);
		expect(out[out.length - 1].role).toBe("user");
		expect(out[out.length - 1].content).toEqual(
			"<system-context>\n[notification from background task] heads up\n</system-context>",
		);
	});

	it("multiple developer messages after an assistant collapse into ONE trailing user message", () => {
		// E.g., two notifications claimed in the same dispatch tick (introspect
		// + notify, or two separate notifies). Both should end up wrapped in a
		// single <system-context> block on a single trailing user message —
		// not split into two consecutive user messages, which can confuse
		// some adapters that disallow consecutive same-role turns.
		const out = toModelMessages([
			{ role: "user", content: "u" },
			{ role: "assistant", content: "a" },
			{ role: "developer", content: "first dev" },
			{ role: "developer", content: "second dev" },
		]);
		expect(out.length).toBe(3);
		expect(out[out.length - 1]).toEqual({
			role: "user",
			content: "<system-context>\nfirst dev\n\nsecond dev\n</system-context>",
		});
	});

	it("truncated-loop shape: [assistant, tool_call, tool_result, assistant, developer] (NO user in window) ends with user", () => {
		// Regression, observed live (notify-into-truncated-
		// opus-loop): a long autonomous boundless loop gets truncated to a
		// window of ONLY assistant/tool turns — every user message scrolled
		// out of context. A background-task notification then lands as a tail
		// developer message. The original fix discriminated HEAD vs TAIL by
		// `result.some(user)`; with no surviving user message that check was
		// false, so the dev was wrongly `unshift`ed as a head user, leaving
		// the conversation STILL ending on the assistant message → Bedrock's
		// "This model does not support assistant message prefill" rejection.
		//
		// The correct discriminator is positional: the dev batch began
		// accumulating AFTER content was emitted, so it is tail content and
		// must become a trailing user message.
		const out = toModelMessages([
			{ role: "assistant", content: "earlier turn" },
			{
				role: "tool_call",
				content: [{ type: "tool_use", id: "tc1", name: "memory", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "tc1",
				content: [{ type: "text", text: "saved" }],
			},
			{ role: "assistant", content: "PR merged" },
			{
				role: "developer",
				content: "[notification from background task] candidate: issue #59",
			},
		]);
		// Must END with a user-role message (the prefill constraint).
		expect(out[out.length - 1].role).toBe("user");
		expect(out[out.length - 1].content).toEqual(
			"<system-context>\n[notification from background task] candidate: issue #59\n</system-context>",
		);
		// The dev is positioned at the TAIL (after the assistant turn it
		// followed), NOT unshifted as a head. The window's first emitted
		// message stays the original leading assistant — guarded by the
		// conversation-start invariant which prepends a placeholder, so the
		// dev itself is never relocated to the head.
		const devIdx = out.findIndex(
			(m) => typeof m.content === "string" && m.content.includes("issue #59"),
		);
		expect(devIdx).toBe(out.length - 1);
	});

	it("when last message is already user, dev content appends rather than creating a new user (no consecutive-user emission)", () => {
		// Regression guard: don't accidentally start emitting two consecutive
		// user-role messages — that's the failure case the original merge
		// behavior was protecting against. The new rule only emits a new
		// trailing user when the existing last message is non-user.
		const out = toModelMessages([
			{ role: "assistant", content: "a" },
			{ role: "user", content: "u" },
			{ role: "developer", content: "tail" },
		]);
		// The system-notification placeholder is prepended (start invariant),
		// then the assistant + user, then dev appended onto that user.
		const userMsgs = out.filter((m) => m.role === "user");
		expect(userMsgs.length).toBe(2); // placeholder + the real user with dev appended
		// The last message is still the SAME user message (not a new one).
		expect(out[out.length - 1].role).toBe("user");
		const lastContent = out[out.length - 1].content;
		// Dev got appended onto the existing user content.
		expect(typeof lastContent === "string" ? lastContent : "").toContain("u");
		expect(typeof lastContent === "string" ? lastContent : "").toContain(
			"<system-context>\ntail\n</system-context>",
		);
	});

	it("ends with a user message when the window has NO user message and developer content brackets the loop (long autonomous/delegated thread)", () => {
		// Production shape (thread 2d055bbe): a delegated thread that ran long
		// enough that its single user message scrolled out of the truncation
		// window. The window now STARTS with developer notifications (head), has
		// tool/assistant turns in the middle, and ENDS with more developer
		// notifications (tail) — with NO user message anywhere to flush pendingDev.
		// The head-content latch (pendingDevStartedAtEmptyResult) must not capture
		// the TAIL developers; if it does, the whole pendingDev batch is routed to
		// the head and the conversation ends on the assistant turn, which
		// Anthropic-strict / Bedrock reject with "assistant message prefill".
		const out = toModelMessages([
			{ role: "developer", content: "wakeup" },
			{ role: "developer", content: "notif-1" },
			{
				role: "tool_call",
				content: [{ type: "tool_use", id: "t1", name: "query", input: {} }],
			},
			{
				role: "tool_result",
				content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
			},
			{ role: "assistant", content: "did work" },
			{ role: "developer", content: "notif-2" },
			{ role: "developer", content: "notif-3" },
		]);
		expect(out[out.length - 1].role).toBe("user");
		// Head developer content must still ride at the front, not be lost.
		expect(out[0].role).toBe("user");
		const head = typeof out[0].content === "string" ? out[0].content : "";
		expect(head).toContain("wakeup");
		// Tail notifications land on the trailing user, not the head.
		const tail =
			typeof out[out.length - 1].content === "string"
				? (out[out.length - 1].content as string)
				: "";
		expect(tail).toContain("notif-2");
		expect(tail).toContain("notif-3");
	});
});

describe("toModelMessages — content blocks", () => {
	it("converts text blocks to text parts, dropping empty", () => {
		const out = toModelMessages([
			{
				role: "user",
				content: [
					{ type: "text", text: "keep" },
					{ type: "text", text: "" }, // dropped
				],
			},
		]);
		expect(out[0].content).toEqual([{ type: "text", text: "keep" }]);
	});

	it("converts thinking blocks to reasoning parts", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "reasoning text", signature: "sig-1" },
						{ type: "text", text: "answer" },
					],
				},
			],
			{ reasoningProviderOptions: "bedrock" },
		);
		expect(out[1].content).toEqual([
			{
				type: "reasoning",
				text: "reasoning text",
				providerOptions: { bedrock: { signature: "sig-1" } },
			},
			{ type: "text", text: "answer" },
		]);
	});

	it("emits anthropic-keyed providerOptions when target is anthropic", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "reasoning text", signature: "sig-1" }],
				},
			],
			{ reasoningProviderOptions: "anthropic" },
		);
		expect(out[1].content).toEqual([
			{
				type: "reasoning",
				text: "reasoning text",
				providerOptions: { anthropic: { signature: "sig-1" } },
			},
		]);
	});

	it("omits providerOptions on reasoning when target is non-anthropic Bedrock", () => {
		// Reproduces the Kimi / MiniMax / GLM / Nova case: reasoningProviderOptions
		// is null because the target Bedrock model rejects
		// `reasoningContent.reasoningText.signature`. The reasoning text still
		// replays so the model retains context, but signature/redactedData are
		// dropped.
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{
							type: "thinking",
							thinking: "reasoning text",
							signature: "sig-1",
							redacted_data: "BLOB",
						},
						{ type: "text", text: "answer" },
					],
				},
			],
			{ reasoningProviderOptions: null },
		);
		expect(out[1].content).toEqual([
			{ type: "reasoning", text: "reasoning text" },
			{ type: "text", text: "answer" },
		]);
	});

	it("omits providerOptions on reasoning when reasoningProviderOptions is unset", () => {
		// Default behavior — callers that don't set reasoningProviderOptions
		// (e.g. openai-compatible-driver) get bare reasoning parts. The
		// providerOptions key is only meaningful when a provider has been
		// chosen by the driver layer.
		const out = toModelMessages([
			{ role: "user", content: "ask" },
			{
				role: "assistant",
				content: [{ type: "thinking", thinking: "reasoning text", signature: "sig-1" }],
			},
		]);
		expect(out[1].content).toEqual([{ type: "reasoning", text: "reasoning text" }]);
	});

	it("drops a signature-less thinking block when target is Bedrock-Anthropic", () => {
		// Cross-provider portability: a thinking block produced by a
		// non-Anthropic model (local / OpenAI-compatible / non-Anthropic
		// Bedrock) is persisted with NO signature — legal for the model that
		// made it. When the thread later routes to opus / Bedrock-Anthropic,
		// replaying that block as a reasoning part triggers
		// `messages.N.content.M.thinking.signature: Field required` and the
		// whole turn fails. A signature-less block cannot be legally replayed,
		// so the read boundary drops it (Anthropic permits omitting thinking
		// blocks from prior turns; it only rejects malformed ones). The inline
		// text/tool_use in the same assistant message survives.
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "unsigned reasoning" },
						{ type: "text", text: "answer" },
					],
				},
			],
			{ reasoningProviderOptions: "bedrock" },
		);
		expect(out[1].content).toEqual([{ type: "text", text: "answer" }]);
	});

	it("drops a signature-less thinking block when target is Anthropic direct", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "unsigned reasoning" },
						{ type: "text", text: "answer" },
					],
				},
			],
			{ reasoningProviderOptions: "anthropic" },
		);
		expect(out[1].content).toEqual([{ type: "text", text: "answer" }]);
	});

	it("keeps a redacted-only thinking block (no signature) when target is Bedrock", () => {
		// Bedrock redacted-reasoning blocks carry redacted_data and NO
		// signature; they ARE legally replayable via
		// providerOptions.bedrock.redactedData, so they must survive the
		// signature-less drop.
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "", redacted_data: "BLOB" }],
				},
			],
			{ reasoningProviderOptions: "bedrock" },
		);
		expect(out[1].content).toEqual([
			{
				type: "reasoning",
				text: "",
				providerOptions: { bedrock: { redactedData: "BLOB" } },
			},
		]);
	});

	it("keeps a signature-less thinking block on non-signature targets (null / unset)", () => {
		// Non-Anthropic Bedrock (reasoningProviderOptions: null) and
		// openai-compatible (unset) accept bare reasoning text and never demand
		// a signature, so a signature-less block replays as plain reasoning text
		// rather than being dropped.
		const outNull = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "unsigned reasoning" }],
				},
			],
			{ reasoningProviderOptions: null },
		);
		expect(outNull[1].content).toEqual([{ type: "reasoning", text: "unsigned reasoning" }]);
	});

	it("omits providerOptions on reasoning when no signature", () => {
		const out = toModelMessages([
			{ role: "user", content: "ask" },
			{
				role: "assistant",
				content: [{ type: "thinking", thinking: "bare" }],
			},
		]);
		expect(out[1].content).toEqual([{ type: "reasoning", text: "bare" }]);
	});

	it("replays native OpenAI reasoning via providerOptions.openai.reasoningEncryptedContent", () => {
		// GPT-5.x on Mantle returns opaque encrypted reasoning state under
		// store:false. Echoing it back on the next same-provider turn lets the
		// model reconstruct its prior chain-of-thought (tool-call justification
		// continuity). The reasoning text is typically empty on Mantle — the
		// encrypted blob is the load-bearing carrier.
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "", reasoning_encrypted_content: "ENC==" },
						{ type: "text", text: "answer" },
						{ type: "tool_use", id: "call_1", name: "lookup", input: { q: "x" } },
					],
				},
			],
			{ reasoningProviderOptions: "openai", targetEnvelope: PERMISSIVE_ENVELOPE },
		);
		expect(out[1].content).toEqual([
			{
				type: "reasoning",
				text: "",
				providerOptions: { openai: { reasoningEncryptedContent: "ENC==" } },
			},
			{ type: "text", text: "answer" },
			{ type: "tool-call", toolCallId: "call_1", toolName: "lookup", input: { q: "x" } },
		]);
	});

	it("drops non-native reasoning blocks lacking OpenAI encrypted content for an openai target", () => {
		// Bound's persisted opus/Anthropic thinking blocks carry a signature, not
		// OpenAI encrypted content. @ai-sdk/openai cannot replay them under
		// store:false — it skips each with "Non-OpenAI reasoning parts are not
		// supported" (one warning per block, a flood in long cross-provider
		// threads). Dropping at the read boundary is equivalent to the provider's
		// own behavior and silences the flood. The inline text/tool_use survives.
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "prior opus reasoning", signature: "sig-1" },
						{ type: "text", text: "answer" },
						{ type: "tool_use", id: "call_1", name: "lookup", input: { q: "x" } },
					],
				},
			],
			{ reasoningProviderOptions: "openai", targetEnvelope: PERMISSIVE_ENVELOPE },
		);
		expect(out[1].content).toEqual([
			{ type: "text", text: "answer" },
			{ type: "tool-call", toolCallId: "call_1", toolName: "lookup", input: { q: "x" } },
		]);
	});

	it("keeps native OpenAI encrypted reasoning when the block's origin matches the executing deployment", () => {
		// Layer 1 (provenance). The executing deployment passes its own
		// reasoningOrigin. A block stamped with that SAME origin was minted here
		// and decrypts locally, so it replays.
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{
							type: "thinking",
							thinking: "",
							reasoning_encrypted_content: "ENC==",
							reasoning_origin: "siteA:us-east-1:openai_responses",
						},
						{ type: "text", text: "answer" },
					],
				},
			],
			{
				reasoningProviderOptions: "openai",
				reasoningOrigin: "siteA:us-east-1:openai_responses",
				targetEnvelope: PERMISSIVE_ENVELOPE,
			},
		);
		expect(out[1].content).toEqual([
			{
				type: "reasoning",
				text: "",
				providerOptions: { openai: { reasoningEncryptedContent: "ENC==" } },
			},
			{ type: "text", text: "answer" },
		]);
	});

	it("drops encrypted reasoning minted on a DIFFERENT deployment (cross-host origin mismatch)", () => {
		// Layer 1 (provenance). The live prod bug: gpt-5.6-sol is served by two
		// hosts, each its own Mantle deployment. A blob minted on siteB does not
		// decrypt on siteA — replaying it 400s the whole turn ("invalid encrypted
		// reasoning"). The executing deployment (siteA) drops the foreign
		// encrypted content so the inline text/tool_use still replays.
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{
							type: "thinking",
							thinking: "",
							reasoning_encrypted_content: "ENC-from-siteB",
							reasoning_origin: "siteB:us-west-2:openai_responses",
						},
						{ type: "text", text: "answer" },
						{ type: "tool_use", id: "call_1", name: "lookup", input: { q: "x" } },
					],
				},
			],
			{
				reasoningProviderOptions: "openai",
				reasoningOrigin: "siteA:us-east-1:openai_responses",
				targetEnvelope: PERMISSIVE_ENVELOPE,
			},
		);
		expect(out[1].content).toEqual([
			{ type: "text", text: "answer" },
			{ type: "tool-call", toolCallId: "call_1", toolName: "lookup", input: { q: "x" } },
		]);
	});

	it("keeps unstamped (legacy) encrypted reasoning when an executing origin is known", () => {
		// Layer 1. A legacy block minted before provenance stamping has no
		// reasoning_origin. We cannot prove it is foreign, so we keep it and rely
		// on layer 2 (the strip-and-retry on provider rejection) to self-heal the
		// rare genuine mismatch. Degrading same-host replay is the bigger harm.
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "", reasoning_encrypted_content: "ENC-legacy" },
						{ type: "text", text: "answer" },
					],
				},
			],
			{
				reasoningProviderOptions: "openai",
				reasoningOrigin: "siteA:us-east-1:openai_responses",
				targetEnvelope: PERMISSIVE_ENVELOPE,
			},
		);
		expect(out[1].content).toEqual([
			{
				type: "reasoning",
				text: "",
				providerOptions: { openai: { reasoningEncryptedContent: "ENC-legacy" } },
			},
			{ type: "text", text: "answer" },
		]);
	});

	it("keeps historical image provenance immediately before the image", () => {
		const data = Buffer.from("hello").toString("base64");
		const provenance =
			"[Image attachment sent May 25, 11:00 UTC. It belongs to this historical user message, not the latest message.]";
		const out = toModelMessages([
			{
				role: "user",
				content: [
					{ type: "text", text: '<user-message sent="May 25, 11:00 UTC">' },
					{ type: "text", text: provenance },
					{
						type: "image",
						source: { type: "base64", media_type: "image/png", data },
					},
					{ type: "text", text: "</user-message>" },
				],
			},
		]);
		const parts = out[0].content as Array<Record<string, unknown>>;
		expect(parts[1]).toEqual({ type: "text", text: provenance });
		expect(parts[2]).toMatchObject({ type: "image", mediaType: "image/png" });
	});

	it("converts base64 image blocks on user messages", () => {
		const data = Buffer.from("hello").toString("base64");
		const out = toModelMessages([
			{
				role: "user",
				content: [
					{
						type: "image",
						source: { type: "base64", media_type: "image/png", data },
					},
				],
			},
		]);
		const part = (out[0].content as Array<{ type: string }>)[0] as {
			type: string;
			image: Uint8Array;
			mediaType: string;
		};
		expect(part.type).toBe("image");
		expect(part.mediaType).toBe("image/png");
		expect(Array.from(part.image)).toEqual([...Buffer.from("hello")]);
	});

	it.each([
		["padded binary", "+/8="],
		["unpadded base64url", "-_8"],
		["whitespace and non-alphabet characters", "aG\t!Vs\nbG8"],
		["trailing text after padding", "Zg==ignored"],
		["incomplete final group", "Zm9va"],
		["no decodable bytes", "!!!"],
		["non-ASCII input", "😀Zm9v"],
	])("preserves decoded media bytes and plain typed arrays for %s", (_label, data) => {
		const out = toModelMessages(
			[
				{
					role: "user",
					content: [
						{ type: "image", source: { type: "base64", media_type: "image/png", data } },
						{
							type: "document",
							source: { type: "base64", media_type: "application/pdf", data },
						},
						{ type: "document", source: { type: "file_ref", file_id: "doc" } },
					],
				},
			],
			{ resolveFileRef: () => data },
		);
		const parts = out[0].content as Array<Record<string, unknown>>;
		expect(parts.map((part) => part.type)).toEqual(["image", "file", "file"]);
		const expected = [...Buffer.from(data, "base64")];
		for (const bytes of [parts[0].image, parts[1].data, parts[2].data]) {
			expect(Object.getPrototypeOf(bytes)).toBe(Uint8Array.prototype);
			expect([...(bytes as Uint8Array)]).toEqual(expected);
		}
	});

	it("emits a placeholder when a file_ref image has no resolver (no silent drop)", () => {
		const out = toModelMessages([
			{
				role: "user",
				content: [
					{
						type: "image",
						source: { type: "file_ref", file_id: "f1" },
					},
				],
			},
		]);
		// Caller didn't pass resolveFileRef → bridge surfaces the missing
		// image as a clear placeholder so the model is informed.
		expect(out[0].content).toEqual([{ type: "text", text: "[Image unavailable: file_id=f1]" }]);
	});

	it("resolves file_ref images via resolveFileRef callback", () => {
		const data = Buffer.from("png-bytes").toString("base64");
		const out = toModelMessages(
			[
				{
					role: "user",
					content: [
						{
							type: "image",
							source: { type: "file_ref", file_id: "f1", media_type: "image/png" },
						},
					],
				},
			],
			{
				resolveFileRef: (id) => (id === "f1" ? data : null),
			},
		);
		const part = (out[0].content as Array<Record<string, unknown>>)[0] as {
			type: string;
			mediaType: string;
			image: Uint8Array;
		};
		expect(part.type).toBe("image");
		expect(part.mediaType).toBe("image/png");
		expect(Array.from(part.image)).toEqual([...Buffer.from("png-bytes")]);
	});

	it("routes image blocks on assistant messages through FilePart (AssistantContent forbids ImagePart but allows FilePart)", () => {
		const data = Buffer.from("x").toString("base64");
		const out = toModelMessages([
			{ role: "user", content: "plot please" },
			{
				role: "assistant",
				content: [
					{
						type: "image",
						source: { type: "base64", media_type: "image/png", data },
						description: "a plot",
					},
					{ type: "text", text: "here it is" },
				],
			},
		]);
		const parts = out[1].content as Array<Record<string, unknown>>;
		expect(parts[0]).toMatchObject({
			type: "file",
			mediaType: "image/png",
			filename: "a plot",
		});
		expect((parts[0] as { data: Uint8Array }).data).toBeInstanceOf(Uint8Array);
		expect(parts[1]).toEqual({ type: "text", text: "here it is" });
	});

	it("emits placeholder for unresolved file_ref images alongside other content (no silent drop)", () => {
		const out = toModelMessages([
			{
				role: "user",
				content: [
					{
						type: "image",
						source: { type: "file_ref", file_id: "f1" },
					},
					{ type: "text", text: "describe this" },
				],
			},
		]);
		expect(out[0].content).toEqual([
			{ type: "text", text: "[Image unavailable: file_id=f1]" },
			{ type: "text", text: "describe this" },
		]);
	});

	it("routes document base64 blocks as FilePart with IANA mediaType", () => {
		const data = Buffer.from("%PDF-1.4 ...").toString("base64");
		const out = toModelMessages([
			{
				role: "user",
				content: [
					{
						type: "document",
						source: { type: "base64", media_type: "application/pdf", data },
						filename: "report.pdf",
						title: "Q3 Report",
					},
				],
			},
		]);
		const parts = out[0].content as Array<Record<string, unknown>>;
		expect(parts[0]).toMatchObject({
			type: "file",
			mediaType: "application/pdf",
			filename: "report.pdf",
		});
		expect((parts[0] as { data: Uint8Array }).data).toBeInstanceOf(Uint8Array);
	});

	it("routes document base64 on assistant messages through FilePart", () => {
		const data = Buffer.from("...").toString("base64");
		const out = toModelMessages([
			{ role: "user", content: "csv please" },
			{
				role: "assistant",
				content: [
					{
						type: "document",
						source: { type: "base64", media_type: "text/csv", data },
						filename: "out.csv",
					},
				],
			},
		]);
		expect(out[1].content).toMatchObject([
			{ type: "file", mediaType: "text/csv", filename: "out.csv" },
		]);
	});

	it("falls back to text_representation when document source is file_ref (unresolved)", () => {
		const out = toModelMessages([
			{
				role: "user",
				content: [
					{
						type: "document",
						source: { type: "file_ref", file_id: "doc1" },
						text_representation: "extracted pdf text",
					},
				],
			},
		]);
		expect(out[0].content).toEqual([{ type: "text", text: "extracted pdf text" }]);
	});

	it("emits a placeholder when a file_ref document has no resolver and no text_representation", () => {
		const out = toModelMessages([
			{
				role: "user",
				content: [
					{
						type: "document",
						source: { type: "file_ref", file_id: "orphan" },
					},
				],
			},
		]);
		// Per the no-silent-drop policy, the model is informed a document
		// was attempted instead of receiving an empty turn.
		expect(out[0].content).toEqual([
			{ type: "text", text: "[Document unavailable: file_id=orphan]" },
		]);
	});

	it("resolves file_ref documents via resolveFileRef callback (assistant FilePart route)", () => {
		// "JVBERi0=" is "%PDF-" — a 5-byte PDF header round-trip.
		const out = toModelMessages(
			[
				{
					role: "user",
					content: [
						{
							type: "document",
							source: {
								type: "file_ref",
								file_id: "doc-1",
								media_type: "application/pdf",
							},
							filename: "report.pdf",
						},
					],
				},
			],
			{ resolveFileRef: (id) => (id === "doc-1" ? "JVBERi0=" : null) },
		);
		expect(out[0].content).toMatchObject([
			{ type: "file", mediaType: "application/pdf", filename: "report.pdf" },
		]);
	});

	it("emits a placeholder when resolveFileRef returns null for a document", () => {
		const out = toModelMessages(
			[
				{
					role: "user",
					content: [
						{
							type: "document",
							source: { type: "file_ref", file_id: "missing-doc" },
							title: "the report",
						},
					],
				},
			],
			{ resolveFileRef: () => null },
		);
		expect(out[0].content).toEqual([
			{
				type: "text",
				text: '[Document unavailable: file_id=missing-doc title="the report"]',
			},
		]);
	});

	it("propagates thinking.redacted_data to providerOptions.bedrock.redactedData", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{
							type: "thinking",
							thinking: "",
							redacted_data: "BLOB",
						},
						{ type: "text", text: "answer" },
					],
				},
			],
			{ reasoningProviderOptions: "bedrock" },
		);
		expect(out[1].content).toEqual([
			{
				type: "reasoning",
				text: "",
				providerOptions: { bedrock: { redactedData: "BLOB" } },
			},
			{ type: "text", text: "answer" },
		]);
	});

	it("merges signature and redacted_data under the same bedrock bucket", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{
							type: "thinking",
							thinking: "visible reasoning",
							signature: "SIG",
							redacted_data: "RED",
						},
					],
				},
			],
			{ reasoningProviderOptions: "bedrock" },
		);
		expect(out[1].content).toEqual([
			{
				type: "reasoning",
				text: "visible reasoning",
				providerOptions: { bedrock: { signature: "SIG", redactedData: "RED" } },
			},
		]);
	});

	it("drops redactedData when target is anthropic (bedrock-only field)", () => {
		// redactedData is a Bedrock-specific reasoning artifact. When replaying
		// to an Anthropic-direct endpoint, only the signature is meaningful.
		const out = toModelMessages(
			[
				{ role: "user", content: "ask" },
				{
					role: "assistant",
					content: [
						{
							type: "thinking",
							thinking: "visible",
							signature: "SIG",
							redacted_data: "RED",
						},
					],
				},
			],
			{ reasoningProviderOptions: "anthropic" },
		);
		expect(out[1].content).toEqual([
			{
				type: "reasoning",
				text: "visible",
				providerOptions: { anthropic: { signature: "SIG" } },
			},
		]);
	});

	it("synthesizes empty text part when parts list would be empty", () => {
		const out = toModelMessages([
			{ role: "user", content: "ask" },
			{ role: "assistant", content: [] },
		]);
		expect(out[1].content).toEqual([{ type: "text", text: "" }]);
	});
});

describe("toModelMessages — tool call / result wrapping", () => {
	// These tests all prepend a user message so they exercise tool-call /
	// tool-result wrapping in isolation, unaffected by the conversation-start
	// invariant (covered separately above). out[0] is the user prefix;
	// wrapping outputs start at out[1].
	it("wraps tool_call message as assistant with tool-call part", () => {
		const out = toModelMessages([
			{ role: "user", content: "weather?" },
			{
				role: "tool_call",
				content: [
					{
						type: "tool_use",
						id: "call_1",
						name: "get_weather",
						input: { city: "Tokyo" },
					},
				],
			},
		]);
		expect(out[1]).toEqual({
			role: "assistant",
			content: [
				{
					type: "tool-call",
					toolCallId: "call_1",
					toolName: "get_weather",
					input: { city: "Tokyo" },
				},
			],
		});
	});

	it("wraps tool_result with resolved toolName from prior tool_call", () => {
		const out = toModelMessages([
			{ role: "user", content: "weather?" },
			{
				role: "tool_call",
				content: [
					{
						type: "tool_use",
						id: "call_42",
						name: "get_weather",
						input: {},
					},
				],
			},
			{
				role: "tool_result",
				tool_use_id: "call_42",
				content: [{ type: "text", text: "72F" }],
			},
		]);
		expect(out[2]).toEqual({
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "call_42",
					toolName: "get_weather",
					output: { type: "text", value: "72F" },
				},
			],
		});
	});

	it("resolves toolName when tool_call appears inline in assistant message", () => {
		const out = toModelMessages([
			{ role: "user", content: "search x" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "calling" },
					{
						type: "tool_use",
						id: "inline_1",
						name: "search",
						input: { q: "x" },
					},
				],
			},
			{
				role: "tool_result",
				tool_use_id: "inline_1",
				content: [{ type: "text", text: "ok" }],
			},
		]);
		expect(out[2]).toEqual({
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "inline_1",
					toolName: "search",
					output: { type: "text", value: "ok" },
				},
			],
		});
	});

	it("drops an orphan tool_result with no matching call (superseded: was 'falls back to empty toolName')", () => {
		// Pre-backstop this projected the orphan with toolName: "" — but an
		// orphan toolResult is wire-illegal on Bedrock/Anthropic regardless of
		// its name, so the tool-pair-completeness backstop now drops it. The
		// empty-toolName fallback at the projection site survives as defensive
		// belt-and-suspenders but is no longer wire-observable.
		const out = toModelMessages([
			{ role: "user", content: "hi" },
			{
				role: "tool_result",
				tool_use_id: "orphan",
				content: [{ type: "text", text: "?" }],
			},
		]);
		// Orphan dropped → only the user message remains.
		expect(out).toEqual([{ role: "user", content: "hi" }]);
	});

	it("parses JSON string content on tool_call (DB serialization path)", () => {
		const blocks = [{ type: "tool_use", id: "x", name: "y", input: { a: 1 } }];
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{ role: "tool_call", content: JSON.stringify(blocks) },
		]);
		expect(out[1]).toEqual({
			role: "assistant",
			content: [{ type: "tool-call", toolCallId: "x", toolName: "y", input: { a: 1 } }],
		});
	});

	it("treats unparseable string on tool_result as text", () => {
		// A matching tool_call keeps the result on the wire (an orphan would be
		// dropped by the completeness backstop), so this stays a test of the
		// string→text projection mechanic, not of orphan handling.
		const out = toModelMessages([
			{ role: "user", content: "do it" },
			{ role: "tool_call", content: [{ type: "tool_use", id: "z", name: "run", input: {} }] },
			{
				role: "tool_result",
				tool_use_id: "z",
				content: "plain string result",
			},
		]);
		expect(out[2]).toEqual({
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "z",
					toolName: "run",
					output: { type: "text", value: "plain string result" },
				},
			],
		});
	});

	it("preserves tool_result payloads whose JSON-array items are not content blocks", () => {
		// Real-world case from the connector tool: a JSON array of plain data
		// objects (no `type` field on items). Previously normalizeBlocks would
		// happily parse the string into the array and the downstream
		// `.filter(b.type === "text")` swallowed everything, leaving the model
		// with an empty tool result ("Tool ran without output or errors").
		const payload = JSON.stringify([
			{ name: "message.received", description: "Message received", bindings: [] },
			{ name: "user.joined", description: "User joined", bindings: [] },
		]);
		const out = toModelMessages([
			{ role: "user", content: "list channels" },
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "call_channels",
						name: "connector",
						input: { action: "channels", server_name: "discord" },
					},
				],
			},
			{
				role: "tool_result",
				tool_use_id: "call_channels",
				content: payload,
			},
		]);
		const toolMsg = out[out.length - 1] as {
			role: string;
			content: Array<{
				type: string;
				toolCallId: string;
				toolName: string;
				output: { type: string; value: string };
			}>;
		};
		expect(toolMsg.role).toBe("tool");
		const value = toolMsg.content[0].output.value;
		expect(value.length).toBeGreaterThan(0);
		expect(value).toContain("message.received");
		expect(value).toContain("user.joined");
	});
});

describe("toModelMessages — tool_use id sanitization (cross-provider id portability)", () => {
	// Some upstream providers (notably OpenAI-compatible chat-completions
	// servers fronting Moonshot/Kimi, where the AI SDK synthesizes ids from the
	// `function.name` field when the server emits no explicit id) persist
	// `tool_use.id` values like "functions.memory:5". Anthropic enforces
	// `^[a-zA-Z0-9_-]+$` on tool_use.id and rejects the request outright when
	// such an id appears in history. Bedrock Converse and OpenAI-compatible
	// targets accept the broader charset, but we sanitize universally — the
	// safe charset is a strict subset of every provider's accepted charset, so
	// rewriting is always lossless on the wire and eliminates the need for
	// per-provider branching. Pairing between tool_use and tool_result must be
	// preserved through the rewrite, including when tool_use appears inline on
	// an assistant content block and when tool_result resolves toolName from
	// the prior call.

	it("sanitizes illegal characters in tool_use.id on a tool_call message", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "tool_call",
				content: [
					{
						type: "tool_use",
						id: "functions.memory:5",
						name: "memory",
						input: {},
					},
				],
			},
		]);
		const assistantMsg = out[1] as {
			role: string;
			content: Array<{ type: string; toolCallId: string }>;
		};
		expect(assistantMsg.content[0].toolCallId).toBe("functions_memory_5");
		expect(assistantMsg.content[0].toolCallId).toMatch(/^[a-zA-Z0-9_-]+$/);
	});

	it("sanitizes illegal characters in tool_use.id on an inline assistant tool_use", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "calling" },
					{
						type: "tool_use",
						id: "functions.bash:0",
						name: "bash",
						input: { cmd: "ls" },
					},
				],
			},
		]);
		const assistantMsg = out[1] as {
			role: string;
			content: Array<{ type: string; toolCallId?: string }>;
		};
		const toolCallPart = assistantMsg.content.find((p) => p.type === "tool-call");
		expect(toolCallPart?.toolCallId).toBe("functions_bash_0");
		expect(toolCallPart?.toolCallId).toMatch(/^[a-zA-Z0-9_-]+$/);
	});

	it("sanitizes tool_result.tool_use_id with the same transform so pairing survives", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "tool_call",
				content: [
					{
						type: "tool_use",
						id: "functions.memory:5",
						name: "memory",
						input: {},
					},
				],
			},
			{
				role: "tool_result",
				tool_use_id: "functions.memory:5",
				content: [{ type: "text", text: "ok" }],
			},
		]);
		const assistantMsg = out[1] as {
			content: Array<{ toolCallId: string }>;
		};
		const toolMsg = out[2] as {
			role: string;
			content: Array<{ toolCallId: string; toolName: string }>;
		};
		expect(toolMsg.role).toBe("tool");
		// Same sanitized id on both sides — pairing preserved.
		expect(toolMsg.content[0].toolCallId).toBe(assistantMsg.content[0].toolCallId);
		expect(toolMsg.content[0].toolCallId).toBe("functions_memory_5");
		// toolName resolution survives sanitization (the index is keyed by
		// the sanitized id, so tool_result still finds the prior call's name).
		expect(toolMsg.content[0].toolName).toBe("memory");
	});

	it("leaves already-safe ids unchanged (no spurious rewriting)", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "tool_call",
				content: [
					{
						type: "tool_use",
						id: "tooluse_af647139ca7a41dabdcac6",
						name: "memory",
						input: {},
					},
				],
			},
			{
				role: "tool_result",
				tool_use_id: "tooluse_af647139ca7a41dabdcac6",
				content: [{ type: "text", text: "ok" }],
			},
		]);
		const assistantMsg = out[1] as {
			content: Array<{ toolCallId: string }>;
		};
		const toolMsg = out[2] as {
			content: Array<{ toolCallId: string }>;
		};
		expect(assistantMsg.content[0].toolCallId).toBe("tooluse_af647139ca7a41dabdcac6");
		expect(toolMsg.content[0].toolCallId).toBe("tooluse_af647139ca7a41dabdcac6");
	});

	it("drops an orphan tool_result with no matching call (supersedes id-sanitization for wire legality)", () => {
		// Pre-backstop this asserted that sanitizing the orphan's id to
		// `functions_query_99` kept "the wire form legal" — but a charset-legal
		// id does NOT make an orphan toolResult legal: Bedrock/Anthropic reject
		// a toolResult with no preceding toolUse on the pairing, independent of
		// the id. The completeness backstop now drops the orphan outright, the
		// only move that actually keeps the wire legal. (Fresh-call id
		// sanitization is still covered by the streaming-boundary tests above.)
		const out = toModelMessages([
			{ role: "user", content: "hi" },
			{
				role: "tool_result",
				tool_use_id: "functions.query:99",
				content: [{ type: "text", text: "?" }],
			},
		]);
		expect(out).toEqual([{ role: "user", content: "hi" }]);
	});
});

describe("sanitizeToolUseId — length bound", () => {
	// Bedrock Converse caps toolUseId at 64 chars. Anthropic does not advertise
	// a documented length cap on tool_use.id but accepts arbitrary lengths;
	// the 64-char bound is the strict subset across supported providers.
	// The motivating case for length truncation (vs charset-only) is the
	// Kimi/Moonshot OpenAI-compatible path occasionally streaming its own
	// `<|tool_call_argument_begin|>` template token mid-stream, producing
	// 200+ char ids and names that Bedrock rejects with `Member must have
	// length less than or equal to 64`.

	it("exposes MAX_TOOL_USE_ID_LENGTH = 64", () => {
		expect(MAX_TOOL_USE_ID_LENGTH).toBe(64);
	});

	it("preserves the empty string", () => {
		expect(sanitizeToolUseId("")).toBe("");
	});

	it("leaves a 64-char already-safe id unchanged", () => {
		const id = "a".repeat(64);
		expect(sanitizeToolUseId(id)).toBe(id);
	});

	it("truncates an oversized id to 64 chars", () => {
		const id = "a".repeat(200);
		const out = sanitizeToolUseId(id);
		expect(out.length).toBe(64);
		expect(out).toBe("a".repeat(64));
	});

	it("truncates AFTER charset rewrite so the wire form remains 64 chars", () => {
		// Pathological case from thread 81bd5e8d: 200+ chars containing template
		// tokens (`<|`, `|>`, spaces, braces, quotes). Charset rewrite expands
		// nothing (every illegal char becomes a single `_`), then truncate.
		const id = `tooluse_50148b62615141b1aa5faa44d74b17d5 <|tool_call_argument_begin|> {"action": "store"`;
		const out = sanitizeToolUseId(id);
		expect(out.length).toBe(64);
		expect(out).toMatch(/^[a-zA-Z0-9_-]+$/);
	});

	it("is idempotent — sanitizing twice yields the same result", () => {
		const id = `functions.memory:5 <|tool_call_argument_begin|> ${"x".repeat(200)}`;
		const once = sanitizeToolUseId(id);
		const twice = sanitizeToolUseId(once);
		expect(twice).toBe(once);
	});
});

describe("envelope-aware sanitization (rewrite-only-on-violation)", () => {
	// The envelope shape captures the (provider, model)-dependent wire
	// validation envelope as data. sanitizeToolUseId/sanitizeToolNameForEnvelope
	// rewrite ONLY when the input violates the envelope, so an id that's
	// already legal for the target round-trips byte-identical. This is what
	// preserves Kimi's native `functions.<name>:<index>` fallback ids on the
	// bedrock-converse envelope, fixing the regression where universal
	// rewriting put Kimi out-of-distribution against its own training data.

	describe("sanitizeToolUseId(id, envelope)", () => {
		const kimiNativeId = "functions.memory:5";

		it("BEDROCK_PERMISSIVE_ENVELOPE preserves `.` and `:` (Kimi's native fallback shape)", () => {
			expect(sanitizeToolUseId(kimiNativeId, BEDROCK_PERMISSIVE_ENVELOPE)).toBe(kimiNativeId);
		});

		it("ANTHROPIC_ENVELOPE rewrites `.` and `:` to `_`", () => {
			expect(sanitizeToolUseId(kimiNativeId, ANTHROPIC_ENVELOPE)).toBe("functions_memory_5");
		});

		it("PERMISSIVE_ENVELOPE passes arbitrary characters through", () => {
			expect(sanitizeToolUseId("anything goes !@# $", PERMISSIVE_ENVELOPE)).toBe(
				"anything goes !@# $",
			);
		});

		it("rewrite-only-on-violation: an already-legal id is byte-identical out under every envelope", () => {
			const safe = "tooluse_abc123";
			expect(sanitizeToolUseId(safe, ANTHROPIC_ENVELOPE)).toBe(safe);
			expect(sanitizeToolUseId(safe, BEDROCK_PERMISSIVE_ENVELOPE)).toBe(safe);
			expect(sanitizeToolUseId(safe, PERMISSIVE_ENVELOPE)).toBe(safe);
		});

		it("default envelope is ANTHROPIC_ENVELOPE (back-compat with pre-envelope callers)", () => {
			// Equivalent to the legacy universal-rewrite behavior — important
			// for any caller that imported sanitizeToolUseId before this revamp.
			expect(sanitizeToolUseId(kimiNativeId)).toBe(
				sanitizeToolUseId(kimiNativeId, ANTHROPIC_ENVELOPE),
			);
		});

		it("truncates only when exceeding the envelope's idMaxLength", () => {
			const long = "a".repeat(100);
			expect(sanitizeToolUseId(long, ANTHROPIC_ENVELOPE).length).toBe(64);
			expect(sanitizeToolUseId(long, BEDROCK_PERMISSIVE_ENVELOPE).length).toBe(64);
			expect(sanitizeToolUseId(long, PERMISSIVE_ENVELOPE).length).toBe(100); // 100 < 256 cap
		});

		it("re-application across envelopes is stable when the result is already legal under both", () => {
			// Round-trip property: ANTHROPIC output is a strict subset of
			// BEDROCK_PERMISSIVE, so re-sanitizing under either is a no-op.
			const out1 = sanitizeToolUseId(kimiNativeId, ANTHROPIC_ENVELOPE);
			expect(sanitizeToolUseId(out1, BEDROCK_PERMISSIVE_ENVELOPE)).toBe(out1);
			expect(sanitizeToolUseId(out1, ANTHROPIC_ENVELOPE)).toBe(out1);
		});
	});

	describe("sanitizeToolNameForEnvelope(name, envelope)", () => {
		// tool_use.name is strict on every envelope except PERMISSIVE — names
		// in our codebase don't carry `.:` in practice, so the variants matter
		// less here than for ids; the contract test is mainly about parity
		// with sanitizeToolUseId and the empty-string fallback.

		it("falls back to 'unknown' when sanitization yields an empty string", () => {
			expect(sanitizeToolNameForEnvelope("", ANTHROPIC_ENVELOPE)).toBe("unknown");
			expect(sanitizeToolNameForEnvelope("...", ANTHROPIC_ENVELOPE)).toBe("___");
		});

		it("preserves an already-legal name under every envelope", () => {
			const safe = "memory_store";
			expect(sanitizeToolNameForEnvelope(safe, ANTHROPIC_ENVELOPE)).toBe(safe);
			expect(sanitizeToolNameForEnvelope(safe, BEDROCK_PERMISSIVE_ENVELOPE)).toBe(safe);
			expect(sanitizeToolNameForEnvelope(safe, PERMISSIVE_ENVELOPE)).toBe(safe);
		});
	});

	describe("toModelMessages — targetEnvelope drives id rewriting at the read boundary", () => {
		// This is the regression test for the Kimi malformed-tool-call fix:
		// the same input message history must produce DIFFERENT wire ids
		// depending on the (provider, model) target envelope. kimi-on-bedrock
		// MUST see its native id shape; claude-on-bedrock and
		// claude-on-anthropic-direct MUST see a rewritten id.

		const messages: LLMMessage[] = [
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "functions.memory:5", name: "memory", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "functions.memory:5",
				content: [{ type: "text", text: "ok" }],
			},
		];

		it("kimi-on-bedrock: BEDROCK_PERMISSIVE_ENVELOPE preserves `functions.memory:5`", () => {
			const out = toModelMessages(messages, { targetEnvelope: BEDROCK_PERMISSIVE_ENVELOPE });
			const assistantMsg = out.find((m) => m.role === "assistant");
			const toolMsg = out.find((m) => m.role === "tool");
			expect((assistantMsg as any)?.content[0].toolCallId).toBe("functions.memory:5");
			expect((toolMsg as any)?.content[0].toolCallId).toBe("functions.memory:5");
		});

		it("claude-on-bedrock OR anthropic-direct: ANTHROPIC_ENVELOPE rewrites to `functions_memory_5`", () => {
			const out = toModelMessages(messages, { targetEnvelope: ANTHROPIC_ENVELOPE });
			const assistantMsg = out.find((m) => m.role === "assistant");
			const toolMsg = out.find((m) => m.role === "tool");
			expect((assistantMsg as any)?.content[0].toolCallId).toBe("functions_memory_5");
			expect((toolMsg as any)?.content[0].toolCallId).toBe("functions_memory_5");
		});

		it("default (no targetEnvelope) is ANTHROPIC_ENVELOPE (back-compat)", () => {
			const out = toModelMessages(messages);
			const assistantMsg = out.find((m) => m.role === "assistant");
			expect((assistantMsg as any)?.content[0].toolCallId).toBe("functions_memory_5");
		});

		it("openai-compatible: PERMISSIVE_ENVELOPE preserves arbitrary upstream id shapes", () => {
			const oddId = "weird id with spaces and !@#";
			const odd: LLMMessage[] = [
				{ role: "user", content: "go" },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: oddId, name: "tool", input: {} }],
				},
			];
			const out = toModelMessages(odd, { targetEnvelope: PERMISSIVE_ENVELOPE });
			const assistantMsg = out.find((m) => m.role === "assistant");
			expect((assistantMsg as any)?.content[0].toolCallId).toBe(oddId);
		});

		it("envelope choice does NOT affect already-legal ids (no spurious rewrites)", () => {
			const safe: LLMMessage[] = [
				{ role: "user", content: "go" },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "tooluse_abc", name: "memory", input: {} }],
				},
			];
			for (const env of [ANTHROPIC_ENVELOPE, BEDROCK_PERMISSIVE_ENVELOPE, PERMISSIVE_ENVELOPE]) {
				const out = toModelMessages(safe, { targetEnvelope: env });
				const assistantMsg = out.find((m) => m.role === "assistant");
				expect((assistantMsg as any)?.content[0].toolCallId).toBe("tooluse_abc");
			}
		});
	});
});

describe("toModelMessages — tool_use.name sanitization (cross-provider portability)", () => {
	// Same motivating case as the id-sanitization block above: when an upstream
	// provider streams a malformed tool_use (Kimi/Moonshot template-token
	// leakage on the OpenAI-compatible path), the persisted ContentBlock has a
	// `name` field that violates Anthropic's `^[a-zA-Z0-9_-]+$` regex AND
	// Bedrock's 64-char `[a-zA-Z0-9_-]{1,64}` validation. toModelMessages applies
	// `sanitizeToolNameForEnvelope` at the read boundary, so the wire form is
	// always within the target envelope's accepted charset and length cap.

	it("sanitizes illegal characters in tool_use.name on a tool_call message", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "tool_call",
				content: [
					{
						type: "tool_use",
						id: "tooluse_aaa",
						name: "memory.store:0",
						input: {},
					},
				],
			},
		]);
		const assistantMsg = out[1] as {
			content: Array<{ type: string; toolName: string }>;
		};
		expect(assistantMsg.content[0].toolName).toBe("memory_store_0");
		expect(assistantMsg.content[0].toolName).toMatch(/^[a-zA-Z0-9_-]+$/);
	});

	it("sanitizes tool_use.name on an inline assistant tool_use", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "calling" },
					{
						type: "tool_use",
						id: "tooluse_bbb",
						name: "bash.exec:0",
						input: { cmd: "ls" },
					},
				],
			},
		]);
		const assistantMsg = out[1] as {
			content: Array<{ type: string; toolName?: string }>;
		};
		const toolCallPart = assistantMsg.content.find((p) => p.type === "tool-call");
		expect(toolCallPart?.toolName).toBe("bash_exec_0");
		expect(toolCallPart?.toolName).toMatch(/^[a-zA-Z0-9_-]+$/);
	});

	it("truncates an oversized tool_use.name to 64 chars", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "tool_call",
				content: [
					{
						type: "tool_use",
						id: "tooluse_ccc",
						name: "x".repeat(200),
						input: {},
					},
				],
			},
		]);
		const assistantMsg = out[1] as {
			content: Array<{ toolName: string }>;
		};
		expect(assistantMsg.content[0].toolName.length).toBe(64);
	});

	it("falls back to 'unknown' when the name sanitizes to empty", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "tool_call",
				content: [
					{
						type: "tool_use",
						id: "tooluse_ddd",
						// All chars get rewritten to `_`, then the toolName fallback
						// kicks in. (sanitizeToolName: "_____" stays as "_____" — only
						// the empty-result fallback engages "unknown". This test pins
						// the spec.)
						name: "",
						input: {},
					},
				],
			},
		]);
		const assistantMsg = out[1] as {
			content: Array<{ toolName: string }>;
		};
		expect(assistantMsg.content[0].toolName).toBe("unknown");
	});

	it("tool_result.toolName resolution survives name sanitization", () => {
		// The toolNameById index is keyed by sanitized id, valued by sanitized
		// name. tool_result lookups must resolve to the sanitized name so the
		// wire shape is consistent.
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "tool_call",
				content: [
					{
						type: "tool_use",
						id: "functions.memory:5",
						name: "memory.store:0",
						input: {},
					},
				],
			},
			{
				role: "tool_result",
				tool_use_id: "functions.memory:5",
				content: [{ type: "text", text: "ok" }],
			},
		]);
		const toolMsg = out[2] as {
			role: string;
			content: Array<{ toolCallId: string; toolName: string }>;
		};
		expect(toolMsg.role).toBe("tool");
		expect(toolMsg.content[0].toolCallId).toBe("functions_memory_5");
		expect(toolMsg.content[0].toolName).toBe("memory_store_0");
	});
});

describe("toModelMessages — full recovery on a corrupted live shape", () => {
	// Reproduction of the exact ContentBlock that poisoned a live thread:
	// kimi-k2.5 via OpenAI-compatible Bedrock path leaked its
	// own `<|tool_call_argument_begin|>` template token into a tool_use,
	// resulting in a persisted block where both `id` and `name` are 200+ char
	// strings containing illegal characters (`.`, `:`, `<`, `|`, `>`, `{`,
	// `}`, `"`, spaces, braces). The next turn rebuilt context, sent to
	// Bedrock, and Bedrock returned 6 validation errors:
	//   - toolUse.name > 64 chars and doesn't match [a-zA-Z0-9_-]+
	//   - toolUseId > 64 chars and doesn't match [a-zA-Z0-9_.:-]+
	//   - same two for the matching toolResult.toolUseId
	// The bridge-level read-boundary sanitization is the recovery mechanism:
	// already-poisoned historical rows self-heal on next assembly without
	// manual DB surgery or task recreation.

	const corruptedId =
		'tooluse_50148b62615141b1aa5faa44d74b17d5 <|tool_call_argument_begin|> {"action": "store", "key": "_outcome:webhook-bound-org-maiden-flight-20260521T2321", "value": "STATUS: completed."}';
	const corruptedName =
		'tooluse_50148b62615141b1aa5faa44d74b17d5 <|tool_call_argument_begin|> {"action"';

	it("produces wire-legal output for the Anthropic charset", () => {
		const out = toModelMessages([
			{ role: "user", content: "ping" },
			{
				role: "tool_call",
				content: [
					{
						type: "text",
						text: "I'll log this as an outcome and complete the task.",
					},
					{
						type: "tool_use",
						id: corruptedId,
						name: corruptedName,
						input: {},
					},
				],
			},
			{
				role: "tool_result",
				tool_use_id: corruptedId,
				content: [{ type: "text", text: 'Error: unknown tool "tooluse_..."' }],
			},
		]);
		const assistantMsg = out[1] as {
			role: string;
			content: Array<{ type: string; toolCallId?: string; toolName?: string }>;
		};
		const toolMsg = out[2] as {
			role: string;
			content: Array<{ toolCallId: string; toolName: string }>;
		};

		const toolCall = assistantMsg.content.find((p) => p.type === "tool-call");
		expect(toolCall).toBeDefined();
		// Anthropic charset: ^[a-zA-Z0-9_-]+$
		expect(toolCall?.toolCallId).toMatch(/^[a-zA-Z0-9_-]+$/);
		expect(toolCall?.toolName).toMatch(/^[a-zA-Z0-9_-]+$/);
		// Length bound (the hard Bedrock cap; Anthropic accepts longer but
		// universal sanitization applies the strictest envelope)
		expect(toolCall?.toolCallId?.length).toBeLessThanOrEqual(64);
		expect(toolCall?.toolName?.length).toBeLessThanOrEqual(64);

		// Pairing: tool_result resolves to the same sanitized id as the call
		expect(toolMsg.content[0].toolCallId).toBe(toolCall?.toolCallId);
		expect(toolMsg.content[0].toolCallId.length).toBeLessThanOrEqual(64);
		expect(toolMsg.content[0].toolCallId).toMatch(/^[a-zA-Z0-9_-]+$/);
		// toolName resolution from the prior call survives the rewrite
		expect(toolMsg.content[0].toolName).toBe(toolCall?.toolName);
	});

	it("produces wire-legal output for the Bedrock charset", () => {
		// Bedrock validates toolUseId against [a-zA-Z0-9_.:-]+ and toolUse.name
		// against [a-zA-Z0-9_-]{1,64}. Our universal sanitization is the strict
		// subset of both, so the same output satisfies Bedrock.
		const out = toModelMessages([
			{ role: "user", content: "ping" },
			{
				role: "tool_call",
				content: [
					{
						type: "tool_use",
						id: corruptedId,
						name: corruptedName,
						input: {},
					},
				],
			},
		]);
		const assistantMsg = out[1] as {
			content: Array<{ toolCallId: string; toolName: string }>;
		};
		// Bedrock toolUseId: [a-zA-Z0-9_.:-]+, length <= 64
		expect(assistantMsg.content[0].toolCallId).toMatch(/^[a-zA-Z0-9_.:-]+$/);
		expect(assistantMsg.content[0].toolCallId.length).toBeLessThanOrEqual(64);
		// Bedrock toolUse.name: [a-zA-Z0-9_-]+, length <= 64
		expect(assistantMsg.content[0].toolName).toMatch(/^[a-zA-Z0-9_-]+$/);
		expect(assistantMsg.content[0].toolName.length).toBeLessThanOrEqual(64);
	});
});

describe("toModelMessages — OpenAI Responses reserved tool-name collision", () => {
	// Live incident (gpt-5.6-sol, 2026-10-10): the Responses endpoint rejected a
	// 108-message all-text request with `Invalid 'input': value did not match any
	// expected variant`. Root cause reproduced against the installed
	// @ai-sdk/openai Responses converter: a historical client tool literally named
	// `tool_search` collides with OpenAI's RESERVED server-tool name. The
	// converter special-cases `resolvedToolName === 'tool_search'` on assistant
	// tool-call parts and emits a provider-defined `tool_search_call` item
	// INSTEAD of a plain `function_call`, while the matching text tool_result
	// flows through the generic branch as a `function_call_output`. The output's
	// call_id then has no preceding `function_call` — only a `tool_search_call`,
	// which pairs with `tool_search_output`, not `function_call_output`. The
	// Responses `input` union rejects the orphaned output.
	//
	// The fix: the OpenAI Responses envelope escapes OpenAI's reserved
	// server-tool names at the read boundary, so a Bound client tool named
	// `tool_search` reaches the wire as a non-reserved name and converts to a
	// plain function_call / function_call_output pair.

	// OpenAI's reserved Responses server-tool names (see
	// @ai-sdk/openai convert-to-openai-responses-input.ts special-cases).
	const RESERVED = ["tool_search", "shell", "local_shell", "apply_patch", "computer"];

	it("escapes reserved OpenAI tool names on tool_use (name) under OPENAI_RESPONSES_ENVELOPE", () => {
		for (const reserved of RESERVED) {
			const out = toModelMessages(
				[
					{ role: "user", content: "go" },
					{
						role: "tool_call",
						content: [{ type: "tool_use", id: "call_x", name: reserved, input: {} }],
					},
					{ role: "tool_result", tool_use_id: "call_x", content: "result text" },
				],
				{ targetEnvelope: OPENAI_RESPONSES_ENVELOPE },
			);
			const assistantMsg = out.find((m) => m.role === "assistant") as {
				content: Array<{ type: string; toolName: string }>;
			};
			const toolMsg = out.find((m) => m.role === "tool") as {
				content: Array<{ toolName: string }>;
			};
			const wireName = assistantMsg.content[0].toolName;
			// The reserved name is escaped so the converter does not special-case it.
			expect(RESERVED).not.toContain(wireName);
			// Call and result still resolve to the SAME escaped name (pairing intact).
			expect(toolMsg.content[0].toolName).toBe(wireName);
		}
	});

	it("leaves reserved names UNTOUCHED under PERMISSIVE_ENVELOPE (chat/completions path has no collision)", () => {
		// openai-compatible and opencode-go speak /chat/completions, which has no
		// reserved server-tool names — escaping there would be gratuitously lossy.
		const out = toModelMessages(
			[
				{ role: "user", content: "go" },
				{
					role: "tool_call",
					content: [{ type: "tool_use", id: "call_x", name: "tool_search", input: {} }],
				},
			],
			{ targetEnvelope: PERMISSIVE_ENVELOPE },
		);
		const assistantMsg = out.find((m) => m.role === "assistant") as {
			content: Array<{ toolName: string }>;
		};
		expect(assistantMsg.content[0].toolName).toBe("tool_search");
	});

	it("a non-reserved name is byte-identical under OPENAI_RESPONSES_ENVELOPE", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "go" },
				{
					role: "tool_call",
					content: [{ type: "tool_use", id: "call_x", name: "grep", input: {} }],
				},
			],
			{ targetEnvelope: OPENAI_RESPONSES_ENVELOPE },
		);
		const assistantMsg = out.find((m) => m.role === "assistant") as {
			content: Array<{ toolName: string }>;
		};
		expect(assistantMsg.content[0].toolName).toBe("grep");
	});
});

describe("toModelMessages — tool-pair completeness backstop (orphan recovery)", () => {
	// Collect every tool-call id (assistant messages) and every tool-result id
	// (tool messages) on the projected wire, so a test can assert the two id
	// sets match — the exact legality contract Bedrock/Anthropic enforce.
	function wireToolIds(out: ReturnType<typeof toModelMessages>): {
		callIds: string[];
		resultIds: string[];
	} {
		const callIds: string[] = [];
		const resultIds: string[] = [];
		for (const m of out) {
			if (!Array.isArray(m.content)) continue;
			for (const p of m.content as Array<Record<string, unknown>>) {
				if (p.type === "tool-call") callIds.push(p.toolCallId as string);
				else if (p.type === "tool-result") resultIds.push(p.toolCallId as string);
			}
		}
		return { callIds, resultIds };
	}

	it("synthesizes a stub tool-result for an unmatched tool_use (call with no result)", () => {
		// Reconstructed shape from a live thread: a parallel batch
		// where one of two tool_use ids lost its tool_result before assembly,
		// so the wire carried tool-call(CJSyxw) with no matching tool-result —
		// Bedrock 400 "Expected toolResult blocks ... for the following Ids".
		const out = toModelMessages(
			[
				{ role: "user", content: "go" },
				{
					role: "tool_call",
					content: [
						{ type: "tool_use", id: "tooluse_keep", name: "read", input: {} },
						{ type: "tool_use", id: "tooluse_orphancall", name: "bash", input: {} },
					],
				},
				{
					role: "tool_result",
					tool_use_id: "tooluse_keep",
					content: [{ type: "text", text: "ok" }],
				},
				{ role: "assistant", content: "done" },
			],
			{ targetEnvelope: BEDROCK_PERMISSIVE_ENVELOPE },
		);
		const { callIds, resultIds } = wireToolIds(out);
		// Every declared call id must have a matching result on the wire.
		expect(callIds.sort()).toEqual(["tooluse_keep", "tooluse_orphancall"]);
		expect(resultIds.sort()).toEqual(["tooluse_keep", "tooluse_orphancall"]);
	});

	it("drops an orphan tool_result whose tool_call is absent (result with no call)", () => {
		// The inverse orphan: truncation sliced the tool_call off the front,
		// leaving a leading tool_result. Bedrock rejects a toolResult with no
		// preceding toolUse just as hard.
		const out = toModelMessages(
			[
				{ role: "user", content: "go" },
				{
					role: "tool_result",
					tool_use_id: "tooluse_orphanresult",
					content: [{ type: "text", text: "stranded" }],
				},
				{ role: "assistant", content: "done" },
			],
			{ targetEnvelope: BEDROCK_PERMISSIVE_ENVELOPE },
		);
		const { callIds, resultIds } = wireToolIds(out);
		expect(callIds).toEqual([]);
		// The orphan result must not survive onto the wire.
		expect(resultIds).toEqual([]);
	});

	it("replaces a tool_result separated from its tool_call by an intervening message", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "go" },
				{
					role: "tool_call",
					content: [{ type: "tool_use", id: "tooluse_interleaved", name: "query", input: {} }],
				},
				{ role: "developer", content: "background notification" },
				{
					role: "tool_result",
					tool_use_id: "tooluse_interleaved",
					content: [{ type: "text", text: "late result" }],
				},
			],
			{ targetEnvelope: BEDROCK_PERMISSIVE_ENVELOPE },
		);
		const result = out
			.flatMap((m) =>
				Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>) : [],
			)
			.find((part) => part.type === "tool-result" && part.toolCallId === "tooluse_interleaved") as {
			output?: { value?: string };
		};
		expect(result.output?.value).toBe("[no tool result recorded: the call did not complete]");
		expect(out.filter((m) => m.role === "tool")).toHaveLength(1);
	});

	it("leaves a well-formed parallel batch untouched", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "go" },
				{
					role: "tool_call",
					content: [
						{ type: "tool_use", id: "tooluse_a", name: "read", input: {} },
						{ type: "tool_use", id: "tooluse_b", name: "bash", input: {} },
					],
				},
				{ role: "tool_result", tool_use_id: "tooluse_a", content: [{ type: "text", text: "1" }] },
				{ role: "tool_result", tool_use_id: "tooluse_b", content: [{ type: "text", text: "2" }] },
			],
			{ targetEnvelope: BEDROCK_PERMISSIVE_ENVELOPE },
		);
		const { callIds, resultIds } = wireToolIds(out);
		expect(callIds.sort()).toEqual(["tooluse_a", "tooluse_b"]);
		expect(resultIds.sort()).toEqual(["tooluse_a", "tooluse_b"]);
	});
});

describe("mapChunks — tool_use streaming-boundary semantics", () => {
	// As of the envelope-aware sanitization revamp, the streaming boundary is
	// pass-through: ids and names land in the persistence layer raw (no charset
	// rewrite, no length truncation). All envelope-conditional rewriting now
	// happens at the read boundary in toModelMessages, where the (provider,
	// model) pair is known. The streaming layer keeps a length-anomaly warn
	// log as the only operator-visible signal — that's the leak signature for
	// Kimi/Moonshot template-token corruption (200+ char ids/names).

	it("passes oversized id and name through unchanged (length-truncation deferred to read time)", async () => {
		const corruptedId = "x".repeat(200);
		const corruptedName = "memory.store:0".padEnd(200, "y");
		const stream = events(
			{ type: "tool-input-start", id: corruptedId, toolName: corruptedName },
			{ type: "tool-input-delta", id: corruptedId, delta: '{"k":1}' },
			{ type: "tool-input-end", id: corruptedId },
			{ type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } },
		);
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream)) chunks.push(c);

		const start = chunks.find((c) => c.type === "tool_use_start");
		const args = chunks.find((c) => c.type === "tool_use_args");
		const end = chunks.find((c) => c.type === "tool_use_end");
		expect(start).toBeDefined();
		if (start && start.type === "tool_use_start") {
			// Pass-through: 200 chars in, 200 chars out.
			expect(start.id).toBe(corruptedId);
			expect(start.name).toBe(corruptedName);
		}
		// All three events MUST share the same id (no rewriting at this layer
		// means trivial pairing — but the invariant is still worth pinning).
		expect(args && args.type === "tool_use_args" && args.id).toBe(corruptedId);
		expect(end && end.type === "tool_use_end" && end.id).toBe(corruptedId);
	});

	it("passes an illegal-charset id through unchanged (envelope rewrite is read-time)", async () => {
		// `functions.memory:5` is the AI SDK fallback shape and Kimi's native
		// tool_call id format. The streaming layer used to rewrite this to
		// `functions_memory_5` universally; the envelope-aware revamp moves
		// that decision to toModelMessages, where the target envelope
		// determines whether it stays raw (bedrock-converse, permissive) or
		// gets rewritten (anthropic-strict).
		const upstreamId = "functions.memory:5";
		const stream = events(
			{ type: "tool-input-start", id: upstreamId, toolName: "memory" },
			{ type: "tool-input-delta", id: upstreamId, delta: '{"a":' },
			{ type: "tool-input-delta", id: upstreamId, delta: "1}" },
			{ type: "tool-input-end", id: upstreamId },
			{ type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } },
		);
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream)) chunks.push(c);

		const ids = chunks
			.filter(
				(c) =>
					c.type === "tool_use_start" || c.type === "tool_use_args" || c.type === "tool_use_end",
			)
			.map((c) => (c as { id: string }).id);
		// All four events share the same raw id — no rewriting at this layer.
		expect(new Set(ids).size).toBe(1);
		expect(ids[0]).toBe("functions.memory:5");
	});

	it("throws a retryable 5xx LLMError when finish carries finishReason 'error' (Mantle response.failed)", async () => {
		// Mantle/OpenAI Responses surfaces a mid-stream server fault as
		// `response.failed`. The @ai-sdk/openai adapter does NOT enqueue an
		// `error` part for it — it sets finishReason='error' and ends the stream
		// as a normal `finish` (index.mjs:6396, vs the error-chunk enqueue at
		// :6466). A `finish` with finishReason 'error' is therefore a swallowed
		// server error, not a clean completion: it must throw a 5xx so mapError
		// → ModelRouter 5xx backoff/failover handles it, instead of degrading
		// into an estimated-usage `done` that withEmptyRetry then mis-handles.
		const stream = events(
			{ type: "text-delta", id: "t0", text: "partial answer before the fault" },
			{ type: "finish", finishReason: "error", totalUsage: {} },
		);
		let thrown: unknown;
		try {
			for await (const _ of mapChunks(stream)) {
				// drain
			}
		} catch (e) {
			thrown = e;
		}
		expect(thrown).toBeInstanceOf(LLMError);
		expect((thrown as LLMError).statusCode).toBe(500);
	});

	it("does not throw on a normal finishReason ('stop' / 'tool-calls' / 'length')", async () => {
		for (const finishReason of ["stop", "tool-calls", "length", "content-filter"]) {
			const stream = events({
				type: "finish",
				finishReason,
				totalUsage: { inputTokens: 1, outputTokens: 1 },
			});
			const chunks: StreamChunk[] = [];
			for await (const c of mapChunks(stream)) chunks.push(c);
			expect(chunks.some((c) => c.type === "done")).toBe(true);
		}
	});

	it("propagates finishReason onto the done chunk as finish_reason", async () => {
		// The agent loop reads done.finish_reason to distinguish a clean stop
		// from a safety stop (Bedrock content_filtered → AI SDK content-filter).
		// Without this propagation a refusal looks identical to a normal stop and
		// the persist-and-alert path can never fire.
		for (const finishReason of ["stop", "content-filter", "length"] as const) {
			const stream = events({
				type: "finish",
				finishReason,
				totalUsage: { inputTokens: 1, outputTokens: 1 },
			});
			const chunks: StreamChunk[] = [];
			for await (const c of mapChunks(stream)) chunks.push(c);
			const done = chunks.find((c) => c.type === "done");
			expect(done).toBeDefined();
			if (done && done.type === "done") {
				expect(done.finish_reason).toBe(finishReason);
			}
		}
	});

	it("attaches a ModelDeclinedOutcome to the done chunk on a content-filter finish", async () => {
		// 200-shaped refusals (OpenAI content_filter, Anthropic refusal, Gemini
		// SAFETY, Copilot) are all collapsed by the AI SDK to a single
		// finishReason="content-filter" before the bridge sees them. mapChunks runs
		// the Copilot classifier on that collapsed signal so the done chunk carries
		// a structured ModelDeclinedOutcome (category null, substitutable) rather
		// than only the bare finish_reason. The agent loop still drops the refused
		// text; a 200-shaped finish never trips route-failure backoff, so the route
		// stays healthy.
		const stream = events(
			{ type: "text-delta", id: "t0", text: "I can't help with that." },
			{
				type: "finish",
				finishReason: "content-filter",
				totalUsage: { inputTokens: 5, outputTokens: 7 },
			},
		);
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream)) chunks.push(c);
		const done = chunks.find((c) => c.type === "done");
		expect(done).toBeDefined();
		if (done && done.type === "done") {
			expect(done.finish_reason).toBe("content-filter");
			expect(done.declined).toBeDefined();
			expect(done.declined?.kind).toBe("model-declined");
			expect(done.declined?.category).toBeNull();
			expect(done.declined?.raw_reason).toBe("content-filter");
			expect(done.declined?.substitutable).toBe(true);
		}
	});

	it("carries an Anthropic refusal's fallback_credit_token from finish-step metadata onto done.declined.credit", async () => {
		// The AI SDK collapses a 200-shaped Anthropic `stop_reason: "refusal"` to
		// finishReason="content-filter", but the raw stop block — including the
		// provider's `fallback_credit_token` and `fallback_has_prefill_claim` — rides
		// on the preceding finish-step's providerMetadata. The bridge lifts the credit
		// off that metadata so the driver-level inline redemption path (R-RT18, §7.3)
		// has a token to redeem. The endpoint is stamped from `opts.reasoningOrigin`
		// (this deployment's identity), which is what the co-location check compares.
		const stream = events(
			{ type: "text-delta", id: "t0", text: "I can't continue." },
			{
				type: "finish-step",
				providerMetadata: {
					anthropic: {
						stopReason: "refusal",
						stopDetails: {
							category: "cyber",
							fallback_credit_token: "fct-abc",
							fallback_has_prefill_claim: true,
						},
					},
				},
			},
			{
				type: "finish",
				finishReason: "content-filter",
				totalUsage: { inputTokens: 5, outputTokens: 7 },
			},
		);
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream, { reasoningOrigin: "anthropic:site-A:us-east-1" }))
			chunks.push(c);
		const done = chunks.find((c) => c.type === "done");
		expect(done).toBeDefined();
		if (done && done.type === "done") {
			expect(done.declined?.vendor).toBe("anthropic");
			expect(done.declined?.category).toBe("cyber");
			expect(done.declined?.substitutable).toBe(true);
			expect(done.declined?.credit?.token).toBe("fct-abc");
			expect(done.declined?.credit?.has_prefill_claim).toBe(true);
			expect(done.declined?.credit?.endpoint).toBe("anthropic:site-A:us-east-1");
		}
	});

	it("a reasoning_extraction Anthropic refusal is non-substitutable and carries no inline substitution", async () => {
		// reasoning_extraction is prompt-fixable: substitutable:false, so the driver
		// surfaces it rather than redeeming any credit (R-RT17, §7.3 step 3).
		const stream = events(
			{
				type: "finish-step",
				providerMetadata: {
					anthropic: {
						stopReason: "refusal",
						stopDetails: { category: "reasoning_extraction" },
					},
				},
			},
			{
				type: "finish",
				finishReason: "content-filter",
				totalUsage: { inputTokens: 5, outputTokens: 1 },
			},
		);
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream)) chunks.push(c);
		const done = chunks.find((c) => c.type === "done");
		if (done && done.type === "done") {
			expect(done.declined?.category).toBe("reasoning_extraction");
			expect(done.declined?.substitutable).toBe(false);
			expect(done.declined?.credit).toBeUndefined();
		}
	});

	it("does not attach a declined outcome on a normal finish", async () => {
		for (const finishReason of ["stop", "tool-calls", "length"] as const) {
			const stream = events({
				type: "finish",
				finishReason,
				totalUsage: { inputTokens: 1, outputTokens: 1 },
			});
			const chunks: StreamChunk[] = [];
			for await (const c of mapChunks(stream)) chunks.push(c);
			const done = chunks.find((c) => c.type === "done");
			if (done && done.type === "done") {
				expect(done.declined).toBeUndefined();
			}
		}
	});

	it("tags an OpenAI-protocol content-filter finish as an openai refusal", async () => {
		// OpenAI Responses/Chat drivers set vendor: "openai"; a collapsed content-filter
		// finish then classifies as an OpenAI refusal (vendor "openai") rather than the
		// category-less Copilot collapse.
		const stream = events(
			{ type: "text-delta", id: "t0", text: "I won't help with that." },
			{
				type: "finish",
				finishReason: "content-filter",
				totalUsage: { inputTokens: 5, outputTokens: 7 },
			},
		);
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream, { vendor: "openai" })) chunks.push(c);
		const done = chunks.find((c) => c.type === "done");
		expect(done).toBeDefined();
		if (done && done.type === "done") {
			expect(done.declined).toBeDefined();
			expect(done.declined?.vendor).toBe("openai");
			expect(done.declined?.category).toBeNull();
			expect(done.declined?.raw_reason).toBe("content-filter");
			expect(done.declined?.substitutable).toBe(true);
		}
	});

	it("does not tag an OpenAI-protocol stream on a normal finish", async () => {
		const stream = events({
			type: "finish",
			finishReason: "stop",
			totalUsage: { inputTokens: 1, outputTokens: 1 },
		});
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream, { vendor: "openai" })) chunks.push(c);
		const done = chunks.find((c) => c.type === "done");
		if (done && done.type === "done") expect(done.declined).toBeUndefined();
	});

	it("classifies a Gemini generateContent safety block from finish-step google metadata", async () => {
		// Google AI / Vertex surface the candidate finishReason + safetyRatings under
		// providerMetadata.google on the finish-step; the AI SDK collapses the terminal
		// finishReason to content-filter. The bridge lifts the structured block off the
		// finish-step metadata and classifies it with its category (vendor "google").
		const stream = events(
			{ type: "text-delta", id: "t0", text: "partial" },
			{
				type: "finish-step",
				providerMetadata: {
					google: {
						finishReason: "SAFETY",
						safetyRatings: [{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", blocked: true }],
					},
				},
			},
			{
				type: "finish",
				finishReason: "content-filter",
				totalUsage: { inputTokens: 5, outputTokens: 2 },
			},
		);
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream)) chunks.push(c);
		const done = chunks.find((c) => c.type === "done");
		expect(done).toBeDefined();
		if (done && done.type === "done") {
			expect(done.declined).toBeDefined();
			expect(done.declined?.vendor).toBe("google");
			expect(done.declined?.category).toBe("SAFETY");
			expect(done.declined?.substitutable).toBe(true);
		}
	});

	it("classifies a Gemini generateContent prompt-level block from google promptFeedback", async () => {
		const stream = events(
			{
				type: "finish-step",
				providerMetadata: {
					google: { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } },
				},
			},
			{
				type: "finish",
				finishReason: "content-filter",
				totalUsage: { inputTokens: 5, outputTokens: 0 },
			},
		);
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream)) chunks.push(c);
		const done = chunks.find((c) => c.type === "done");
		if (done && done.type === "done") {
			expect(done.declined?.vendor).toBe("google");
			expect(done.declined?.category).toBe("PROHIBITED_CONTENT");
		}
	});

	it("does not classify a Gemini generateContent clean STOP as a refusal", async () => {
		const stream = events(
			{ type: "text-delta", id: "t0", text: "done" },
			{ type: "finish-step", providerMetadata: { google: { finishReason: "STOP" } } },
			{
				type: "finish",
				finishReason: "stop",
				totalUsage: { inputTokens: 5, outputTokens: 1 },
			},
		);
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream)) chunks.push(c);
		const done = chunks.find((c) => c.type === "done");
		if (done && done.type === "done") expect(done.declined).toBeUndefined();
	});

	it("does not log when an illegal-charset id passes through within the length cap", async () => {
		// Pathology signal == length-anomaly only. A 16-char `functions.memory:5`
		// id is well under the 64-char cap, so no warn fires; that's normal AI
		// SDK fallback-id behavior on the OpenAI-compatible path.
		const upstreamId = "functions.memory:5";
		const upstreamName = "memory";
		const stream = events(
			{ type: "tool-input-start", id: upstreamId, toolName: upstreamName },
			{ type: "tool-input-end", id: upstreamId },
			{ type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } },
		);
		const chunks: StreamChunk[] = [];
		for await (const c of mapChunks(stream)) chunks.push(c);
		const start = chunks.find((c) => c.type === "tool_use_start");
		expect(start).toBeDefined();
		if (start && start.type === "tool_use_start") {
			expect(start.id).toBe(upstreamId);
			expect(start.name).toBe(upstreamName);
			expect(start.id.length).toBeLessThanOrEqual(MAX_TOOL_USE_ID_LENGTH);
			expect(start.name.length).toBeLessThanOrEqual(MAX_TOOL_USE_ID_LENGTH);
		}
	});
});

describe("toModelMessages — tool_result with non-text content", () => {
	// MCP tools (vision-enabled servers, image-fetching tools, etc.) routinely
	// emit text + image content blocks in their tool_result. Pre-fix, the
	// tool_result handler stripped non-text blocks, dropping every image on
	// the floor before the model could see it. The fix routes these through
	// `output: {type:"content", value:[...]}` per LanguageModelV2ToolResultOutput.

	it("preserves text-only tool_result with the simple {type:'text'} shape (back-compat)", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "c1", name: "t", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "c1",
				content: [
					{ type: "text", text: "part one " },
					{ type: "text", text: "part two" },
				],
			},
		]);
		const tool = out[out.length - 1] as { content: Array<Record<string, unknown>> };
		expect(tool.content[0]).toMatchObject({
			type: "tool-result",
			toolCallId: "c1",
			output: { type: "text", value: "part one part two" },
		});
	});

	it("preserves base64 image blocks in tool_result via the {type:'content'} shape", () => {
		const data = Buffer.from("png-bytes").toString("base64");
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "c1", name: "screenshot", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "c1",
				content: [
					{ type: "text", text: "screenshot:" },
					{
						type: "image",
						source: { type: "base64", media_type: "image/png", data },
					},
				],
			},
		]);
		const tool = out[out.length - 1] as { content: Array<Record<string, unknown>> };
		const output = (tool.content[0] as { output: Record<string, unknown> }).output as {
			type: string;
			value: Array<Record<string, unknown>>;
		};
		expect(output.type).toBe("content");
		expect(output.value).toEqual([
			{ type: "text", text: "screenshot:" },
			{ type: "file", data: { type: "data", data }, mediaType: "image/png" },
		]);
	});

	it("resolves file_ref images in tool_result via resolveFileRef", () => {
		const data = Buffer.from("jpg-bytes").toString("base64");
		const out = toModelMessages(
			[
				{ role: "user", content: "go" },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "c1", name: "fetch_image", input: {} }],
				},
				{
					role: "tool_result",
					tool_use_id: "c1",
					content: [
						{ type: "text", text: "got it" },
						{
							type: "image",
							source: { type: "file_ref", file_id: "f1", media_type: "image/jpeg" },
						},
					],
				},
			],
			{
				resolveFileRef: (id) => (id === "f1" ? data : null),
			},
		);
		const tool = out[out.length - 1] as { content: Array<Record<string, unknown>> };
		const output = (tool.content[0] as { output: Record<string, unknown> }).output as {
			type: string;
			value: Array<Record<string, unknown>>;
		};
		expect(output.type).toBe("content");
		expect(output.value).toEqual([
			{ type: "text", text: "got it" },
			{ type: "file", data: { type: "data", data }, mediaType: "image/jpeg" },
		]);
	});

	it("emits placeholder text for unresolvable file_ref images in tool_result (no silent drop)", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "c1", name: "fetch_image", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "c1",
				content: [
					{ type: "text", text: "got it" },
					{
						type: "image",
						source: { type: "file_ref", file_id: "missing" },
					},
				],
			},
		]);
		const tool = out[out.length - 1] as { content: Array<Record<string, unknown>> };
		const output = (tool.content[0] as { output: Record<string, unknown> }).output as {
			type: string;
			value: Array<Record<string, unknown>>;
		};
		expect(output.type).toBe("content");
		expect(output.value).toEqual([
			{ type: "text", text: "got it" },
			{ type: "text", text: "[Image unavailable: file_id=missing]" },
		]);
	});

	it("preserves DB-serialized tool_result content with mixed blocks (string → JSON parse path)", () => {
		const data = Buffer.from("png-bytes").toString("base64");
		const blocks = [
			{ type: "text", text: "screenshot:" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data } },
		];
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "c1", name: "screenshot", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "c1",
				content: JSON.stringify(blocks),
			},
		]);
		const tool = out[out.length - 1] as { content: Array<Record<string, unknown>> };
		const output = (tool.content[0] as { output: Record<string, unknown> }).output as {
			type: string;
			value: Array<Record<string, unknown>>;
		};
		expect(output.type).toBe("content");
		expect(output.value).toEqual([
			{ type: "text", text: "screenshot:" },
			{ type: "file", data: { type: "data", data }, mediaType: "image/png" },
		]);
	});

	it("preserves base64 document blocks in tool_result via {type:'content'} shape", () => {
		// Mirror the MCP-resource path: a tool returns a binary PDF that has
		// already been resolved to a base64 inline document by the time the
		// bridge sees it.
		const data = Buffer.from("%PDF-fake").toString("base64");
		const out = toModelMessages([
			{ role: "user", content: "fetch the report" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "c1", name: "fetch", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "c1",
				content: [
					{ type: "text", text: "here is the report:" },
					{
						type: "document",
						source: { type: "base64", media_type: "application/pdf", data },
					},
				],
			},
		]);
		const tool = out[out.length - 1] as { content: Array<Record<string, unknown>> };
		const output = (tool.content[0] as { output: Record<string, unknown> }).output as {
			type: string;
			value: Array<Record<string, unknown>>;
		};
		expect(output.type).toBe("content");
		expect(output.value).toEqual([
			{ type: "text", text: "here is the report:" },
			{ type: "file", data: { type: "data", data }, mediaType: "application/pdf" },
		]);
	});

	it("resolves file_ref documents in tool_result via resolveFileRef callback", () => {
		const data = Buffer.from("csv,bytes").toString("base64");
		const out = toModelMessages(
			[
				{ role: "user", content: "go" },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "c1", name: "fetch", input: {} }],
				},
				{
					role: "tool_result",
					tool_use_id: "c1",
					content: [
						{ type: "text", text: "data:" },
						{
							type: "document",
							source: { type: "file_ref", file_id: "doc-77", media_type: "text/csv" },
						},
					],
				},
			],
			{ resolveFileRef: (id) => (id === "doc-77" ? data : null) },
		);
		const tool = out[out.length - 1] as { content: Array<Record<string, unknown>> };
		const output = (tool.content[0] as { output: Record<string, unknown> }).output as {
			type: string;
			value: Array<Record<string, unknown>>;
		};
		expect(output.type).toBe("content");
		expect(output.value).toEqual([
			{ type: "text", text: "data:" },
			{ type: "file", data: { type: "data", data }, mediaType: "text/csv" },
		]);
	});

	it("falls back to text_representation when a tool_result document file_ref can't be resolved", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "go" },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "c1", name: "fetch", input: {} }],
				},
				{
					role: "tool_result",
					tool_use_id: "c1",
					content: [
						{
							type: "document",
							source: { type: "file_ref", file_id: "vanished" },
							text_representation: "extracted summary",
						},
					],
				},
			],
			{ resolveFileRef: () => null },
		);
		const tool = out[out.length - 1] as { content: Array<Record<string, unknown>> };
		const output = (tool.content[0] as { output: Record<string, unknown> }).output as {
			type: string;
			value: Array<Record<string, unknown>>;
		};
		expect(output.type).toBe("content");
		expect(output.value).toEqual([{ type: "text", text: "extracted summary" }]);
	});

	it("emits a placeholder when a tool_result document file_ref has neither resolver bytes nor text_representation", () => {
		const out = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "c1", name: "fetch", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "c1",
				content: [
					{
						type: "document",
						source: { type: "file_ref", file_id: "ghost" },
						filename: "missing.pdf",
					},
				],
			},
		]);
		const tool = out[out.length - 1] as { content: Array<Record<string, unknown>> };
		const output = (tool.content[0] as { output: Record<string, unknown> }).output as {
			type: string;
			value: Array<Record<string, unknown>>;
		};
		expect(output.type).toBe("content");
		expect(output.value).toEqual([
			{
				type: "text",
				text: '[Document unavailable: file_id=ghost filename="missing.pdf"]',
			},
		]);
	});
});

describe("toModelMessages — ai@7 prompt-schema compatibility", () => {
	// Regression (thread 10e34ac9, 2026-10-10): tool_result image/document
	// blocks were emitted as ai@6-era {type:"media"} items, which ai@7's
	// ModelMessage[] schema rejects. Older ai@7 releases enforced that schema
	// inside generateText; 7.0.184 passes tool-result content through
	// unvalidated, so these tests check the SDK's exported modelMessageSchema
	// directly and drive generateText for the end-to-end path.
	it("tool_result file items pass the SDK's real prompt validation (generateText)", async () => {
		const data = Buffer.from("png-bytes").toString("base64");
		const messages = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "c1", name: "screenshot", input: {} }],
			},
			{
				role: "tool_result",
				tool_use_id: "c1",
				content: [
					{ type: "text", text: "screenshot:" },
					{ type: "image", source: { type: "base64", media_type: "image/png", data } },
				],
			},
		]);

		const model = new MockLanguageModelV4({
			doGenerate: async () => ({
				content: [{ type: "text", text: "ok" }],
				finishReason: { unified: "stop", raw: "stop" },
				usage: {
					inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
					outputTokens: { total: 1, text: 1, reasoning: 0 },
				},
			}),
		});

		const result = await generateText({ model, messages });
		expect(result.text).toBe("ok");
		expect(model.doGenerateCalls).toHaveLength(1);
		for (const message of messages) {
			expect(modelMessageSchema.safeParse(message).success).toBe(true);
		}
	});

	// Control: the exact ai@6 shape this regression replaced must keep
	// failing the schema, so the test above stays a real guard rather than
	// a tautology if the bridge ever regresses back to {type:"media"}.
	it("control: a {type:'media'} tool-result item fails the SDK's ModelMessage schema", () => {
		const messages = toModelMessages([
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "c1", name: "screenshot", input: {} }],
			},
			{ role: "tool_result", tool_use_id: "c1", content: "r" },
		]);
		// Splice the legacy ai@6 item into the tool result output by hand.
		const tool = messages[messages.length - 1] as {
			content: Array<{ output: unknown }>;
		};
		tool.content[0].output = {
			type: "content",
			value: [{ type: "media", data: "aGk=", mediaType: "image/png" }],
		};

		expect(modelMessageSchema.safeParse(tool).success).toBe(false);
	});
});
describe("toModelMessages — cache marker", () => {
	it("attaches bedrock cachePoint to previous message", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "hi" },
				{ role: "cache", content: "" },
			],
			{ cacheProvider: "bedrock" },
		);
		expect(out).toHaveLength(1);
		expect(out[0].providerOptions).toEqual({
			bedrock: { cachePoint: { type: "default" } },
		});
	});

	it("attaches anthropic cacheControl to previous message", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "hi" },
				{ role: "cache", content: "" },
			],
			{ cacheProvider: "anthropic" },
		);
		expect(out[0].providerOptions).toEqual({
			anthropic: { cacheControl: { type: "ephemeral" } },
		});
	});

	it("drops cache marker silently when provider is null", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "hi" },
				{ role: "cache", content: "" },
			],
			{ cacheProvider: null },
		);
		expect(out).toHaveLength(1);
		expect(out[0].providerOptions).toBeUndefined();
	});

	it("drops leading cache marker with no prior message", () => {
		const out = toModelMessages(
			[
				{ role: "cache", content: "" },
				{ role: "user", content: "hi" },
			],
			{ cacheProvider: "bedrock" },
		);
		expect(out).toHaveLength(1);
		expect(out[0].providerOptions).toBeUndefined();
	});

	it("openai: attaches part-level promptCacheBreakpoint to a string user message (lifted to parts)", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "hi" },
				{ role: "cache", content: "" },
			],
			{ cacheProvider: "openai" },
		);
		expect(out).toHaveLength(1);
		// The Responses converter ignores MESSAGE-level providerOptions on user
		// messages — the marker must ride PART-level, which requires lifting
		// string content to parts form.
		expect(out[0].providerOptions).toBeUndefined();
		const parts = out[0].content as Array<Record<string, unknown>>;
		expect(parts).toEqual([
			{
				type: "text",
				text: "hi",
				providerOptions: { openai: { promptCacheBreakpoint: { mode: "explicit" } } },
			},
		]);
	});

	it("openai: marks the LAST text part of a multi-part user message", () => {
		const out = toModelMessages(
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "first" },
						{ type: "text", text: "second" },
					],
				},
				{ role: "cache", content: "" },
			],
			{ cacheProvider: "openai" },
		);
		const parts = out[0].content as Array<Record<string, unknown>>;
		expect(parts[0].providerOptions).toBeUndefined();
		expect(parts[1].providerOptions).toEqual({
			openai: { promptCacheBreakpoint: { mode: "explicit" } },
		});
	});

	it("openai: converts a text-shape tool output to content shape to carry the breakpoint", () => {
		const out = toModelMessages(
			[
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "call_1", name: "do_thing", input: {} }],
				},
				{ role: "tool_result", tool_use_id: "call_1", content: "result text" },
				{ role: "cache", content: "" },
			],
			{ cacheProvider: "openai" },
		);
		const toolMsg = out.find((m) => m.role === "tool");
		expect(toolMsg).toBeDefined();
		const parts = toolMsg?.content as unknown as Array<Record<string, unknown>>;
		expect(parts[0].output).toEqual({
			type: "content",
			value: [
				{
					type: "text",
					text: "result text",
					providerOptions: { openai: { promptCacheBreakpoint: { mode: "explicit" } } },
				},
			],
		});
	});

	it("openai: walks back past an assistant message to a markable position", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "question" },
				{ role: "assistant", content: "answer" },
				{ role: "cache", content: "" },
			],
			{ cacheProvider: "openai" },
		);
		// Assistant output items have no breakpoint slot on the Responses wire;
		// the marker must land on the user message instead (boundary moves
		// earlier — semantically safe).
		expect(out[1].providerOptions).toBeUndefined();
		const userParts = out[0].content as Array<Record<string, unknown>>;
		expect(userParts[0].providerOptions).toEqual({
			openai: { promptCacheBreakpoint: { mode: "explicit" } },
		});
	});

	it("openai: collapsing markers onto one boundary attaches only once", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "question" },
				{ role: "assistant", content: "answer" },
				{ role: "cache", content: "" },
				{ role: "cache", content: "" },
			],
			{ cacheProvider: "openai" },
		);
		const userParts = out[0].content as Array<Record<string, unknown>>;
		const provOpts = userParts[0].providerOptions as Record<string, Record<string, unknown>>;
		expect(provOpts.openai.promptCacheBreakpoint).toEqual({ mode: "explicit" });
	});

	it("openai: caps message-level breakpoints at MAX_OPENAI_MESSAGE_BREAKPOINTS", () => {
		// Four distinct user-turn boundaries, four markers — only the first
		// three (in message order) may attach; the driver holds the fourth
		// breakpoint for the system anchor.
		const messages: LLMMessage[] = [];
		for (let i = 0; i < 4; i++) {
			messages.push({ role: "user", content: `turn ${i}` });
			messages.push({ role: "cache", content: "" });
			messages.push({ role: "assistant", content: `reply ${i}` });
		}
		const out = toModelMessages(messages, { cacheProvider: "openai" });
		const marked = out.filter((m) => {
			if (m.role !== "user" || !Array.isArray(m.content)) return false;
			return (m.content as Array<Record<string, unknown>>).some((p) => {
				const po = p.providerOptions as Record<string, Record<string, unknown>> | undefined;
				return po?.openai?.promptCacheBreakpoint !== undefined;
			});
		});
		expect(marked).toHaveLength(3);
	});

	it("openai: drops leading cache marker with no prior message", () => {
		const out = toModelMessages(
			[
				{ role: "cache", content: "" },
				{ role: "user", content: "hi" },
			],
			{ cacheProvider: "openai" },
		);
		expect(out).toHaveLength(1);
		expect(out[0].providerOptions).toBeUndefined();
		expect(typeof out[0].content).toBe("string");
	});
});

describe("toToolSet", () => {
	it("returns undefined when no tools", () => {
		expect(toToolSet()).toBeUndefined();
		expect(toToolSet([])).toBeUndefined();
	});

	it("builds a ToolSet keyed by function name", () => {
		const tools = toToolSet([
			{
				type: "function",
				function: {
					name: "get_weather",
					description: "Get weather for a city",
					parameters: {
						type: "object",
						properties: { city: { type: "string" } },
						required: ["city"],
					},
				},
			},
		]);
		expect(tools).toBeDefined();
		if (!tools) throw new Error("tools undefined");
		expect(Object.keys(tools)).toEqual(["get_weather"]);
		expect(tools.get_weather.description).toBe("Get weather for a city");
	});

	it("passes closed object schemas through unchanged with no strict flag", async () => {
		const tools = toToolSet([
			{
				type: "function",
				function: {
					name: "boundless_bash",
					description: "Execute shell command",
					parameters: {
						type: "object",
						properties: {
							command: { type: "string" },
							timeout: { type: "number" },
							options: {
								type: "object",
								properties: { cwd: { type: "string" }, login: { type: "boolean" } },
								required: ["cwd"],
							},
						},
						required: ["command"],
					},
				},
			},
		]);
		expect(tools).toBeDefined();
		if (!tools) throw new Error("tools undefined");
		expect((tools.boundless_bash as { strict?: boolean }).strict).toBeUndefined();
		const schema = await Promise.resolve(
			(tools.boundless_bash.inputSchema as unknown as { jsonSchema: unknown }).jsonSchema,
		);
		// Optionals stay optional: no forced `required`, no nullable rewrites,
		// no additionalProperties injection. The strictifier was removed after
		// determining strict projection didn't help the models it targeted.
		expect(schema).toEqual({
			type: "object",
			properties: {
				command: { type: "string" },
				timeout: { type: "number" },
				options: {
					type: "object",
					properties: { cwd: { type: "string" }, login: { type: "boolean" } },
					required: ["cwd"],
				},
			},
			required: ["command"],
		});
	});

	it("passes deliberately open schemas through unchanged", async () => {
		const tools = toToolSet([
			{
				type: "function",
				function: {
					name: "github",
					description: "MCP server dispatch",
					parameters: {
						type: "object",
						properties: { subcommand: { type: "string" } },
						required: ["subcommand"],
						additionalProperties: true,
					},
				},
			},
		]);
		expect(tools).toBeDefined();
		if (!tools) throw new Error("tools undefined");
		expect((tools.github as { strict?: boolean }).strict).toBeUndefined();
		const schema = await Promise.resolve(
			(tools.github.inputSchema as unknown as { jsonSchema: unknown }).jsonSchema,
		);
		expect(schema).toEqual({
			type: "object",
			properties: { subcommand: { type: "string" } },
			required: ["subcommand"],
			additionalProperties: true,
		});
	});
});

describe("mapChunks — text and reasoning", () => {
	it("emits text chunks for text-delta events", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "hello " },
					{ type: "text-delta", id: "t1", text: "world" },
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
			),
		);
		expect(out.filter((c) => c.type === "text")).toEqual([
			{ type: "text", content: "hello " },
			{ type: "text", content: "world" },
		]);
	});

	it("drops empty text-delta events", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "" },
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
			),
		);
		expect(out.filter((c) => c.type === "text")).toHaveLength(0);
	});

	it("emits thinking chunks for reasoning-delta text", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "reasoning-delta", id: "r1", text: "analyzing..." },
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
			),
		);
		expect(out.filter((c) => c.type === "thinking")).toEqual([
			{ type: "thinking", content: "analyzing..." },
		]);
	});

	it("emits signature on reasoning-delta with empty text + providerMetadata.bedrock.signature", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "reasoning-delta", id: "r1", text: "thinking" },
					{
						type: "reasoning-delta",
						id: "r1",
						text: "",
						providerMetadata: { bedrock: { signature: "SIG-ABC" } },
					},
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
			),
		);
		const thinking = out.filter((c) => c.type === "thinking");
		expect(thinking).toEqual([
			{ type: "thinking", content: "thinking" },
			{ type: "thinking", content: "", signature: "SIG-ABC" },
		]);
	});

	it("emits anthropic signature from providerMetadata.anthropic.signature", async () => {
		const out = await collect(
			mapChunks(
				events(
					{
						type: "reasoning-delta",
						id: "r1",
						text: "",
						providerMetadata: { anthropic: { signature: "A-SIG" } },
					},
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
			),
		);
		expect(out.filter((c) => c.type === "thinking")).toEqual([
			{ type: "thinking", content: "", signature: "A-SIG" },
		]);
	});

	it("emits redacted reasoning as a dedicated redacted_data field on the thinking chunk", async () => {
		const out = await collect(
			mapChunks(
				events(
					{
						type: "reasoning-delta",
						id: "r1",
						text: "",
						providerMetadata: { bedrock: { redactedData: "BLOB" } },
					},
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
			),
		);
		expect(out.filter((c) => c.type === "thinking")).toEqual([
			{ type: "thinking", content: "", redacted_data: "BLOB" },
		]);
	});

	it("emits signature and redacted_data as separate chunks when both arrive in one delta", async () => {
		const out = await collect(
			mapChunks(
				events(
					{
						type: "reasoning-delta",
						id: "r1",
						text: "",
						providerMetadata: {
							bedrock: { signature: "SIG", redactedData: "BLOB" },
						},
					},
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
			),
		);
		expect(out.filter((c) => c.type === "thinking")).toEqual([
			{ type: "thinking", content: "", signature: "SIG" },
			{ type: "thinking", content: "", redacted_data: "BLOB" },
		]);
	});
});

describe("mapChunks — coalescePrefixItems (Mantle GPT-5.x multi-message-item replay)", () => {
	// Bedrock Mantle's GPT-5.x reasoning path emits the answer as a SEQUENCE of
	// separate `message` output items (each its own text-start/text-end with a
	// distinct id), interleaved with reasoning rounds, where each item RE-STATES
	// the whole answer one (often multibyte) codepoint longer than the previous.
	// The final item is the complete answer; the earlier ones are progressive
	// drafts. Verified live against openai.gpt-5.5 at effort=high:
	// concatenating all items' deltas (the default `outputText += text`) produced
	// a sixfold-duplicated assistant message. The invariant the data hands us:
	// each item is a strict prefix-extension of the previous, monotonically
	// growing. coalescePrefixItems emits only forward progress so the streamed
	// text converges to exactly the last (longest) item.

	it("coalesces prefix-extending message items down to the final item", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-start", id: "m1" },
					{ type: "text-delta", id: "m1", text: "Hello" },
					{ type: "text-delta", id: "m1", text: " world" },
					{ type: "text-end", id: "m1" },
					{ type: "reasoning-start", id: "r1" },
					{ type: "reasoning-end", id: "r1" },
					{ type: "text-start", id: "m2" },
					{ type: "text-delta", id: "m2", text: "Hello world (" },
					{ type: "text-end", id: "m2" },
					{ type: "reasoning-start", id: "r2" },
					{ type: "reasoning-end", id: "r2" },
					{ type: "text-start", id: "m3" },
					{ type: "text-delta", id: "m3", text: "Hello world (◕" },
					{ type: "text-delta", id: "m3", text: "ᴥ◕)" },
					{ type: "text-end", id: "m3" },
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
				{ coalescePrefixItems: true },
			),
		);
		const text = out
			.filter((c) => c.type === "text")
			.map((c) => (c as { content: string }).content)
			.join("");
		expect(text).toBe("Hello world (◕ᴥ◕)");
	});

	it("without the flag, preserves the legacy (concatenate-all) behavior", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-start", id: "m1" },
					{ type: "text-delta", id: "m1", text: "Hello" },
					{ type: "text-end", id: "m1" },
					{ type: "text-start", id: "m2" },
					{ type: "text-delta", id: "m2", text: "Hello!" },
					{ type: "text-end", id: "m2" },
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
			),
		);
		const text = out
			.filter((c) => c.type === "text")
			.map((c) => (c as { content: string }).content)
			.join("");
		expect(text).toBe("HelloHello!");
	});

	it("is a no-op for an ordinary single-item incremental stream (with the flag on)", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-start", id: "m1" },
					{ type: "text-delta", id: "m1", text: "The " },
					{ type: "text-delta", id: "m1", text: "quick " },
					{ type: "text-delta", id: "m1", text: "fox" },
					{ type: "text-end", id: "m1" },
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
				{ coalescePrefixItems: true },
			),
		);
		expect(out.filter((c) => c.type === "text")).toEqual([
			{ type: "text", content: "The " },
			{ type: "text", content: "quick " },
			{ type: "text", content: "fox" },
		]);
	});

	it("degrades to append when a later item is NOT a prefix-extension (divergence safety)", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-start", id: "m1" },
					{ type: "text-delta", id: "m1", text: "alpha" },
					{ type: "text-end", id: "m1" },
					{ type: "text-start", id: "m2" },
					{ type: "text-delta", id: "m2", text: "beta" },
					{ type: "text-end", id: "m2" },
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
				{ coalescePrefixItems: true },
			),
		);
		const text = out
			.filter((c) => c.type === "text")
			.map((c) => (c as { content: string }).content)
			.join("");
		expect(text).toBe("alphabeta");
	});
});

describe("mapChunks — tool calls", () => {
	it("emits start/args/end sequence for tool-input events", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "tool-input-start", id: "t1", toolName: "search" },
					{ type: "tool-input-delta", id: "t1", delta: '{"q":' },
					{ type: "tool-input-delta", id: "t1", delta: '"x"}' },
					{ type: "tool-input-end", id: "t1" },
					{ type: "finish", finishReason: "tool-calls", totalUsage: {} },
				),
			),
		);
		expect(out.slice(0, 4)).toEqual([
			{ type: "tool_use_start", id: "t1", name: "search" },
			{ type: "tool_use_args", id: "t1", partial_json: '{"q":' },
			{ type: "tool_use_args", id: "t1", partial_json: '"x"}' },
			{ type: "tool_use_end", id: "t1" },
		]);
	});
});

describe("mapChunks — finish / usage", () => {
	it("extracts cache-write tokens from finish-step providerMetadata (bedrock)", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "answer" },
					{
						type: "finish-step",
						providerMetadata: {
							bedrock: { usage: { cacheWriteInputTokens: 1024 } },
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: {
							inputTokens: 500,
							outputTokens: 50,
							cachedInputTokens: 100,
						},
					},
				),
				{ usageProvider: "bedrock" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage).toEqual({
			input_tokens: 500,
			output_tokens: 50,
			cache_write_tokens: 1024,
			cache_write_1h_tokens: null,
			cache_read_tokens: 100,
			estimated: false,
		});
	});

	it("reads input_tokens from inputTokenDetails.noCacheTokens when present (NOT the summed inputTokens)", async () => {
		// Live regression observed via probe against
		// `@ai-sdk/amazon-bedrock@4.0.96` + `ai@6.0.168`:
		// the AI SDK exposes `totalUsage.inputTokens` as the SUMMED total
		// (`noCache + cacheRead + cacheWrite`), not the non-cached
		// portion. Probe output for a request with 11 noCache + 3506
		// cacheWrite tokens:
		//
		//   { inputTokens: 3517,
		//     inputTokenDetails: { noCacheTokens: 11, cacheReadTokens: 0,
		//                          cacheWriteTokens: 3506 },
		//     cachedInputTokens: 0 }
		//
		// Pre-fix: bridge read `u.inputTokens` (= 3517), so downstream
		// `calculateTurnCost` charged the FULL input price for the cached
		// portion. Combined with the separate `cache_read_tokens × $0.30`
		// charge, the cached bytes were billed twice. On warm-path
		// inferences with cumulative cache reads of ~85k tokens, the
		// double-charge inflated reported cost by ~$0.26/inf.
		//
		// Post-fix: read `inputTokenDetails.noCacheTokens` first; fall
		// back to the legacy scalar only when details are absent (older
		// providers that haven't migrated to the structured shape).
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							bedrock: { usage: { cacheWriteInputTokens: 3506 } },
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: {
							// Summed total — the trap. The bridge MUST NOT use this
							// as `input_tokens` when `inputTokenDetails` is present.
							inputTokens: 3517,
							inputTokenDetails: {
								noCacheTokens: 11,
								cacheReadTokens: 0,
								cacheWriteTokens: 3506,
							},
							outputTokens: 4,
							cachedInputTokens: 0,
						},
					},
				),
				{ usageProvider: "bedrock" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage).toEqual({
			input_tokens: 11,
			output_tokens: 4,
			cache_write_tokens: 3506,
			cache_write_1h_tokens: null,
			cache_read_tokens: 0,
			estimated: false,
		});
	});

	it("falls back to inputTokens scalar when inputTokenDetails is absent (older provider adapters)", async () => {
		// Older providers (or non-cache-aware adapters) emit only a
		// scalar `inputTokens` and no `inputTokenDetails`. The bridge
		// must continue to honor that shape so existing per-PR tests and
		// non-Bedrock/Anthropic providers keep reporting correct values.
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "answer" },
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: {
							inputTokens: 100,
							outputTokens: 20,
						},
					},
				),
				{ usageProvider: null },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage).toEqual({
			input_tokens: 100,
			output_tokens: 20,
			cache_write_tokens: null,
			cache_write_1h_tokens: null,
			cache_read_tokens: null,
			estimated: false,
		});
	});

	it("extracts cache-write tokens from anthropic providerMetadata", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							anthropic: { cacheCreationInputTokens: 500 },
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 10, outputTokens: 2 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(500);
	});

	it("accumulates cache-write tokens across multiple finish-step events (bedrock multi-step)", async () => {
		// AI SDK emits one finish-step per step in multi-step turns (tool-use
		// rounds). Each step's providerMetadata carries that step's
		// cacheWriteInputTokens. The cache write typically lands on the FIRST
		// step (prompt prefix) and subsequent tool-use steps may report no
		// cache write because the prefix is already cached.
		//
		// Pre-fix: holding only `lastStepMetadata` overwrote step 1's
		// cacheWriteInputTokens with step 2's null, dropping the metric.
		// 13/23 turns on thread c879be2b reported tokens_cache_write = NULL
		// because of this. Post-fix: accumulate across steps.
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "thinking..." },
					{
						type: "finish-step",
						providerMetadata: {
							bedrock: { usage: { cacheWriteInputTokens: 240000 } },
						},
					},
					{ type: "tool-input-start", id: "t1", toolName: "bash" },
					{ type: "tool-input-delta", id: "t1", delta: '{"cmd":"ls"}' },
					{ type: "tool-input-end", id: "t1" },
					{
						type: "finish-step",
						// Step 2 has no cache_write (prefix already cached).
						providerMetadata: { bedrock: { usage: {} } },
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: {
							inputTokens: 245000,
							outputTokens: 100,
							cachedInputTokens: 0,
						},
					},
				),
				{ usageProvider: "bedrock" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		// MUST be 240000, NOT null (the value from step 2's metadata).
		expect(done?.usage.cache_write_tokens).toBe(240000);
	});

	it("accumulates cache-write tokens across multiple finish-step events (anthropic multi-step)", async () => {
		// Same regression for the anthropic-direct provider path.
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "thinking..." },
					{
						type: "finish-step",
						providerMetadata: { anthropic: { cacheCreationInputTokens: 500 } },
					},
					{
						type: "finish-step",
						providerMetadata: { anthropic: { cacheCreationInputTokens: 0 } },
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 600, outputTokens: 50 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(500);
	});

	it("sums cache-write tokens when both finish-steps report them (multiple cache writes)", async () => {
		// Less common but possible: each step writes to its own cache prefix.
		// Sum so the persisted metric reflects total tokens billed.
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "step 1" },
					{
						type: "finish-step",
						providerMetadata: {
							bedrock: { usage: { cacheWriteInputTokens: 100 } },
						},
					},
					{
						type: "finish-step",
						providerMetadata: {
							bedrock: { usage: { cacheWriteInputTokens: 50 } },
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 200, outputTokens: 30 },
					},
				),
				{ usageProvider: "bedrock" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(150);
	});

	it("reports null cache tokens when provider metadata absent", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 10, outputTokens: 2 },
					},
				),
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBeNull();
		expect(done?.usage.cache_read_tokens).toBeNull();
		expect(done?.usage.estimated).toBe(false);
	});

	it("extracts the 1h cache-write subset from anthropic providerMetadata.usage.cache_creation", async () => {
		// Live-verified on Copilot /v1/messages: message_stop carries
		// providerMetadata.anthropic.usage = { ...rawUsage } where rawUsage holds
		// cache_creation: { ephemeral_1h_input_tokens, ephemeral_5m_input_tokens }
		// plus the summed cache_creation_input_tokens.
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							anthropic: {
								cacheCreationInputTokens: 7019,
								usage: {
									cache_creation_input_tokens: 7019,
									cache_creation: {
										ephemeral_1h_input_tokens: 7019,
										ephemeral_5m_input_tokens: 0,
									},
								},
							},
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 10, outputTokens: 2 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(7019);
		expect(done?.usage.cache_write_1h_tokens).toBe(7019);
	});

	it("reports the 1h subset as 0 when anthropic reports a split with no 1h writes", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							anthropic: {
								cacheCreationInputTokens: 500,
								usage: {
									cache_creation_input_tokens: 500,
									cache_creation: {
										ephemeral_1h_input_tokens: 0,
										ephemeral_5m_input_tokens: 500,
									},
								},
							},
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 10, outputTokens: 2 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(500);
		// 0 = reported with no 1h writes, distinct from null = split unknown.
		expect(done?.usage.cache_write_1h_tokens).toBe(0);
	});

	it("reports the 1h subset as null when anthropic reports cache writes without a cache_creation split", async () => {
		// cacheCreationInputTokens present (total cache write), but usage.cache_creation
		// absent — the split is unknown, so every cache write bills at the 5m rate.
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: { anthropic: { cacheCreationInputTokens: 500 } },
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 10, outputTokens: 2 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(500);
		expect(done?.usage.cache_write_1h_tokens).toBeNull();
	});

	it("reads the anthropic 1h subset from a custom providerOptionsName mirror key", async () => {
		// @ai-sdk/anthropic mirrors anthropicMetadata under providerOptionsName when a
		// custom provider key is used (provider id with a dotted prefix); both the
		// `anthropic` key and the mirror carry the same usage object. The 1h scan must
		// find the split under whichever namespace holds it.
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							// Total cache-write comes from the standard `anthropic` key.
							anthropic: { cacheCreationInputTokens: 1000 },
							// The split rides only on the custom mirror namespace.
							copilot: {
								usage: {
									cache_creation: {
										ephemeral_1h_input_tokens: 600,
										ephemeral_5m_input_tokens: 400,
									},
								},
							},
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 10, outputTokens: 2 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(1000);
		expect(done?.usage.cache_write_1h_tokens).toBe(600);
	});

	it("sums the anthropic 1h subset across multiple finish-step events", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "step 1" },
					{
						type: "finish-step",
						providerMetadata: {
							anthropic: {
								cacheCreationInputTokens: 1000,
								usage: {
									cache_creation: {
										ephemeral_1h_input_tokens: 400,
										ephemeral_5m_input_tokens: 600,
									},
								},
							},
						},
					},
					{
						type: "finish-step",
						providerMetadata: {
							anthropic: {
								cacheCreationInputTokens: 300,
								usage: {
									cache_creation: {
										ephemeral_1h_input_tokens: 100,
										ephemeral_5m_input_tokens: 200,
									},
								},
							},
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 600, outputTokens: 50 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(1300);
		expect(done?.usage.cache_write_1h_tokens).toBe(500);
	});

	it("sums the bedrock 1h cacheDetails entries and leaves 5m out of the 1h subset", async () => {
		// Bedrock reports per-TTL writes as usage.cacheDetails:
		// Array<{ inputTokens, ttl }>. Sum entries whose ttl is "1h".
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							bedrock: {
								usage: {
									cacheWriteInputTokens: 1000,
									cacheDetails: [
										{ inputTokens: 600, ttl: "1h" },
										{ inputTokens: 400, ttl: "5m" },
									],
								},
							},
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 100, outputTokens: 10 },
					},
				),
				{ usageProvider: "bedrock" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(1000);
		expect(done?.usage.cache_write_1h_tokens).toBe(600);
	});

	it("reports the bedrock 1h subset as null when cacheDetails is absent (split unknown)", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							bedrock: { usage: { cacheWriteInputTokens: 1000 } },
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 100, outputTokens: 10 },
					},
				),
				{ usageProvider: "bedrock" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(1000);
		expect(done?.usage.cache_write_1h_tokens).toBeNull();
	});

	it("reports the 1h subset as null when no finish-step carried provider metadata", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 10, outputTokens: 2 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_1h_tokens).toBeNull();
	});

	it("clamps the 1h subset to the total cache-write count", async () => {
		// Defensive: a provider that reports a 1h subset larger than the total
		// (should never happen) must not exceed cache_write_tokens downstream.
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							anthropic: {
								cacheCreationInputTokens: 500,
								usage: {
									cache_creation: {
										ephemeral_1h_input_tokens: 999,
										ephemeral_5m_input_tokens: 0,
									},
								},
							},
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 10, outputTokens: 2 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(500);
		expect(done?.usage.cache_write_1h_tokens).toBe(500);
	});

	it("reports the full anthropic write split keyed by any ephemeral_<ttl> lifetime", async () => {
		// cache_creation carries one ephemeral_<ttl>_input_tokens field per lifetime.
		// The split must be parsed generically — not just the 1h key — so a 5m + 1h
		// write surfaces both lifetimes with their token counts.
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							anthropic: {
								cacheCreationInputTokens: 1000,
								usage: {
									cache_creation: {
										ephemeral_5m_input_tokens: 400,
										ephemeral_1h_input_tokens: 600,
									},
								},
							},
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 10, outputTokens: 2 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(1000);
		expect(done?.usage.cache_write_1h_tokens).toBe(600);
		// Generalized split: both non-zero lifetimes present, keyed by ttl.
		expect(done?.usage.cache_write_split).toEqual([
			{ ttl: "5m", tokens: 400 },
			{ ttl: "1h", tokens: 600 },
		]);
	});

	it("reports the full bedrock write split from cacheDetails, any ttl", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							bedrock: {
								usage: {
									cacheWriteInputTokens: 1000,
									cacheDetails: [
										{ inputTokens: 600, ttl: "1h" },
										{ inputTokens: 400, ttl: "5m" },
									],
								},
							},
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 100, outputTokens: 10 },
					},
				),
				{ usageProvider: "bedrock" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(1000);
		// cacheDetails order is preserved; both lifetimes surface.
		expect(done?.usage.cache_write_split).toEqual([
			{ ttl: "1h", tokens: 600 },
			{ ttl: "5m", tokens: 400 },
		]);
	});

	it("sums split entries of the same ttl across multiple finish-steps", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "step 1" },
					{
						type: "finish-step",
						providerMetadata: {
							anthropic: {
								cacheCreationInputTokens: 500,
								usage: { cache_creation: { ephemeral_1h_input_tokens: 500 } },
							},
						},
					},
					{
						type: "finish-step",
						providerMetadata: {
							anthropic: {
								cacheCreationInputTokens: 300,
								usage: { cache_creation: { ephemeral_1h_input_tokens: 300 } },
							},
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 10, outputTokens: 2 },
					},
				),
				{ usageProvider: "anthropic" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_split).toEqual([{ ttl: "1h", tokens: 800 }]);
	});

	it("leaves the write split absent when no provider reported one", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "ok" },
					{
						type: "finish-step",
						providerMetadata: {
							bedrock: { usage: { cacheWriteInputTokens: 1000 } },
						},
					},
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 100, outputTokens: 10 },
					},
				),
				{ usageProvider: "bedrock" },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.cache_write_tokens).toBe(1000);
		expect(done?.usage.cache_write_split).toBeUndefined();
	});

	it("falls back to char-based estimation when zero-usage + output text", async () => {
		const messages: LLMMessage[] = [{ role: "user", content: "this is a prompt of some length" }];
		const out = await collect(
			mapChunks(
				events(
					{ type: "text-delta", id: "t1", text: "reply of some length" },
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 0, outputTokens: 0 },
					},
				),
				{ estimateInputFromMessages: messages },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.estimated).toBe(true);
		expect(done?.usage.input_tokens).toBeGreaterThan(0);
		expect(done?.usage.output_tokens).toBeGreaterThan(0);
	});

	it("does not estimate when there was no output at all", async () => {
		// Truly silent response — no text, no thinking, no tool calls. Without
		// any signal that work happened, we don't phantom-bill input tokens.
		const out = await collect(
			mapChunks(
				events({
					type: "finish",
					finishReason: "stop",
					totalUsage: { inputTokens: 0, outputTokens: 0 },
				}),
				{ estimateInputFromMessages: [{ role: "user", content: "x" }] },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.estimated).toBe(false);
	});

	// bound_issue:turns-table:observability-gap — non-text responses (tool
	// calls, thinking-only) were being recorded as tokens_in=0/tokens_out=0
	// because the zero-usage fallback only fired when `outputText.length > 0`.
	// haiku cron turns (a single retrieve_task call, no text) and qwen3.6
	// threads that produced only thinking+tool_call output were the canaries.
	it("estimates usage when only a tool call was emitted (no text output)", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "tool-input-start", id: "t1", toolName: "retrieve_task" },
					{ type: "tool-input-delta", id: "t1", delta: "{}" },
					{ type: "tool-input-end", id: "t1" },
					{
						type: "finish",
						finishReason: "tool-calls",
						totalUsage: { inputTokens: 0, outputTokens: 0 },
					},
				),
				{ estimateInputFromMessages: [{ role: "user", content: "please retrieve the task" }] },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.estimated).toBe(true);
		expect(done?.usage.input_tokens).toBeGreaterThan(0);
		expect(done?.usage.output_tokens).toBeGreaterThan(0);
	});

	it("estimates usage when only thinking was emitted (no text output)", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "reasoning-delta", id: "r1", text: "let me think about this for a moment" },
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 0, outputTokens: 0 },
					},
				),
				{ estimateInputFromMessages: [{ role: "user", content: "think carefully" }] },
			),
		);
		const done = out.find((c) => c.type === "done") as (StreamChunk & { type: "done" }) | undefined;
		expect(done?.usage.estimated).toBe(true);
		expect(done?.usage.input_tokens).toBeGreaterThan(0);
		expect(done?.usage.output_tokens).toBeGreaterThan(0);
	});

	it("throws an LLMError when the SDK emits a fullStream error event", async () => {
		// Background: AI SDK converts initial request failures (e.g. Bedrock
		// 403 AccessDeniedException on converse-stream) into
		// `{ type: "error", error }` chunks on `fullStream` — it does NOT
		// reject the iterator. Before this regression test, mapChunks
		// forwarded the chunk as a `{type:"error"}` StreamChunk, which
		// agent-loop silently dropped: the turn appeared to succeed with
		// empty output, no alert was emitted, and scheduled tasks quietly
		// hung forever. mapChunks now throws so the driver's try/catch
		// wraps it via mapError and the agent-loop alert path fires.
		const iter = mapChunks(
			events(
				{ type: "error", error: new Error("boom") },
				{ type: "finish", finishReason: "error", totalUsage: {} },
			),
		);
		await expect(collect(iter)).rejects.toThrow("boom");
	});

	it("throws an LLMError that carries the original provider message verbatim", async () => {
		const iter = mapChunks(
			events({
				type: "error",
				error: new Error(
					"You invoked an unsupported model or your request did not allow prompt caching.",
				),
			}),
		);
		await expect(collect(iter)).rejects.toThrow(/unsupported model/);
	});

	it("throws an LLMError even if the error is a plain object with no message", async () => {
		const iter = mapChunks(events({ type: "error", error: { statusCode: 403 } }));
		// Should still throw, not silently resolve
		let threw = false;
		try {
			await collect(iter);
		} catch (err) {
			threw = true;
			expect(err).toBeInstanceOf(LLMError);
		}
		expect(threw).toBe(true);
	});

	it("does NOT render a non-Error carrier as [object Object]", async () => {
		// The gap that let this ship: the assertion above only checks THAT we
		// throw, never what the message says. `String({statusCode: 403})` is
		// "[object Object]", and that string became the LLMError message, which
		// /v1/responses copies verbatim into response.failed.error.message and
		// external clients print. Observed live via polytoken:
		//   provider error server_error: [object Object]
		const iter = mapChunks(events({ type: "error", error: { statusCode: 403 } }));
		let message = "";
		try {
			await collect(iter);
		} catch (err) {
			message = (err as Error).message;
		}
		expect(message).not.toContain("[object Object]");
		expect(message).toContain("403");
	});

	it("surfaces the provider message out of a status-bearing carrier", async () => {
		const iter = mapChunks(
			events({
				type: "error",
				error: { statusCode: 403, message: "AccessDeniedException" },
			}),
		);
		let message = "";
		try {
			await collect(iter);
		} catch (err) {
			message = (err as Error).message;
		}
		expect(message).toContain("AccessDeniedException");
		expect(message).toContain("403");
	});

	it("ignores events we don't model (start, text-start, reasoning-end, etc.)", async () => {
		const out = await collect(
			mapChunks(
				events(
					{ type: "start" },
					{ type: "start-step" },
					{ type: "text-start", id: "t1" },
					{ type: "text-delta", id: "t1", text: "hello" },
					{ type: "text-end", id: "t1" },
					{ type: "reasoning-start", id: "r1" },
					{ type: "reasoning-end", id: "r1" },
					{ type: "response-metadata" },
					{ type: "finish", finishReason: "stop", totalUsage: {} },
				),
			),
		);
		// Should only see: 1 text, 1 done.
		expect(out.filter((c) => c.type === "text")).toHaveLength(1);
		expect(out.filter((c) => c.type === "done")).toHaveLength(1);
	});
});

describe("mapError", () => {
	it("passes LLMError through unchanged", () => {
		const orig = new LLMError("original", "bedrock", 500);
		const out = mapError(orig, "bedrock");
		expect(out).toBe(orig);
	});

	it("extracts statusCode from APICallError-like shape", () => {
		const err = Object.assign(new Error("bad"), {
			statusCode: 429,
			responseHeaders: {},
		});
		const out = mapError(err, "openai");
		expect(out.provider).toBe("openai");
		expect(out.statusCode).toBe(429);
	});

	it("extracts statusCode from bedrock $metadata.httpStatusCode", () => {
		const err = Object.assign(new Error("throttled"), {
			$metadata: { httpStatusCode: 503 },
		});
		const out = mapError(err, "bedrock");
		expect(out.statusCode).toBe(503);
	});

	it("parses retry-after header as seconds", () => {
		const err = Object.assign(new Error("rate"), {
			statusCode: 429,
			responseHeaders: { "retry-after": "12" },
		});
		const out = mapError(err, "openai");
		expect(out.retryAfterMs).toBe(12_000);
	});

	it("parses Title-Case Retry-After header", () => {
		const err = Object.assign(new Error("rate"), {
			statusCode: 429,
			responseHeaders: { "Retry-After": "5" },
		});
		const out = mapError(err, "openai");
		expect(out.retryAfterMs).toBe(5_000);
	});

	it("handles non-Error values", () => {
		const out = mapError("string error", "bedrock");
		expect(out).toBeInstanceOf(LLMError);
		expect(out.provider).toBe("bedrock");
		expect(out.originalError).toBeInstanceOf(Error);
	});
});

// ── midConversationSystem: native { role: "system" } emission ──

describe("midConversationSystem", () => {
	it('emits developer as native { role: "system" } when it ends the array', () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "hi" },
				{ role: "developer", content: "enrichment" },
			],
			{ midConversationSystem: true },
		);
		expect(out).toEqual([
			{ role: "user", content: "hi" },
			{ role: "system", content: "enrichment" },
		]);
	});

	it("coalesces consecutive developer directives into one trailing system message", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "hi" },
				{ role: "developer", content: "first" },
				{ role: "developer", content: "second" },
			],
			{ midConversationSystem: true },
		);
		expect(out).toEqual([
			{ role: "user", content: "hi" },
			{ role: "system", content: "first\n\nsecond" },
		]);
	});

	it("falls back to legacy merge when developer before a following user would be illegal", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "hi" },
				{ role: "developer", content: "between users" },
				{ role: "user", content: "next" },
			],
			{ midConversationSystem: true },
		);
		expect(out).toEqual([
			{ role: "user", content: "hi" },
			{ role: "user", content: "<system-context>\nbetween users\n</system-context>\n\nnext" },
		]);
	});

	it("falls back to legacy merge when developer follows assistant (directive placement constraint)", () => {
		// The agent loop appends a developer tail after every assistant
		// turn. A contentful system message after assistant is not a legal
		// directive slot, so the bridge keeps the legacy pendingDev merge path,
		// which creates a trailing user message.
		const out = toModelMessages(
			[
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "there" },
				{ role: "developer", content: "enrichment tail" },
			],
			{ midConversationSystem: true },
		);
		expect(out).toEqual([
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "there" },
			{ role: "user", content: "<system-context>\nenrichment tail\n</system-context>" },
		]);
	});

	it("does NOT wrap content in <system-context> tags", () => {
		const out = toModelMessages(
			[
				{ role: "user", content: "hi" },
				{ role: "developer", content: "note" },
			],
			{ midConversationSystem: true },
		);
		expect(out[1]).toEqual({ role: "system", content: "note" });
		expect(out[1].content).not.toContain("<system-context>");
	});

	it("does not prepend a <system-notification /> before a leading system message", () => {
		// A developer message before an assistant becomes { role: "system" }
		// at position 0. The conversation-start invariant must NOT inject a
		// junk <system-notification /> user message before it.
		const out = toModelMessages(
			[
				{ role: "developer", content: "wakeup" },
				{ role: "assistant", content: "response" },
			],
			{ midConversationSystem: true },
		);
		expect(out[0]).toEqual({ role: "system", content: "wakeup" });
		expect(out).not.toContainEqual(expect.objectContaining({ content: "<system-notification />" }));
	});

	it("still prepends <system-notification /> when first message is assistant (not system)", () => {
		const out = toModelMessages([{ role: "assistant", content: "stranded" }], {
			midConversationSystem: true,
		});
		expect(out[0]).toEqual({ role: "user", content: "<system-notification />" });
	});

	it("falls back to legacy merge when midConversationSystem is false/omitted", () => {
		const out = toModelMessages([
			{ role: "user", content: "hi" },
			{ role: "developer", content: "note" },
		]);
		expect(out).toEqual([
			{ role: "user", content: "hi\n\n<system-context>\nnote\n</system-context>" },
		]);
	});

	it("extracts text from developer block content before emitting as system", () => {
		const out = toModelMessages(
			[
				{
					role: "developer",
					content: [
						{ type: "text", text: "part-a" },
						{ type: "text", text: "part-b" },
					],
				},
				{ role: "assistant", content: "response" },
			],
			{ midConversationSystem: true },
		);
		expect(out[0]).toEqual({ role: "system", content: "part-apart-b" });
	});

	// #619: developer-only input must never project to a system-only prompt
	// (Gemini: "requires at least one non-system message").
	it("emits a user message for a single developer-only input", () => {
		const out = toModelMessages([{ role: "developer", content: "tail" }], {
			midConversationSystem: true,
		});
		expect(out.some((m) => m.role !== "system")).toBe(true);
		expect(out).toEqual([{ role: "user", content: "<system-context>\ntail\n</system-context>" }]);
		for (const m of out) expect(modelMessageSchema.safeParse(m).success).toBe(true);
	});

	it("emits a user message for multi-developer-only input (with cache rows)", () => {
		const out = toModelMessages(
			[
				{ role: "developer", content: "first" },
				{ role: "cache", content: "" },
				{ role: "developer", content: "second" },
			],
			{ midConversationSystem: true },
		);
		expect(out.filter((m) => m.role === "user")).toHaveLength(1);
		expect(out.some((m) => m.role === "system")).toBe(false);
		const text = out.map((m) => m.content).join("");
		expect(text).toContain("first");
		expect(text).toContain("second");
	});
});

// ── #51/#506: developer messages carrying media blocks ──

describe("toModelMessages — multimodal developer content", () => {
	const PNG = Buffer.from("png-bytes").toString("base64");
	const wakeup: LLMMessage = {
		role: "developer",
		content: [
			{ type: "text", text: '<task-wakeup id="t1" run="2">\nlook\n</task-wakeup>' },
			{ type: "image", source: { type: "file_ref", file_id: "f1", media_type: "image/png" } },
		],
	};

	for (const midConversationSystem of [false, true]) {
		it(`maps a developer image onto the user wire message (midConversationSystem=${midConversationSystem})`, () => {
			const out = toModelMessages([wakeup], {
				midConversationSystem,
				resolveFileRef: (id) => (id === "f1" ? PNG : null),
			});
			expect(out).toHaveLength(1);
			expect(out[0].role).toBe("user");
			const parts = out[0].content as Array<Record<string, unknown>>;
			expect(parts[0]).toEqual({
				type: "text",
				text: '<system-context>\n<task-wakeup id="t1" run="2">\nlook\n</task-wakeup>\n</system-context>',
			});
			expect(parts[1]).toMatchObject({ type: "image", mediaType: "image/png" });
			expect(Buffer.from(parts[1].image as Uint8Array).toString()).toBe("png-bytes");
			expect(modelMessageSchema.safeParse(out[0]).success).toBe(true);
		});
	}

	it("emits an explicit placeholder when the developer file_ref cannot resolve", () => {
		const out = toModelMessages([wakeup]);
		const parts = out[0].content as Array<Record<string, unknown>>;
		expect(parts).toHaveLength(2);
		expect(parts[1].type).toBe("text");
		expect(String(parts[1].text)).toContain("Image unavailable");
	});

	it("appends developer media onto a preceding user message instead of a second user turn", () => {
		const out = toModelMessages([{ role: "user", content: "hi" }, wakeup], {
			resolveFileRef: () => PNG,
		});
		expect(out).toHaveLength(1);
		const parts = out[0].content as Array<Record<string, unknown>>;
		expect(parts.map((p) => p.type)).toEqual(["text", "text", "image"]);
		expect(parts[0]).toEqual({ type: "text", text: "hi" });
	});

	it("keeps text-only developer block content on the existing text path", () => {
		const out = toModelMessages([
			{ role: "developer", content: [{ type: "text", text: "only text" }] },
			{ role: "assistant", content: "ok" },
		]);
		expect(out[0]).toEqual({
			role: "user",
			content: "<system-context>\nonly text\n</system-context>",
		});
	});
});

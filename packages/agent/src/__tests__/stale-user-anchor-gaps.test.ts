/**
 * #1090: accounting, wire shape, errand overlap and redaction for the pinned
 * latest user message of a stale-anchor fold.
 */

import Database from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import { countContentTokens } from "@bound/shared";
import { toModelMessages } from "../../../llm/src/bridge/messages";
import { coldPathPlaceCacheMarker } from "../cache-marker";
import { assembleContext, frozenClock } from "../context-assembly";
import { findStaleAnchorTurnStart } from "../history-boundary";
import { redactMessage } from "../redaction";

const NOW = Date.UTC(2026, 11, 31, 15, 0, 0);
const THREAD = "thread-1090-gaps";
const USER = "user-1090-gaps";
const WINDOW = 60_000;
const MAX_OUT = 20_000;
const MARK = "END-OF-PINNED-USER";
let db: Database;
let seq = 0;

function insert(role: string, content: string, toolName: string | null = null, metadata?: string) {
	seq++;
	const id = `g1090-${String(seq).padStart(5, "0")}`;
	const at = new Date(NOW - 3_600_000 + seq * 1000).toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 0, ?)",
		[id, THREAD, role, content, toolName, at, at, metadata ?? null],
	);
	return id;
}

function filler(chars: number): string {
	let out = "";
	for (let i = 0; out.length < chars; i++) out += `w${i % 997} `;
	return out.slice(0, chars);
}

function seedRounds(rounds: number, bodyChars: number) {
	for (let c = 0; c < rounds; c++) {
		const callId = `call-${c}`;
		insert(
			"tool_call",
			JSON.stringify([
				{ type: "tool_use", id: callId, name: "bash", input: { command: `p ${c}` } },
			]),
		);
		insert("tool_result", `Exit code: 0\np ${c} ${filler(bodyChars)}`, callId);
		if (c % 3 === 2) {
			insert("assistant", `noted ${c}`);
			insert("developer", `[notification] task ${c} finished`);
		}
	}
}

const assemble = () =>
	assembleContext({
		db,
		threadId: THREAD,
		userId: USER,
		currentModel: "opus",
		hostName: "test-host",
		siteId: "test-site",
		contextWindow: WINDOW,
		maxOutputTokens: MAX_OUT,
		clock: frozenClock(NOW),
	});

const text = (m: LLMMessage) =>
	typeof m.content === "string" ? m.content : JSON.stringify(m.content);
const occurrences = (s: string, needle: string) => s.split(needle).length - 1;

beforeEach(() => {
	seq = 0;
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const at = new Date(NOW - 7_200_000).toISOString();
	db.run(
		"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, 'Kara', ?, ?, 0)",
		[USER, at, at],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, ?, ?, ?, 0)",
		[THREAD, USER, at, at, at],
	);
});

describe("#1090 pinned user message", () => {
	const USER_TEXT = `Please watch the cluster. ${filler(3_000)} ${MARK}`;

	it("is counted in the history section and in totalEstimated", () => {
		insert("user", USER_TEXT);
		seedRounds(240, 1_200);
		const cold = assemble();
		const pinned = cold.messages.find((m) => m.role === "user" && text(m).includes(MARK));
		expect(pinned).toBeDefined();
		const history = cold.debug.sections.find((s) => s.name === "history");
		const userChild = history?.children?.find((c) => c.name === "user")?.tokens ?? 0;
		expect(userChild).toBeGreaterThanOrEqual(countContentTokens((pinned as LLMMessage).content));
		expect(cold.debug.totalEstimated).toBe(
			cold.debug.sections.reduce((sum, s) => sum + s.tokens, 0),
		);
		expect(cold.debug.totalEstimated).toBeLessThanOrEqual(WINDOW - MAX_OUT);
	});

	for (const cacheProvider of ["bedrock", "anthropic"] as const) {
		it(`converts to a legal ${cacheProvider} wire with every marker kept`, () => {
			insert("user", USER_TEXT);
			seedRounds(240, 1_200);
			// The current turn opens on a wakeup right after a finished reply.
			insert("assistant", "all quiet");
			insert("developer", "[notification] WAKEUP-TEXT");
			const cold = assemble();
			const messages = [...cold.messages];
			const placement = coldPathPlaceCacheMarker(
				messages,
				{ estimateTokens: (m) => countContentTokens(m.content) },
				undefined,
			);
			expect(placement.placed).toBe(true);
			const markers = messages.filter((m) => m.role === "cache").length;
			const wire = toModelMessages(messages, { cacheProvider });
			const body = wire.filter((m) => m.role !== "system");
			expect(body[0]?.role).toBe("user");
			for (let i = 1; i < body.length; i++) {
				if (body[i].role === "tool") expect(body[i - 1].role).toBe("assistant");
				if (body[i].role === "assistant") expect(body[i - 1].role).not.toBe("assistant");
			}
			const json = JSON.stringify(wire);
			expect(occurrences(json, MARK)).toBe(1);
			expect(occurrences(json, "WAKEUP-TEXT")).toBe(1);
			const key = cacheProvider === "bedrock" ? '"cachePoint"' : '"cacheControl"';
			expect(occurrences(json, key)).toBe(markers);
		});
	}

	it("is sent once when it is also the aux errand", () => {
		db.run("UPDATE threads SET agent_id = 'agent-x' WHERE id = ?", [THREAD]);
		insert("user", USER_TEXT, null, JSON.stringify({ sender_role: "main" }));
		seedRounds(240, 1_200);
		const cold = assemble();
		const all = cold.messages.map(text).join("\n");
		expect(all).toContain("[Errand pinned");
		expect(occurrences(all, MARK)).toBe(1);
		expect(cold.debug.totalEstimated).toBeLessThanOrEqual(WINDOW - MAX_OUT);
	});

	it("does not bring back a redacted user message", () => {
		const id = insert("user", USER_TEXT);
		seedRounds(240, 1_200);
		expect(redactMessage(db, id, "test-site").ok).toBe(true);
		const cold = assemble();
		expect(cold.messages.map(text).join("\n")).not.toContain(MARK);
	});

	// A reply with text and tool calls is stored as one tool_call row holding the
	// text block and the tool_use blocks (buildAssistantToolCallBlocks), so a
	// notification during that turn follows its tool_result: the anchor stays live.
	it("a mixed text-and-tool reply followed by a notification is not stale", () => {
		const history: LLMMessage[] = [
			{ role: "user", content: "start" },
			{
				role: "tool_call",
				content: [
					{ type: "text", text: "Checking now." },
					{ type: "tool_use", id: "x", name: "bash", input: {} },
				],
			},
			{ role: "tool_result", content: "ok", tool_use_id: "x" },
			{ role: "developer", content: "[notification] mid-turn" },
		];
		expect(findStaleAnchorTurnStart(history)).toBe(-1);
		const ended: LLMMessage[] = [
			...history,
			{ role: "assistant", content: "done" },
			{ role: "developer", content: "[notification] wake" },
		];
		expect(findStaleAnchorTurnStart(ended)).toBe(5);
	});
});

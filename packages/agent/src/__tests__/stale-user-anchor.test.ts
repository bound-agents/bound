/**
 * #1090: a thread whose latest `user` message is far back and which is woken
 * by `developer` notifications. Before the fix the whole tail after the old
 * user message counted as the recent tier: it was never folded, the cold
 * rebuild stayed over the truncation target, and the cold marker sat before
 * the old user message, so the next turn was cold again with almost nothing
 * cached.
 */

import Database from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import { countContentTokens } from "@bound/shared";
import { coldPathPlaceCacheMarker } from "../cache-marker";
import { assembleContext, frozenClock } from "../context-assembly";
import { tieredHistoryTruncation } from "../progressive-fidelity/tier-allocation";

const NOW = Date.UTC(2026, 11, 31, 15, 0, 0);
const THREAD = "thread-1090";
const USER = "user-1090";
const WINDOW = 60_000;
const MAX_OUT = 20_000;
let db: Database;
let seq = 0;

function insert(role: string, content: string, toolName: string | null = null): string {
	seq++;
	const id = `m-${String(seq).padStart(5, "0")}`;
	const at = new Date(NOW - 3_600_000 + seq * 1000).toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 0)",
		[id, THREAD, role, content, toolName, at, at],
	);
	return id;
}

function filler(chars: number): string {
	let out = "";
	for (let i = 0; out.length < chars; i++) out += `w${i % 997} `;
	return out.slice(0, chars);
}

/** One tool round: call, result, then a finished reply and a wakeup every `wakeEvery` rounds. */
function seedRounds(rounds: number, bodyChars: number, wakeEvery = 3) {
	for (let c = 0; c < rounds; c++) {
		const callId = `call-${seq}-${c}`;
		insert(
			"tool_call",
			JSON.stringify([
				{ type: "tool_use", id: callId, name: "bash", input: { command: `probe ${c}` } },
			]),
		);
		insert("tool_result", `Exit code: 0\nprobe ${c} ${filler(bodyChars)}`, callId);
		if (c % wakeEvery === wakeEvery - 1) {
			insert("assistant", `noted ${c}`);
			insert("developer", `[notification] task ${c} finished`);
		}
	}
}

function assemble() {
	return assembleContext({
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
}

const estimate = (m: LLMMessage) => countContentTokens(m.content);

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

describe("#1090 stale user anchor with developer wakeups", () => {
	it("a cold rebuild gets under target, caches near the end, and leaves room for warm turns", () => {
		insert("user", "Watch the cluster and act on notifications.");
		seedRounds(60, 2_000);
		const target = WINDOW - MAX_OUT;
		const cold = assemble();
		// (a) the rebuild fits the truncation target.
		expect(cold.debug.totalEstimated).toBeLessThanOrEqual(target);
		expect((cold.debug.truncated ?? 0) > 0).toBe(true);
		// (b) the cold marker sits near the end of stable history, not before the
		// old user message.
		const messages = [...cold.messages];
		const placement = coldPathPlaceCacheMarker(messages, { estimateTokens: estimate }, undefined);
		expect(placement.placed).toBe(true);
		const stable = messages
			.slice(0, -1)
			.filter((m) => m.role !== "cache" && m.role !== "developer")
			.reduce((s, m) => s + estimate(m), 0);
		expect(placement.positionTokens ?? 0).toBeGreaterThan(stable * 0.8);

		// (c) the next turn stays warm: a few more rounds still fit the target.
		const room = target - cold.debug.totalEstimated;
		expect(room).toBeGreaterThan(target * 0.15);
	});

	it("tier allocation folds an over-target recent tier whose user anchor is stale", () => {
		const history: LLMMessage[] = [{ role: "user", content: "start" }];
		for (let c = 0; c < 60; c++) {
			history.push({
				role: "tool_call",
				content: JSON.stringify([{ type: "tool_use", id: `c${c}`, name: "bash", input: {} }]),
			});
			history.push({ role: "tool_result", content: `ok ${filler(400)}`, tool_use_id: `c${c}` });
			if (c % 5 === 4) {
				history.push({ role: "assistant", content: `done ${c}` });
				history.push({ role: "developer", content: `[notification] ${c}` });
			}
		}
		const r = tieredHistoryTruncation({
			historyMessages: history,
			historyBudget: 4_000,
			threadId: "t",
			recentHardCeiling: 1_000_000,
		});
		expect(r.exceptions).not.toContain("recent-anchor-over-soft-budget");
		expect(r.middleFolded + r.ancientDropped).toBeGreaterThan(0);
		expect(r.tierTokens.recent).toBeLessThanOrEqual(4_000);
		expect(r.recentMessages[0]?.role).not.toBe("tool_result");
		expect(r.recentMessages.at(-1)).toBe(history.at(-1));
	});

	it("keeps the anchored recent tier when no wakeup follows the latest user message", () => {
		const history: LLMMessage[] = [{ role: "user", content: "start" }];
		for (let c = 0; c < 60; c++) {
			history.push({
				role: "tool_call",
				content: JSON.stringify([{ type: "tool_use", id: `c${c}`, name: "bash", input: {} }]),
			});
			history.push({ role: "tool_result", content: `ok ${filler(400)}`, tool_use_id: `c${c}` });
		}
		const r = tieredHistoryTruncation({
			historyMessages: history,
			historyBudget: 4_000,
			threadId: "t",
			recentHardCeiling: 1_000_000,
		});
		expect(r.exceptions).toContain("recent-anchor-over-soft-budget");
		expect(r.recentKept).toBe(history.length);
	});

	it("places the cold marker after the wakeups, not before the stale user message", () => {
		const messages: LLMMessage[] = [
			{ role: "assistant", content: "earlier" },
			{ role: "user", content: "start" },
			{
				role: "tool_call",
				content: JSON.stringify([{ type: "tool_use", id: "a", name: "bash", input: {} }]),
			},
			{ role: "tool_result", content: "ok", tool_use_id: "a" },
			{ role: "assistant", content: "done" },
			{ role: "developer", content: "[notification] done" },
			{ role: "assistant", content: "noted" },
			{ role: "developer", content: "volatile tail" },
		];
		const placement = coldPathPlaceCacheMarker(messages, { estimateTokens: estimate }, undefined);
		expect(placement.index).toBe(7);
		expect(messages[7].role).toBe("cache");
	});

	it("keeps the marker before the latest user message for a fresh user turn", () => {
		const messages: LLMMessage[] = [
			{ role: "assistant", content: "earlier" },
			{ role: "user", content: "start" },
			{
				role: "tool_call",
				content: JSON.stringify([{ type: "tool_use", id: "a", name: "bash", input: {} }]),
			},
			{ role: "tool_result", content: "ok", tool_use_id: "a" },
			{ role: "developer", content: "volatile tail" },
		];
		const placement = coldPathPlaceCacheMarker(messages, { estimateTokens: estimate }, undefined);
		expect(placement.index).toBe(1);
	});
});

/** History: user, then `rounds` tool rounds, ending in a finished reply and a wakeup. */
function staleHistory(userText: string, rounds: number, body: number): LLMMessage[] {
	const h: LLMMessage[] = [
		{ role: "assistant", content: "earlier" },
		{ role: "user", content: userText },
	];
	for (let c = 0; c < rounds; c++) {
		h.push({
			role: "tool_call",
			content: JSON.stringify([{ type: "tool_use", id: `c${c}`, name: "bash", input: {} }]),
		});
		h.push({ role: "tool_result", content: `ok ${filler(body)}`, tool_use_id: `c${c}` });
	}
	h.push({ role: "assistant", content: "finished" });
	h.push({ role: "developer", content: "[notification] wake" });
	return h;
}

describe("#1090 rework: the latest user message survives a stale-anchor fold", () => {
	const USER_TEXT = `Please watch the cluster. ${filler(1_500)} END-OF-USER-TEXT`;

	it("small scale: the user message is pinned in full, recent tier fits", () => {
		const history = staleHistory(USER_TEXT, 30, 400);
		const r = tieredHistoryTruncation({
			historyMessages: history,
			historyBudget: 3_000,
			threadId: "t",
			recentHardCeiling: 1_000_000,
		});
		const sent = [r.ancientMarker, r.middleDigestMsg, r.pinnedUser, ...r.recentMessages];
		const full = sent.filter((m) => m && m.role === "user" && m.content === USER_TEXT);
		expect(full).toHaveLength(1);
		expect(r.pinnedUser).toBe(history[1]);
		expect(r.middleFolded + r.ancientDropped).toBeGreaterThan(0);
		expect(r.tierTokens.recent).toBeLessThanOrEqual(3_000);
	});

	it("ancient scale: assembled messages carry the full user text", () => {
		insert("user", USER_TEXT);
		seedRounds(240, 1_200);
		const cold = assemble();
		const text = (m: LLMMessage) =>
			typeof m.content === "string" ? m.content : JSON.stringify(m.content);
		const users = cold.messages.filter((m) => m.role === "user" && text(m).includes(USER_TEXT));
		expect(users).toHaveLength(1);
		expect(cold.debug.totalEstimated).toBeLessThanOrEqual(WINDOW - MAX_OUT);
		expect(cold.debug.reduction?.tiers?.ancientDropped ?? 0).toBeGreaterThan(0);
	});

	it("a user message larger than the budget keeps main's anchored behaviour", () => {
		const history = staleHistory(filler(40_000), 10, 200);
		const r = tieredHistoryTruncation({
			historyMessages: history,
			historyBudget: 2_000,
			threadId: "t",
			recentHardCeiling: 1_000_000,
		});
		expect(r.pinnedUser).toBeNull();
		expect(r.recentMessages[0]).toBe(history[1]);
	});
});

describe("#1090 rework: a developer row during an active turn changes nothing", () => {
	for (const [name, text] of [
		["mid-turn notification", "[notification] New advisory: x"],
		["loop-guard warning", "You have called bash with identical arguments 5 times."],
	] as const) {
		it(`${name}: same tiers as without the developer row`, () => {
			const base: LLMMessage[] = [
				{ role: "assistant", content: "earlier" },
				{ role: "user", content: "start" },
			];
			for (let c = 0; c < 60; c++) {
				base.push({
					role: "tool_call",
					content: JSON.stringify([{ type: "tool_use", id: `c${c}`, name: "bash", input: {} }]),
				});
				base.push({ role: "tool_result", content: `ok ${filler(400)}`, tool_use_id: `c${c}` });
				if (c === 40) base.push({ role: "developer", content: text });
			}
			const params = { historyBudget: 4_000, threadId: "t", recentHardCeiling: 1_000_000 };
			const r = tieredHistoryTruncation({ historyMessages: base, ...params });
			// main: the anchored recent tier keeps everything from the user message.
			expect(r.recentKept).toBe(base.length - 1);
			expect(r.pinnedUser).toBeNull();
			expect(r.exceptions).toContain("recent-anchor-over-soft-budget");
			const withTail = [...base, { role: "developer", content: "tail" } as LLMMessage];
			const p = coldPathPlaceCacheMarker(withTail, { estimateTokens: estimate }, undefined);
			// main: the cold marker stays before the latest user message.
			expect(p.index).toBe(1);
			expect(withTail[2]?.role).toBe("user");
		});
	}
});

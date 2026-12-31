/**
 * #1090: a stale user anchor must not stop the physical-window trim. When the
 * current wakeup turn alone overflows the physical ceiling, the recent tier is
 * trimmed as for a live anchor, the pinned user message counted.
 */

import Database from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import { countContentTokens } from "@bound/shared";
import { assembleContext, frozenClock } from "../context-assembly";
import { segmentAssembledMessages } from "../delegation-segments";
import { findStaleAnchorTurnStart } from "../history-boundary";
import { tieredHistoryTruncation } from "../progressive-fidelity/tier-allocation";

function filler(chars: number): string {
	let out = "";
	for (let i = 0; out.length < chars; i++) out += `w${i % 997} `;
	return out.slice(0, chars);
}

function roundsAfterWakeup(rounds: number, bodyChars: number, userText = "start"): LLMMessage[] {
	const history: LLMMessage[] = [
		{ role: "user", content: userText },
		{ role: "assistant", content: "on it" },
		{ role: "developer", content: "[notification] wake" },
	];
	for (let c = 0; c < rounds; c++) {
		history.push({
			role: "tool_call",
			content: JSON.stringify([{ type: "tool_use", id: `c${c}`, name: "bash", input: {} }]),
		});
		history.push({ role: "tool_result", content: `ok ${filler(bodyChars)}`, tool_use_id: `c${c}` });
	}
	return history;
}

const tokens = (m: LLMMessage) => countContentTokens(m.content);

describe("#1090 stale anchor with a current turn over the physical ceiling", () => {
	it("trims the recent tier to the ceiling, as without a stale anchor", () => {
		const stale = roundsAfterWakeup(200, 1_500);
		const live = stale.filter((_, i) => i !== 1 && i !== 2);
		const params = { historyBudget: 5_000, threadId: "t", recentHardCeiling: 8_000 };
		const withAnchor = tieredHistoryTruncation({ historyMessages: stale, ...params });
		const without = tieredHistoryTruncation({ historyMessages: live, ...params });
		expect(without.tierTokens.recent).toBeLessThanOrEqual(8_000);
		const pinned = withAnchor.pinnedUser ? tokens(withAnchor.pinnedUser) : 0;
		expect(withAnchor.pinnedUser?.content).toBe("start");
		expect(withAnchor.tierTokens.recent + pinned).toBeLessThanOrEqual(8_000);
		// Each call keeps its result: the recent tier opens on a call, not a result.
		expect(withAnchor.recentMessages[0]?.role).toBe("tool_call");
		expect(withAnchor.recentMessages.at(-1)).toBe(stale.at(-1));
	});

	it("counts a large pinned user message against the ceiling", () => {
		const stale = roundsAfterWakeup(200, 1_500, `big ${filler(8_000)}`);
		const r = tieredHistoryTruncation({
			historyMessages: stale,
			historyBudget: 5_000,
			threadId: "t",
			recentHardCeiling: 8_000,
		});
		const pinned = r.pinnedUser ? tokens(r.pinnedUser) : 0;
		expect(pinned).toBeGreaterThan(1_500);
		expect(r.tierTokens.recent + pinned).toBeLessThanOrEqual(8_000);
	});

	it("still holds the current turn whole while it fits the ceiling", () => {
		const stale = roundsAfterWakeup(6, 1_500);
		const r = tieredHistoryTruncation({
			historyMessages: stale,
			historyBudget: 5_000,
			threadId: "t",
			recentHardCeiling: 8_000,
		});
		// Every message of the current turn, from its opening wakeup, stays recent.
		expect(r.recentMessages).toContain(stale[2]);
		expect(r.recentKept).toBeGreaterThanOrEqual(stale.length - 2);
	});

	it("pins a consecutive run of user messages when it fits, else the latest", () => {
		const build = (firstChars: number): LLMMessage[] => [
			{ role: "user", content: `first ${filler(firstChars)}` },
			{ role: "user", content: "second" },
			...roundsAfterWakeup(40, 1_500, "third"),
		];
		const params = { historyBudget: 5_000, threadId: "t", recentHardCeiling: 8_000 };
		const small = build(100);
		const r1 = tieredHistoryTruncation({ historyMessages: small, ...params });
		expect(r1.pinnedUsers).toEqual([small[0], small[1], small[2]]);
		const big = build(30_000);
		const r2 = tieredHistoryTruncation({ historyMessages: big, ...params });
		expect(r2.pinnedUsers).toEqual([big[2]]);
	});

	it("an alert, error, cancel or restart without a finished reply leaves the anchor live", () => {
		const call: LLMMessage = {
			role: "tool_call",
			content: JSON.stringify([{ type: "tool_use", id: "a", name: "bash", input: {} }]),
		};
		const result: LLMMessage = { role: "tool_result", content: "ok", tool_use_id: "a" };
		// Alert rows reach LLMMessage as developer "[system alert] ...".
		const alert: LLMMessage = { role: "developer", content: "[system alert] inference timed out" };
		const cancel: LLMMessage = { role: "developer", content: "Agent cancelled by user on host h" };
		const wake: LLMMessage = { role: "developer", content: "[notification] wake" };
		const user: LLMMessage = { role: "user", content: "go" };
		for (const tail of [
			[alert, wake],
			[call, result, alert, wake],
			[call, result, cancel, wake],
			[call, result, wake], // resumed after a restart
		]) {
			expect(findStaleAnchorTurnStart([user, ...tail])).toBe(-1);
		}
		// A finished reply before the alert ends the turn; the latest wakeup starts the next.
		expect(
			findStaleAnchorTurnStart([user, { role: "assistant", content: "done" }, alert, wake]),
		).toBe(3);
	});
});

describe("#1090 assembleContext with an overflowing wakeup turn", () => {
	const NOW = Date.UTC(2026, 11, 31, 15, 0, 0);
	const THREAD = "thread-1090-overflow";
	const USER = "user-1090-overflow";
	const WINDOW = 60_000;
	const MAX_OUT = 20_000;
	let db: Database;
	let seq = 0;
	const insert = (role: string, content: string, toolName: string | null = null) => {
		seq++;
		const id = `o1090-${String(seq).padStart(5, "0")}`;
		const at = new Date(NOW - 3_600_000 + seq * 1000).toISOString();
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 0)",
			[id, THREAD, role, content, toolName, at, at],
		);
	};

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

	it("keeps the final total inside the window", () => {
		insert("user", "Watch the cluster. PINNED-USER-MARK");
		insert("assistant", "on it");
		insert("developer", "[notification] wake");
		for (let c = 0; c < 200; c++) {
			insert(
				"tool_call",
				JSON.stringify([
					{ type: "tool_use", id: `k${c}`, name: "bash", input: { command: `p ${c}` } },
				]),
			);
			insert("tool_result", `Exit code: 0\np ${c} ${filler(1_500)}`, `k${c}`);
		}
		const cold = assembleContext({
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
		expect(cold.debug.totalEstimated).toBeLessThanOrEqual(WINDOW - MAX_OUT);
		const all = cold.messages
			.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
			.join("\n");
		expect(all.split("PINNED-USER-MARK").length - 1).toBe(1);
		// Relayed inference: the pinned user message sits out of row order after
		// the synthetic fold head, so the request ships inline, in producer order.
		const segments = segmentAssembledMessages({
			db,
			threadId: THREAD,
			producerMessages: [...cold.messages],
			nowMs: NOW,
			isRangeCoverable: () => true,
		});
		expect(segments.every((s) => s.kind === "inline")).toBe(true);
		expect(segments.length).toBe(cold.messages.length);
	});
});

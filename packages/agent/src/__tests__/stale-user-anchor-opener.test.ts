/**
 * #1090: the stale-anchor clamp never opens the recent tier on a tool_result
 * whose call was folded while a legal opener exists, holds the current turn
 * only while it, the pin and the ancient marker fit the physical ceiling, and
 * gets one rebuild under the soft target at live proportions.
 */

import { describe, expect, it } from "bun:test";
import type { LLMMessage } from "@bound/llm";
import fc from "fast-check";
import { tieredHistoryTruncation } from "../progressive-fidelity/tier-allocation";

type Row = { msg: LLMMessage; tokens: number };

let callSeq = 0;
function call(tokens: number, id = `c${callSeq++}`): Row {
	return {
		msg: {
			role: "tool_call",
			content: JSON.stringify([{ type: "tool_use", id, name: "bash", input: {} }]),
		},
		tokens,
	};
}
function result(tokens: number, id: string): Row {
	return { msg: { role: "tool_result", content: "ok", tool_use_id: id }, tokens };
}
function pair(callTokens: number, resultTokens: number[]): Row[] {
	const id = `c${callSeq++}`;
	return [call(callTokens, id), ...resultTokens.map((t) => result(t, id))];
}
const user = (tokens: number, content = "go"): Row => ({ msg: { role: "user", content }, tokens });
const reply = (tokens: number): Row => ({ msg: { role: "assistant", content: "done" }, tokens });
const wake = (tokens: number): Row => ({
	msg: { role: "developer", content: "[notification] wake" },
	tokens,
});

function run(rows: Row[], historyBudget: number, recentHardCeiling: number) {
	const r = tieredHistoryTruncation({
		historyMessages: rows.map((x) => x.msg),
		historyTokenCounts: rows.map((x) => x.tokens),
		historyBudget,
		threadId: "t",
		recentHardCeiling,
	});
	const tokenOf = new Map(rows.map((x) => [x.msg, x.tokens]));
	const pinTokens = r.pinnedUsers.reduce((s, m) => s + (tokenOf.get(m) ?? 0), 0);
	const total = pinTokens + r.tierTokens.ancient + r.tierTokens.middle + r.tierTokens.recent;
	return { r, pinTokens, total };
}

/** The tool_call that owns a recent tier's opening result, when the result is orphaned. */
function orphanOpener(recent: LLMMessage[]): boolean {
	return recent[0]?.role === "tool_result";
}

describe("#1090 recent tier never opens on a folded call's result", () => {
	const fiveRounds = () => Array.from({ length: 5 }, () => pair(500, [500])).flat();

	it("steps forward past a big call's result so the pair folds together", () => {
		const big = pair(5_000, [100]);
		const rows = [...fiveRounds(), user(100), ...big, reply(100), wake(100), ...pair(500, [500])];
		const { r, total } = run(rows, 6_000, 8_000);
		expect(orphanOpener(r.recentMessages)).toBe(false);
		expect(r.wireLegalOpener).toBe(true);
		expect(r.recentMessages).not.toContain(big[1].msg);
		expect(r.recentMessages[0]).toBe(rows[13].msg);
		expect(total).toBeLessThanOrEqual(6_000);
		expect(r.exceptions).not.toContain("non-wire-legal-opener");
	});

	it("steps past every result of a call with several results", () => {
		const big = pair(5_000, [50, 50, 50]);
		const rows = [...fiveRounds(), user(100), ...big, reply(100), wake(100), ...pair(500, [500])];
		const { r, total } = run(rows, 6_000, 8_000);
		expect(orphanOpener(r.recentMessages)).toBe(false);
		for (const x of big) expect(r.recentMessages).not.toContain(x.msg);
		expect(r.recentMessages[0].role).toBe("assistant");
		expect(total).toBeLessThanOrEqual(6_000);
	});

	it("backs off onto the call when no legal opener exists before the floor", () => {
		// The current turn overflows the ceiling, so the trim runs to the floor,
		// which lands inside a call's results. Only backing off keeps the pair.
		const last = pair(100, [3_000, 3_000]);
		const rows = [
			...fiveRounds(),
			user(100),
			reply(100),
			wake(100),
			...pair(3_000, [3_000]),
			...last,
		];
		const { r, total } = run(rows, 6_000, 8_000);
		expect(r.recentMessages[0]).toBe(last[0].msg);
		expect(r.wireLegalOpener).toBe(true);
		expect(total).toBeLessThanOrEqual(8_000);
	});
});

describe("#1090 holding the current turn reserves the ancient marker", () => {
	it("fits pin, marker and tiers under the ceiling with a turn just under it", () => {
		const turn = [
			wake(100),
			...Array.from({ length: 7 }, () => pair(100, [900])).flat(),
			...pair(300, [400]),
		];
		const turnTokens = turn.reduce((s, x) => s + x.tokens, 0);
		expect(turnTokens + 100).toBeLessThanOrEqual(8_000);
		const rows = [
			...Array.from({ length: 5 }, () => pair(500, [500])).flat(),
			user(100),
			reply(100),
			...turn,
		];
		const { r, total } = run(rows, 6_000, 8_000);
		expect(r.ancientMarker).not.toBeNull();
		expect(total).toBeLessThanOrEqual(8_000);
		expect(orphanOpener(r.recentMessages)).toBe(false);
	});
});

describe("#1090 scaled live proportions", () => {
	it("701 rows over the soft target and under the ceiling fold under target in one rebuild", () => {
		// One old user message, then finished wakeup turns of tool rounds, then a
		// current turn: 701 rows, 6,910 tokens, budget 6,031, ceiling 8,740.
		const rows: Row[] = [user(10), reply(10)];
		while (rows.length < 701 - 12) {
			rows.push(wake(10));
			for (let k = 0; k < 10 && rows.length < 701 - 13; k++) rows.push(...pair(10, [10]));
			rows.push(reply(10));
		}
		rows.push(wake(10));
		while (rows.length < 701) rows.push(...pair(10, [10]).slice(0, 701 - rows.length));
		if (rows.at(-1)?.msg.role === "tool_call") rows.splice(-1, 1, reply(10));
		expect(rows.length).toBe(701);
		// 100 rows of 9 tokens bring the total to 6,910.
		for (let i = 1; i <= 100; i++) rows[i * 5].tokens = 9;
		const before = rows.reduce((s, x) => s + x.tokens, 0);
		expect(before).toBe(6_910);
		const { r, total } = run(rows, 6_031, 8_740);
		expect(before).toBeGreaterThan(6_031);
		expect(before).toBeLessThan(8_740);
		expect(r.middleFolded).toBeGreaterThan(0);
		expect(total).toBeLessThanOrEqual(6_031);
		expect(r.pinnedUser).toBe(rows[0].msg);
		expect(orphanOpener(r.recentMessages)).toBe(false);
	});
});

describe("#1090 pinned user run", () => {
	it("pins a run of user messages in full and in order, else only the latest", () => {
		const build = (firstTokens: number): Row[] => [
			user(firstTokens, "first"),
			user(50, "second"),
			user(50, "third"),
			reply(100),
			wake(100),
			...Array.from({ length: 40 }, () => pair(100, [400])).flat(),
		];
		const small = build(100);
		const r1 = run(small, 5_000, 8_000);
		expect(r1.r.pinnedUsers.length).toBe(3);
		r1.r.pinnedUsers.forEach((m, i) => {
			expect(m).toBe(small[i].msg);
		});
		expect(r1.r.pinnedUsers.map((m) => m.content)).toEqual(["first", "second", "third"]);
		const big = build(6_000);
		const r2 = run(big, 5_000, 8_000);
		expect(r2.r.pinnedUsers).toEqual([big[2].msg]);
		expect(r2.r.pinnedUsers[0]).toBe(big[2].msg);
	});
});

describe("#1090 property: stale anchor keeps pairs and fits wherever main does", () => {
	const round = fc.record({
		call: fc.integer({ min: 1, max: 3_000 }),
		results: fc.array(fc.integer({ min: 1, max: 2_000 }), { minLength: 1, maxLength: 3 }),
	});
	it("never opens on an orphan result where main keeps the pair", () => {
		fc.assert(
			fc.property(
				fc.record({
					prefix: fc.array(round, { maxLength: 8 }),
					userTok: fc.integer({ min: 1, max: 500 }),
					before: fc.array(round, { maxLength: 4 }),
					replyTok: fc.integer({ min: 1, max: 500 }),
					wakeTok: fc.integer({ min: 1, max: 300 }),
					current: fc.array(round, { maxLength: 4 }),
					budget: fc.integer({ min: 500, max: 10_000 }),
					extra: fc.integer({ min: 0, max: 6_000 }),
				}),
				(g) => {
					const rounds = (rs: typeof g.prefix) => rs.flatMap((x) => pair(x.call, x.results));
					const head = [...rounds(g.prefix), user(g.userTok), ...rounds(g.before)];
					const tail = [wake(g.wakeTok), ...rounds(g.current)];
					const stale = [...head, reply(g.replyTok), ...tail];
					// main's path: the same history with the anchor live (the reply is
					// a tool_call row, so the turn has not ended).
					const live = [...head, call(g.replyTok), ...tail];
					const ceiling = g.budget + g.extra;
					const ours = run(stale, g.budget, ceiling);
					const main = run(live, g.budget, ceiling);
					if (!orphanOpener(main.r.recentMessages)) {
						expect(orphanOpener(ours.r.recentMessages)).toBe(false);
					}
					if (main.total <= ceiling) expect(ours.total).toBeLessThanOrEqual(ceiling);
				},
			),
			{ numRuns: 500, seed: 1090 },
		);
	});
});

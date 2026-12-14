/**
 * #481 / #482 regression + contract tests for tier source accounting and
 * source locators.
 *
 * Pre-fix defect (reproduced by "skipped roles before and between visible
 * folded lines"): `foldMessages` emitted empty `sourceCount: 1` placeholder
 * lines for developer/system/cache messages and then filtered them out. Tier
 * allocation summed the SURVIVING counts to reconstruct `middleSliceStart`, so
 * every skipped role in the dropped prefix pulled the boundary earlier than
 * the selected suffix; the digest was then re-folded from that earlier start,
 * reintroducing budget-rejected lines and undercounting the ancient range.
 */

import { describe, expect, it } from "bun:test";
import type { LLMMessage } from "@bound/llm";
import { __tokenCacheStats, countContentTokens } from "@bound/shared";
import fc from "fast-check";
import {
	formatSourceLocator,
	type TieredHistoryParams,
	tieredHistoryTruncation,
} from "../tier-allocation";
import { foldMessages, listSkippedIndices } from "../tool-cycle-fold";

const toolCall = (name: string, id: string, input: Record<string, unknown> = { q: name }) =>
	({
		role: "tool_call",
		content: JSON.stringify([{ type: "tool_use", id, name, input }]),
	}) as LLMMessage;
const toolResult = (id: string, text: string) =>
	({ role: "tool_result", content: text, tool_use_id: id }) as LLMMessage;
const dev = (text: string) => ({ role: "developer", content: text }) as LLMMessage;
const user = (text: string) => ({ role: "user", content: text }) as LLMMessage;
const assistant = (text: string) => ({ role: "assistant", content: text }) as LLMMessage;

/** Sum of the source ranges covered by group-start lines plus skipped entries. */
function coveredIndices(messages: LLMMessage[], start: number, end: number): number[] {
	const covered: number[] = [];
	for (const line of foldMessages(messages, start, end)) {
		if (!line.groupStart) continue;
		for (let i = line.sourceStart; i < line.sourceEnd; i++) covered.push(i);
	}
	covered.push(...listSkippedIndices(messages, start, end));
	return covered.sort((a, b) => a - b);
}

describe("#481 foldMessages source accounting", () => {
	it("visible ranges + skipped indices partition the input exactly", () => {
		const messages = [
			dev("purge summary (synthetic)"),
			user("hello"),
			dev("[system alert] provider failed"),
			toolCall("bash", "t1"),
			toolResult("t1", "Exit code: 0\nok"),
			{ role: "cache", content: "" } as LLMMessage,
			assistant("done"),
		];
		expect(coveredIndices(messages, 0, messages.length)).toEqual([0, 1, 2, 3, 4, 5, 6]);
		expect(listSkippedIndices(messages, 0, messages.length)).toEqual([0, 2, 5]);
		const lines = foldMessages(messages, 0, messages.length);
		expect(lines.every((l) => l.text.length > 0)).toBe(true);
		expect(lines.map((l) => [l.sourceStart, l.sourceEnd])).toEqual([
			[1, 2],
			[3, 5],
			[6, 7],
		]);
	});

	it("multi-tool groups mark only the first line as the group start", () => {
		const messages: LLMMessage[] = [
			{
				role: "tool_call",
				content: JSON.stringify([
					{ type: "tool_use", id: "a", name: "grep", input: { q: "x" } },
					{ type: "tool_use", id: "b", name: "grep", input: { q: "y" } },
				]),
			},
			toolResult("a", "one"),
			toolResult("b", "two"),
		];
		const lines = foldMessages(messages, 0, 3);
		expect(lines.map((l) => l.groupStart)).toEqual([true, false]);
		expect(lines.map((l) => l.sourceCount)).toEqual([3, 0]);
	});
});

/** A long thread whose middle zone interleaves skipped developer entries. */
function skippedRoleThread(groups: number): LLMMessage[] {
	const out: LLMMessage[] = [user("kick off")];
	for (let g = 0; g < groups; g++) {
		out.push(dev(`[system alert] wakeup ${g} ${"z".repeat(400)}`));
		out.push(toolCall("bash", `c${g}`, { command: `step-${g}` }));
		out.push(toolResult(`c${g}`, `Exit code: 0\nresult-${g} ${"r".repeat(300)}`));
	}
	out.push(user("final question"));
	out.push(assistant("final answer"));
	return out;
}

describe("#481 tier boundary agrees with the selected folded suffix", () => {
	it("skipped roles before and between kept lines no longer shift the boundary or exceed the middle budget", () => {
		const historyMessages = skippedRoleThread(40);
		const historyBudget = 1_500;
		const r = tieredHistoryTruncation({ historyMessages, historyBudget, threadId: "t" });
		expect(r.middleFolded).toBeGreaterThan(0);
		// Exact partition.
		expect(r.ancientDropped + r.middleFolded + r.recentKept).toBe(historyMessages.length);

		const middleStart = r.ancientDropped;
		const middleEnd = r.ancientDropped + r.middleFolded;
		// The middle range opens on a visible group (never on a skipped role,
		// which would otherwise belong to the ancient side).
		expect(historyMessages[middleStart].role).not.toBe("developer");
		// Every digest body line corresponds to a fold of exactly that range.
		const expectedLines = foldMessages(historyMessages, middleStart, middleEnd).map((l) => l.text);
		const body = String(r.middleDigestMsg?.content).split("\n\n").slice(1).join("\n\n").split("\n");
		expect(body).toEqual(expectedLines);
		// Skipped roles inside the range are counted, not hidden.
		expect(r.middleSkipped).toBe(
			listSkippedIndices(historyMessages, middleStart, middleEnd).length,
		);
		expect(r.middleSkipped).toBeGreaterThan(0);
		// The rendered digest fits the middle budget.
		const middleBudget = Math.floor(historyBudget * 0.3);
		expect(countContentTokens(String(r.middleDigestMsg?.content))).toBeLessThanOrEqual(
			middleBudget,
		);
		expect(r.tierTokens.middle).toBe(countContentTokens(String(r.middleDigestMsg?.content)));
	});
});

/** High-entropy text: tokenizes far denser than the chars/4 fold estimate. */
function noisy(seed: number, words: number): string {
	let s = seed;
	const out: string[] = [];
	for (let i = 0; i < words; i++) {
		s = (s * 1103515245 + 12345) & 0x7fffffff;
		out.push(s.toString(36));
	}
	return out.join(" ");
}

describe("#677 middle digest render cost", () => {
	it("re-renders the digest a logarithmic number of times when chars/4 underestimates", () => {
		const salt = Math.floor(Math.random() * 1e9);
		const historyMessages: LLMMessage[] = [user("kick off")];
		for (let g = 0; g < 600; g++) {
			historyMessages.push(user(noisy(salt + g, 60)));
			historyMessages.push(assistant(noisy(salt + g + 7, 60)));
		}
		historyMessages.push(user("final question"));
		historyMessages.push(assistant("final answer"));

		let digestEncodes = 0;
		const stats = __tokenCacheStats();
		stats.setEncodeObserver((text) => {
			if (text.startsWith("[Compressed history:")) digestEncodes++;
		});
		let r: ReturnType<typeof tieredHistoryTruncation>;
		try {
			r = tieredHistoryTruncation({ historyMessages, historyBudget: 40_000, threadId: "t" });
		} finally {
			stats.setEncodeObserver(undefined);
		}
		expect(r.middleFolded).toBeGreaterThan(0);
		// The rendered digest still fits the remaining middle budget exactly.
		const remaining = Math.min(Math.floor(40_000 * 0.3), Math.max(0, 40_000 - r.tierTokens.recent));
		expect(r.tierTokens.middle).toBe(countContentTokens(String(r.middleDigestMsg?.content)));
		expect(r.tierTokens.middle).toBeLessThanOrEqual(remaining);
		// ~1,200 candidate groups: a linear drop-one-and-retry loop re-encodes the
		// whole digest hundreds of times; a bisection needs ~log2(n) + 1.
		expect(digestEncodes).toBeLessThanOrEqual(14);
	});
});

const arbitraryMessage: fc.Arbitrary<LLMMessage> = fc.oneof(
	fc.string({ minLength: 3, maxLength: 80 }).map(user),
	fc.string({ minLength: 3, maxLength: 160 }).map(assistant),
	fc.string({ minLength: 3, maxLength: 200 }).map((s) => dev(`[system alert] ${s}`)),
	fc.string({ minLength: 3, maxLength: 200 }).map((s) => dev(`[purge summary] ${s}`)),
	fc.constant({ role: "system", content: "legacy" } as LLMMessage),
	fc.constant({ role: "cache", content: "" } as LLMMessage),
);
const arbitraryGroup: fc.Arbitrary<LLMMessage[]> = fc.oneof(
	arbitraryMessage.map((m) => [m]),
	fc
		.tuple(fc.constantFrom("bash", "boundless_read", "grep"), fc.integer({ min: 1, max: 3 }))
		.map(([name, results]) => {
			const msgs: LLMMessage[] = [toolCall(name, `id-${name}`, { file_path: "/a.ts", q: "x" })];
			for (let i = 0; i < results; i++)
				msgs.push(toolResult(`id-${name}`, `Exit code: 0\nline ${i}`));
			return msgs;
		}),
	// Repeated identical actions (collapsed by dedupe).
	fc
		.integer({ min: 2, max: 5 })
		.map((n) =>
			Array.from({ length: n }, () => [
				toolCall("boundless_read", "rr", { file_path: "/same.ts", offset: 1, limit: 10 }),
				toolResult("rr", "1\tbody"),
			]).flat(),
		),
);
const arbitraryParams: fc.Arbitrary<TieredHistoryParams> = fc
	.tuple(
		fc.array(arbitraryGroup, { minLength: 1, maxLength: 60 }),
		fc.integer({ min: 200, max: 6_000 }),
		fc.boolean(),
	)
	.map(([groups, historyBudget, withIds]) => {
		const historyMessages = groups.flat();
		return {
			historyMessages,
			historyBudget,
			threadId: "thread",
			...(withIds
				? { historySourceIds: historyMessages.map((_, i) => `row-${String(i).padStart(4, "0")}`) }
				: {}),
		};
	});

describe("#481 property: exact source partition with skipped/synthetic roles", () => {
	it("ancient + middle + recent partitions the input; middle range = digest groups + skipped", () => {
		fc.assert(
			fc.property(arbitraryParams, (params) => {
				const r = tieredHistoryTruncation(params);
				const n = params.historyMessages.length;
				if (r.ancientDropped + r.middleFolded + r.recentKept !== n) return false;
				if (r.middleFolded === 0) return r.middleDigestMsg === null && r.middleSkipped === 0;
				const start = r.ancientDropped;
				const end = start + r.middleFolded;
				const covered = coveredIndices(params.historyMessages as LLMMessage[], start, end);
				if (covered.length !== r.middleFolded) return false;
				if (covered[0] !== start || covered[covered.length - 1] !== end - 1) return false;
				// The digest never exceeds the budget remaining after the recent tier.
				const remaining = Math.min(
					Math.floor(params.historyBudget * 0.3),
					Math.max(0, params.historyBudget - r.tierTokens.recent),
				);
				return r.tierTokens.middle <= remaining;
			}),
			{ numRuns: 200 },
		);
	});

	it("exceptions are reported instead of implying a budget fit", () => {
		fc.assert(
			fc.property(arbitraryParams, (params) => {
				const r = tieredHistoryTruncation(params);
				if (r.tierTokens.recent > params.historyBudget) {
					return (
						r.exceptions.includes("recent-floor") ||
						r.exceptions.includes("recent-anchor-over-soft-budget")
					);
				}
				if (!r.wireLegalOpener) return r.exceptions.includes("non-wire-legal-opener");
				return true;
			}),
			{ numRuns: 200 },
		);
	});
});

describe("#483 documented tier exceptions", () => {
	it("non-positive hard ceiling disables the clamp and says so", () => {
		const r = tieredHistoryTruncation({
			historyMessages: skippedRoleThread(5),
			historyBudget: 100,
			threadId: "t",
			recentHardCeiling: 0,
		});
		expect(r.exceptions).toContain("nonpositive-hard-ceiling");
	});

	it("two-message floor over the soft budget is reported as recent-floor", () => {
		const big = "w".repeat(8_000);
		const r = tieredHistoryTruncation({
			historyMessages: [user(big), assistant(big), user(big)],
			historyBudget: 50,
			threadId: "t",
		});
		expect(r.recentKept).toBe(2);
		expect(r.exceptions).toContain("recent-floor");
	});

	it("a load-cap omission renders in the ancient marker even with nothing else truncated", () => {
		const r = tieredHistoryTruncation({
			historyMessages: [user("a"), assistant("b")],
			historyBudget: 10_000,
			threadId: "t",
			olderOmittedCount: 42,
		});
		expect(r.olderOmitted).toBe(42);
		expect(String(r.ancientMarker?.content)).toContain(
			"42 older messages exceeded the history load cap",
		);
	});
});

describe("#482 source locators", () => {
	it("formats row, synthetic and injected locators distinctly", () => {
		expect(formatSourceLocator("0123456789abcdef")).toBe("{m:01234567}");
		expect(formatSourceLocator("purge-summary-0")).toBe("{synthetic}");
		expect(formatSourceLocator("synthetic-abc")).toBe("{synthetic}");
		expect(formatSourceLocator(null)).toBe("{injected}");
	});

	it("each middle line carries its group's first source row; the ancient marker names its exact range", () => {
		const historyMessages = skippedRoleThread(40);
		const ids = historyMessages.map((_, i) => `id${String(i).padStart(6, "0")}xyz`);
		const r = tieredHistoryTruncation({
			historyMessages,
			historyBudget: 1_500,
			threadId: "t",
			historySourceIds: ids,
			summaryState: "stale: newer messages are not yet summarized",
			threadSummary: "We were stepping through bash runs.",
		});
		expect(r.middleFolded).toBeGreaterThan(0);
		const start = r.ancientDropped;
		const lines = foldMessages(historyMessages, start, start + r.middleFolded);
		const body = String(r.middleDigestMsg?.content).split("\n\n").slice(1).join("\n\n").split("\n");
		lines.forEach((line, i) => {
			expect(body[i]).toBe(`${line.text} ${formatSourceLocator(ids[line.sourceStart])}`);
		});
		const marker = String(r.ancientMarker?.content);
		expect(marker).toContain(
			`(${formatSourceLocator(ids[0])}..${formatSourceLocator(ids[start - 1])})`,
		);
		expect(marker).toContain(
			"lossy, not a complete record (stale: newer messages are not yet summarized)",
		);
		expect(marker).toContain("LIMIT 100 OFFSET 0");
	});

	it("collapsed repeated actions carry the first..last source locators", () => {
		const repeated = Array.from({ length: 6 }, () => [
			toolCall("boundless_read", "rr", { file_path: "/same.ts", offset: 1, limit: 10 }),
			toolResult("rr", "1\tbody"),
		]).flat();
		const historyMessages = [
			user("start"),
			...repeated,
			...skippedRoleThread(2),
			user("q"),
			assistant("a"),
		];
		const ids = historyMessages.map((_, i) => `row${String(i).padStart(5, "0")}`);
		const r = tieredHistoryTruncation({
			historyMessages,
			historyBudget: 900,
			threadId: "t",
			historySourceIds: ids,
		});
		const digest = String(r.middleDigestMsg?.content);
		if (digest.includes("×")) {
			expect(digest).toMatch(/×\d+ \{m:row\d+\}\.\.\{m:row\d+\}/);
		}
	});
});

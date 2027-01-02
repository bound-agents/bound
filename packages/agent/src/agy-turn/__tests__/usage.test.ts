/**
 * Usage of an external turn (2026-12-29-antigravity-external-turns.md R-ET147, R-ET148).
 */
import { describe, expect, it } from "bun:test";
import { AgyTurnUsageAccumulator } from "../usage";

const usage = (input: number, output: number, cacheRead?: number | null, cacheWrite?: number) => ({
	inputTokens: input,
	outputTokens: output,
	totalTokens: input + output + (cacheRead ?? 0),
	...(cacheRead !== undefined && { cachedReadTokens: cacheRead }),
	...(cacheWrite !== undefined && { cachedWriteTokens: cacheWrite }),
});

describe("AgyTurnUsageAccumulator", () => {
	it("sums the final response of every prompt; ACP's inputTokens is already uncached (R-ET147)", () => {
		const acc = new AgyTurnUsageAccumulator();
		const a = acc.promptSent();
		const b = acc.promptSent();
		acc.promptResolved(a, { stopReason: "end_turn", usage: usage(1000, 50, 800, 10) });
		acc.promptResolved(b, { stopReason: "end_turn", usage: usage(300, 20, null) });
		expect(acc.total()).toEqual({
			input: 1000 + 300,
			output: 70,
			cacheRead: 800,
			cacheWrite: 10,
			estimated: false,
		});
	});

	it("reads agy 1.6.5's per-prompt PromptResponse.usage as recorded live", () => {
		// Two prompts in one session: each response is that prompt's own usage;
		// totalTokens = inputTokens + outputTokens + cachedReadTokens, thoughts inside outputTokens.
		const first = {
			inputTokens: 12284,
			outputTokens: 38,
			cachedReadTokens: 0,
			cachedWriteTokens: 0,
			thoughtTokens: 36,
			totalTokens: 12322,
		};
		const second = {
			inputTokens: 2311,
			outputTokens: 739,
			cachedReadTokens: 10095,
			cachedWriteTokens: 0,
			thoughtTokens: 608,
			totalTokens: 13145,
		};
		const acc = new AgyTurnUsageAccumulator();
		acc.promptResolved(acc.promptSent(), { stopReason: "end_turn", usage: first });
		acc.promptResolved(acc.promptSent(), { stopReason: "end_turn", usage: second });
		const t = acc.total();
		expect(t).toEqual({
			input: 12284 + 2311,
			output: 38 + 739,
			cacheRead: 10095,
			cacheWrite: 0,
			estimated: false,
		});
		expect(t.input + t.output + t.cacheRead).toBe(first.totalTokens + second.totalTokens);
	});

	it("takes one final response per prompt; a repeat or an unknown prompt adds nothing (R-ET147)", () => {
		const acc = new AgyTurnUsageAccumulator();
		const a = acc.promptSent();
		acc.promptResolved(a, { stopReason: "end_turn", usage: usage(100, 10) });
		acc.promptResolved(a, { stopReason: "end_turn", usage: usage(100, 10) });
		acc.promptResolved(99, { stopReason: "end_turn", usage: usage(100, 10) });
		expect(acc.total()).toMatchObject({ input: 100, output: 10, estimated: false });
	});

	it("never counts a bad count", () => {
		const acc = new AgyTurnUsageAccumulator();
		acc.promptResolved(acc.promptSent(), {
			stopReason: "end_turn",
			usage: { inputTokens: -1, outputTokens: Number.NaN, cachedReadTokens: 50 },
		});
		expect(acc.total()).toEqual({
			input: 0,
			output: 0,
			cacheRead: 50,
			cacheWrite: 0,
			estimated: false,
		});
	});

	it("is estimated when a prompt was cancelled (R-ET148)", () => {
		const acc = new AgyTurnUsageAccumulator();
		acc.promptResolved(acc.promptSent(), { stopReason: "end_turn", usage: usage(10, 1) });
		acc.promptResolved(acc.promptSent(), { stopReason: "cancelled", usage: usage(5, 1) });
		expect(acc.total()).toEqual({
			input: 15,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			estimated: true,
		});
	});

	it("is estimated when a prompt did not resolve (R-ET148)", () => {
		const open = new AgyTurnUsageAccumulator();
		open.promptResolved(open.promptSent(), { stopReason: "end_turn", usage: usage(10, 1) });
		open.promptSent();
		expect(open.total().estimated).toBe(true);

		const failed = new AgyTurnUsageAccumulator();
		failed.promptFailed(failed.promptSent());
		expect(failed.total()).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			estimated: true,
		});
	});

	it("is estimated when a final response reports no usage", () => {
		const acc = new AgyTurnUsageAccumulator();
		acc.promptResolved(acc.promptSent(), { stopReason: "end_turn", usage: null });
		expect(acc.total().estimated).toBe(true);
	});

	it("is exact with no prompt", () => {
		expect(new AgyTurnUsageAccumulator().total()).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			estimated: false,
		});
	});
});

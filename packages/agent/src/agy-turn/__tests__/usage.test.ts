/**
 * Usage of an external turn (2026-12-29-antigravity-external-turns.md R-ET147, R-ET148).
 */
import { describe, expect, it } from "bun:test";
import { AgyTurnUsageAccumulator } from "../usage";

const usage = (input: number, output: number, cacheRead?: number | null, cacheWrite?: number) => ({
	inputTokens: input,
	outputTokens: output,
	totalTokens: input + output,
	...(cacheRead !== undefined && { cachedReadTokens: cacheRead }),
	...(cacheWrite !== undefined && { cachedWriteTokens: cacheWrite }),
});

describe("AgyTurnUsageAccumulator", () => {
	it("sums the final response of every prompt, input without the cached part (R-ET147)", () => {
		const acc = new AgyTurnUsageAccumulator();
		const a = acc.promptSent();
		const b = acc.promptSent();
		acc.promptResolved(a, { stopReason: "end_turn", usage: usage(1000, 50, 800, 10) });
		acc.promptResolved(b, { stopReason: "end_turn", usage: usage(300, 20, null) });
		expect(acc.total()).toEqual({
			input: 200 + 300,
			output: 70,
			cacheRead: 800,
			cacheWrite: 10,
			estimated: false,
		});
	});

	it("takes one final response per prompt; a repeat or an unknown prompt adds nothing (R-ET147)", () => {
		const acc = new AgyTurnUsageAccumulator();
		const a = acc.promptSent();
		acc.promptResolved(a, { stopReason: "end_turn", usage: usage(100, 10) });
		acc.promptResolved(a, { stopReason: "end_turn", usage: usage(100, 10) });
		acc.promptResolved(99, { stopReason: "end_turn", usage: usage(100, 10) });
		expect(acc.total()).toMatchObject({ input: 100, output: 10, estimated: false });
	});

	it("never counts input below zero, nor a bad count", () => {
		const acc = new AgyTurnUsageAccumulator();
		acc.promptResolved(acc.promptSent(), {
			stopReason: "end_turn",
			usage: { inputTokens: 10, outputTokens: Number.NaN, cachedReadTokens: 50 },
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

import { describe, expect, it } from "bun:test";
import { REASONING_EFFORT_LEVELS } from "../reasoning-effort";
import { effortChoices, mergeRouteReasoning } from "../reasoning-ladder";

describe("mergeRouteReasoning", () => {
	it("is unknown when no route advertises reasoning", () => {
		expect(mergeRouteReasoning([])).toBeUndefined();
		expect(mergeRouteReasoning([{}, {}])).toBeUndefined();
	});

	it("unions ladders across supporting routes in vocabulary order", () => {
		expect(
			mergeRouteReasoning([
				{ reasoning: { supported: true, effort_values: ["high", "low"] } },
				{ reasoning: { supported: true, effort_values: ["max", "medium", "low"] } },
			]),
		).toEqual({ supported: true, effort_values: ["low", "medium", "high", "max"] });
	});

	it("is supported when any route supports it, ignoring the ladders of routes that do not", () => {
		expect(
			mergeRouteReasoning([
				{ reasoning: { supported: false, effort_values: ["xhigh"] } },
				{ reasoning: { supported: true, effort_values: ["low"] } },
				{},
			]),
		).toEqual({ supported: true, effort_values: ["low"] });
	});

	it("does not count think-tool routes as supporting effort", () => {
		expect(
			mergeRouteReasoning([
				{ thinking_mode: "tool", reasoning: { supported: true, effort_values: ["high"] } },
			]),
		).toEqual({ supported: false });
		expect(mergeRouteReasoning([{ thinking_mode: "tool" }])).toEqual({ supported: false });
		expect(
			mergeRouteReasoning([
				{ thinking_mode: "tool", reasoning: { supported: true, effort_values: ["max"] } },
				{ reasoning: { supported: true, effort_values: ["low"] } },
			]),
		).toEqual({ supported: true, effort_values: ["low"] });
	});

	it("reports no ladder when a supporting route publishes none", () => {
		expect(
			mergeRouteReasoning([
				{ reasoning: { supported: true } },
				{ reasoning: { supported: true, effort_values: ["low"] } },
			]),
		).toEqual({ supported: true });
	});

	it("drops ladder entries outside the vocabulary", () => {
		expect(
			mergeRouteReasoning([{ reasoning: { supported: true, effort_values: ["turbo", "high"] } }]),
		).toEqual({ supported: true, effort_values: ["high"] });
		expect(
			mergeRouteReasoning([{ reasoning: { supported: true, effort_values: ["turbo"] } }]),
		).toEqual({
			supported: true,
		});
	});
});

describe("effortChoices", () => {
	it("offers the ladder, else the whole vocabulary", () => {
		expect(effortChoices({ supported: true, effort_values: ["low", "high"] })).toEqual([
			"low",
			"high",
		]);
		expect(effortChoices({ supported: true })).toEqual([...REASONING_EFFORT_LEVELS]);
		expect(effortChoices(undefined)).toEqual([...REASONING_EFFORT_LEVELS]);
	});
});

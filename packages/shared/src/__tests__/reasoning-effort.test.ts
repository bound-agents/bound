import { describe, expect, it } from "bun:test";
import {
	clampEffortToLadder,
	gateRemoteEffort,
	isReasoningEffortLevel,
	parseClusterEffortConfig,
	REASONING_EFFORT_LEVELS,
	resolveRequestedEffort,
} from "../reasoning-effort";

describe("isReasoningEffortLevel", () => {
	it("accepts every listed level and rejects anything else", () => {
		for (const level of REASONING_EFFORT_LEVELS) expect(isReasoningEffortLevel(level)).toBe(true);
		for (const bad of ["", "HIGH", "extreme", 3, null, undefined, {}]) {
			expect(isReasoningEffortLevel(bad)).toBe(false);
		}
	});
});

describe("parseClusterEffortConfig", () => {
	it("parses the per-model row", () => {
		expect(parseClusterEffortConfig('{"opus":"low","ergo-1-0":"max"}')).toEqual({
			modelEfforts: { opus: "low", "ergo-1-0": "max" },
		});
	});

	it("treats a missing row as unset", () => {
		expect(parseClusterEffortConfig(null)).toEqual({ modelEfforts: {} });
		expect(parseClusterEffortConfig(undefined)).toEqual({ modelEfforts: {} });
	});

	it("drops malformed JSON, wrong shapes, and out-of-vocabulary values", () => {
		expect(parseClusterEffortConfig("[1,2]")).toEqual({ modelEfforts: {} });
		expect(parseClusterEffortConfig('"high"')).toEqual({ modelEfforts: {} });
		expect(parseClusterEffortConfig("not json")).toEqual({ modelEfforts: {} });
		expect(parseClusterEffortConfig('{"a":"high","b":"turbo","c":1,"":"low"}')).toEqual({
			modelEfforts: { a: "high" },
		});
	});
});

describe("resolveRequestedEffort precedence", () => {
	const cluster = parseClusterEffortConfig('{"opus":"medium"}');

	it("explicit beats the per-model row", () => {
		expect(resolveRequestedEffort({ explicit: "max", logicalModel: "opus", cluster })).toEqual({
			effort: "max",
			source: "explicit",
		});
	});

	it("uses the per-model row when no explicit value is given", () => {
		expect(resolveRequestedEffort({ logicalModel: "opus", cluster })).toEqual({
			effort: "medium",
			source: "model",
		});
	});

	it("returns undefined for a model without an entry: there is no cross-model default", () => {
		expect(resolveRequestedEffort({ logicalModel: "sonnet", cluster })).toBeUndefined();
		expect(resolveRequestedEffort({ cluster })).toBeUndefined();
	});

	it("returns undefined when nothing is set so the static config applies", () => {
		expect(
			resolveRequestedEffort({ logicalModel: "opus", cluster: { modelEfforts: {} } }),
		).toBeUndefined();
	});

	it("skips an invalid explicit value instead of sending it", () => {
		expect(resolveRequestedEffort({ explicit: "turbo", logicalModel: "opus", cluster })).toEqual({
			effort: "medium",
			source: "model",
		});
	});
});

describe("clampEffortToLadder", () => {
	it("passes an exact or unclampable value through", () => {
		expect(clampEffortToLadder("high", ["low", "high"])).toBe("high");
		expect(clampEffortToLadder("high", undefined)).toBe("high");
		expect(clampEffortToLadder("high", [])).toBe("high");
		expect(clampEffortToLadder("turbo", ["low"])).toBe("turbo");
	});

	it("clamps to the nearest listed level", () => {
		expect(clampEffortToLadder("max", ["low", "medium", "high"])).toBe("high");
		expect(clampEffortToLadder("minimal", ["low", "high"])).toBe("low");
	});
});

describe("gateRemoteEffort", () => {
	it("omits effort for a think-tool, non-reasoning, or unadvertised route", () => {
		expect(gateRemoteEffort("high", { thinkingMode: "tool", reasoning: { supported: true } })).toBe(
			undefined,
		);
		expect(gateRemoteEffort("high", { reasoning: { supported: false } })).toBeUndefined();
		expect(gateRemoteEffort("high", {})).toBeUndefined();
		expect(gateRemoteEffort("high", undefined)).toBeUndefined();
		expect(gateRemoteEffort(undefined, { reasoning: { supported: true } })).toBeUndefined();
	});

	it("clamps against the advertised ladder", () => {
		expect(
			gateRemoteEffort("xhigh", { reasoning: { supported: true, effort_values: ["low", "high"] } }),
		).toBe("high");
		expect(gateRemoteEffort("medium", { reasoning: { supported: true } })).toBe("medium");
	});
});

import { describe, expect, it } from "bun:test";
import {
	ALWAYS_REASONING_MIN_OUTPUT_TOKENS,
	floorAlwaysReasoningMaxTokens,
	isAlwaysReasoningModel,
} from "./bedrock-reasoning-guards";

describe("isAlwaysReasoningModel", () => {
	it("matches Ergo by bare id, profile id, and ARN", () => {
		expect(isAlwaysReasoningModel("amazon.ergo-1.0")).toBe(true);
		expect(isAlwaysReasoningModel("global.amazon.ergo-1.0")).toBe(true);
		expect(
			isAlwaysReasoningModel("arn:aws:bedrock:us-east-1:123:inference-profile/us.amazon.ergo-1.0"),
		).toBe(true);
	});

	it("does not match other models or near-miss ids", () => {
		for (const id of [
			"openai.gpt-5.6-sol",
			"amazon.nova-pro-v1:0",
			"amazon.ergo-1.0x",
			"xamazon.ergo-1.0",
			"",
		]) {
			expect(isAlwaysReasoningModel(id)).toBe(false);
		}
		expect(isAlwaysReasoningModel(undefined)).toBe(false);
	});
});

describe("floorAlwaysReasoningMaxTokens", () => {
	it("raises small caps on Ergo to the floor", () => {
		expect(floorAlwaysReasoningMaxTokens(100, "amazon.ergo-1.0")).toBe(
			ALWAYS_REASONING_MIN_OUTPUT_TOKENS,
		);
		expect(floorAlwaysReasoningMaxTokens(4095, "amazon.ergo-1.0")).toBe(4096);
	});

	it("keeps caps at or above the floor, and an unset cap stays unset", () => {
		expect(floorAlwaysReasoningMaxTokens(4096, "amazon.ergo-1.0")).toBe(4096);
		expect(floorAlwaysReasoningMaxTokens(20_000, "amazon.ergo-1.0")).toBe(20_000);
		expect(floorAlwaysReasoningMaxTokens(undefined, "amazon.ergo-1.0")).toBeUndefined();
	});

	it("never touches other models", () => {
		expect(floorAlwaysReasoningMaxTokens(100, "openai.gpt-5.6-sol")).toBe(100);
	});
});

/**
 * Regression tests for buildReasoningConfig.
 *
 * The Bedrock Converse API routes reasoning parameters differently per model
 * family. The @ai-sdk/amazon-bedrock SDK emits warnings when we send features
 * that the target model doesn't support:
 *
 *   AI SDK Warning (amazon-bedrock / moonshotai.kimi-k2.5):
 *     The feature "budgetTokens" is not supported.
 *     budgetTokens applies only to Anthropic models on Bedrock and will be
 *     ignored for this model.
 *
 * Support matrix (mirrors @ai-sdk/amazon-bedrock@5 detection logic):
 *   - `anthropic.*`        → budgetTokens, adaptive thinking, disabled, effort all OK
 *   - `openai.*`           → only maxReasoningEffort (maps to reasoning_effort)
 *   - every other provider → type: "enabled" + maxReasoningEffort (raw reasoningConfig;
 *                            Amazon Nova 2 rejects maxReasoningEffort without type: "enabled");
 *                            thinking.type === "disabled" returns undefined so non-reasoning
 *                            models (e.g. Nova Pro) don't reject a stray effort
 *
 * These tests lock in model-family gating so a non-Anthropic model doesn't
 * receive budgetTokens or `type: "adaptive"` reasoning, eliminating the
 * warnings at the source.
 */

import { describe, expect, it } from "bun:test";
import { buildReasoningConfig } from "../drivers/bedrock";

describe("buildReasoningConfig — Anthropic models", () => {
	it("keeps budgetTokens for enabled thinking on pre-4.7 Anthropic", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "enabled", budget_tokens: 8192 },
			},
			"anthropic.claude-sonnet-4-6",
		);
		expect(cfg).toEqual({ type: "enabled", budgetTokens: 8192 });
	});

	it("sends explicit disabled thinking for tool mode on Anthropic", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "disabled" },
			},
			"anthropic.claude-opus-4-7",
		);
		expect(cfg).toEqual({ type: "disabled" });
	});

	it("keeps adaptive thinking on Anthropic", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "adaptive", display: "summarized" },
			},
			"anthropic.claude-opus-4-7",
		);
		expect(cfg).toEqual({ type: "adaptive", display: "summarized" });
	});

	it("combines adaptive + effort on Anthropic", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "adaptive" },
				effort: "xhigh",
			},
			"anthropic.claude-opus-4-7",
		);
		expect(cfg).toEqual({ type: "adaptive", maxReasoningEffort: "xhigh" });
	});

	it("matches Anthropic when modelId is a full inference-profile ARN", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "enabled", budget_tokens: 4096 },
			},
			"arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-opus-4-6-v1",
		);
		expect(cfg).toEqual({ type: "enabled", budgetTokens: 4096 });
	});

	it("upgrades enabled to adaptive on a Claude 4.7+ inference-profile ARN", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "enabled", budget_tokens: 4096 },
			},
			"arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-opus-4-7",
		);
		expect(cfg).toEqual({ type: "adaptive", display: "summarized" });
	});
});

describe("buildReasoningConfig — Claude 4.7+ adaptive-only models", () => {
	const adaptiveOnly = [
		"anthropic.claude-sonnet-5-5",
		"us.anthropic.claude-sonnet-5-5",
		"global.anthropic.claude-sonnet-5-5",
		"anthropic.claude-opus-4-7",
		"anthropic.claude-opus-4-8",
		"anthropic.claude-opus-5-5",
		"anthropic.claude-haiku-5-5",
		"anthropic.claude-sonnet-5",
	];
	for (const modelId of adaptiveOnly) {
		it(`upgrades enabled to adaptive (summarized, no budget) for ${modelId}`, () => {
			const cfg = buildReasoningConfig(
				{ messages: [], thinking: { type: "enabled", budget_tokens: 10_000 } },
				modelId,
			);
			expect(cfg).toEqual({ type: "adaptive", display: "summarized" });
			expect(cfg).not.toHaveProperty("budgetTokens");
		});
	}

	it("keeps effort alongside the upgraded adaptive thinking", () => {
		const cfg = buildReasoningConfig(
			{ messages: [], thinking: { type: "enabled", budget_tokens: 10_000 }, effort: "high" },
			"anthropic.claude-sonnet-5-5",
		);
		expect(cfg).toEqual({ type: "adaptive", display: "summarized", maxReasoningEffort: "high" });
	});

	const enabledOk = [
		"anthropic.claude-sonnet-4-6",
		"anthropic.claude-opus-4-6-v1",
		"anthropic.claude-haiku-4-5-20251001-v1:0",
		"anthropic.claude-opus-4-5-20251101-v1:0",
		"anthropic.claude-3-7-sonnet-20250219-v1:0",
	];
	for (const modelId of enabledOk) {
		it(`preserves enabled + budgetTokens for ${modelId}`, () => {
			const cfg = buildReasoningConfig(
				{ messages: [], thinking: { type: "enabled", budget_tokens: 10_000 } },
				modelId,
			);
			expect(cfg).toEqual({ type: "enabled", budgetTokens: 10_000 });
		});
	}

	it("keeps disabled thinking disabled on Claude 5.5", () => {
		const cfg = buildReasoningConfig(
			{ messages: [], thinking: { type: "disabled" } },
			"anthropic.claude-sonnet-5-5",
		);
		expect(cfg).toEqual({ type: "disabled" });
	});

	it("preserves an explicit adaptive display: omitted on Claude 5.5", () => {
		const cfg = buildReasoningConfig(
			{ messages: [], thinking: { type: "adaptive", display: "omitted" } },
			"anthropic.claude-sonnet-5-5",
		);
		expect(cfg).toEqual({ type: "adaptive", display: "omitted" });
	});
});

describe("buildReasoningConfig — non-Anthropic models", () => {
	it("drops budgetTokens for Moonshot and includes type: enabled alongside effort", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "enabled", budget_tokens: 8192 },
				effort: "high",
			},
			"moonshotai.kimi-k2.5",
		);
		expect(cfg).toEqual({ type: "enabled", maxReasoningEffort: "high" });
	});

	it("drops adaptive thinking for Moonshot and includes type: enabled alongside effort", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "adaptive", display: "summarized" },
				effort: "medium",
			},
			"moonshotai.kimi-k2.5",
		);
		expect(cfg).toEqual({ type: "enabled", maxReasoningEffort: "medium" });
	});

	it("includes type: enabled with maxReasoningEffort for Amazon Nova 2", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				effort: "medium",
			},
			"global.amazon.nova-2-lite-v1:0",
		);
		expect(cfg).toEqual({ type: "enabled", maxReasoningEffort: "medium" });
	});

	it("returns undefined for non-Anthropic models when thinking is disabled even if effort is set", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "disabled" },
				effort: "medium",
			},
			"us.amazon.nova-pro-v1:0",
		);
		expect(cfg).toBeUndefined();
	});

	it("returns undefined for MiniMax when only budget_tokens is set (nothing to forward)", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "enabled", budget_tokens: 8192 },
			},
			"minimax.minimax-m2.5",
		);
		expect(cfg).toBeUndefined();
	});

	it("returns undefined for MiniMax when only adaptive is set (nothing to forward)", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				thinking: { type: "adaptive" },
			},
			"minimax.minimax-m2.5",
		);
		expect(cfg).toBeUndefined();
	});

	it("keeps effort for OpenAI (maxReasoningEffort → reasoning_effort on wire)", () => {
		const cfg = buildReasoningConfig(
			{
				messages: [],
				effort: "high",
			},
			"openai.gpt-oss-120b",
		);
		expect(cfg).toEqual({ maxReasoningEffort: "high" });
	});
});

describe("buildReasoningConfig — empty / irrelevant input", () => {
	it("returns undefined when no thinking and no effort regardless of model", () => {
		expect(buildReasoningConfig({ messages: [] }, "anthropic.claude-opus-4-7")).toBeUndefined();
		expect(buildReasoningConfig({ messages: [] }, "moonshotai.kimi-k2.5")).toBeUndefined();
	});
});

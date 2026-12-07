/**
 * Bedrock Converse `maxTokens` ceiling (#371).
 *
 * Bedrock rejects `inferenceConfig.maxTokens: 128000` on a 128K-output model
 * ("The maximum tokens you requested exceeds the model limit of 128000") while
 * 127999 succeeds, and `@ai-sdk/amazon-bedrock` sends
 * `maxTokens = maxOutputTokens + budgetTokens` for Anthropic `enabled` thinking.
 * `clampBedrockMaxOutputTokens` keeps the wire value under the ceiling; the
 * wire tests read the Converse body the SDK actually builds.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BedrockDriver, clampBedrockMaxOutputTokens } from "../drivers/bedrock";
import type { ChatParams } from "../types";

describe("clampBedrockMaxOutputTokens", () => {
	const anthropic = { isAnthropicModel: true };

	it("caps 128000 to 127999 under adaptive thinking", () => {
		expect(clampBedrockMaxOutputTokens(128_000, { type: "adaptive" }, anthropic)).toBe(127_999);
	});

	it("caps 128000 to 127999 with no reasoning and on non-Anthropic models", () => {
		expect(clampBedrockMaxOutputTokens(128_000, undefined, anthropic)).toBe(127_999);
		expect(clampBedrockMaxOutputTokens(128_000, undefined, { isAnthropicModel: false })).toBe(
			127_999,
		);
	});

	it("passes smaller values through unchanged", () => {
		for (const n of [1, 4096, 32_000, 64_000, 127_999]) {
			expect(clampBedrockMaxOutputTokens(n, { type: "adaptive" }, anthropic)).toBe(n);
			expect(clampBedrockMaxOutputTokens(n, undefined, { isAnthropicModel: false })).toBe(n);
		}
	});

	it("returns undefined when no positive max_tokens was requested", () => {
		expect(clampBedrockMaxOutputTokens(undefined, undefined, anthropic)).toBeUndefined();
		expect(clampBedrockMaxOutputTokens(0, undefined, anthropic)).toBeUndefined();
	});

	it("keeps maxTokens + budgetTokens at or under the ceiling for enabled thinking", () => {
		const reasoning = { type: "enabled" as const, budgetTokens: 16_000 };
		const out = clampBedrockMaxOutputTokens(128_000, reasoning, anthropic);
		expect(out).toBe(127_999 - 16_000);
		expect((out ?? 0) + 16_000).toBe(127_999);
	});

	it("leaves enabled thinking alone when the sum already fits", () => {
		const reasoning = { type: "enabled" as const, budgetTokens: 16_000 };
		expect(clampBedrockMaxOutputTokens(32_000, reasoning, anthropic)).toBe(32_000);
		expect(clampBedrockMaxOutputTokens(64_000, reasoning, anthropic)).toBe(64_000);
	});

	it("does not reduce for budgetTokens on non-Anthropic models (the SDK drops the budget)", () => {
		const reasoning = { type: "enabled" as const, budgetTokens: 16_000 };
		expect(clampBedrockMaxOutputTokens(120_000, reasoning, { isAnthropicModel: false })).toBe(
			120_000,
		);
	});

	it("floors the visible share at 1 when the budget alone fills the ceiling", () => {
		const reasoning = { type: "enabled" as const, budgetTokens: 200_000 };
		expect(clampBedrockMaxOutputTokens(64_000, reasoning, anthropic)).toBe(1);
	});

	it("does not shrink a request above 128000 when the model limit is unknown", () => {
		expect(clampBedrockMaxOutputTokens(200_000, undefined, anthropic)).toBe(200_000);
	});
});

describe("BedrockDriver Converse wire maxTokens", () => {
	const savedToken = process.env.AWS_BEARER_TOKEN_BEDROCK;
	beforeEach(() => {
		process.env.AWS_BEARER_TOKEN_BEDROCK = "test-token";
	});
	afterEach(() => {
		if (savedToken === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
		else process.env.AWS_BEARER_TOKEN_BEDROCK = savedToken;
	});

	async function captureInferenceConfig(
		model: string,
		params: Partial<ChatParams>,
	): Promise<{ maxTokens?: number; thinking?: unknown }> {
		let body: Record<string, unknown> | undefined;
		const fetchStub = (async (_url: unknown, init?: RequestInit) => {
			body = JSON.parse(String(init?.body ?? "{}"));
			return new Response(JSON.stringify({ message: "stub" }), {
				status: 400,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;
		const driver = new BedrockDriver({
			region: "us-east-1",
			model,
			contextWindow: 1_000_000,
			fetch: fetchStub,
		});
		try {
			for await (const _ of driver.chat({
				model,
				messages: [{ role: "user", content: "hi" }],
				...params,
			} as ChatParams)) {
				// drain
			}
		} catch {
			// The stub 400s; only the captured request body matters.
		}
		if (!body) throw new Error("no request captured");
		const inference = body.inferenceConfig as { maxTokens?: number } | undefined;
		const extra = body.additionalModelRequestFields as { thinking?: unknown } | undefined;
		return { maxTokens: inference?.maxTokens, thinking: extra?.thinking };
	}

	const sonnet = "us.anthropic.claude-sonnet-5-5";
	// Claude 4.7+ rejects `enabled` thinking (the driver upgrades it to adaptive),
	// so the budget_tokens clamping math is exercised on a 4.6 model.
	const sonnet46 = "us.anthropic.claude-sonnet-4-6";

	it("sends 127999, not 128000, for adaptive thinking at the advertised limit", async () => {
		const wire = await captureInferenceConfig(sonnet, {
			max_tokens: 128_000,
			thinking: { type: "adaptive" },
		});
		expect(wire.maxTokens).toBe(127_999);
	});

	it("passes 32000 and 64000 through unchanged", async () => {
		for (const max_tokens of [32_000, 64_000]) {
			const wire = await captureInferenceConfig(sonnet, {
				max_tokens,
				thinking: { type: "adaptive" },
			});
			expect(wire.maxTokens).toBe(max_tokens);
		}
	});

	it("keeps maxTokens under the ceiling after the SDK adds budget_tokens", async () => {
		const wire = await captureInferenceConfig(sonnet46, {
			max_tokens: 128_000,
			thinking: { type: "enabled", budget_tokens: 16_000 },
		});
		expect(wire.thinking).toEqual({ type: "enabled", budget_tokens: 16_000 });
		expect(wire.maxTokens).toBe(127_999);
	});

	it("leaves enabled thinking with room to spare at max_tokens + budget", async () => {
		const wire = await captureInferenceConfig(sonnet46, {
			max_tokens: 32_000,
			thinking: { type: "enabled", budget_tokens: 16_000 },
		});
		expect(wire.maxTokens).toBe(48_000);
	});

	it("sends adaptive thinking (no budget) when enabled is requested on Claude 5.5", async () => {
		const wire = await captureInferenceConfig(sonnet, {
			max_tokens: 128_000,
			thinking: { type: "enabled", budget_tokens: 16_000 },
		});
		expect(wire.thinking).toMatchObject({ type: "adaptive" });
		expect(wire.thinking).not.toHaveProperty("budget_tokens");
		expect(wire.maxTokens).toBe(127_999);
	});
});

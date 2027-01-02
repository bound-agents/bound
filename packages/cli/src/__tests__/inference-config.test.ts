/**
 * Regression tests for the ModelBackendsConfig → ModelRouter hand-off
 * performed by `initInference` in commands/start/inference.ts.
 *
 * Historical bug: `initInference` hand-picks fields from the
 * parsed schema to build the router's BackendConfig. The `thinking` field
 * was never copied, so even after the Zod schema was fixed to preserve
 * `thinking`, the router received `undefined` and extended thinking stayed
 * off. These tests lock the contract: anything the router reads (thinking,
 * price_per_m_* knobs, capabilities, etc.) must survive the hand-off.
 */

import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { createModelRouter, resolveTokenStorePath } from "@bound/llm";
import type { ModelBackendsConfig as SharedModelBackendsConfig } from "@bound/shared";
import { toRouterConfig } from "../commands/start/inference";

// Minimal, schema-shaped backend config. Using this literal form (rather
// than modelBackendsSchema.parse) keeps the test focused on the CLI
// mapping layer; schema preservation is covered in
// packages/shared/src/__tests__/config-schemas.test.ts.
function bedrockOpusWithThinking(): SharedModelBackendsConfig {
	return {
		backends: [
			{
				id: "opus",
				provider: "bedrock",
				model: "global.anthropic.claude-opus-4-7",
				region: "us-west-2",
				profile: "test-profile",
				context_window: 200000,
				price_per_m_input: 5,
				price_per_m_output: 25,
				thinking: { type: "enabled" },
			},
		],
		default: "opus",
	};
}

describe("toRouterConfig", () => {
	it("propagates `thinking` so router.getThinkingConfig() reports enabled", () => {
		const routerConfig = toRouterConfig(bedrockOpusWithThinking());
		const router = createModelRouter(routerConfig);

		const thinking = router.getThinkingConfig("opus");
		expect(thinking).toBeDefined();
		expect(thinking?.type).toBe("enabled");
		// When budget_tokens is omitted upstream, the router applies the
		// default budget (10000). The key assertion is "enabled", not the
		// specific number.
		expect(thinking?.budget_tokens).toBeGreaterThan(0);
	});

	it("propagates `thinking: { budget_tokens: 15000 }` with the custom budget", () => {
		const cfg = bedrockOpusWithThinking();
		cfg.backends[0].thinking = { type: "enabled", budget_tokens: 15000 };

		const router = createModelRouter(toRouterConfig(cfg));
		const thinking = router.getThinkingConfig("opus");
		expect(thinking?.type).toBe("enabled");
		expect(thinking?.budget_tokens).toBe(15000);
	});

	it("leaves thinking undefined on the router when not configured", () => {
		const cfg = bedrockOpusWithThinking();
		cfg.backends[0].thinking = undefined;

		const router = createModelRouter(toRouterConfig(cfg));
		expect(router.getThinkingConfig("opus")).toBeUndefined();
	});

	it("propagates `system_prompt_suffix` to the router", () => {
		const cfg = bedrockOpusWithThinking();
		cfg.backends[0].system_prompt_suffix = "Configured model only.";
		const router = createModelRouter(toRouterConfig(cfg));
		expect(router.getSystemPromptSuffix("opus")).toBe("Configured model only.");
	});

	it("propagates `max_output_tokens` so router.getMaxOutputTokens() returns it", () => {
		// Nova Pro caps at 10_000; without this hand-off an explicit
		// max_tokens above the ceiling lands at Bedrock and triggers
		// "max_tokens exceeds model limit of 10000". Locking in the
		// snake_case → camelCase copy here prevents silent regressions.
		const cfg: SharedModelBackendsConfig = {
			backends: [
				{
					id: "nova-pro",
					provider: "bedrock",
					model: "us.amazon.nova-pro-v1:0",
					region: "us-west-2",
					context_window: 300000,
					price_per_m_input: 0.8,
					price_per_m_output: 3.2,
					max_output_tokens: 8192,
				},
			],
			default: "nova-pro",
		};
		const router = createModelRouter(toRouterConfig(cfg));
		expect(router.getMaxOutputTokens("nova-pro")).toBe(8192);
	});

	it("leaves max_output_tokens undefined when not configured", () => {
		const router = createModelRouter(toRouterConfig(bedrockOpusWithThinking()));
		expect(router.getMaxOutputTokens("opus")).toBeUndefined();
	});

	it("propagates `connect_timeout_ms` → BackendConfig.connectTimeoutMs", () => {
		// connect_timeout_ms is consumed at driver construction (the logging
		// fetch's connect/TTFB deadline), not via a router getter — so the
		// hand-off seam to lock in is toRouterConfig's snake_case → camelCase
		// copy itself. Without it the deadline silently never reaches the fetch.
		const cfg: SharedModelBackendsConfig = {
			backends: [
				{
					id: "opus",
					provider: "bedrock",
					model: "us.anthropic.claude-opus-4-7",
					region: "us-west-2",
					context_window: 200000,
					price_per_m_input: 15,
					price_per_m_output: 75,
					connect_timeout_ms: 240000,
				},
			],
			default: "opus",
		};
		expect(toRouterConfig(cfg).backends[0].connectTimeoutMs).toBe(240000);
	});

	it("leaves connectTimeoutMs undefined when connect_timeout_ms is not configured", () => {
		expect(toRouterConfig(bedrockOpusWithThinking()).backends[0].connectTimeoutMs).toBeUndefined();
	});

	it("propagates `provider_mode` → BackendConfig.providerMode", () => {
		const cfg: SharedModelBackendsConfig = {
			backends: [
				{
					id: "mantle-sonnet",
					provider: "bedrock-mantle",
					provider_mode: "anthropic",
					model: "anthropic.claude-sonnet-5",
					region: "us-east-1",
					context_window: 200000,
					price_per_m_input: 3,
					price_per_m_output: 15,
				},
			],
			default: "mantle-sonnet",
		};
		expect(toRouterConfig(cfg).backends[0].providerMode).toBe("anthropic");
	});

	it("propagates token_store_path to BackendConfig.tokenStorePath", () => {
		const cfg: SharedModelBackendsConfig = {
			backends: [
				{
					id: "chatgpt",
					provider: "chatgpt-oauth",
					model: "gpt-5",
					context_window: 272000,
					price_per_m_input: 0,
					price_per_m_output: 0,
					token_store_path: "/Users/test/.config/bound/chatgpt-auth.json",
				},
			],
			default: "chatgpt",
		};
		expect(toRouterConfig(cfg).backends[0].tokenStorePath).toBe(
			"/Users/test/.config/bound/chatgpt-auth.json",
		);
	});

	it("resolves OAuth token store paths against configDir exactly as `bound login` writes them", () => {
		const cfg: SharedModelBackendsConfig = {
			backends: [
				{ id: "codex", provider: "chatgpt-oauth", price_per_m_input: 0, price_per_m_output: 0 },
				{ id: "copilot", provider: "github-copilot", price_per_m_input: 0, price_per_m_output: 0 },
				{
					id: "copilot-work",
					provider: "github-copilot",
					token_store_path: "copilot-work.json",
					price_per_m_input: 0,
					price_per_m_output: 0,
				},
				{
					id: "ollama",
					provider: "ollama",
					model: "llama3",
					context_window: 8192,
					token_store_path: "ignored.json",
				},
			],
			default: "codex",
		};
		const [codex, copilot, work, ollama] = toRouterConfig(cfg, "/srv/bound/cfg").backends;
		expect(codex.tokenStorePath).toBe(resolveTokenStorePath("/srv/bound/cfg", "chatgpt-oauth"));
		expect(codex.tokenStorePath).toBe(resolve("/srv/bound/cfg", "chatgpt-auth.json"));
		expect(copilot.tokenStorePath).toBe(resolve("/srv/bound/cfg", "copilot-auth.json"));
		// Relative paths resolve against configDir, not the process cwd.
		expect(work.tokenStorePath).toBe(resolve("/srv/bound/cfg", "copilot-work.json"));
		// Non-OAuth providers pass the raw value through untouched.
		expect(ollama.tokenStorePath).toBe("ignored.json");
		// Omitting configDir keeps the `bound login` default of "config".
		expect(toRouterConfig(cfg).backends[0].tokenStorePath).toBe(
			resolve("config", "chatgpt-auth.json"),
		);
	});

	it("ignores top-level `defaults.effort`: a backend without its own effort gets none", () => {
		const cfg: SharedModelBackendsConfig = {
			backends: [
				{ id: "a", provider: "bedrock", model: "m", region: "us-east-1", context_window: 200000 },
			],
			default: "a",
			defaults: { effort: "medium" },
		};
		const routerConfig = toRouterConfig(cfg);
		expect(routerConfig.backends[0].effort).toBeUndefined();
		expect(createModelRouter(routerConfig).getEffort("a")).toBeUndefined();
	});

	it("keeps a per-backend effort when `defaults.effort` is present", () => {
		const cfg: SharedModelBackendsConfig = {
			backends: [
				{
					id: "a",
					provider: "bedrock",
					model: "m",
					region: "us-east-1",
					context_window: 200000,
					effort: "high",
				},
			],
			default: "a",
			defaults: { effort: "medium" },
		};
		const router = createModelRouter(toRouterConfig(cfg));
		expect(router.getEffort("a")).toBe("high");
	});

	it("applies top-level `defaults.cache_ttl` only to a backend that sets no cache_ttl", () => {
		const cfg: SharedModelBackendsConfig = {
			backends: [
				{ id: "a", provider: "bedrock", model: "m", region: "us-east-1", context_window: 200000 },
				{
					id: "b",
					provider: "bedrock",
					model: "m2",
					region: "us-east-1",
					context_window: 200000,
					cache_ttl: "5m",
				},
			],
			default: "a",
			defaults: { cache_ttl: "1h" },
		};
		const router = createModelRouter(toRouterConfig(cfg));
		expect(router.getCacheTtl("a")).toBe("1h");
		expect(router.getCacheTtl("b")).toBe("5m");
	});

	it("leaves effort/cache_ttl untouched when no `defaults` block is present", () => {
		const router = createModelRouter(toRouterConfig(bedrockOpusWithThinking()));
		expect(router.getEffort("opus")).toBeUndefined();
	});
	it("propagates `logical_model` so local hint resolution matches the pin", () => {
		const cfg = bedrockOpusWithThinking();
		(cfg.backends[0] as Record<string, unknown>).logical_model = "opus-pin";
		const routerConfig = toRouterConfig(cfg);
		expect(routerConfig.backends[0].logicalModel).toBe("opus-pin");
		expect(createModelRouter(routerConfig).resolveLocalBackendIdForHint("opus-pin")).toBe("opus");
	});

	it("preserves omitted `model` on self-configuring namespace entries so the router builds readiness drivers", () => {
		const cfg: SharedModelBackendsConfig = {
			backends: [
				{ id: "bedrock-main", provider: "bedrock", region: "us-east-1", profile: "p" },
				{ id: "mantle-main", provider: "bedrock-mantle", region: "us-east-1", profile: "p" },
			],
			default: "bedrock-main",
		};
		const routerConfig = toRouterConfig(cfg);
		expect(routerConfig.backends[0].model).toBeUndefined();
		expect(routerConfig.backends[1].model).toBeUndefined();

		const router = createModelRouter(routerConfig, { siteId: "site-a" });
		const readinessIds = router
			.getReadinessBackends()
			.map((b) => b.id)
			.sort();
		expect(readinessIds).toEqual(["bedrock-main", "mantle-main"]);
		expect(router.isNotReady("bedrock-main")).toBe(true);
		expect(router.isNotReady("mantle-main")).toBe(true);
	});
});

describe("toRouterConfig model_overrides vision and pricing", () => {
	function namespaceWith(
		overrides: Record<string, Record<string, unknown>>,
	): SharedModelBackendsConfig {
		return {
			backends: [
				{
					id: "bedrock-main",
					provider: "bedrock",
					region: "us-east-1",
					model_overrides: overrides,
				},
			],
			default: "bedrock-main",
		} as SharedModelBackendsConfig;
	}

	it("carries an explicit vision false and true, and leaves an omitted vision undefined", () => {
		const ov = toRouterConfig(
			namespaceWith({ off: { vision: false }, on: { vision: true }, unset: { effort: "low" } }),
		).backends[0].modelOverrides;
		expect(ov?.off?.vision).toBe(false);
		expect(ov?.on?.vision).toBe(true);
		expect(ov?.unset?.vision).toBeUndefined();
		expect(ov?.unset && "vision" in ov.unset ? ov.unset.vision : undefined).toBeUndefined();
	});

	it("keeps explicit zero prices and leaves omitted components undefined", () => {
		const ov = toRouterConfig(
			namespaceWith({
				free: {
					price_per_m_input: 0,
					price_per_m_output: 0,
					price_per_m_cache_read: 0,
					price_per_m_cache_write: 0,
					price_per_m_cache_write_1h: 0,
				},
				partial: { price_per_m_output: 7 },
			}),
		).backends[0].modelOverrides;
		expect(ov?.free).toMatchObject({
			pricePerMInput: 0,
			pricePerMOutput: 0,
			pricePerMCacheRead: 0,
			pricePerMCacheWrite: 0,
			pricePerMCacheWrite1h: 0,
		});
		expect(ov?.partial?.pricePerMOutput).toBe(7);
		expect(ov?.partial?.pricePerMInput).toBeUndefined();
		expect(ov?.partial?.pricePerMCacheRead).toBeUndefined();
		expect(ov?.partial?.pricePerMCacheWrite).toBeUndefined();
		expect(ov?.partial?.pricePerMCacheWrite1h).toBeUndefined();
	});
});

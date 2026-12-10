/**
 * Layered metadata resolution + `field_sources` (slice 6, R-MC2/R-MC3/R-MC4,
 * 2026-11-21-model-catalog.md §3). Pure merge of three layers in strict
 * precedence — local config overrides (1) > live provider discovery (2) >
 * `models.dev` cache (3) — recording the winning source per field and gating a
 * backend as unready when `max_context` is absent from all three layers.
 */

import { describe, expect, it } from "bun:test";
import type { MetadataLayer } from "./resolve-metadata";
import { resolveModelMetadata } from "./resolve-metadata";

const providerModelId = "claude-opus-4";

describe("resolveModelMetadata", () => {
	it("resolves family by layer precedence and omits it when no layer states one (#568)", () => {
		const fromRegistry = resolveModelMetadata({
			providerModelId,
			config: {},
			provider: {},
			modelsDev: { family: "claude-opus" },
		}).metadata;
		expect(fromRegistry.family).toBe("claude-opus");
		expect(fromRegistry.field_sources.family).toBe("models_dev");
		const fromConfig = resolveModelMetadata({
			providerModelId,
			config: { family: "custom" },
			provider: {},
			modelsDev: { family: "claude-opus" },
		}).metadata;
		expect(fromConfig.family).toBe("custom");
		const none = resolveModelMetadata({ providerModelId, config: {}, provider: {}, modelsDev: {} });
		expect("family" in none.metadata).toBe(false);
	});

	it("keeps a published context tier even when there is no base rate", () => {
		const tiers = [{ threshold: 100, input_per_m: 2 }];
		const base = resolveModelMetadata({
			providerModelId: "m",
			provider: {},
			modelsDev: { pricing: { tiers } },
			config: {},
		}).metadata;
		expect(base.pricing?.tiers).toEqual(tiers);
		expect(base.field_sources["pricing.tiers"]).toBe("models_dev");
	});

	it("treats explicit empty lists as replacements for inherited tiers and fallback targets", () => {
		const provider = {
			pricing: { tiers: [{ threshold: 100, input_per_m: 2 }] },
			allowed_fallback_models: ["target"],
		};
		const override = resolveModelMetadata({
			providerModelId: "m",
			provider,
			modelsDev: {},
			config: { pricing: { tiers: [] }, allowed_fallback_models: [] },
		}).metadata;
		expect(override.pricing?.tiers).toEqual([]);
		expect(override.field_sources["pricing.tiers"]).toBe("config");
		expect(override.allowed_fallback_models).toEqual([]);
		expect(override.field_sources.allowed_fallback_models).toBe("config");
	});

	describe("precedence (R-MC2 / acceptance: precedence order)", () => {
		it("local config overrides live provider metadata for a shared field", () => {
			const config: MetadataLayer = { capabilities: { max_context: 100 } };
			const provider: MetadataLayer = { capabilities: { max_context: 200 } };
			const modelsDev: MetadataLayer = { capabilities: { max_context: 300 } };
			const r = resolveModelMetadata({ providerModelId, config, provider, modelsDev });
			expect(r.metadata.capabilities.max_context).toBe(100);
			expect(r.metadata.field_sources.max_context).toBe("config");
		});

		it("live provider metadata overrides models.dev for a shared field", () => {
			const provider: MetadataLayer = { capabilities: { max_context: 200 } };
			const modelsDev: MetadataLayer = { capabilities: { max_context: 300 } };
			const r = resolveModelMetadata({ providerModelId, config: {}, provider, modelsDev });
			expect(r.metadata.capabilities.max_context).toBe(200);
			expect(r.metadata.field_sources.max_context).toBe("provider");
		});

		it("models.dev fills only fields unset by config and provider", () => {
			const config: MetadataLayer = { capabilities: { max_context: 100 } };
			const provider: MetadataLayer = { max_output_tokens: 8000 };
			const modelsDev: MetadataLayer = {
				capabilities: { max_context: 999, vision: true },
				pricing: { input_per_m: 3 },
			};
			const r = resolveModelMetadata({ providerModelId, config, provider, modelsDev });
			// config wins max_context; provider wins max_output_tokens; models.dev
			// only fills vision + pricing which neither higher layer set.
			expect(r.metadata.capabilities.max_context).toBe(100);
			expect(r.metadata.field_sources.max_context).toBe("config");
			expect(r.metadata.max_output_tokens).toBe(8000);
			expect(r.metadata.field_sources.max_output_tokens).toBe("provider");
			expect(r.metadata.capabilities.vision).toBe(true);
			expect(r.metadata.field_sources.vision).toBe("models_dev");
			expect(r.metadata.pricing?.input_per_m).toBe(3);
			expect(r.metadata.field_sources["pricing.input_per_m"]).toBe("models_dev");
		});
	});

	describe("field_sources provenance", () => {
		it("records a source for every resolved field across layers", () => {
			const config: MetadataLayer = { capabilities: { max_context: 100, tool_use: true } };
			const provider: MetadataLayer = {
				capabilities: { vision: true },
				pricing: { input_per_m: 3, output_per_m: 15 },
			};
			const modelsDev: MetadataLayer = { vendor: "anthropic" };
			const r = resolveModelMetadata({ providerModelId, config, provider, modelsDev });
			expect(r.metadata.field_sources.max_context).toBe("config");
			expect(r.metadata.field_sources.tool_use).toBe("config");
			expect(r.metadata.field_sources.vision).toBe("provider");
			expect(r.metadata.field_sources["pricing.input_per_m"]).toBe("provider");
			expect(r.metadata.field_sources.vendor).toBe("models_dev");
		});

		it("resolves the reasoning capability by precedence and records its source", () => {
			// Provider discovery supplies reasoning; models.dev also has a (losing) one.
			const provider: MetadataLayer = {
				capabilities: {
					max_context: 200,
					reasoning: { supported: true, adaptive: true, effort_values: ["low", "high"] },
				},
			};
			const modelsDev: MetadataLayer = {
				capabilities: { reasoning: { supported: true, toggle: true } },
			};
			const r = resolveModelMetadata({ providerModelId, config: {}, provider, modelsDev });
			expect(r.metadata.capabilities.reasoning).toEqual({
				supported: true,
				adaptive: true,
				effort_values: ["low", "high"],
			});
			expect(r.metadata.field_sources.reasoning).toBe("provider");
		});

		it("falls back to the models.dev reasoning capability when the provider has none", () => {
			const provider: MetadataLayer = { capabilities: { max_context: 200 } };
			const modelsDev: MetadataLayer = {
				capabilities: { reasoning: { supported: true, toggle: true } },
			};
			const r = resolveModelMetadata({ providerModelId, config: {}, provider, modelsDev });
			expect(r.metadata.capabilities.reasoning).toEqual({ supported: true, toggle: true });
			expect(r.metadata.field_sources.reasoning).toBe("models_dev");
		});

		it("carries provider-published allowed_fallback_models through", () => {
			const provider: MetadataLayer = {
				capabilities: { max_context: 200 },
				allowed_fallback_models: ["claude-sonnet-4", "claude-haiku-4"],
			};
			const r = resolveModelMetadata({ providerModelId, config: {}, provider, modelsDev: {} });
			expect(r.metadata.allowed_fallback_models).toEqual(["claude-sonnet-4", "claude-haiku-4"]);
			expect(r.metadata.field_sources.allowed_fallback_models).toBe("provider");
		});

		it("resolves display_name config > models.dev > provider > provider_model_id fallback", () => {
			// Config override wins over models.dev and provider.
			const cfg = resolveModelMetadata({
				providerModelId: "claude-opus-4",
				config: { display_name: "Custom Opus", capabilities: { max_context: 200 } },
				provider: { display_name: "Provider Opus" },
				modelsDev: { display_name: "models.dev Opus" },
			});
			expect(cfg.metadata.display_name).toBe("Custom Opus");
			expect(cfg.metadata.field_sources.display_name).toBe("config");

			// models.dev wins over provider so naming stays uniform across providers.
			const a = resolveModelMetadata({
				providerModelId: "claude-opus-4",
				config: {},
				provider: { display_name: "Provider Opus", capabilities: { max_context: 200 } },
				modelsDev: { display_name: "models.dev Opus" },
			});
			expect(a.metadata.display_name).toBe("models.dev Opus");
			expect(a.metadata.field_sources.display_name).toBe("models_dev");

			// Provider-published display name fills in when models.dev has none.
			const b = resolveModelMetadata({
				providerModelId: "mistral.mistral-large-2402-v1:0",
				config: {},
				provider: { display_name: "Mistral Large (24.02)", capabilities: { max_context: 200 } },
				modelsDev: {},
			});
			expect(b.metadata.display_name).toBe("Mistral Large (24.02)");
			expect(b.metadata.field_sources.display_name).toBe("provider");

			// Neither layer supplies one → the provider model id verbatim (dots intact),
			// tagged driver_default so the UI never shows an invented string.
			const c = resolveModelMetadata({
				providerModelId: "openai.gpt-6.1-sol",
				config: {},
				provider: { capabilities: { max_context: 200 } },
				modelsDev: {},
			});
			expect(c.metadata.display_name).toBe("openai.gpt-6.1-sol");
			expect(c.metadata.field_sources.display_name).toBe("driver_default");
		});
	});

	describe("completeness gate (R-MC4)", () => {
		it("is ready when max_context comes from any single layer", () => {
			expect(
				resolveModelMetadata({
					providerModelId,
					config: { capabilities: { max_context: 100 } },
					provider: {},
					modelsDev: {},
				}).ready,
			).toBe(true);
			expect(
				resolveModelMetadata({
					providerModelId,
					config: {},
					provider: { capabilities: { max_context: 200 } },
					modelsDev: {},
				}).ready,
			).toBe(true);
			expect(
				resolveModelMetadata({
					providerModelId,
					config: {},
					provider: {},
					modelsDev: { capabilities: { max_context: 300 } },
				}).ready,
			).toBe(true);
		});

		it("is unready with a config gap when max_context is absent from all three layers", () => {
			const r = resolveModelMetadata({
				providerModelId,
				config: { capabilities: { vision: true } },
				provider: { pricing: { input_per_m: 3 } },
				modelsDev: { vendor: "anthropic" },
			});
			expect(r.ready).toBe(false);
			expect(r.metadata.capabilities.max_context).toBeUndefined();
			expect(r.configGap).toContain("max_context");
		});
	});

	describe("logical_model carry-through", () => {
		it("records logical_model from config when present", () => {
			const r = resolveModelMetadata({
				providerModelId,
				config: { logical_model: "opus", capabilities: { max_context: 100 } },
				provider: {},
				modelsDev: {},
			});
			expect(r.metadata.logical_model).toBe("opus");
			expect(r.metadata.field_sources.logical_model).toBe("config");
		});

		it("defaults logical_model to null (grouping is resolved separately)", () => {
			const r = resolveModelMetadata({
				providerModelId,
				config: { capabilities: { max_context: 100 } },
				provider: {},
				modelsDev: {},
			});
			expect(r.metadata.logical_model).toBeNull();
		});
	});
});

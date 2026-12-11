/**
 * Layered metadata resolution + `field_sources` (R-MC2/R-MC3/R-MC4,
 * 2026-11-21-model-catalog.md §3).
 *
 * PURE merge layer: given the three metadata inputs for one backend — local
 * `model_backends` config overrides, live provider discovery, and the cached
 * `models.dev` snapshot — it produces the effective `ModelMetadata` and records
 * the winning `field_sources` provenance per field. It owns NOTHING about where
 * the three layers come from (discovery hooks, cache IO) or how the result is
 * advertised; those wire into it. Branching is structural, never on specific
 * model names (R-MC1).
 *
 * Precedence (highest wins per field): config (1) > provider (2) > models.dev (3).
 * A backend stays unready (R-MC4) when `capabilities.max_context` is absent from
 * all three layers — it is never dispatched on a guessed window.
 */

/** Source of a resolved metadata field, recorded for operator inspection. */
export type FieldSource = "config" | "provider" | "models_dev" | "driver_default";

/**
 * Published reasoning metadata for one model, derived structurally from a
 * provider discovery layer or `models.dev` `reasoning_options` (catalog §3.1).
 * It records only what a source states, never a model-ID assumption:
 *
 * - `supported` — the `reasoning` boolean. `false` means the source asserts the
 *   model does no reasoning; absence of the whole object means no source spoke.
 * - `toggle` — the source advertises an on/off reasoning switch
 *   (`reasoning_options` entry `{type:"toggle"}`).
 * - `effort_values` — the published effort ladder in registry order
 *   (`reasoning_options` entry `{type:"effort", values:[...]}`).
 * - `adaptive` — the source advertises model-controlled adaptive thinking.
 *   Today only GitHub Copilot's catalog publishes this (`supports.adaptive_thinking`);
 *   `models.dev` never does, so a driver that needs it for a non-Copilot route
 *   must fall back to its own protocol rules or report the gap.
 */
export interface ResolvedReasoning {
	supported: boolean;
	toggle?: boolean;
	effort_values?: string[];
	adaptive?: boolean;
}

export interface ResolvedCapabilities {
	streaming?: boolean;
	tool_use?: boolean;
	system_prompt?: boolean;
	prompt_caching?: boolean;
	vision?: boolean;
	extended_thinking?: boolean;
	/**
	 * Structured reasoning metadata derived from provider discovery or `models.dev`
	 * `reasoning_options` (catalog §3.1). Records published facts only — never a
	 * model-ID lookup. `supported` is the `reasoning` boolean; `toggle` means the
	 * provider advertises an on/off reasoning switch; `effort_values` is the
	 * published effort ladder in registry order; `adaptive` means the provider
	 * advertises model-controlled adaptive thinking (today only GitHub Copilot's
	 * `supports.adaptive_thinking`). A driver derives its reasoning request from
	 * these fields plus its own protocol rules.
	 */
	reasoning?: ResolvedReasoning;
	max_context?: number;
	/**
	 * Output modality the provider published for this model (`decision` for a
	 * System One evaluator). Absent means `chat`.
	 */
	modality?: "chat" | "decision";
}

/**
 * A context-based pricing tier (catalog §3). `models.dev` carries
 * these as `cost.tiers[]`, each with its own four per-M prices and a
 * `tier: {type: "context", size: N}`. `threshold` is that `size`: the tier
 * applies to a turn whose request size (input + cache_read + cache_write tokens)
 * STRICTLY EXCEEDS it. Tiers are sorted ascending by threshold.
 */
export interface PricingTier {
	threshold: number;
	input_per_m?: number;
	output_per_m?: number;
	cache_read_per_m?: number;
	cache_write_5m_per_m?: number;
	cache_write_1h_per_m?: number;
}

export interface ResolvedPricing {
	input_per_m?: number;
	output_per_m?: number;
	cache_read_per_m?: number;
	cache_write_5m_per_m?: number;
	cache_write_1h_per_m?: number;
	/**
	 * Context-based price tiers above the base rate, ascending by `threshold`.
	 * Absent when the entry has no context tiers. The base `*_per_m` fields apply
	 * at or below the lowest threshold.
	 */
	tiers?: PricingTier[];
}

/**
 * Effective metadata shape (spec §3.1). `field_sources` is keyed by the flat
 * field name for scalars/capabilities (`max_context`, `vision`, `vendor`,
 * `logical_model`, `max_output_tokens`, `allowed_fallback_models`) and by a
 * dotted `pricing.<field>` for each pricing component.
 */
export interface ModelMetadata {
	provider_model_id: string;
	logical_model: string | null;
	vendor: string | null;
	/**
	 * User-facing model name (spec §2.1, "internal identifiers stay internal").
	 * Config override > `models.dev` name > provider-published display name > the
	 * provider model id verbatim (version dots intact). Never a grouping key or RouteId.
	 */
	display_name: string;
	/**
	 * Model family (`claude-opus`, `gpt`, `gemini-flash`, …), from the highest
	 * layer that states one — in practice `models.dev`'s `family`. Seeds the
	 * cluster's default model groups (#568). Absent when no layer publishes it.
	 */
	family?: string;
	capabilities: ResolvedCapabilities;
	max_output_tokens?: number;
	pricing?: ResolvedPricing;
	allowed_fallback_models?: string[];
	field_sources: Record<string, FieldSource>;
}

/**
 * One layer's contribution. Every field optional; a layer that does not know a
 * field simply omits it and the next-lower layer fills it. `logical_model` is
 * only meaningfully set by the config layer here — provider/models.dev never
 * assert a logical grouping (that is resolved by the grouping pass, §6).
 */
export interface MetadataLayer {
	logical_model?: string | null;
	vendor?: string | null;
	/** Provider-published or registry display name for this layer, when it supplies one. */
	display_name?: string;
	/** Model family this layer asserts (`models.dev` `family`). */
	family?: string;
	capabilities?: ResolvedCapabilities;
	max_output_tokens?: number;
	pricing?: ResolvedPricing;
	allowed_fallback_models?: string[];
}

export interface ResolveMetadataArgs {
	providerModelId: string;
	config: MetadataLayer;
	provider: MetadataLayer;
	modelsDev: MetadataLayer;
}

export interface ResolveMetadataResult {
	metadata: ModelMetadata;
	/** False when `capabilities.max_context` is unresolved across all layers (R-MC4). */
	ready: boolean;
	/** Human-readable gap when `ready` is false; empty string otherwise. */
	configGap: string;
}

const CAPABILITY_KEYS: Array<keyof ResolvedCapabilities> = [
	"streaming",
	"tool_use",
	"system_prompt",
	"prompt_caching",
	"vision",
	"extended_thinking",
	"reasoning",
	"max_context",
];

const PRICING_KEYS: Array<keyof ResolvedPricing> = [
	"input_per_m",
	"output_per_m",
	"cache_read_per_m",
	"cache_write_5m_per_m",
	"cache_write_1h_per_m",
	"tiers",
];

/** Ordered layers, highest precedence first, paired with their source tag. */
function orderedLayers(args: ResolveMetadataArgs): Array<[MetadataLayer, FieldSource]> {
	return [
		[args.config, "config"],
		[args.provider, "provider"],
		[args.modelsDev, "models_dev"],
	];
}

/**
 * Resolve the effective metadata by merging the three layers in strict
 * precedence and recording provenance for each field that any layer supplied.
 */
export function resolveModelMetadata(args: ResolveMetadataArgs): ResolveMetadataResult {
	const layers = orderedLayers(args);
	const field_sources: Record<string, FieldSource> = {};
	const capabilities: ResolvedCapabilities = {};
	const pricing: ResolvedPricing = {};

	// Capabilities: first layer (highest precedence) that defines each key wins.
	for (const key of CAPABILITY_KEYS) {
		for (const [layer, source] of layers) {
			const v = layer.capabilities?.[key];
			if (v !== undefined) {
				// biome-ignore lint/suspicious/noExplicitAny: homogeneous capability-key copy
				(capabilities as any)[key] = v;
				field_sources[key] = source;
				break;
			}
		}
	}

	// Pricing components: same per-field precedence, recorded as `pricing.<key>`.
	for (const key of PRICING_KEYS) {
		for (const [layer, source] of layers) {
			const v = layer.pricing?.[key];
			if (v !== undefined) {
				// biome-ignore lint/suspicious/noExplicitAny: homogeneous pricing-key copy
				(pricing as any)[key] = v;
				field_sources[`pricing.${key}`] = source;
				break;
			}
		}
	}

	// Scalar fields.
	let max_output_tokens: number | undefined;
	for (const [layer, source] of layers) {
		if (layer.max_output_tokens !== undefined) {
			max_output_tokens = layer.max_output_tokens;
			field_sources.max_output_tokens = source;
			break;
		}
	}

	let vendor: string | null = null;
	for (const [layer, source] of layers) {
		if (layer.vendor !== undefined && layer.vendor !== null) {
			vendor = layer.vendor;
			field_sources.vendor = source;
			break;
		}
	}

	// logical_model: only the config layer asserts a grouping here; the grouping
	// pass (§6) resolves alias/normalization precedence separately. Default null.
	let logical_model: string | null = null;
	if (args.config.logical_model !== undefined && args.config.logical_model !== null) {
		logical_model = args.config.logical_model;
		field_sources.logical_model = "config";
	}

	// allowed_fallback_models: provider-published only (catalog §4.1). Config may
	// also carry it; precedence config > provider.
	let allowed_fallback_models: string[] | undefined;
	for (const [layer, source] of layers) {
		if (layer.allowed_fallback_models !== undefined) {
			allowed_fallback_models = layer.allowed_fallback_models;
			field_sources.allowed_fallback_models = source;
			break;
		}
	}

	// display_name: user-facing name (spec §2.1). Config override > models.dev
	// name > provider-published name > the provider model id verbatim (version
	// dots intact). Provider names only fill in gaps missing from models.dev so
	// naming stays uniform across providers. The final fallback is tagged
	// `driver_default` so the UI never shows an invented string and provenance
	// stays honest about where the name came from.
	const displayNameLayers: Array<[MetadataLayer, FieldSource]> = [
		[args.config, "config"],
		[args.modelsDev, "models_dev"],
		[args.provider, "provider"],
	];
	let display_name = args.providerModelId;
	field_sources.display_name = "driver_default";
	for (const [layer, source] of displayNameLayers) {
		if (layer.display_name !== undefined && layer.display_name.length > 0) {
			display_name = layer.display_name;
			field_sources.display_name = source;
			break;
		}
	}

	let family: string | undefined;
	for (const [layer, source] of layers) {
		if (layer.family !== undefined && layer.family.length > 0) {
			family = layer.family;
			field_sources.family = source;
			break;
		}
	}

	const metadata: ModelMetadata = {
		provider_model_id: args.providerModelId,
		logical_model,
		vendor,
		display_name,
		...(family !== undefined ? { family } : {}),
		capabilities,
		max_output_tokens,
		pricing: Object.keys(pricing).length > 0 ? pricing : undefined,
		allowed_fallback_models,
		field_sources,
	};

	const ready = capabilities.max_context !== undefined;
	const configGap = ready
		? ""
		: `${args.providerModelId}: max_context is unresolved across local config, provider discovery, and models.dev — set context_window in model_backends to make this route ready`;

	return { metadata, ready, configGap };
}

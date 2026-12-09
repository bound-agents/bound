import { expect, test } from "bun:test";
import fc from "fast-check";
import { indexModelsDevSnapshot } from "./models-dev-cache";
import { modelsDevNamespaceFor, normalizeModelKey } from "./normalize";
import { resolveCatalog } from "./resolve-catalog";
import { type MetadataLayer, resolveModelMetadata } from "./resolve-metadata";

const keys = fc.constantFrom("0", "1", "-1", "", "__proto__", "a:b", "a/b", "a.b");
const digit = fc.integer({ min: 0, max: 9 });
test("normalization folds every version separator and preserves opaque tags", () => {
	fc.assert(
		fc.property(
			fc.array(digit, { minLength: 1, maxLength: 5 }),
			keys,
			keys,
			(parts, tag, unknownProvider) => {
				const canonical = `gpt-${parts.join("-")}`;
				expect(normalizeModelKey("bedrock", `us.newvendor.gpt-${parts.join(".")}-v1:0`)).toEqual({
					key: canonical,
					recognizedNamespace: true,
				});
				expect(modelsDevNamespaceFor(unknownProvider)).toBeUndefined();
				expect(normalizeModelKey(unknownProvider, tag)).toEqual({
					key: tag,
					recognizedNamespace: false,
				});
			},
		),
		{ numRuns: 80 },
	);
});

const layer = fc.record(
	{
		display_name: keys,
		capabilities: fc.record(
			{ max_context: fc.integer({ min: 1, max: 100 }), vision: fc.boolean() },
			{ requiredKeys: [] },
		),
		pricing: fc.record(
			{
				input_per_m: digit,
				tiers: fc.array(fc.record({ threshold: fc.constant(100), input_per_m: digit }), {
					maxLength: 1,
				}),
			},
			{ requiredKeys: [] },
		),
		allowed_fallback_models: fc.array(keys, { maxLength: 2 }),
	},
	{ requiredKeys: [] },
);

test("metadata overlays only supplied fields, preserving empty replacements and provenance", () => {
	fc.assert(
		fc.property(layer, layer, layer, keys, (modelsDev, provider, config, modelId) => {
			const layers = { models_dev: modelsDev, provider, config };
			const expected = new Map<string, { value: unknown; source: string }>();
			// Low-to-high fold: write each supplied field, including false, 0 and [].
			for (const [source, data] of Object.entries(layers)) {
				for (const [key, value] of Object.entries({
					...data.capabilities,
					...Object.fromEntries(
						Object.entries(data.pricing ?? {}).map(([key, value]) => [`pricing.${key}`, value]),
					),
					allowed_fallback_models: data.allowed_fallback_models,
				})) {
					if (value !== undefined) expected.set(key, { value, source });
				}
			}
			for (const source of ["provider", "models_dev", "config"] as const) {
				const value = layers[source].display_name;
				if (value) expected.set("display_name", { value, source });
			}
			if (!expected.has("display_name"))
				expected.set("display_name", { value: modelId, source: "driver_default" });
			const { metadata, ready } = resolveModelMetadata({
				providerModelId: modelId,
				config,
				provider,
				modelsDev,
			});
			const actual = Object.fromEntries(
				Object.entries({
					...metadata.capabilities,
					...Object.fromEntries(
						Object.entries(metadata.pricing ?? {}).map(([key, value]) => [`pricing.${key}`, value]),
					),
					allowed_fallback_models: metadata.allowed_fallback_models,
					display_name: metadata.display_name,
				}).filter(([, value]) => value !== undefined),
			);
			expect(actual).toEqual(
				Object.fromEntries(Array.from(expected, ([key, field]) => [key, field.value])),
			);
			expect(metadata.field_sources).toEqual(
				Object.fromEntries(Array.from(expected, ([key, field]) => [key, field.source])),
			);
			expect(ready).toBe(expected.has("max_context"));
		}),
		{ numRuns: 100 },
	);
});

test("raw aliases are provider scoped; only winning explicit groups seed a second backend", () => {
	const override = fc.oneof(keys, fc.constantFrom(null, undefined));
	fc.assert(
		fc.property(
			override,
			override,
			fc.boolean(),
			fc.boolean(),
			keys,
			(alias, config, listed, reverse, tag) => {
				const raw = `gpt-1.0:${tag}:0`;
				const canonical = `gpt-1-0:${tag}`;
				const logical = (v: string | null | undefined) => (v === "1" ? canonical : v);
				const a = {
					backendId: "0",
					provider: "anthropic",
					providerModelId: raw,
					config: { logical_model: logical(config) },
					discovery: [],
				};
				const b = {
					backendId: "1",
					provider: "github-copilot",
					providerModelId: raw,
					config: {},
					discovery: [],
				};
				const aliases = new Map<string, string | null>();
				const aliased = logical(alias);
				if (aliased !== undefined) aliases.set(`anthropic:${raw}`, aliased);
				const modelsDev = new Map<string, MetadataLayer>(listed ? [[canonical, {}]] : []);
				const winningConfig = logical(config) ?? undefined;
				const winner = aliased !== undefined ? aliased : winningConfig;
				const aGroup = winner !== undefined ? winner : listed ? canonical : null;
				const bGroup = listed || winner === canonical ? canonical : null;
				const result = resolveCatalog({ aliases, modelsDev, backends: reverse ? [b, a] : [a, b] });
				const first = result.get("0");
				const second = result.get("1");
				expect(first?.logicalModel).toBe(aGroup);
				expect(first?.metadata.logical_model).toBe(aGroup);
				expect(first?.groupingSource).toBe(
					aliased !== undefined
						? "alias"
						: winningConfig !== undefined
							? "config"
							: listed
								? "normalization"
								: "unassigned",
				);
				expect(first?.metadata.field_sources.logical_model).toBe(
					winner != null ? "config" : undefined,
				);
				expect(second?.logicalModel).toBe(bGroup);
			},
		),
		{ numRuns: 140 },
	);
});

test("raw registry collisions prefer exact callable, exact raw, canonical, then fixed aggregator precedence", () => {
	const namespaces = ["openrouter", "vercel", "kilo", "amazon-bedrock", "other"] as const;
	fc.assert(
		fc.property(
			fc.shuffledSubarray([...namespaces]),
			fc.boolean(),
			fc.boolean(),
			digit,
			(names, callableListed, bareListed, version) => {
				const family = `gpt-${version}`;
				const bare = `newvendor.${family}`;
				const callable = `global.${bare}`;
				const rows = {
					openrouter: {
						[`newvendor/${family}`]: { limit: { context: 100 }, cost: { input: 100 } },
					},
					vercel: { [`newvendor/${family}`]: { limit: { context: 200 }, cost: { input: 200 } } },
					kilo: { [`newvendor/${family}`]: { limit: { context: 300 }, cost: { input: 300 } } },
					"amazon-bedrock": {
						...(bareListed && { [bare]: { limit: { context: 400 }, cost: { input: 400 } } }),
						...(callableListed && {
							[callable]: { limit: { context: 500 }, cost: { input: 500 } },
						}),
					},
					other: { [family]: { limit: { context: 600 }, cost: { input: 600 } } },
				};
				const raw: unknown = JSON.parse(
					JSON.stringify(Object.fromEntries(names.map((name) => [name, { models: rows[name] }]))),
				);
				const catalog = resolveCatalog({
					modelsDev: indexModelsDevSnapshot(raw),
					aliases: new Map(),
					backends: [
						{
							backendId: "0",
							provider: "bedrock",
							providerModelId: bare,
							callableId: callable,
							config: {},
							discovery: [],
						},
					],
				});
				const bedrock = names.includes("amazon-bedrock");
				const native =
					bedrock && callableListed
						? 500
						: bedrock && bareListed
							? 400
							: names.includes("other")
								? 600
								: undefined;
				const alias = names.includes("openrouter")
					? 100
					: names.includes("vercel")
						? 200
						: names.includes("kilo")
							? 300
							: undefined;
				const backend = catalog.get("0");
				expect(backend?.metadata.capabilities.max_context).toBe(native ?? alias);
				expect(backend?.metadata.pricing?.input_per_m).toBe(native);
				expect(backend?.logicalModel).toBe(native === undefined ? null : family);
			},
		),
		{ numRuns: 85 },
	);
});

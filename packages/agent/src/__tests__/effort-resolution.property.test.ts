import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema, insertRow, updateRow } from "@bound/core";
import { DEFAULT_BACKEND_CAPABILITIES, ModelRouter } from "@bound/llm";
import { ROUTING_MODEL_EFFORTS_KEY } from "@bound/shared";
import fc from "fast-check";
import { resolveRuntimeEffort } from "../effort-resolution";

const vocabulary = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const level = fc.constantFrom(...vocabulary);
const model = fc.constantFrom("0", "1", "-1", "__proto__", "constructor", "key|:x");
const choices = fc.constantFrom(...vocabulary, "", "turbo");
const raw = fc.oneof(
	choices.map((value) => JSON.stringify(value)),
	fc.constantFrom("{", "[]", "0", "null", ""),
);
const operations = fc.record({
	request: fc.option(choices, { nil: undefined }),
	cluster: raw,
	modelValue: fc.oneof(choices, fc.integer({ min: 0, max: 2 })),
	mode: fc.constantFrom("replace", "clear", "delete", "malformed"),
});

// A stale `routing.default_effort` row (no longer read) is written with random
// values on every step to prove it never contributes an effort.
const STALE_DEFAULT_EFFORT_KEY = "routing.default_effort";

it("selects the first valid scope, then clamps to the nearest catalog effort", () => {
	fc.assert(
		fc.property(
			model,
			level,
			fc.shuffledSubarray([...vocabulary]),
			fc.boolean(),
			fc.boolean(),
			fc.array(operations, { minLength: 3, maxLength: 12 }),
			(logicalModel, fallback, ladder, toolThinking, supported, ops) => {
				using db = new Database(":memory:");
				applySchema(db);
				const router = new ModelRouter(
					new Map([
						[
							"backend",
							{
								async *chat() {
									yield { type: "text", content: "ok" } as const;
								},
								capabilities: () => ({ ...DEFAULT_BACKEND_CAPABILITIES, max_context: 100_000 }),
							},
						],
					]),
					"backend",
					undefined,
					new Map([
						[
							"backend",
							{
								id: "backend",
								provider: "bedrock",
								model: "backend",
								logicalModel,
								effort: fallback,
								...(toolThinking ? { thinking: { type: "tool" as const } } : {}),
							},
						],
					]),
				);
				router.applyResolvedCatalog(
					new Map([
						[
							"backend",
							{
								metadata: {
									provider_model_id: "backend",
									logical_model: logicalModel,
									vendor: null,
									display_name: "backend",
									capabilities: { reasoning: { supported, effort_values: ladder } },
									field_sources: { reasoning: "provider" },
								},
								ready: true,
								configGap: "",
								logicalModel,
								groupingSource: "none",
							},
						],
					]),
				);
				const at = "2026-01-01T00:00:00.000Z";
				const site = "test";
				for (const key of [STALE_DEFAULT_EFFORT_KEY, ROUTING_MODEL_EFFORTS_KEY])
					insertRow(
						db,
						"cluster_config",
						{ key, value: "null", modified_at: at, deleted: 0 },
						site,
					);
				const rank = (value: unknown) => (vocabulary as readonly unknown[]).indexOf(value);
				for (const { request, cluster, modelValue, mode } of ops) {
					const map =
						mode === "replace" || mode === "delete"
							? JSON.stringify({ [logicalModel]: modelValue })
							: mode === "clear"
								? "{}"
								: "{bad";
					updateRow(
						db,
						"cluster_config",
						ROUTING_MODEL_EFFORTS_KEY,
						{ value: map, deleted: Number(mode === "delete") },
						site,
					);
					updateRow(db, "cluster_config", STALE_DEFAULT_EFFORT_KEY, { value: cluster }, site);
					// Precedence: explicit > per-model row > static backend effort. The
					// stale default row is never consulted.
					const chosen = [request, mode === "replace" ? modelValue : undefined, fallback].find(
						(v) => rank(v) >= 0,
					);
					const closest = [...ladder].sort(
						(a, b) => Math.abs(rank(a) - rank(chosen)) - Math.abs(rank(b) - rank(chosen)),
					)[0];
					expect(resolveRuntimeEffort(db, router, "backend", { explicit: request })).toBe(
						toolThinking || !supported ? undefined : (closest ?? chosen),
					);
				}
			},
		),
		{ numRuns: 60 },
	);
});

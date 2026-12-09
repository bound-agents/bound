import { expect, test } from "bun:test";
import fc from "fast-check";
import { resolveModelMetadata } from "../catalog/resolve-metadata";
import { createModelRouter } from "../model-router";

const ids = ["0", "1", "-1", "__proto__", "a:b/c"] as const;
const config = (order: readonly string[]) => ({
	default: order[0] ?? "",
	backends: order.map((id) => ({
		id,
		provider: "openai-compatible",
		model: "gpt-1.0",
		apiKey: "test",
		baseUrl: "http://localhost",
		contextWindow: 4096,
	})),
});
const operations = fc.array(
	fc.record({
		kind: fc.constantFrom(
			"fail",
			"fail",
			"success",
			"unready",
			"ready",
			"advance",
			"badReload",
			"reload",
			"empty",
		),
		id: fc.constantFrom(...ids),
	}),
	{ minLength: 3, maxLength: 12 },
);

test("model-hint ranking, readiness and cooldown agree with a brute-force route scan", () => {
	fc.assert(
		fc.property(
			fc.shuffledSubarray([...ids], { minLength: ids.length }),
			operations,
			(order, ops) => {
				let now = 0;
				const routes = [order, [...order].reverse()].map((ordering) => ({
					order: ordering,
					router: createModelRouter(config(ordering), { clock: () => now }),
				}));
				let present = true;
				const unready = new Set<string>();
				const until = new Map<string, number>();
				for (const { kind, id } of ops) {
					for (const { router, order: ordering } of routes) {
						switch (kind) {
							case "fail":
								if (present)
									router.recordRouteFailure(id, { errorKind: "rate_limit", retryAfterMs: 2 });
								break;
							case "success":
								if (present) router.recordRouteSuccess(id);
								break;
							case "unready":
								router.markNotReady(id);
								break;
							case "ready":
								router.clearNotReady(id);
								break;
							case "badReload":
								expect(() => router.reload({ ...config(ordering), default: "invalid" })).toThrow(
									"not found",
								);
								break;
							case "reload":
								router.reload(config(ordering));
								break;
							case "empty":
								router.reload(config([]));
								break;
						}
					}
					switch (kind) {
						case "fail":
							if (present) until.set(id, now + 2);
							break;
						case "success":
							until.delete(id);
							break;
						case "unready":
							if (present) unready.add(id);
							break;
						case "ready":
							unready.delete(id);
							break;
						case "advance":
							now++;
							break;
						case "empty":
						case "reload":
							present = kind === "reload";
							unready.clear();
							until.clear();
							break;
					}
					const ready = present ? ids.filter((id) => !unready.has(id)).sort() : [];
					const active = ready.filter((id) => (until.get(id) ?? 0) <= now);
					for (const { router, order: ordering } of routes) {
						expect(router.resolveLocalBackendIdForHint("gpt-1.0")).toBe(
							active[0] ?? ready[0] ?? null,
						);
						expect(router.listLocalBackendIdsForHint("gpt-1-0")).toEqual(ready);
						expect(router.resolveLocalBackendIdForHint(id)).toBe(ready.includes(id) ? id : null);
						expect(router.listEligible().map((x) => x.id)).toEqual(
							ordering.filter((candidate) => active.includes(candidate)),
						);
					}
				}
			},
		),
		{ numRuns: 65 },
	);
});

test("router catalog caches follow the latest metadata for each registered route", () => {
	const lifecycle = fc.array(
		fc.constantFrom("apply", "apply", "refresh", "remove", "reload", "empty", "badReload"),
		{ minLength: 3, maxLength: 12 },
	);
	fc.assert(
		fc.property(fc.constantFrom(...ids), lifecycle, (id, ops) => {
			const cfg = config([id]);
			const router = createModelRouter(cfg);
			const { metadata } = resolveModelMetadata({
				providerModelId: "gpt-1.0",
				config: {},
				modelsDev: {
					capabilities: { max_context: 4096, reasoning: { supported: false } },
					pricing: { input_per_m: 1 },
				},
				provider: {},
			});
			const { metadata: unpriced } = resolveModelMetadata({
				providerModelId: "gpt-1.0",
				config: { capabilities: { max_context: 4096 } },
				modelsDev: {},
				provider: {},
			});
			let present = true;
			let hasMetadata = false;
			for (const op of ops) {
				switch (op) {
					case "apply":
						router.applyResolvedCatalog(new Map([[id, { metadata, ready: true }]]));
						hasMetadata = present;
						break;
					case "refresh":
						router.applyResolvedCatalog(new Map([[id, { metadata: unpriced, ready: true }]]));
						hasMetadata = false;
						break;
					case "remove":
						router.removeBackend(id);
						present = false;
						hasMetadata = false;
						break;
					case "reload":
						router.reload(cfg);
						present = true;
						hasMetadata = false;
						break;
					case "empty":
						router.reload(config([]));
						present = false;
						hasMetadata = false;
						break;
					case "badReload":
						expect(() => router.reload({ ...cfg, default: "invalid" })).toThrow("not found");
						break;
				}
				expect(router.getResolvedPricing(id)?.pricing.input_per_m).toBe(
					hasMetadata ? 1 : undefined,
				);
				expect(router.getAdvertisedReasoning(id)?.supported).toBe(
					present ? !hasMetadata : undefined,
				);
			}
		}),
		{ numRuns: 65 },
	);
});

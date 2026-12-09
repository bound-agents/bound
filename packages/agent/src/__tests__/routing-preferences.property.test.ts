import { expect, it } from "bun:test";
import fc from "fast-check";
import { parseModelHint, resolveStickyRoute } from "../routing-preferences";

const component = fc.constantFrom("0", "1", "-1", "", "__proto__", "a:b", "a|b");
it("round-trips hard pins without treating RouteId colons as delimiters", () => {
	fc.assert(
		fc.property(component, component, component, (model, site, backend) => {
			const routeId = `${site}:example:${backend}`;
			expect(parseModelHint(model)).toEqual({ logicalModel: model, pin: null });
			expect(parseModelHint(`${model}@`)).toEqual({ logicalModel: model || undefined, pin: null });
			expect(parseModelHint(`${model}@${routeId}`)).toEqual({
				logicalModel: model || undefined,
				pin: { logicalModel: model || null, routeId },
			});
		}),
		{ numRuns: 80 },
	);
});

it("keeps only eligible same-model routes within the half-open cache interval", () => {
	fc.assert(
		fc.property(
			component,
			fc.boolean(),
			fc.boolean(),
			fc.boolean(),
			fc.option(fc.constantFrom(0, 299_999, 300_000, 3_600_000), { nil: null }),
			fc.integer({ min: -1, max: 1 }),
			(model, substitute, different, eligible, cache, delta) => {
				const at = 1_800_000_000_000;
				const routeId = "site:provider:backend";
				const priorTurn = {
					modelId: substitute ? "substitute" : model,
					substitutedFrom: substitute ? model : null,
					routeId,
					createdAt: new Date(at).toISOString(),
				};
				const actual = resolveStickyRoute({
					priorTurn,
					requestedModel: different ? "different" : model,
					eligibleRouteIds: new Set(eligible ? [routeId] : []),
					cacheWindowMsByRoute: () => cache,
					nowMs: at + Math.max(300_000, cache ?? 0) + delta,
				});
				const reason = different
					? "different-model"
					: !eligible
						? "route-ineligible"
						: delta >= 0
							? "window-cold"
							: null;
				expect(actual).toEqual(
					reason === null ? { kind: "sticky", routeId } : { kind: "ranked", reason },
				);
			},
		),
		{ numRuns: 95 },
	);
});

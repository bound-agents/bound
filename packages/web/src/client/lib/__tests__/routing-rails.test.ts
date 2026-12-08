import { describe, expect, it } from "bun:test";
import type { ModelRoutingInfo, RouteSupplyInfo } from "@bound/client";
import { layoutRoutingRails } from "../routing-rails";

function route(id: string, over: Partial<RouteSupplyInfo> = {}): RouteSupplyInfo {
	const [site = "site", provider = "p"] = id.split(":");
	return {
		route_id: id,
		site_id: site,
		host_name: site,
		provider,
		display_name: null,
		provider_model_id: null,
		drained: false,
		health: "healthy",
		next_trial_at: null,
		...over,
	};
}

function model(id: string, routes: RouteSupplyInfo[]): ModelRoutingInfo {
	return {
		logical_model: id,
		display_name: id.toUpperCase(),
		route_order: null,
		fallback_policy: { mode: "auto" },
		routes,
		stale_routes: [],
	};
}

describe("layoutRoutingRails", () => {
	it("places models left of their priority-ordered routes with >= 44px nodes", () => {
		const layout = layoutRoutingRails(
			[model("a", [route("hub:p:a"), route("msi:p:a")]), model("b", [route("hub:p:b")])],
			{ narrow: false },
		);
		expect(layout.width).toBe(960);
		const [a, b] = layout.models;
		expect(a?.routes.map((r) => r.priority)).toEqual([1, 2]);
		for (const m of layout.models) {
			expect(m.h).toBeGreaterThanOrEqual(44);
			for (const r of m.routes) {
				expect(r.h).toBeGreaterThanOrEqual(44);
				expect(r.x).toBeGreaterThan(m.x + m.w);
			}
		}
		// Routes stack downward, and the second model sits below the first block.
		expect((a?.routes[1]?.y ?? 0) > (a?.routes[0]?.y ?? 0)).toBe(true);
		expect((b?.y ?? 0) > (a?.routes[1]?.y ?? 0)).toBe(true);
		expect(layout.height).toBeGreaterThan((b?.y ?? 0) + (b?.h ?? 0));
		expect(a?.chosenIndex).toBe(0);
		expect(a?.failover).toBe(false);
	});

	it("reflows vertically when narrow: routes stack under their model", () => {
		const layout = layoutRoutingRails([model("a", [route("hub:p:a"), route("msi:p:a")])], {
			narrow: true,
		});
		expect(layout.width).toBe(360);
		const m = layout.models[0];
		expect(m?.w).toBeGreaterThan(300);
		for (const r of m?.routes ?? []) {
			expect(r.y).toBeGreaterThan((m?.y ?? 0) + (m?.h ?? 0));
			expect(r.x + r.w).toBeLessThanOrEqual(layout.width);
			expect(r.h).toBeGreaterThanOrEqual(44);
		}
	});

	it("fails over around drained and offline routes and marks them bypassed", () => {
		const layout = layoutRoutingRails(
			[model("a", [route("hub:p:a", { drained: true }), route("msi:p:a"), route("mac:p:a")])],
			{ narrow: false, hostOnline: (site) => site !== "msi" },
		);
		const m = layout.models[0];
		expect(m?.routes.map((r) => r.state)).toEqual(["drained", "offline", "healthy"]);
		expect(m?.chosenIndex).toBe(2);
		expect(m?.failover).toBe(true);
		expect(m?.routes.map((r) => r.bypassed)).toEqual([true, true, false]);
		expect(m?.routes[2]?.chosen).toBe(true);
	});

	it("prefers a healthy lower-priority route over a backing-off primary", () => {
		const layout = layoutRoutingRails(
			[model("a", [route("hub:p:a", { health: "backoff" }), route("msi:p:a")])],
			{ narrow: false },
		);
		const m = layout.models[0];
		expect(m?.routes[0]?.state).toBe("degraded");
		expect(m?.chosenIndex).toBe(1);
	});

	it("reports no serving route when every route is drained, and handles route-less models", () => {
		const layout = layoutRoutingRails(
			[model("a", [route("hub:p:a", { drained: true })]), model("empty", [])],
			{ narrow: false },
		);
		expect(layout.models[0]?.chosenIndex).toBeNull();
		expect(layout.models[0]?.failover).toBe(false);
		expect(layout.models[0]?.blade).toBeNull();
		expect(layout.models[1]?.blade).toBeNull();
		expect(layout.models[1]?.routes).toEqual([]);
		expect(layout.models[1]?.h).toBe(44);
	});

	it("draws a curved switch blade along the chosen branch, clear of the junction circle", () => {
		const layout = layoutRoutingRails([model("a", [route("hub:p:a"), route("msi:p:a")])], {
			narrow: false,
		});
		const m = layout.models[0];
		expect(m?.blade).toMatch(/^M[\d.]+ [\d.]+ C/);
		const match = m?.blade?.match(/^M([\d.]+) ([\d.]+)/);
		const startX = Number(match?.[1]);
		const startY = Number(match?.[2]);
		const dist = Math.hypot(startX - (m?.junction.x ?? 0), startY - (m?.junction.y ?? 0));
		// Junction circle outer edge is 5.75px + half blade stroke (1.75px) = 7.5px.
		expect(dist).toBeGreaterThan(8);
	});

	it("clips long labels with an ellipsis and uses the supplied route label", () => {
		const layout = layoutRoutingRails(
			[model("a-very-long-logical-model-name-indeed", [route("hub:p:a")])],
			{ narrow: false, routeLabel: () => "anthropic:claude" },
		);
		const m = layout.models[0];
		expect(m?.label.endsWith("\u2026")).toBe(true);
		expect(m?.label.length).toBeLessThanOrEqual(24);
		expect(m?.routes[0]?.label).toBe("anthropic:claude on hub");
	});
});

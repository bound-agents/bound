import { afterEach, describe, expect, it } from "bun:test";
import type { ModelRoutingInfo, RouteSupplyInfo } from "@bound/client";
import { installDom } from "../harness/dom";

// RoutingRails (#501): the schematic top layer of Network › Model routing.

let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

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

const MODELS: ModelRoutingInfo[] = [
	{
		logical_model: "sol",
		display_name: "Sol",
		route_order: null,
		fallback_policy: { mode: "auto" },
		routes: [route("hub:codex:sol", { drained: true }), route("msi:codex:sol")],
		stale_routes: [],
	},
	{
		logical_model: "opus",
		display_name: "Opus",
		route_order: null,
		fallback_policy: { mode: "auto" },
		routes: [route("hub:bedrock:opus"), route("msi:bedrock:opus", { health: "backoff" })],
		stale_routes: [],
	},
];

async function mount(props: Record<string, unknown>) {
	dom = installDom();
	const RoutingRails = (await import("../../components/RoutingRails.svelte")).default;
	const mounted = await dom.mount(RoutingRails, props);
	await dom.settle();
	return mounted;
}

const click = (el: Element | null | undefined) =>
	el?.dispatchEvent(new (globalThis as typeof window).Event("click", { bubbles: true }));

describe("RoutingRails", () => {
	it("renders one station per model and one stop per route in priority order", async () => {
		const { target } = await mount({ models: MODELS });
		expect(target.querySelectorAll(".model-node")).toHaveLength(2);
		const stops = [...target.querySelectorAll(".model-block[data-model='sol'] .route-node")];
		expect(stops.map((s) => s.getAttribute("data-route"))).toEqual([
			"hub:codex:sol",
			"msi:codex:sol",
		]);
		expect(stops.map((s) => s.querySelector(".priority")?.textContent)).toEqual(["1", "2"]);
	});

	it("marks drained routes, throws the switch, and flags failover around them", async () => {
		const { target } = await mount({ models: MODELS });
		const sol = target.querySelector(".model-block[data-model='sol']");
		expect(sol?.classList.contains("failover")).toBe(true);
		expect(sol?.querySelector(".failover-tag")?.textContent).toBe("FAILOVER");
		const drained = sol?.querySelector("[data-route='hub:codex:sol']");
		expect(drained?.classList.contains("state-drained")).toBe(true);
		expect(drained?.textContent).toContain("DRAINED");
		expect(
			sol?.querySelector("[data-route-rail='hub:codex:sol']")?.getAttribute("stroke-dasharray"),
		).toBe("6 5");
		expect(sol?.querySelector("[data-route='msi:codex:sol']")?.classList.contains("chosen")).toBe(
			true,
		);
		expect(sol?.querySelector(".blade")?.classList.contains("throw")).toBe(true);
		expect(sol?.querySelector(".pulse animateMotion")).not.toBeNull();
	});

	it("shows unhealthy and offline routes without failing over a healthy primary", async () => {
		const { target } = await mount({
			models: MODELS,
			hostOnline: (site: string) => (site === "msi" ? false : true),
		});
		const opus = target.querySelector(".model-block[data-model='opus']");
		expect(opus?.classList.contains("failover")).toBe(false);
		const second = opus?.querySelector("[data-route='msi:bedrock:opus']");
		expect(second?.classList.contains("state-offline")).toBe(true);
		expect(second?.getAttribute("aria-label")).toContain("Host offline");
		// Sol's only live route sits on the offline host, so nothing serves it.
		const sol = target.querySelector(".model-block[data-model='sol']");
		expect(sol?.querySelector(".route-node.chosen")).toBeNull();
		expect(sol?.querySelector(".pulse")).toBeNull();
	});

	it("labels backing-off routes as degraded", async () => {
		const { target } = await mount({ models: MODELS });
		const backoff = target.querySelector("[data-route='msi:bedrock:opus']");
		expect(backoff?.classList.contains("state-degraded")).toBe(true);
		expect(backoff?.getAttribute("aria-label")).toContain("Backing off");
	});

	it("reports model and route selection through click and keyboard", async () => {
		const picks: string[] = [];
		const { target } = await mount({
			models: MODELS,
			onSelectModel: (m: string) => picks.push(`model:${m}`),
			onSelectRoute: (m: string, r: string) => picks.push(`route:${m}:${r}`),
		});
		click(target.querySelector(".model-block[data-model='opus'] .model-node"));
		click(target.querySelector("[data-route='msi:codex:sol']"));
		target
			.querySelector("[data-route='hub:bedrock:opus']")
			?.dispatchEvent(
				new (globalThis as typeof window).KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
			);
		expect(picks).toEqual(["model:opus", "route:sol:msi:codex:sol", "route:opus:hub:bedrock:opus"]);
	});

	it("highlights the selected route and dims other models", async () => {
		const { target } = await mount({
			models: MODELS,
			selectedModel: "sol",
			selectedRoute: "msi:codex:sol",
		});
		const stop = target.querySelector("[data-route='msi:codex:sol']");
		expect(stop?.classList.contains("selected")).toBe(true);
		expect(stop?.getAttribute("aria-pressed")).toBe("true");
		expect(
			target.querySelector(".model-block[data-model='opus']")?.classList.contains("dimmed"),
		).toBe(true);
	});

	it("skips the pulse and switch-throw animation under prefers-reduced-motion", async () => {
		dom = installDom();
		const w = window as unknown as { matchMedia: (q: string) => unknown };
		const base = w.matchMedia;
		const reduced = (q: string) => ({
			...(base(q) as object),
			matches: q.includes("prefers-reduced-motion"),
		});
		w.matchMedia = reduced;
		(globalThis as unknown as { matchMedia: unknown }).matchMedia = reduced;
		const RoutingRails = (await import("../../components/RoutingRails.svelte")).default;
		const { target } = await dom.mount(RoutingRails, { models: MODELS });
		await dom.settle();
		const sol = target.querySelector(".model-block[data-model='sol']");
		expect(sol?.classList.contains("failover")).toBe(true);
		expect(sol?.querySelector(".pulse")).toBeNull();
		expect(sol?.querySelector(".blade")?.classList.contains("throw")).toBe(false);
	});

	it("reflows to the narrow vertical layout below 640px", async () => {
		dom = installDom();
		const w = window as unknown as { matchMedia: (q: string) => unknown };
		const base = w.matchMedia;
		w.matchMedia = (q: string) => ({ ...(base(q) as object), matches: q.includes("max-width") });
		const RoutingRails = (await import("../../components/RoutingRails.svelte")).default;
		const { target } = await dom.mount(RoutingRails, { models: MODELS });
		await dom.settle();
		expect(target.querySelector(".rails")?.classList.contains("narrow")).toBe(true);
		expect(target.querySelector("svg")?.getAttribute("viewBox")?.startsWith("0 0 360 ")).toBe(true);
		for (const rect of target.querySelectorAll(".node > rect.node-box")) {
			expect(Number(rect.getAttribute("height"))).toBeGreaterThanOrEqual(44);
		}
	});
});

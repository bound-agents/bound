import { afterEach, describe, expect, it } from "bun:test";
import type { ClusterDefaultsResponse, RoutingModelsResponse } from "@bound/client";
import { installDom } from "../harness/dom";

// SettingsModelsView: the Settings › Models operator page (2026-11-21-model-
// routing.md §9.3). Lists logical models with a three-state health dot, expands
// to the per-host route list with reorder/drain/stale-remove controls, shows the
// fallback policy, and renders the cluster defaults. Reaches the server through
// the shared BoundClient (relative fetches faked by the harness route table).

let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

const MODELS: RoutingModelsResponse = {
	models: [
		{
			logical_model: "gpt-5.6-sol",
			display_name: "GPT-5.6 Sol",
			route_order: ["site-hub:codex:sol", "site-msi:codex:sol"],
			fallback_policy: { mode: "auto" },
			routes: [
				{
					route_id: "site-hub:codex:sol",
					display_name: "GPT-5.6 Sol",
					site_id: "site-hub",
					host_name: "hub",
					provider: "codex",
					provider_model_id: "sol",
					drained: false,
					health: "healthy",
					next_trial_at: null,
				},
				{
					route_id: "site-msi:codex:sol",
					display_name: "GPT-5.6 Sol",
					site_id: "site-msi",
					host_name: "MSI",
					provider: "codex",
					provider_model_id: "sol",
					drained: true,
					health: "unknown",
					next_trial_at: null,
				},
			],
			stale_routes: [{ route_id: "dead:codex:sol", host_name: "old-host", provider: "codex" }],
		},
	],
};

const DEFAULTS: ClusterDefaultsResponse = {
	default_fallback_models: ["opus-4.8", "haiku"],
	roles: { default: "gpt-5.6-sol", heavy: "opus-4.8", fast: "haiku" },
	aliases: [],
};

async function mount(
	models: RoutingModelsResponse = MODELS,
	defaults: ClusterDefaultsResponse = DEFAULTS,
) {
	dom = installDom();
	dom.route("GET", "/api/routing/models", () => models);
	dom.route("GET", "/api/routing/cluster-defaults", () => defaults);
	const SettingsModelsView = (await import("../../views/SettingsModelsView.svelte")).default;
	const mounted = await dom.mount(SettingsModelsView, {});
	await dom.settle();
	return mounted;
}

const click = (el: Element | null | undefined) =>
	el?.dispatchEvent(new (globalThis as typeof window).Event("click", { bubbles: true }));

describe("SettingsModelsView", () => {
	it("lists models by display name with a health dot and route/host counts, never a backend id", async () => {
		const { target } = await mount();
		const item = target.querySelector(".model-item");
		expect(item?.textContent).toContain("GPT-5.6 Sol");
		expect(item?.textContent).toContain("2 routes · 2 hosts");
		expect(item?.querySelector(".health-dot")).not.toBeNull();
	}, 30_000);

	it("sorts case-insensitively across providers and filters by search", async () => {
		const mk = (id: string, name: string) => ({
			...(MODELS.models[0] as RoutingModelsResponse["models"][number]),
			logical_model: id,
			display_name: name,
		});
		const { target } = await mount({
			models: [mk("z", "zeta"), mk("a", "Alpha"), mk("b", "beta")],
		});
		const names = () => [...target.querySelectorAll(".model-item .name")].map((n) => n.textContent);
		expect(names()).toEqual(["Alpha", "beta", "zeta"]);
		const search = target.querySelector(".search") as HTMLInputElement;
		search.value = "ET";
		search.dispatchEvent(new (globalThis as typeof window).Event("input", { bubbles: true }));
		await dom?.settle();
		expect(names()).toEqual(["beta", "zeta"]);
	});

	it("shows routes as provider:model on host with an Enabled toggle mapped to drains", async () => {
		const { target } = await mount();
		(globalThis as unknown as { window: { prompt: () => string } }).window.prompt = () => "";
		const rows = [...target.querySelectorAll(".route-row:not(.stale)")];
		expect(rows[0]?.textContent).toContain("codex:sol");
		expect(rows[0]?.textContent).toContain("on hub");
		expect(rows[0]?.textContent).toContain("Healthy");
		const toggles = rows.map((r) => r.querySelector('input[role="switch"]') as HTMLInputElement);
		expect(toggles.map((t) => t.checked)).toEqual([true, false]);
		let drained = "";
		let undrained = "";
		dom?.route("POST", /\/api\/routing\/routes\/.*\/drain/, (req) => {
			drained = decodeURIComponent(req.url);
			return { ok: true };
		});
		dom?.route("DELETE", /\/api\/routing\/routes\/.*\/drain/, (req) => {
			undrained = decodeURIComponent(req.url);
			return { ok: true };
		});
		(toggles[0] as HTMLInputElement).checked = false;
		toggles[0]?.dispatchEvent(new (globalThis as typeof window).Event("change", { bubbles: true }));
		await dom?.settle();
		expect(drained).toContain("site-hub:codex:sol");
		(toggles[1] as HTMLInputElement).checked = true;
		toggles[1]?.dispatchEvent(new (globalThis as typeof window).Event("change", { bubbles: true }));
		await dom?.settle();
		expect(undrained).toContain("site-msi:codex:sol");
	});

	it("shows backoff read-only as a retry countdown", async () => {
		const m = structuredClone(MODELS);
		const r = m.models[0]?.routes[0];
		if (r) {
			r.health = "backoff";
			r.next_trial_at = Date.now() + 4 * 60_000;
		}
		const { target } = await mount(m);
		expect(target.querySelector(".route-row")?.textContent).toContain(
			"Backing off, retrying in 4m",
		);
	});

	it("surfaces a stale route_order entry with a Remove action", async () => {
		const { target } = await mount();
		const stale = target.querySelector(".route-row.stale");
		expect(stale?.textContent).toContain("old-host / codex");
		expect(stale?.textContent).not.toContain("dead:codex:sol");
		expect(
			[...target.querySelectorAll("button")].some((b) => b.textContent?.includes("Remove")),
		).toBe(true);
	});

	it("reorders routes by sending the new route_order", async () => {
		const { target } = await mount();
		let putBody: unknown = null;
		dom?.route("PUT", /\/api\/routing\/models\/.*\/route-order/, (req) => {
			putBody = req.body;
			return { ok: true };
		});
		click(target.querySelectorAll('button[aria-label="Move up"]')[1]);
		await dom?.settle();
		expect((putBody as { route_order: string[] }).route_order).toEqual([
			"site-msi:codex:sol",
			"site-hub:codex:sol",
		]);
	});

	it("round-trips roles and custom aliases through PUT /cluster-defaults under the Roles filter", async () => {
		const { target } = await mount(MODELS, {
			...DEFAULTS,
			roles: { default: "gpt-5.6-sol", coder: "gpt-5.6-sol" },
		});
		// Roles & aliases editor lives under the Roles filter, not below the workspace.
		expect(target.querySelector(".roles")).toBeNull();
		const rolesChip = [...target.querySelectorAll(".filter-chip")].find((b) =>
			b.textContent?.startsWith("Roles"),
		);
		click(rolesChip);
		await dom?.settle();

		const rows = [...target.querySelectorAll(".role-row")];
		expect(rows.map((r) => r.querySelector(".role-name")?.textContent)).toEqual([
			"default",
			"heavy",
			"fast",
			"decision",
			undefined,
		]);
		expect((rows[4]?.querySelector(".role-name-input") as HTMLInputElement).value).toBe("coder");
		let putBody: unknown = null;
		dom?.route("PUT", "/api/routing/cluster-defaults", (req) => {
			putBody = req.body;
			return { ok: true };
		});
		click([...target.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save"));
		await dom?.settle();
		expect((putBody as { roles: Record<string, string> }).roles).toEqual({
			default: "gpt-5.6-sol",
			coder: "gpt-5.6-sol",
		});
	});

	it("marks a dangling role unavailable with a Clear action, and saves after clearing", async () => {
		const { target } = await mount(MODELS, { ...DEFAULTS, roles: { ghost: "nope" } });
		const rolesChip = [...target.querySelectorAll(".filter-chip")].find((b) =>
			b.textContent?.startsWith("Roles"),
		);
		click(rolesChip);
		await dom?.settle();

		let putBody: unknown = null;
		dom?.route("PUT", "/api/routing/cluster-defaults", (req) => {
			putBody = req.body;
			return { ok: true };
		});
		expect(target.querySelector(".roles")?.textContent).toContain("nope (unavailable)");
		click([...target.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Clear"));
		await dom?.settle();
		click([...target.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save"));
		await dom?.settle();
		expect(JSON.stringify(putBody)).not.toContain("nope");
	});

	it("re-reads route health on its refresh tick, not only the countdown clock", async () => {
		const ticks: Array<() => void> = [];
		const realSetInterval = globalThis.setInterval;
		globalThis.setInterval = ((fn: () => void, ms?: number) => {
			if (ms === 30_000) ticks.push(fn);
			return realSetInterval(() => {}, 1 << 30);
		}) as typeof setInterval;
		try {
			const live = structuredClone(MODELS);
			live.models[0].routes[1].drained = false;
			const { target } = await mount(live);
			const msiText = () =>
				[...target.querySelectorAll(".route-row")]
					.find((row) => row.textContent?.includes("on MSI"))
					?.querySelector(".r-health")?.textContent;
			expect(msiText()).toBe("Unknown");
			const recovered = structuredClone(live);
			const msi = recovered.models[0].routes[1];
			msi.health = "healthy";
			msi.health_source = "remote";
			dom?.route("GET", "/api/routing/models", () => recovered);
			expect(ticks.length).toBe(1);
			ticks[0]();
			await dom?.settle();
			expect(msiText()).toBe("Healthy");
		} finally {
			globalThis.setInterval = realSetInterval;
		}
	});

	it("marks parked dangling tasks and lists parked tasks whose model is advertised again", async () => {
		dom = installDom();
		dom.route("GET", "/api/routing/models", () => MODELS);
		dom.route("GET", "/api/routing/cluster-defaults", () => DEFAULTS);
		dom.route("GET", "/api/routing/references", () => ({
			staleRouteOrderEntries: [],
			staleRouteDrains: [],
			staleModelAliases: [],
			staleFallbackModels: [],
			danglingRoles: [],
			danglingAgents: [],
			danglingTasks: [
				{ taskId: "live-task-0001", logicalModel: "gone-a", parked: false },
				{ taskId: "park-task-0002", logicalModel: "gone-b", parked: true },
			],
			resumableParkedTasks: [{ taskId: "back-task-0003", logicalModel: "gpt-5.6-sol" }],
		}));
		const SettingsModelsView = (await import("../../views/SettingsModelsView.svelte")).default;
		const { target } = await dom.mount(SettingsModelsView, {});
		await dom.settle();
		const items = [...target.querySelectorAll(".attention li")].map((li) => li.textContent);
		expect(items).toContain("Task live-tas uses gone-a");
		expect(items).toContain("Task park-tas uses gone-b (parked)");
		expect(items).toContain("Parked task back-tas can resume: gpt-5.6-sol is advertised again");
	});

	it("shows an error message when the API fails", async () => {
		dom = installDom();
		dom.route("GET", "/api/routing/models", () => new Response("boom", { status: 500 }));
		dom.route("GET", "/api/routing/cluster-defaults", () => DEFAULTS);
		const SettingsModelsView = (await import("../../views/SettingsModelsView.svelte")).default;
		const { target } = await dom.mount(SettingsModelsView, {});
		await dom.settle();
		expect(target.querySelector("[role=alert]")).not.toBeNull();
	});
});

describe("SettingsModelsView fallback lists", () => {
	type Model = RoutingModelsResponse["models"][number];
	const base = MODELS.models[0] as Model;
	const mk = (
		id: string,
		name: string,
		health: "healthy" | "backoff",
		extra: Partial<Model> = {},
	) =>
		({
			...base,
			logical_model: id,
			display_name: name,
			route_order: null,
			fallback_policy: { mode: "auto" },
			stale_routes: [],
			routes: [
				{
					...(base.routes[0] as Model["routes"][number]),
					route_id: `site-hub:p:${id}`,
					display_name: name,
					health,
				},
			],
			...extra,
		}) as Model;

	/** "A Sol" sorts first, so it is the selected model on mount. */
	const fixture = (policy: unknown): RoutingModelsResponse => ({
		models: [
			mk("sol", "A Sol", "healthy", { fallback_policy: policy as Model["fallback_policy"] }),
			mk("haiku", "Haiku", "healthy"),
			mk("opus", "Opus", "backoff"),
			mk("glm", "GLM", "healthy", {
				routes: [
					{ ...(mk("glm", "GLM", "healthy").routes[0] as Model["routes"][number]), drained: true },
				],
			}),
		],
	});
	const CD: ClusterDefaultsResponse = {
		default_fallback_models: ["opus", "haiku"],
		roles: {},
		aliases: [],
	};
	const options = (target: Element, label: string) =>
		[...(target.querySelector(`select[aria-label="${label}"]`)?.querySelectorAll("option") ?? [])]
			.map((o) => (o as HTMLOptionElement).value)
			.filter(Boolean);
	const button = (target: Element, label: string) =>
		target.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;

	it("offers role and fallback targets by modality without hiding decision routes in inventory", async () => {
		const data = fixture({ mode: "custom", models: [] });
		const decision = {
			...mk("judge", "Judge", "healthy").routes[0],
			modality: "decision" as const,
		};
		data.models.push(mk("judge", "Judge", "healthy", { routes: [decision] }));
		const mixed = mk("mixed", "Mixed", "healthy");
		mixed.routes.push({ ...decision, route_id: "site-peer:p:judge" });
		data.models.push(mixed);
		const { target } = await mount(data, { ...CD, roles: { custom: "judge" } });
		expect(target.textContent).toContain("Judge");
		expect(options(target, "Add fallback model")).toEqual(["glm", "haiku", "mixed", "opus"]);
		expect(options(target, "Add cluster fallback model")).toEqual(["sol", "glm", "mixed"]);
		click(
			[...target.querySelectorAll(".filter-chip")].find((b) => b.textContent?.startsWith("Roles")),
		);
		await dom?.settle();
		expect(options(target, "Model for default")).toEqual(["sol", "glm", "haiku", "mixed", "opus"]);
		expect(options(target, "Model for decision")).toEqual(["judge", "mixed"]);
		expect(options(target, "Model for custom")).toContain("judge");
	});

	it("renders a malformed custom fallback list as empty without throwing", async () => {
		const { target } = await mount(fixture({ mode: "custom", models: "haiku" }), CD);
		const list = target.querySelector('ul[aria-label="Fallback models for A Sol"]');
		expect(list).not.toBeNull();
		expect(list?.querySelectorAll("li").length).toBe(0);
		expect(options(target, "Add fallback model")).toEqual(["glm", "haiku", "opus"]);
	});

	it("filters already-listed models and the model itself from both add pickers", async () => {
		const { target } = await mount(fixture({ mode: "custom", models: ["haiku"] }), CD);
		expect(options(target, "Add fallback model")).toEqual(["glm", "opus"]);
		expect(options(target, "Add cluster fallback model")).toEqual(["sol", "glm"]);
	});

	it("reorders a per-model custom fallback list", async () => {
		const { target } = await mount(fixture({ mode: "custom", models: ["haiku", "opus"] }), CD);
		let putBody: unknown = null;
		dom?.route("PUT", /\/api\/routing\/models\/sol\/fallback-policy/, (req) => {
			putBody = req.body;
			return { ok: true };
		});
		expect(button(target, "Move Haiku up")?.disabled).toBe(true);
		expect(button(target, "Move Opus down")?.disabled).toBe(true);
		click(button(target, "Move Opus up"));
		await dom?.settle();
		expect(putBody).toEqual({ mode: "custom", models: ["opus", "haiku"] });
	});

	it("reorders the cluster default fallback list", async () => {
		const { target } = await mount(fixture({ mode: "auto" }), CD);
		let putBody: unknown = null;
		dom?.route("PUT", "/api/routing/cluster-defaults", (req) => {
			putBody = req.body;
			return { ok: true };
		});
		expect(button(target, "Move Opus up in cluster fallback list")?.disabled).toBe(true);
		click(button(target, "Move Opus down in cluster fallback list"));
		await dom?.settle();
		expect(putBody).toEqual({ default_fallback_models: ["haiku", "opus"] });
	});

	it("shows a health indicator beside each fallback model in both lists", async () => {
		const { target } = await mount(
			fixture({ mode: "custom", models: ["haiku", "opus", "glm", "ghost"] }),
			CD,
		);
		const dots = (selector: string) =>
			[...target.querySelectorAll(`${selector} li .health-dot`)].map((d) => ({
				label: d.getAttribute("aria-label"),
				title: d.getAttribute("title"),
			}));
		expect(dots('ul[aria-label="Fallback models for A Sol"]')).toEqual([
			{ label: "Healthy", title: "Healthy" },
			{ label: "Degraded", title: "Degraded: routes are backing off" },
			{ label: "No route available", title: "Disabled: every route is drained" },
			{ label: "No route available", title: "Unavailable: not advertised in this cluster" },
		]);
		expect(dots('ul[aria-label="Cluster fallback list"]')).toEqual([
			{ label: "Degraded", title: "Degraded: routes are backing off" },
			{ label: "Healthy", title: "Healthy" },
		]);
	});
});

describe("SettingsModelsView routing rails", () => {
	it("renders the schematic inside the selected model detail pane above its routes", async () => {
		const b = structuredClone(MODELS.models[0]) as RoutingModelsResponse["models"][number];
		b.logical_model = "beta";
		b.display_name = "Beta";
		const { target } = await mount({ models: [...MODELS.models, b] });
		const detail = target.querySelector(".detail");
		const rails = detail?.querySelector(".rails");
		const routes = detail?.querySelector(".routes");
		expect(rails).not.toBeNull();
		expect(
			rails && routes ? rails.compareDocumentPosition(routes) & 4 /* FOLLOWING */ : 0,
		).toBeTruthy();
		// Scoped to the selected model only ("Beta" sorts first), never all models at once.
		expect(rails?.querySelectorAll(".model-block")).toHaveLength(1);
		expect(rails?.querySelector(".model-block")?.getAttribute("data-model")).toBe("beta");
		expect(
			rails
				?.querySelector("[data-route='site-msi:codex:sol']")
				?.classList.contains("state-drained"),
		).toBe(true);
	});

	it("focuses a route's drain control when its stop is clicked", async () => {
		const { target } = await mount();
		click(target.querySelector(".rails [data-route='site-msi:codex:sol']"));
		await dom?.settle();
		const row = target.querySelector(".route-row.focused");
		expect(row?.getAttribute("data-route-id")).toBe("site-msi:codex:sol");
		expect(document.activeElement).toBe(row?.querySelector('input[role="switch"]') ?? null);
	});

	it("updates the schematic when switching models in the sidebar and focuses the heading on station click", async () => {
		const b = structuredClone(MODELS.models[0]) as RoutingModelsResponse["models"][number];
		b.logical_model = "beta";
		b.display_name = "Beta";
		const { target } = await mount({ models: [...MODELS.models, b] });
		expect(target.querySelector(".detail-head h3")?.textContent).toBe("Beta");
		expect(target.querySelector(".rails .model-block")?.getAttribute("data-model")).toBe("beta");

		// Selecting GPT-5.6 Sol from the sidebar switches the detail pane + schematic.
		const solItem = [...target.querySelectorAll(".model-item")].find((el) =>
			el.textContent?.includes("GPT-5.6 Sol"),
		);
		click(solItem);
		await dom?.settle();
		expect(target.querySelector(".rails .model-block")?.getAttribute("data-model")).toBe(
			"gpt-5.6-sol",
		);

		click(target.querySelector(".rails .model-block[data-model='gpt-5.6-sol'] .model-node"));
		await dom?.settle();
		const heading = target.querySelector(".detail-head h3");
		expect(heading?.textContent).toBe("GPT-5.6 Sol");
		expect(document.activeElement).toBe(heading);
		expect(target.querySelector(".route-row.focused")).toBeNull();
	});

	it("filters the model list by Roles and Attention chips", async () => {
		const healthy = structuredClone(MODELS.models[0]) as RoutingModelsResponse["models"][number];
		healthy.logical_model = "clean-model";
		healthy.display_name = "Clean Model";
		healthy.stale_routes = [];
		healthy.routes = [
			healthy.routes[0] as RoutingModelsResponse["models"][number]["routes"][number],
		];
		const { target } = await mount({ models: [...MODELS.models, healthy] });
		const names = () => [...target.querySelectorAll(".model-item .name")].map((n) => n.textContent);
		expect(names()).toEqual(["Clean Model", "GPT-5.6 Sol"]);

		const rolesBtn = [...target.querySelectorAll(".filter-chip")].find((b) =>
			b.textContent?.startsWith("Roles"),
		);
		click(rolesBtn);
		await dom?.settle();
		expect(names()).toEqual(["GPT-5.6 Sol"]);

		const attentionBtn = [...target.querySelectorAll(".filter-chip")].find((b) =>
			b.textContent?.startsWith("Attention"),
		);
		click(attentionBtn);
		await dom?.settle();
		expect(names()).toEqual(["GPT-5.6 Sol"]);
	});

	it("marks routes on offline hosts from network state", async () => {
		dom = installDom();
		dom.route("GET", "/api/routing/models", () => MODELS);
		dom.route("GET", "/api/routing/cluster-defaults", () => DEFAULTS);
		dom.route("GET", "/api/status/network", () => ({
			hosts: [{ site_id: "site-hub", host_name: "hub", modified_at: new Date(0).toISOString() }],
			hub: null,
			syncState: [],
			localSiteId: "site-local",
		}));
		const SettingsModelsView = (await import("../../views/SettingsModelsView.svelte")).default;
		const { target } = await dom.mount(SettingsModelsView, {});
		await dom.settle();
		expect(
			target
				.querySelector("[data-route='site-hub:codex:sol']")
				?.classList.contains("state-offline"),
		).toBe(true);
	});
});

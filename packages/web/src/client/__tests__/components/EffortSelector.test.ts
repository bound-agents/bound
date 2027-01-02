import { afterEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

const ladder = (values?: string[]) => ({
	supported: true,
	...(values ? { effort_values: values } : {}),
});

const routing = [
	{
		logical_model: "opus",
		display_name: "Opus",
		routes: [{ route_id: "s:anthropic:opus-backend", modality: "chat" }],
		reasoning: ladder(["low", "medium", "high"]),
	},
	{
		logical_model: "sonnet",
		display_name: "Sonnet",
		routes: [{ route_id: "s:anthropic:sonnet-backend", modality: "chat" }],
		reasoning: ladder(),
	},
	{
		logical_model: "plain",
		display_name: "Plain",
		routes: [{ route_id: "s:openai:plain", modality: "chat" }],
		reasoning: { supported: false },
	},
	{
		logical_model: "legacy",
		display_name: "Legacy",
		routes: [{ route_id: "s:openai:legacy", modality: "chat" }],
	},
];

async function mount(
	model: string | null,
	opts: {
		efforts?: () => unknown;
		put?: (body: unknown) => unknown;
	} = {},
) {
	dom = installDom();
	dom.route("GET", "/api/status/models", () => ({ models: [], default: "" }));
	dom.route("GET", "/api/routing/models", () => ({ models: routing }));
	dom.route(
		"GET",
		"/api/routing/cluster-defaults",
		opts.efforts ?? (() => ({ roles: {}, model_efforts: {} })),
	);
	dom.route("PUT", "/api/routing/cluster-defaults", ({ body }) => opts.put?.(body) ?? { ok: true });
	const Harness = (await import("./EffortSelectorHarness.svelte")).default;
	const control: { setModel?: (m: string | null) => void } = {};
	const mounted = await dom.mount(Harness, { initial: model, control });
	await dom.settle();
	return { ...mounted, control };
}

const select = (target: Element) =>
	target.querySelector(".effort-selector select") as HTMLSelectElement | null;
const optionLabels = (target: Element) =>
	[...(select(target)?.querySelectorAll("option") ?? [])].map((o) => o.textContent?.trim());
const puts = () => dom?.requests.filter((r) => r.method === "PUT").map((r) => r.body) ?? [];

async function pick(target: Element, value: string): Promise<void> {
	const el = select(target);
	if (!el) throw new Error("no effort select");
	el.value = value;
	await dom?.fire(el, "change");
	await dom?.settle();
}

describe("EffortSelector", () => {
	it("is absent for non-reasoning models, unknown support, and no model", async () => {
		for (const model of ["plain", "legacy", "\u2014", null]) {
			const { target } = await mount(model);
			expect(target.querySelector(".effort-selector")).toBeNull();
			dom?.teardown();
		}
	});

	it("shows Default plus the advertised ladder, labelled cluster-wide", async () => {
		const { target } = await mount("opus");
		expect(optionLabels(target)).toEqual(["Default", "low", "medium", "high"]);
		expect(select(target)?.value).toBe("");
		expect(select(target)?.getAttribute("aria-label")).toContain("cluster-wide");
		expect(target.querySelector(".effort-selector")?.getAttribute("title")).toContain(
			"Cluster-wide",
		);
	});

	it("resolves a backend id to its logical model and shows the stored override", async () => {
		const { target } = await mount("opus-backend", {
			efforts: () => ({ roles: {}, model_efforts: { opus: "high" } }),
		});
		expect(select(target)?.value).toBe("high");
	});

	it("offers the whole vocabulary when a reasoning model publishes no ladder", async () => {
		const { target } = await mount("sonnet");
		expect(optionLabels(target)).toEqual([
			"Default",
			"none",
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
	});

	it("shows a stored level outside the ladder as stored", async () => {
		const { target } = await mount("opus", {
			efforts: () => ({ roles: {}, model_efforts: { opus: "max" } }),
		});
		expect(select(target)?.value).toBe("max");
		expect(optionLabels(target)).toContain("max");
	});

	it("sets a level and clears it with Default", async () => {
		const { target } = await mount("opus");
		await pick(target, "medium");
		expect(select(target)?.value).toBe("medium");
		await pick(target, "");
		expect(select(target)?.value).toBe("");
		expect(puts()).toEqual([
			{ model_efforts: { opus: "medium" } },
			{ model_efforts: { opus: null } },
		]);
	});

	it("returns to the previous value and shows the error when a save fails", async () => {
		const { target } = await mount("opus", {
			efforts: () => ({ roles: {}, model_efforts: { opus: "low" } }),
			put: () => new Response(JSON.stringify({ error: "nope" }), { status: 500 }),
		});
		await pick(target, "high");
		expect(select(target)?.value).toBe("low");
		expect(target.querySelector('.effort-selector [role="alert"]')?.textContent).toContain(
			"Effort not saved",
		);
	});

	it("drops a failed-save error when the model changes", async () => {
		const { target, control } = await mount("opus", {
			put: () => new Response(JSON.stringify({ error: "nope" }), { status: 500 }),
		});
		await pick(target, "high");
		expect(target.querySelector('.effort-selector [role="alert"]')).not.toBeNull();
		control.setModel?.("sonnet");
		await dom?.settle();
		expect(select(target)).not.toBeNull();
		expect(target.querySelector('.effort-selector [role="alert"]')).toBeNull();
	});

	it("stays hidden until the stored overrides have loaded", async () => {
		let release: ((v: unknown) => void) | null = null;
		const { target } = await mount("opus", {
			efforts: () =>
				new Promise((resolve) => {
					release = resolve;
				}),
		});
		expect(select(target)).toBeNull();
		(release as ((v: unknown) => void) | null)?.({ roles: {}, model_efforts: { opus: "high" } });
		await dom?.settle();
		expect(select(target)?.value).toBe("high");
	});

	it("follows a model change without a reload", async () => {
		const { target, control } = await mount("opus", {
			efforts: () => ({ roles: {}, model_efforts: { opus: "low", sonnet: "xhigh" } }),
		});
		expect(select(target)?.value).toBe("low");
		control.setModel?.("sonnet");
		await dom?.settle();
		expect(select(target)?.value).toBe("xhigh");
		control.setModel?.("plain");
		await dom?.settle();
		expect(select(target)).toBeNull();
	});

	it("ignores a late response for the previous model", async () => {
		let release: ((v: unknown) => void) | null = null;
		let calls = 0;
		const { target, control } = await mount("opus", {
			efforts: () => {
				calls++;
				if (calls === 2) {
					return new Promise((resolve) => {
						release = resolve;
					});
				}
				return { roles: {}, model_efforts: calls === 1 ? {} : { sonnet: "minimal" } };
			},
		});
		// A slow read starts for sonnet, then the operator moves on to opus.
		control.setModel?.("sonnet");
		await dom?.settle();
		control.setModel?.("opus");
		await dom?.settle();
		(release as ((v: unknown) => void) | null)?.({ roles: {}, model_efforts: { opus: "high" } });
		await dom?.settle();
		expect(select(target)?.value).toBe("");
	});
});

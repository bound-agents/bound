import { afterEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

const ENTRY = {
	key: "ops:rule",
	value: "Always **run** the gate.",
	tier: "default",
	source: "operator",
	agent: null,
	created_at: "2026-12-01T00:00:00.000Z",
	modified_at: "2026-12-02T00:00:00.000Z",
	last_accessed_at: null,
};

const META = {
	tiers: ["pinned", "summary", "default", "detail"],
	relations: ["related_to", "informs"],
	agents: ["scout"],
	pinned: { count: 2, count_cap: 10, size_cap: 2000 },
};

async function mount(overrides: { entry?: () => unknown; put?: () => unknown | Response } = {}) {
	dom = installDom();
	dom.route("GET", "/api/memory/meta", () => META);
	dom.route("GET", "/api/memory/entries", () => ({
		entries: [ENTRY],
		total: 1,
		limit: 100,
		offset: 0,
	}));
	dom.route(
		"GET",
		"/api/memory/entry",
		overrides.entry ??
			(() => ({
				entry: ENTRY,
				edges: [
					{
						source_key: "ops:rule",
						target_key: "ops:why",
						relation: "informs",
						weight: 1,
						context: null,
						direction: "out",
						modified_at: ENTRY.modified_at,
					},
				],
			})),
	);
	dom.route(
		"PUT",
		"/api/memory/entry",
		overrides.put ?? (() => ({ entry: ENTRY, created: false })),
	);
	dom.route("DELETE", "/api/memory/entry", () => ({ deleted: 1, edges_removed: 1, keys: [] }));
	dom.route("POST", "/api/memory/forget", () => ({ deleted: 3, edges_removed: 0, keys: [] }));
	dom.route("DELETE", "/api/memory/edges", () => ({ removed: 1 }));
	dom.route("POST", "/api/memory/edges", () => ({ id: "e" }));
	const MemoryView = (await import("../../views/MemoryView.svelte")).default;
	const mounted = await dom.mount(MemoryView, {});
	await dom.settle();
	return mounted.target;
}

function button(target: HTMLElement, text: string): HTMLButtonElement {
	const found = [...target.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
	if (!found) throw new Error(`button "${text}" not found`);
	return found as HTMLButtonElement;
}

async function selectFirst(target: HTMLElement): Promise<void> {
	(target.querySelector("button.row") as HTMLButtonElement).click();
	await dom?.settle(8);
}

describe("MemoryView (#469)", () => {
	it("lists entries and shows the pinned budget", async () => {
		const target = await mount();
		expect(target.querySelector(".key")?.textContent).toBe("ops:rule");
		expect(target.querySelector(".budget")?.textContent).toContain("pinned 2/10");
		const namespaces = [...target.querySelectorAll('select[aria-label="Namespace"] option')].map(
			(o) => o.textContent,
		);
		expect(namespaces).toEqual(["Main agent", "scout"]);
	});

	it("forwards search, prefix, and tier filters", async () => {
		const target = await mount();
		const search = target.querySelector('input[aria-label="Search memory"]') as HTMLInputElement;
		search.value = "gate";
		search.dispatchEvent(new Event("input"));
		const prefix = target.querySelector('input[aria-label="Key prefix"]') as HTMLInputElement;
		prefix.value = "ops:";
		prefix.dispatchEvent(new Event("input"));
		const tier = target.querySelector('select[aria-label="Tier"]') as HTMLSelectElement;
		tier.value = "pinned";
		tier.dispatchEvent(new Event("change", { bubbles: true }));
		await dom?.settle();
		const last = dom?.requests.filter((r) => r.path.startsWith("/api/memory/entries")).at(-1);
		expect(last?.path).toContain("q=gate");
		expect(last?.path).toContain("prefix=ops%3A");
		expect(last?.path).toContain("tier=pinned");
	});

	it("inspects an entry with rendered markdown and edges", async () => {
		const target = await mount();
		await selectFirst(target);
		expect(target.querySelector(".body strong")?.textContent).toBe("run");
		expect(target.querySelector(".edges .link")?.textContent?.trim()).toBe("ops:why");
	});

	it("pins an entry via a tier-only PUT", async () => {
		const target = await mount();
		await selectFirst(target);
		button(target, "Pin").click();
		await dom?.settle(8);
		const put = dom?.requests.find((r) => r.method === "PUT");
		expect(put?.body).toEqual({ key: "ops:rule", tier: "pinned" });
	});

	it("edits the value and tier", async () => {
		const target = await mount();
		await selectFirst(target);
		button(target, "Edit").click();
		await dom?.settle();
		const textarea = target.querySelector("#memory-value") as HTMLTextAreaElement;
		textarea.value = "New body";
		textarea.dispatchEvent(new Event("input"));
		await dom?.settle();
		button(target, "Save").click();
		await dom?.settle(8);
		const put = dom?.requests.find((r) => r.method === "PUT");
		expect(put?.body).toEqual({ key: "ops:rule", value: "New body", tier: "default" });
	});

	it("shows a pinned-cap rejection from the server", async () => {
		const target = await mount({
			put: () =>
				new Response(JSON.stringify({ error: "pinned-memory count cap reached (10/10)." }), {
					status: 409,
					headers: { "content-type": "application/json" },
				}),
		});
		await selectFirst(target);
		button(target, "Pin").click();
		await dom?.settle(8);
		expect(target.querySelector('[role="alert"]')?.textContent).toContain("count cap reached");
	});

	it("deletes an entry after confirmation", async () => {
		globalThis.confirm = () => true;
		const target = await mount();
		await selectFirst(target);
		button(target, "Delete").click();
		await dom?.settle(8);
		const del = dom?.requests.find(
			(r) => r.method === "DELETE" && r.path.startsWith("/api/memory/entry"),
		);
		expect(del?.path).toContain("key=ops%3Arule");
		expect(target.querySelector('[role="status"]')?.textContent).toContain("Deleted 1 entry");
	});

	it("does not delete when confirmation is declined", async () => {
		globalThis.confirm = () => false;
		const target = await mount();
		await selectFirst(target);
		button(target, "Delete").click();
		await dom?.settle();
		expect(dom?.requests.some((r) => r.method === "DELETE")).toBe(false);
	});

	it("prunes the filtered prefix", async () => {
		globalThis.confirm = () => true;
		const target = await mount();
		const prefix = target.querySelector('input[aria-label="Key prefix"]') as HTMLInputElement;
		prefix.value = "tmp:";
		prefix.dispatchEvent(new Event("input"));
		await dom?.settle();
		button(target, "Forget prefix").click();
		await dom?.settle(8);
		const post = dom?.requests.find((r) => r.method === "POST" && r.path === "/api/memory/forget");
		expect(post?.body).toEqual({ prefix: "tmp:" });
	});

	it("removes and adds edges", async () => {
		const target = await mount();
		await selectFirst(target);
		button(target, "Remove").click();
		await dom?.settle(8);
		const del = dom?.requests.find(
			(r) => r.method === "DELETE" && r.path.startsWith("/api/memory/edges"),
		);
		expect(del?.path).toContain("relation=informs");

		const input = target.querySelector('input[aria-label="Target key"]') as HTMLInputElement;
		input.value = "ops:other";
		input.dispatchEvent(new Event("input"));
		await dom?.settle();
		button(target, "Connect").click();
		await dom?.settle(8);
		const post = dom?.requests.find((r) => r.method === "POST" && r.path === "/api/memory/edges");
		expect(post?.body).toEqual({
			source_key: "ops:rule",
			target_key: "ops:other",
			relation: "related_to",
		});
	});

	it("creates a new entry", async () => {
		const target = await mount({ put: () => ({ entry: ENTRY, created: true }) });
		button(target, "New entry").click();
		await dom?.settle();
		const key = target.querySelector("#memory-key") as HTMLInputElement;
		key.value = "ops:new";
		key.dispatchEvent(new Event("input"));
		const value = target.querySelector("#memory-value") as HTMLTextAreaElement;
		value.value = "fresh";
		value.dispatchEvent(new Event("input"));
		await dom?.settle();
		button(target, "Save").click();
		await dom?.settle(8);
		const put = dom?.requests.find((r) => r.method === "PUT");
		expect(put?.body).toEqual({ key: "ops:new", value: "fresh", tier: "default" });
	});
});

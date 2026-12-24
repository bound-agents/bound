import { afterEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

type Tier = "pinned" | "summary" | "default" | "detail";

type Node = {
	key: string;
	value: string;
	tier: Tier;
	source: string | null;
	sourceThreadTitle: string | null;
	lineIndex: number | null;
	modifiedAt: string;
};

type Edge = { sourceKey: string; targetKey: string; relation: string; modifiedAt?: string };

const node = (over: Partial<Node> = {}): Node => ({
	key: "example:key",
	value: "example value",
	tier: "default",
	source: null,
	sourceThreadTitle: null,
	lineIndex: null,
	modifiedAt: "2026-11-18T00:00:00.000Z",
	...over,
});

const META = {
	tiers: ["pinned", "summary", "default", "detail"],
	relations: ["related_to", "informs"],
	agents: [],
	pinned: { count: 2, count_cap: 10, size_cap: 2000 },
};

let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

function entryFor(n: Node) {
	return {
		key: n.key,
		value: n.value,
		tier: n.tier,
		source: n.source,
		agent: null,
		created_at: n.modifiedAt,
		modified_at: n.modifiedAt,
		last_accessed_at: null,
	};
}

async function mount(
	graph: { nodes: Node[]; edges: Edge[]; totalNodes?: number; totalEdges?: number } | null,
	props: Record<string, unknown> = {},
) {
	dom = installDom();
	const harness = dom;
	harness.route("GET", "/api/memory/graph", () =>
		graph === null ? new Response("boom", { status: 500 }) : graph,
	);
	harness.route("GET", "/api/memory/meta", () => META);
	harness.route("GET", "/api/memory/entry", ({ url }) => {
		const key = url.searchParams.get("key");
		const n = graph?.nodes.find((x) => x.key === key) ?? node({ key: key ?? "" });
		const edges = (graph?.edges ?? [])
			.filter((e) => e.sourceKey === key || e.targetKey === key)
			.map((e) => ({
				source_key: e.sourceKey,
				target_key: e.targetKey,
				relation: e.relation,
				weight: 1,
				context: null,
				direction: e.sourceKey === key ? "out" : "in",
				modified_at: n.modifiedAt,
			}));
		return { entry: entryFor(n), edges };
	});
	harness.route("PUT", "/api/memory/entry", ({ body }) => ({
		entry: entryFor(node({ key: (body as { key: string }).key })),
		created: false,
	}));
	harness.route("DELETE", "/api/memory/entry", () => ({ deleted: 1, edges_removed: 0, keys: [] }));
	harness.route("POST", "/api/memory/forget", () => ({ deleted: 4, edges_removed: 0, keys: [] }));
	harness.route("POST", "/api/memory/edges", () => ({ id: "e" }));
	harness.route("DELETE", "/api/memory/edges", () => ({ removed: 1 }));
	const MemoryGraph = (await import("../../components/MemoryGraph.svelte")).default;
	const mounted = await harness.mount(MemoryGraph, props);
	await harness.settle(8);
	return mounted;
}

function button(target: HTMLElement, text: string): HTMLButtonElement {
	const found = [...target.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
	if (!found) throw new Error(`button "${text}" not found`);
	return found as HTMLButtonElement;
}

/** Large deterministic corpus: 40 namespaces x 55 entries, 1,200 edges. */
function bigGraph(): { nodes: Node[]; edges: Edge[] } {
	const nodes: Node[] = [];
	const tiers: Tier[] = ["summary", "default", "detail", "detail"];
	for (let ns = 0; ns < 40; ns++) {
		for (let i = 0; i < 55; i++) {
			nodes.push(node({ key: `ns${ns}:sub${i % 3}:entry${i}`, tier: tiers[i % 4] }));
		}
	}
	for (let p = 0; p < 6; p++) nodes.push(node({ key: `_rule:${p}`, tier: "pinned" }));
	const edges: Edge[] = [];
	for (let i = 0; i < 1200; i++) {
		const a = nodes[(i * 7) % 2200];
		const b = nodes[(i * 13 + 5) % 2200];
		if (a.key !== b.key) edges.push({ sourceKey: a.key, targetKey: b.key, relation: "related_to" });
	}
	return { nodes, edges };
}

describe("MemoryGraph (#498)", () => {
	describe("states", () => {
		it("shows the loading splash, then resolves", async () => {
			let release: ((v: unknown) => void) | null = null;
			dom = installDom();
			dom.route(
				"GET",
				"/api/memory/graph",
				() =>
					new Promise((resolve) => {
						release = resolve;
					}),
			);
			const MemoryGraph = (await import("../../components/MemoryGraph.svelte")).default;
			const mounted = await dom.mount(MemoryGraph, {});
			expect(mounted.target.textContent).toContain("Loading memory graph…");
			expect(mounted.target.querySelector('[role="status"]')?.getAttribute("aria-busy")).toBe(
				"true",
			);
			expect(mounted.target.querySelectorAll(".skel-hub").length).toBeGreaterThan(0);
			release?.({ nodes: [node({ key: "x:1" })], edges: [] });
			await dom.settle();
			expect(mounted.target.textContent).not.toContain("Loading memory graph…");
			expect(mounted.target.querySelectorAll(".skel-hub").length).toBe(0);
		});

		it("renders the empty state when there are no memories", async () => {
			const { target } = await mount({ nodes: [], edges: [] });
			expect(target.textContent).toContain("No memories yet");
		});

		it("shows an error and retries on button click", async () => {
			let attempt = 0;
			dom = installDom();
			dom.route("GET", "/api/memory/graph", () => {
				attempt++;
				if (attempt === 1) return new Response("down", { status: 503 });
				return { nodes: [node({ key: "recovered:1" })], edges: [] };
			});
			const MemoryGraph = (await import("../../components/MemoryGraph.svelte")).default;
			const mounted = await dom.mount(MemoryGraph, {});
			await dom.settle();
			expect(mounted.target.textContent).toContain("HTTP 503");
			await dom.fire(button(mounted.target, "Retry"), "click");
			expect(mounted.target.querySelectorAll("g.hub").length).toBe(1);
			expect(attempt).toBe(2);
		});
	});

	describe("Macro level", () => {
		it("renders a pinned trunk of labeled chips with the budget strip", async () => {
			const { target } = await mount({
				nodes: [
					node({ key: "_rule:a", tier: "pinned" }),
					node({ key: "_rule:b", tier: "pinned" }),
					node({ key: "ops:x" }),
				],
				edges: [],
			});
			const chips = [...target.querySelectorAll("button.pin-chip")].map((c) =>
				c.getAttribute("data-key"),
			);
			expect(chips).toEqual(["_rule:a", "_rule:b"]);
			expect(target.querySelector(".budget-label")?.textContent?.trim()).toBe("pinned 2/10");
			expect(target.querySelector('section[aria-label="Pinned memories"]')).not.toBeNull();
			expect(target.querySelector('section[aria-label="Memory clusters"]')).not.toBeNull();
			expect(target.querySelector(".header-meta")?.textContent).toContain("3 memories");
			// Two used segments plus the free remainder.
			expect(target.querySelectorAll(".budget-strip .bar-segment").length).toBe(3);
			expect(target.querySelector(".budget-strip .free")).not.toBeNull();
		});

		it("aggregates non-pinned entries into labeled cluster stations with tier mix", async () => {
			const { target } = await mount({
				nodes: [
					node({ key: "ops:a", tier: "summary" }),
					node({ key: "ops:b", tier: "detail" }),
					node({ key: "ops:c" }),
					node({ key: "research:a" }),
				],
				edges: [
					{ sourceKey: "ops:a", targetKey: "research:a", relation: "informs" },
					{ sourceKey: "ops:b", targetKey: "research:a", relation: "informs" },
				],
			});
			const hubs = [...target.querySelectorAll("g.hub")];
			const ops = hubs.find((h) => h.getAttribute("data-cluster")?.startsWith("ops"));
			expect(ops?.querySelector(".hub-label")?.textContent?.trim()).toBe("ops");
			expect(ops?.querySelector(".hub-count")?.textContent?.trim()).toBe("3");
			expect(ops?.querySelector("title")?.textContent).toContain(
				"1 summary · 1 default · 1 detail",
			);
			// Two raw edges bundle into one weighted interchange.
			const lines = target.querySelectorAll("path.interchange");
			expect(lines.length).toBe(1);
			expect(lines[0].getAttribute("data-weight")).toBe("2");
			// No pan/zoom chrome anywhere.
			expect(target.querySelector(".zoom-controls")).toBeNull();
		});

		it("stays bounded with 2,000+ memories and 1,000+ edges", async () => {
			const graph = bigGraph();
			expect(graph.nodes.length).toBeGreaterThan(2000);
			expect(graph.edges.length).toBeGreaterThan(1000);
			const { target } = await mount(graph);
			const hubs = target.querySelectorAll("g.hub").length;
			expect(hubs).toBeGreaterThanOrEqual(10);
			expect(hubs).toBeLessThanOrEqual(25);
			expect(target.querySelectorAll("path.interchange").length).toBeLessThanOrEqual(36);
			expect(target.querySelectorAll("button.pin-chip").length).toBe(6);
			// Every hub label is distinct, so no two stations collapse into one smudge.
			const labels = [...target.querySelectorAll(".hub-label")].map((t) => t.textContent?.trim());
			expect(new Set(labels).size).toBe(labels.length);
		});
	});

	describe("thread-hover filtering", () => {
		const graph = {
			nodes: [
				node({ key: "_rule:mine", tier: "pinned" as Tier, source: "thread-sel" }),
				node({ key: "_rule:theirs", tier: "pinned" as Tier, source: "thread-other" }),
				node({ key: "ops:a", source: "thread-sel" }),
				node({ key: "ops:b" }),
				node({ key: "research:a", source: "thread-other" }),
			],
			edges: [],
		};

		it("highlights the pinned rules and clusters the hovered thread touched", async () => {
			const { target } = await mount(graph, {
				selectedThreadId: "thread-sel",
				hoveredThreadTitle: "Selected Thread",
				hoveredThreadColor: 2,
			});
			const chip = (key: string) => target.querySelector(`button.pin-chip[data-key="${key}"]`);
			expect(chip("_rule:mine")?.classList.contains("touched")).toBe(true);
			expect(chip("_rule:theirs")?.classList.contains("dimmed")).toBe(true);
			const hub = (prefix: string) =>
				[...target.querySelectorAll("g.hub")].find((h) =>
					h.getAttribute("data-cluster")?.startsWith(prefix),
				);
			expect(hub("ops")?.classList.contains("touched")).toBe(true);
			expect(hub("ops")?.querySelector(".hub-count")?.textContent).toContain("1 from thread");
			expect(hub("research")?.classList.contains("dimmed")).toBe(true);
			const callout = target.querySelector(".hover-callout");
			expect(callout?.textContent).toContain("Selected Thread");
			expect(callout?.textContent).toContain("2");
		});

		it("renders no highlight without a hovered thread", async () => {
			const { target } = await mount(graph);
			expect(target.querySelector(".touched")).toBeNull();
			expect(target.querySelector(".dimmed")).toBeNull();
			expect(target.querySelector(".hover-callout")).toBeNull();
		});
	});

	describe("Micro level", () => {
		const graph = {
			nodes: [
				node({ key: "ops:hub", tier: "summary" as Tier, value: "The **hub** body" }),
				node({ key: "ops:leaf", source: "thread-abc", sourceThreadTitle: "Origin Thread" }),
				node({ key: "research:far" }),
				node({ key: "research:farther" }),
			],
			edges: [
				{ sourceKey: "ops:hub", targetKey: "ops:leaf", relation: "summarizes" },
				{ sourceKey: "ops:leaf", targetKey: "research:far", relation: "informs" },
				{ sourceKey: "research:far", targetKey: "research:farther", relation: "related_to" },
			],
		};

		async function openOps(props: Record<string, unknown> = {}) {
			const mounted = await mount(graph, props);
			const hub = [...mounted.target.querySelectorAll("g.hub")].find((h) =>
				h.getAttribute("data-cluster")?.startsWith("ops"),
			) as Element;
			await dom?.fire(hub, "click");
			await dom?.settle(8);
			return mounted.target;
		}

		it("clicking a hub opens a bounded ego-graph with relation labels", async () => {
			const target = await openOps();
			expect(target.querySelector("g.hub")).toBeNull();
			const egoNodes = [...target.querySelectorAll("g.ego-node")].map((g) => [
				g.getAttribute("data-key"),
				g.getAttribute("data-hop"),
			]);
			// Center = summary entry; 1 hop = leaf; 2 hops = research:far. Three hops is out.
			expect(egoNodes).toContainEqual(["ops:hub", "0"]);
			expect(egoNodes).toContainEqual(["ops:leaf", "1"]);
			expect(egoNodes).toContainEqual(["research:far", "2"]);
			expect(egoNodes.map(([k]) => k)).not.toContain("research:farther");
			const rels = [...target.querySelectorAll(".rel-label")].map((t) => t.textContent?.trim());
			expect(rels).toEqual(expect.arrayContaining(["summarizes", "informs"]));
			// Full-width Markdown viewer for the center entry below the schematic.
			expect(target.querySelector(".curation .body strong")?.textContent).toBe("hub");
			expect(target.querySelector(".curation .entry-key")?.textContent).toBe("ops:hub");
		});

		it("re-centers on a clicked station and returns to the overview", async () => {
			let navigatedTo: string | null = null;
			const target = await openOps({ onNavigate: (r: string) => (navigatedTo = r) });
			const leaf = target.querySelector('g.ego-node[data-key="ops:leaf"]') as Element;
			await dom?.fire(leaf, "click");
			await dom?.settle(8);
			expect(target.querySelector("g.ego-node.center")?.getAttribute("data-key")).toBe("ops:leaf");
			expect(target.querySelector(".curation .entry-key")?.textContent).toBe("ops:leaf");
			await dom?.fire(target.querySelector(".source-btn") as Element, "click");
			expect(navigatedTo).toBe("/line/thread-abc");
			await dom?.fire(button(target, "← Overview"), "click");
			expect(target.querySelectorAll("g.hub").length).toBe(2);
		});

		it("labels a partial graph and opens search matches outside the overview", async () => {
			const { target } = await mount({
				nodes: [node({ key: "visible:a" })],
				edges: [],
				totalNodes: 5500,
				totalEdges: 11000,
			});
			const omitted = node({ key: "old:omitted", value: "found outside the map" });
			dom?.route("GET", "/api/memory/entries", ({ url }) => {
				expect(url.searchParams.get("q")).toBe("omitted");
				return { entries: [entryFor(omitted)], total: 1, limit: 12, offset: 0 };
			});
			expect(target.textContent).toContain("Partial graph: 1 of 5500 memories · 0 of 11000 edges");
			const input = target.querySelector(
				'input[aria-label="Search memory graph"]',
			) as HTMLInputElement;
			input.value = "omitted";
			input.dispatchEvent(new Event("input"));
			await dom?.settle();
			await Bun.sleep(200);
			await dom?.settle();
			const hit = target.querySelector('button.search-hit[data-key="old:omitted"]');
			expect(hit).not.toBeNull();
			if (!hit) throw new Error("missing off-map search hit");
			await dom?.fire(hit, "click");
			await dom?.settle(8);
			expect(target.querySelector(".curation .entry-key")?.textContent).toBe("old:omitted");
			expect(target.querySelector(".ego-map")).toBeNull();
		});

		it("selecting a search hit opens the entry", async () => {
			const { target } = await mount(graph);
			const input = target.querySelector(
				'input[aria-label="Search memory graph"]',
			) as HTMLInputElement;
			input.value = "farther";
			input.dispatchEvent(new Event("input"));
			await dom?.settle();
			const hits = [...target.querySelectorAll("button.search-hit")];
			expect(hits.map((h) => h.getAttribute("data-key"))).toEqual(["research:farther"]);
			await dom?.fire(hits[0], "click");
			await dom?.settle(8);
			expect(target.querySelector("g.ego-node.center")?.getAttribute("data-key")).toBe(
				"research:farther",
			);
			expect(target.querySelector("button.search-hit")).toBeNull();
		});
	});

	describe("curation wiring", () => {
		const graph = {
			nodes: [node({ key: "ops:hub", tier: "summary" as Tier }), node({ key: "ops:leaf" })],
			edges: [{ sourceKey: "ops:hub", targetKey: "ops:leaf", relation: "summarizes" }],
		};

		async function openHub() {
			const mounted = await mount(graph);
			await dom?.fire(mounted.target.querySelector("g.hub") as Element, "click");
			await dom?.settle(8);
			return mounted.target;
		}

		const graphLoads = () =>
			dom?.requests.filter((r) => r.method === "GET" && r.path === "/api/memory/graph").length ?? 0;

		it("pins via a tier-only PUT and refreshes the graph", async () => {
			const target = await openHub();
			const before = graphLoads();
			await dom?.fire(button(target, "Pin"), "click");
			await dom?.settle(8);
			const put = dom?.requests.find((r) => r.method === "PUT");
			expect(put?.body).toEqual({ key: "ops:hub", tier: "pinned" });
			expect(graphLoads()).toBeGreaterThan(before);
			expect(target.querySelector('[role="status"]')?.textContent).toContain("Moved to pinned");
		});

		it("edits the value", async () => {
			const target = await openHub();
			await dom?.fire(button(target, "Edit"), "click");
			const textarea = target.querySelector("#memory-value") as HTMLTextAreaElement;
			textarea.value = "New body";
			textarea.dispatchEvent(new Event("input"));
			await dom?.settle();
			await dom?.fire(button(target, "Save"), "click");
			await dom?.settle(8);
			const put = dom?.requests.find((r) => r.method === "PUT");
			expect(put?.body).toEqual({ key: "ops:hub", value: "New body", tier: "summary" });
		});

		it("changes tier from the tier select", async () => {
			const target = await openHub();
			const select = target.querySelector('select[aria-label="Change tier"]') as HTMLSelectElement;
			select.value = "detail";
			select.dispatchEvent(new Event("change", { bubbles: true }));
			await dom?.settle(8);
			const put = dom?.requests.find((r) => r.method === "PUT");
			expect(put?.body).toEqual({ key: "ops:hub", tier: "detail" });
		});

		it("connects and disconnects edges", async () => {
			const target = await openHub();
			await dom?.fire(button(target, "Remove"), "click");
			await dom?.settle(8);
			const del = dom?.requests.find(
				(r) => r.method === "DELETE" && r.path.startsWith("/api/memory/edges"),
			);
			expect(del?.path).toContain("relation=summarizes");
			const input = target.querySelector('input[aria-label="Target key"]') as HTMLInputElement;
			input.value = "ops:leaf";
			input.dispatchEvent(new Event("input"));
			await dom?.settle();
			await dom?.fire(button(target, "Connect"), "click");
			await dom?.settle(8);
			const post = dom?.requests.find((r) => r.method === "POST" && r.path === "/api/memory/edges");
			expect(post?.body).toEqual({
				source_key: "ops:hub",
				target_key: "ops:leaf",
				relation: "related_to",
			});
		});

		it("prunes the focused cluster's prefix", async () => {
			globalThis.confirm = () => true;
			const target = await openHub();
			const prefix = target.querySelector('input[aria-label="Prune prefix"]') as HTMLInputElement;
			expect(prefix.value).toBe("ops:");
			await dom?.fire(button(target, "Forget prefix"), "click");
			await dom?.settle(8);
			const post = dom?.requests.find(
				(r) => r.method === "POST" && r.path === "/api/memory/forget",
			);
			expect(post?.body).toEqual({ prefix: "ops:" });
			expect(target.querySelector('[role="status"]')?.textContent).toContain(
				'Deleted 4 entries under "ops:"',
			);
			expect(target.querySelector("g.hub")).not.toBeNull();
		});

		it("deletes an entry and falls back to its cluster", async () => {
			globalThis.confirm = () => true;
			const target = await openHub();
			await dom?.fire(button(target, "Delete"), "click");
			await dom?.settle(8);
			const del = dom?.requests.find(
				(r) => r.method === "DELETE" && r.path.startsWith("/api/memory/entry"),
			);
			expect(del?.path).toContain("key=ops%3Ahub");
			expect(target.querySelector('[role="status"]')?.textContent).toContain("Deleted 1 entry");
			expect(target.querySelector("g.ego-node")).not.toBeNull();
		});
	});
});

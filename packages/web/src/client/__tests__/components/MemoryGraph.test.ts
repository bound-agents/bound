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

type Edge = { sourceKey: string; targetKey: string; relation: string };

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

// Per-test jsdom lifecycle (MemoryGraph has no live timers, so there is no
// cross-test interval to leak). Each test installs a fresh dom and tears it
// down after, matching the McpServersView pattern.
let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

async function mount(
	graph: { nodes: Node[]; edges: Edge[] } | null,
	props: Record<string, unknown> = {},
	options: { status?: number } = {},
) {
	dom = installDom();
	dom.route("GET", "/api/memory/graph", () =>
		graph === null ? new Response("boom", { status: options.status ?? 500 }) : graph,
	);
	const MemoryGraph = (await import("../../components/MemoryGraph.svelte")).default;
	const mounted = await dom.mount(MemoryGraph, props);
	await dom.settle();
	return mounted;
}

describe("MemoryGraph", () => {
	it("loads the graph and renders a node per memory", async () => {
		const { target } = await mount({
			nodes: [
				node({ key: "a:one", tier: "pinned" }),
				node({ key: "b:two", tier: "summary" }),
				node({ key: "c:three", tier: "detail" }),
			],
			edges: [],
		});
		expect(dom.requests.some((r) => r.method === "GET" && r.path === "/api/memory/graph")).toBe(
			true,
		);
		// One <circle>-bearing <g role="button"> per node (plus decoration circles).
		const nodeGroups = target.querySelectorAll('g[role="button"]');
		expect(nodeGroups.length).toBe(3);
		// Stats strip reflects node/edge counts.
		expect(target.textContent?.replace(/\s+/g, " ")).toContain("Nodes");
		const statNumbers = [...target.querySelectorAll(".stat-bit .mono")].map((s) =>
			s.textContent?.trim(),
		);
		expect(statNumbers).toContain("3");
	});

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
		release?.({ nodes: [node({ key: "x:1" })], edges: [] });
		await dom.settle();
		expect(mounted.target.textContent).not.toContain("Loading memory graph…");
	});

	it("renders the empty state when there are no memories", async () => {
		const { target } = await mount({ nodes: [], edges: [] });
		expect(target.textContent?.replace(/\s+/g, " ")).toContain("No memories yet");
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
		const retry = mounted.target.querySelector(".center-state button") as HTMLElement;
		expect(retry?.textContent).toContain("Retry");
		await dom.fire(retry, "click");
		expect(mounted.target.querySelectorAll('g[role="button"]').length).toBe(1);
		expect(attempt).toBe(2);
	});

	it("opens a detail panel with the memory's key and value on node click", async () => {
		const { target } = await mount({
			nodes: [node({ key: "inspect:me", value: "the body text", tier: "pinned" })],
			edges: [],
		});
		expect(target.querySelector(".detail-panel")).toBeNull();
		const nodeGroup = target.querySelector('g[role="button"]') as SVGElement;
		await dom.fire(nodeGroup, "click");
		const panel = target.querySelector(".detail-panel");
		expect(panel).not.toBeNull();
		expect(panel?.textContent).toContain("inspect:me");
		expect(panel?.textContent).toContain("PINNED TIER");
		// Value renders (markdown effect may replace it, but plain text is the fallback).
		expect(panel?.textContent).toContain("the body text");
	});

	it("closes the detail panel via the close button", async () => {
		const { target } = await mount({
			nodes: [node({ key: "closeme:1" })],
			edges: [],
		});
		const nodeGroup = target.querySelector('g[role="button"]') as SVGElement;
		await dom.fire(nodeGroup, "click");
		expect(target.querySelector(".detail-panel")).not.toBeNull();
		const close = target.querySelector(".detail-close") as HTMLElement;
		await dom.fire(close, "click");
		expect(target.querySelector(".detail-panel")).toBeNull();
	});

	it("filters nodes by tier via the tier pills and shows counts", async () => {
		const { target } = await mount({
			nodes: [
				node({ key: "p:1", tier: "pinned" }),
				node({ key: "p:2", tier: "pinned" }),
				node({ key: "d:1", tier: "detail" }),
			],
			edges: [],
		});
		const pills = [...target.querySelectorAll("button.tier-pill")];
		const pinnedPill = pills.find((p) => p.textContent?.includes("PINNED"));
		expect(pinnedPill?.textContent).toMatch(/PINNED\s*2/);
		// Footnote shows "Showing N of M" — all visible initially.
		expect(target.textContent?.replace(/\s+/g, " ")).toContain("Showing 3 of 3 nodes");
		await dom.fire(pinnedPill as Element, "click");
		// Now only the 2 pinned nodes count as shown.
		expect(target.textContent?.replace(/\s+/g, " ")).toContain("Showing 2 of 3 nodes");
	});

	it("navigates to the source thread from the detail panel", async () => {
		let navigatedTo: string | null = null;
		const { target } = await mount(
			{
				nodes: [
					node({
						key: "sourced:1",
						source: "thread-abc",
						sourceThreadTitle: "Origin Thread",
						lineIndex: 4,
					}),
				],
				edges: [],
			},
			{
				onNavigate: (route: string) => {
					navigatedTo = route;
				},
			},
		);
		const nodeGroup = target.querySelector('g[role="button"]') as SVGElement;
		await dom.fire(nodeGroup, "click");
		const sourceBtn = target.querySelector(".source-btn") as HTMLElement;
		expect(sourceBtn?.textContent).toContain("Origin Thread");
		expect(sourceBtn?.textContent).toContain("line 4");
		await dom.fire(sourceBtn, "click");
		expect(navigatedTo).toBe("/line/thread-abc");
	});

	it("lists linked neighbors in the detail panel and jumps between them", async () => {
		const { target } = await mount({
			nodes: [node({ key: "root:node" }), node({ key: "linked:a", tier: "summary" })],
			edges: [{ sourceKey: "root:node", targetKey: "linked:a", relation: "relates_to" }],
		});
		// Node placement sorts by tier, so DOM order is not input order. Click any
		// node, then assert the selected key and its single neighbor are the two
		// endpoints of the one edge.
		const groups = [...target.querySelectorAll('g[role="button"]')];
		await dom.fire(groups[0], "click");
		const selectedKey = target.querySelector(".detail-key")?.textContent?.trim();
		expect(["root:node", "linked:a"]).toContain(selectedKey);
		const neighborBtns = [...target.querySelectorAll("button.neighbor")];
		expect(neighborBtns.length).toBe(1);
		const neighborKey = neighborBtns[0].querySelector(".neighbor-key")?.textContent?.trim();
		const otherKey = selectedKey === "root:node" ? "linked:a" : "root:node";
		expect(neighborKey).toBe(otherKey);
		expect(neighborBtns[0].textContent).toContain("relates_to");
		// Jump to the neighbor; its key now heads the panel.
		await dom.fire(neighborBtns[0], "click");
		expect(target.querySelector(".detail-key")?.textContent?.trim()).toBe(otherKey);
	});

	it("zooms in and out with the zoom controls and resets the view", async () => {
		const { target } = await mount({
			nodes: [node({ key: "z:1" }), node({ key: "z:2" })],
			edges: [],
		});
		const zoomStat = () =>
			[...target.querySelectorAll(".stat-bit")]
				.find((b) => b.textContent?.includes("Zoom"))
				?.querySelector(".mono")
				?.textContent?.trim();
		expect(zoomStat()).toBe("1.0×");
		const [zoomIn, zoomOut, reset] = [...target.querySelectorAll(".zoom-btn")] as HTMLElement[];
		await dom.fire(zoomIn, "click");
		expect(zoomStat()).not.toBe("1.0×");
		await dom.fire(zoomOut, "click");
		await dom.fire(reset, "click");
		expect(zoomStat()).toBe("1.0×");
	});

	it("shows the hovered-thread callout when a selected thread is provided", async () => {
		const { target } = await mount(
			{
				nodes: [
					node({ key: "t:1", source: "thread-sel" }),
					node({ key: "t:2", source: "thread-other" }),
				],
				edges: [],
			},
			{
				selectedThreadId: "thread-sel",
				hoveredThreadTitle: "Selected Thread",
				hoveredThreadColor: 2,
			},
		);
		const callout = target.querySelector(".hover-callout");
		expect(callout).not.toBeNull();
		expect(callout?.textContent).toContain("Selected Thread");
		// One of the two nodes belongs to the selected thread.
		expect(callout?.textContent).toContain("1");
	});

	it("toggles a node selection off when clicked twice", async () => {
		const { target } = await mount({
			nodes: [node({ key: "toggle:1" })],
			edges: [],
		});
		const group = target.querySelector('g[role="button"]') as SVGElement;
		await dom.fire(group, "click");
		expect(target.querySelector(".detail-panel")).not.toBeNull();
		await dom.fire(group, "click");
		expect(target.querySelector(".detail-panel")).toBeNull();
	});

	describe("hover preview popover (#102a)", () => {
		const groupFor = (target: Element, key: string) =>
			target.querySelector(`g[role="button"][data-key="${key}"]`) as SVGElement;

		it("shows key, tier badge and value snippet on pointerenter", async () => {
			const { target } = await mount({
				nodes: [node({ key: "hover:me", value: "short   body\n\ntext", tier: "summary" })],
				edges: [],
			});
			expect(target.querySelector(".node-preview")).toBeNull();
			await dom.fire(groupFor(target, "hover:me"), "pointerenter");
			const preview = target.querySelector(".node-preview") as HTMLElement;
			expect(preview).not.toBeNull();
			expect(preview.getAttribute("role")).toBe("tooltip");
			expect(preview.querySelector(".preview-key")?.textContent).toBe("hover:me");
			const badge = preview.querySelector(".preview-tier");
			expect(badge?.textContent?.trim()).toBe("SUMMARY");
			expect(badge?.classList.contains("tier-summary")).toBe(true);
			// Whitespace collapses into a single compact line.
			expect(preview.querySelector(".preview-snippet")?.textContent).toBe("short body text");
			// Positioned inside the container (jsdom has no layout, so the clamp
			// pins it to the margin).
			expect(preview.style.left).toBe("8px");
			expect(preview.style.top).toBe("8px");
		});

		it("truncates long values to ~160 chars with an ellipsis", async () => {
			const long = "x".repeat(400);
			const { target } = await mount({
				nodes: [node({ key: "long:value", value: long })],
				edges: [],
			});
			await dom.fire(groupFor(target, "long:value"), "pointerenter");
			const snippet = target.querySelector(".preview-snippet")?.textContent ?? "";
			expect(snippet.length).toBe(160);
			expect(snippet.endsWith("…")).toBe(true);
			expect(snippet.slice(0, 159)).toBe("x".repeat(159));
		});

		it("does not truncate values at or under the limit", async () => {
			const exact = "y".repeat(160);
			const { target } = await mount({
				nodes: [node({ key: "exact:value", value: exact })],
				edges: [],
			});
			await dom.fire(groupFor(target, "exact:value"), "pointerenter");
			expect(target.querySelector(".preview-snippet")?.textContent).toBe(exact);
		});

		it("dismisses on pointerleave", async () => {
			const { target } = await mount({
				nodes: [node({ key: "leave:me" })],
				edges: [],
			});
			const g = groupFor(target, "leave:me");
			await dom.fire(g, "pointerenter");
			expect(target.querySelector(".node-preview")).not.toBeNull();
			await dom.fire(g, "pointerleave");
			expect(target.querySelector(".node-preview")).toBeNull();
		});

		it("follows the hovered node and ignores a stale leave from another node", async () => {
			const { target } = await mount({
				nodes: [node({ key: "n:a", tier: "pinned" }), node({ key: "n:b", tier: "detail" })],
				edges: [],
			});
			await dom.fire(groupFor(target, "n:a"), "pointerenter");
			await dom.fire(groupFor(target, "n:b"), "pointerenter");
			await dom.fire(groupFor(target, "n:a"), "pointerleave");
			const preview = target.querySelector(".node-preview");
			expect(preview?.querySelector(".preview-key")?.textContent).toBe("n:b");
			expect(preview?.querySelector(".preview-tier")?.textContent?.trim()).toBe("DETAIL");
		});

		it("dismisses when the hovered node is clicked/selected", async () => {
			const { target } = await mount({
				nodes: [node({ key: "select:me", value: "body" })],
				edges: [],
			});
			const g = groupFor(target, "select:me");
			await dom.fire(g, "pointerenter");
			expect(target.querySelector(".node-preview")).not.toBeNull();
			await dom.fire(g, "click");
			expect(target.querySelector(".node-preview")).toBeNull();
			expect(target.querySelector(".detail-panel")).not.toBeNull();
		});

		it("dismisses when the hovered node is selected via keyboard", async () => {
			const { target } = await mount({
				nodes: [node({ key: "kbd:me" })],
				edges: [],
			});
			const g = groupFor(target, "kbd:me");
			await dom.fire(g, "pointerenter");
			await dom.fire(g, "keydown", { key: "Enter" });
			expect(target.querySelector(".node-preview")).toBeNull();
			expect(target.querySelector(".detail-panel")).not.toBeNull();
		});
	});
});

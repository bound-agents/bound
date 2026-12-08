import { afterAll, afterEach, describe, expect, it } from "bun:test";
import type { YardNodeState, YardTreeSnapshot } from "../../lib/yard-execution";
import { installDom } from "../harness/dom";

// YardExecutionPanel renders a Yard run as a status header, a collapsible
// program, and a stage tree of real runtime steps (all/sequence groups, aux,
// infer, tool). Every step is a <button> that expands its details in place;
// aux steps carry a direct link to their child line.

const dom = installDom();
afterAll(() => dom.teardown());
const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
});

const TIMEOUT = 30000;

function node(over: Partial<YardNodeState> & Pick<YardNodeState, "id">): YardNodeState {
	return {
		parentId: null,
		node: { kind: "run", depth: 0 },
		phase: "started",
		seq: 0,
		startSeq: 0,
		...over,
	} as YardNodeState;
}

function tree(over: Partial<YardTreeSnapshot> = {}): YardTreeSnapshot {
	return {
		traceId: "abcd1234ef567890",
		runId: "run0",
		phase: "started",
		nodes: [
			node({ id: "run0", runtimeId: "run0", phase: "started", startSeq: 0 }),
			node({
				id: "tool0",
				parentId: "run0",
				runtimeId: "tool0",
				node: { kind: "tool", name: "read" },
				phase: "completed",
				startSeq: 1,
				summary: "read a source file",
			}),
		],
		...over,
	};
}

async function mountPanel(snapshot: YardTreeSnapshot) {
	const Comp = (await import("../../components/YardExecutionPanel.svelte")).default;
	const handle = await dom.mount(Comp, { tree: snapshot });
	unmounts.push(handle.unmount);
	return handle;
}

const click = (el: Element | null | undefined) =>
	el?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
const stepOf = (target: Element, id: string) =>
	target.querySelector(`.yard-step[data-node-id="${id}"]`);

describe("YardExecutionPanel", () => {
	it(
		"renders the running header, trace id, phase chip and progress counts",
		async () => {
			const { target } = await mountPanel(tree());
			const panel = target.querySelector(".yard-execution-panel");
			expect(panel?.classList.contains("started")).toBe(true);
			expect(target.querySelector(".eyebrow")?.textContent).toBe("Yard execution");
			expect(target.querySelector(".trace")?.textContent).toContain("abcd1234");
			expect(target.querySelector(".phase-chip")?.getAttribute("aria-label")).toBe(
				"Execution status: Running",
			);
			const progress = target.querySelector(".progress")?.textContent ?? "";
			// The root run node is structure, not a step (#477).
			expect(progress).toContain("1/1 nodes settled");
			expect(progress).not.toContain("running");
		},
		TIMEOUT,
	);

	it(
		"renders steps as buttons with kind, label and status, never clickable divs",
		async () => {
			const { target } = await mountPanel(tree());
			const step = stepOf(target, "tool0");
			expect(step?.getAttribute("data-kind")).toBe("tool");
			expect(step?.getAttribute("data-status")).toBe("ok");
			const toggle = step?.querySelector("button.step-toggle");
			expect(toggle?.getAttribute("type")).toBe("button");
			expect(toggle?.getAttribute("aria-expanded")).toBe("false");
			expect(toggle?.textContent).toContain("read");
			expect(toggle?.textContent).toContain("Complete");
			expect(target.querySelector(".svelte-flow")).toBeNull();
		},
		TIMEOUT,
	);

	it(
		"shows the failed phase chip and a failure count when a node failed",
		async () => {
			const snapshot = tree({
				phase: "failed",
				nodes: [
					node({ id: "run0", runtimeId: "run0", phase: "failed" }),
					node({
						id: "tool0",
						parentId: "run0",
						runtimeId: "tool0",
						node: { kind: "tool", name: "read" },
						phase: "failed",
						startSeq: 1,
						summary: "ENOENT",
					}),
				],
			});
			const { target } = await mountPanel(snapshot);
			expect(target.querySelector(".yard-execution-panel")?.classList.contains("failed")).toBe(
				true,
			);
			expect(target.querySelector(".eyebrow")?.textContent).toBe("Yard failed");
			expect(target.querySelector(".failure-count")?.textContent).toContain("failed");
			expect(stepOf(target, "tool0")?.getAttribute("data-status")).toBe("error");
		},
		TIMEOUT,
	);

	it(
		"expands a step in place to show its args and result, and collapses it again",
		async () => {
			const snapshot = tree({
				nodes: [
					node({ id: "run0", runtimeId: "run0" }),
					node({
						id: "tool0",
						parentId: "run0",
						runtimeId: "tool0",
						node: { kind: "tool", name: "read" },
						phase: "completed",
						startSeq: 1,
						inputPreview: '{"path":"README.md"}',
						resultPreview: "# bound readme",
					}),
				],
			});
			const { target } = await mountPanel(snapshot);
			const toggle = stepOf(target, "tool0")?.querySelector("button.step-toggle");
			expect(stepOf(target, "tool0")?.querySelector(".step-detail")).toBeNull();
			click(toggle);
			await dom.settle(6);
			const detail = stepOf(target, "tool0")?.querySelector(".step-detail");
			expect(toggle?.getAttribute("aria-expanded")).toBe("true");
			expect(detail?.id).toBe(toggle?.getAttribute("aria-controls") ?? "missing");
			expect(detail?.querySelector('[data-section="args"]')?.textContent).toContain("README.md");
			expect(detail?.querySelector('[data-section="result"]')?.textContent).toContain(
				"bound readme",
			);
			expect(detail?.querySelector(".yard-code-block")).not.toBeNull();
			click(toggle);
			await dom.settle(6);
			expect(stepOf(target, "tool0")?.querySelector(".step-detail")).toBeNull();
		},
		TIMEOUT,
	);

	it(
		"renders all groups as parallel lanes with aux agents, infer models and thread links",
		async () => {
			const snapshot = tree({
				nodes: [
					node({ id: "run0", runtimeId: "run0" }),
					node({
						id: "grp0",
						parentId: "run0",
						runtimeId: "grp0",
						node: { kind: "all" },
						phase: "started",
						startSeq: 1,
					}),
					node({
						id: "aux0",
						parentId: "grp0",
						runtimeId: "aux0",
						node: { kind: "tool", name: "aux:reviewer" },
						phase: "completed",
						startSeq: 2,
						threadId: "child-thread-1",
						resultPreview: "LGTM",
					}),
					node({
						id: "inf0",
						parentId: "grp0",
						runtimeId: "inf0",
						node: { kind: "inference", model: "opus" },
						phase: "started",
						startSeq: 3,
					}),
				],
			});
			const { target } = await mountPanel(snapshot);
			const group = stepOf(target, "grp0");
			expect(group?.getAttribute("data-kind")).toBe("all");
			expect(group?.getAttribute("data-status")).toBe("running");
			expect(group?.querySelector(".step-children.parallel")).not.toBeNull();
			expect(group?.querySelector(".step-toggle")?.textContent).toContain("×2");
			const aux = stepOf(target, "aux0");
			expect(aux?.textContent).toContain("reviewer");
			const link = aux?.querySelector("a.aux-link");
			expect(link?.getAttribute("href")).toBe("#/line/child-thread-1");
			// The link sits beside the toggle button, not nested inside it.
			expect(link?.closest("button")).toBeNull();
			expect(stepOf(target, "inf0")?.textContent).toContain("opus");
			expect(stepOf(target, "inf0")?.getAttribute("data-status")).toBe("running");
		},
		TIMEOUT,
	);

	it(
		"expands and collapses every step at once",
		async () => {
			const { target } = await mountPanel(tree());
			const all = target.querySelector(".progress button.link-button");
			expect(all?.textContent).toBe("Expand all");
			click(all);
			await dom.settle(6);
			expect(target.querySelectorAll(".step-detail").length).toBe(1);
			expect(all?.textContent).toBe("Collapse all");
			click(all);
			await dom.settle(6);
			expect(target.querySelectorAll(".step-detail").length).toBe(0);
		},
		TIMEOUT,
	);

	it(
		"keeps the program collapsible and never truncated",
		async () => {
			const program = `function* main() {\n${'  yield tool("read", {});\n'.repeat(50)}}`;
			const { target } = await mountPanel(tree({ programPreview: program }));
			const details = target.querySelector("details.yard-program") as HTMLDetailsElement | null;
			expect(details).not.toBeNull();
			expect(details?.open).toBe(false);
			expect(details?.querySelector("summary")?.textContent).toContain("52 lines");
			const code = details?.querySelector(".yard-code-block")?.textContent ?? "";
			expect(code.split('yield tool("read"').length - 1).toBe(50);
		},
		TIMEOUT,
	);

	it(
		"renders a persisted completion as a settled reconstruction with a result footer",
		async () => {
			const snapshot: YardTreeSnapshot = {
				traceId: "persisted01",
				runId: "persisted01",
				phase: "completed",
				resultPreview: JSON.stringify({ answer: 42, ok: true }),
				startedAt: "2026-12-03T10:00:00.000Z",
				finishedAt: "2026-12-03T10:01:05.000Z",
				nodes: [
					node({ id: "persisted01:root", phase: "settled" }),
					node({
						id: "persisted01:0",
						parentId: "persisted01:root",
						node: { kind: "tool", name: "aux: scout" },
						phase: "settled",
						startSeq: 1,
						detail: { instructions: "survey the repo" },
					}),
				],
			};
			const { target } = await mountPanel(snapshot);
			expect(target.querySelector(".reconstructed")).not.toBeNull();
			expect(target.querySelector(".elapsed")?.textContent).toBe("1m 5s");
			const step = stepOf(target, "persisted01:0");
			expect(step?.getAttribute("data-status")).toBe("settled");
			click(step?.querySelector(".step-toggle"));
			await dom.settle(6);
			expect(step?.querySelector('[data-section="instructions"]')?.textContent).toContain(
				"survey the repo",
			);
			const footer = target.querySelector("footer");
			expect(footer?.querySelector("summary")?.textContent).toContain("Result");
			expect(footer?.querySelector(".yard-code-block")?.textContent).toContain("answer");
		},
		TIMEOUT,
	);

	it(
		"omits the result footer when there is no result or summary",
		async () => {
			const { target } = await mountPanel(tree());
			expect(target.querySelector("footer")).toBeNull();
		},
		TIMEOUT,
	);

	it(
		"announces progress to the live region after the debounce",
		async () => {
			const running = tree();
			running.nodes.push(
				node({
					id: "inf0",
					parentId: "run0",
					runtimeId: "inf0",
					node: { kind: "inference", model: "opus" },
					phase: "started",
					startSeq: 2,
				}),
			);
			const { target } = await mountPanel(running);
			const live = target.querySelector(".sr-only") as HTMLElement;
			expect(live.getAttribute("aria-live")).toBe("polite");
			await new Promise((resolve) => setTimeout(resolve, 260));
			await dom.settle(4);
			expect(live.textContent).toContain("1 of 2 nodes settled");
			expect(live.textContent).toContain("1 running");
		},
		TIMEOUT,
	);

	const parallelTree = () =>
		tree({
			nodes: [
				node({ id: "run0", runtimeId: "run0" }),
				node({
					id: "grp0",
					parentId: "run0",
					runtimeId: "grp0",
					node: { kind: "all" },
					phase: "started",
					startSeq: 1,
				}),
				node({
					id: "aux0",
					parentId: "grp0",
					runtimeId: "aux0",
					node: { kind: "tool", name: "aux:reviewer" },
					phase: "completed",
					startSeq: 2,
					startedAt: "2026-12-08T10:00:00.000Z",
					finishedAt: "2026-12-08T10:00:02.000Z",
					threadId: "child-thread-1",
					inputPreview: '{"instructions":"review the diff"}',
					resultPreview: "LGTM",
				}),
				node({
					id: "inf0",
					parentId: "grp0",
					runtimeId: "inf0",
					node: { kind: "inference", model: "opus" },
					phase: "started",
					startSeq: 3,
				}),
			],
		});

	it(
		"draws a series-parallel schematic with pulsing live branches and settled ticks",
		async () => {
			const { target } = await mountPanel(parallelTree());
			const schematic = target.querySelector(".yard-schematic");
			expect(schematic?.getAttribute("data-mode")).toBe("wide");
			expect(schematic?.querySelector("svg.schematic-wires")).not.toBeNull();
			const buttons = [...(schematic?.querySelectorAll("button.schematic-node") ?? [])];
			expect(buttons.map((b) => b.getAttribute("data-schematic-id"))).toEqual([
				"grp0",
				"aux0",
				"inf0",
			]);
			expect(buttons.every((b) => b.getAttribute("type") === "button")).toBe(true);
			expect(buttons[0]?.getAttribute("aria-label")).toContain("2 parallel branches");
			const live = schematic?.querySelector('path.wire.live[data-edge-id="grp0<inf0"]');
			expect(live).not.toBeNull();
			expect(schematic?.querySelector('path.wire.live[data-edge-id="grp0<aux0"]')).toBeNull();
			const mark = schematic?.querySelector('[data-marker-id="grp0|aux0"]');
			expect(mark?.querySelector(".tick")).not.toBeNull();
			expect(mark?.querySelector(".duration-mark")?.textContent).toBe("2.0s");
			const link = schematic?.querySelector("a.schematic-line-link");
			expect(link?.getAttribute("href")).toBe("#/line/child-thread-1");
			expect(link?.closest("button")).toBeNull();
		},
		TIMEOUT,
	);

	it(
		"focuses and expands the matching inspector step when a schematic node is clicked",
		async () => {
			const { target } = await mountPanel(parallelTree());
			const schematicNode = target.querySelector('button.schematic-node[data-schematic-id="aux0"]');
			click(schematicNode);
			await dom.settle(6);
			const step = stepOf(target, "aux0");
			const toggle = step?.querySelector("button.step-toggle");
			expect(toggle?.getAttribute("aria-expanded")).toBe("true");
			expect(step?.querySelector('[data-section="result"]')?.textContent).toContain("LGTM");
			expect(target.ownerDocument.activeElement).toBe(toggle ?? null);
			expect(schematicNode?.classList.contains("selected")).toBe(true);
			// Clicking again keeps the step open rather than toggling it shut.
			click(schematicNode);
			await dom.settle(6);
			expect(toggle?.getAttribute("aria-expanded")).toBe("true");
		},
		TIMEOUT,
	);

	it(
		"reflows the schematic vertically below 640px",
		async () => {
			const original = globalThis.matchMedia;
			const narrow = (query: string) =>
				({
					...original(query),
					matches: query.includes("max-width: 640px"),
				}) as MediaQueryList;
			globalThis.matchMedia = narrow;
			try {
				const { target } = await mountPanel(parallelTree());
				await dom.settle(4);
				const schematic = target.querySelector(".yard-schematic");
				expect(schematic?.getAttribute("data-mode")).toBe("stacked");
				const style = (id: string) =>
					(schematic?.querySelector(`[data-schematic-id="${id}"]`) as HTMLElement | null)?.style;
				expect(style("aux0")?.left).toBe(style("inf0")?.left);
				expect(Number.parseFloat(style("inf0")?.top ?? "0")).toBeGreaterThan(
					Number.parseFloat(style("aux0")?.top ?? "0"),
				);
			} finally {
				globalThis.matchMedia = original;
			}
		},
		TIMEOUT,
	);

	it(
		"omits the schematic when no effects were recorded",
		async () => {
			const { target } = await mountPanel(
				tree({ nodes: [node({ id: "run0", runtimeId: "run0" })] }),
			);
			expect(target.querySelector(".yard-schematic")).toBeNull();
		},
		TIMEOUT,
	);
});

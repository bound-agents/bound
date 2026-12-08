import { describe, expect, it } from "bun:test";
import { layoutYardSchematic, SCHEMATIC, type YardSchematicLayout } from "../yard-schematic";
import type { YardTimelineNode, YardTimelineStatus } from "../yard-timeline";

function n(
	id: string,
	kind: YardTimelineNode["kind"],
	children: YardTimelineNode[] = [],
	status: YardTimelineStatus = "ok",
	over: Partial<YardTimelineNode> = {},
): YardTimelineNode {
	return { id, kind, label: kind, status, observed: true, sections: [], children, ...over };
}

const root = (children: YardTimelineNode[]) => n("run", "run", children);
const box = (layout: YardSchematicLayout, id: string) => {
	const found = layout.boxes.find((b) => b.id === id);
	if (!found) throw new Error(`missing box ${id}`);
	return found;
};

describe("layoutYardSchematic — wide", () => {
	it("lays an empty run out as nothing", () => {
		const layout = layoutYardSchematic(root([]));
		expect(layout.boxes).toEqual([]);
		expect(layout.height).toBe(0);
	});

	it("puts a sequential spine left to right on one centre line with spine edges", () => {
		const layout = layoutYardSchematic(
			root([n("a", "tool"), n("b", "infer"), n("c", "aux", [], "running")]),
		);
		const [a, b, c] = ["a", "b", "c"].map((id) => box(layout, id));
		expect(a?.x).toBe(0);
		expect(b?.x).toBe(SCHEMATIC.nodeW + SCHEMATIC.seriesGap);
		expect(c?.x).toBe(2 * (SCHEMATIC.nodeW + SCHEMATIC.seriesGap));
		expect(new Set([a?.y, b?.y, c?.y]).size).toBe(1);
		expect(layout.edges.map((e) => e.role)).toEqual(["spine", "spine"]);
		expect(layout.edges.every((e) => !e.live)).toBe(true);
		expect(layout.width).toBe(3 * SCHEMATIC.nodeW + 2 * SCHEMATIC.seriesGap);
		expect(layout.height).toBe(SCHEMATIC.nodeH);
	});

	it("fans all() out into stacked parallel tracks between a fork junction and a join", () => {
		const group = n(
			"g",
			"all",
			[
				n("x", "aux", [], "ok", { durationMs: 1500 }),
				n("y", "aux", [], "running"),
				n("z", "aux", [], "pending"),
			],
			"running",
		);
		const layout = layoutYardSchematic(root([n("first", "tool"), group, n("last", "infer")]));
		const junction = box(layout, "g");
		expect(junction.role).toBe("junction");
		const tracks = ["x", "y", "z"].map((id) => box(layout, id));
		// Branches share an x column and stack top to bottom without overlap.
		expect(new Set(tracks.map((t) => t.x)).size).toBe(1);
		for (let i = 1; i < tracks.length; i++) {
			const prev = tracks[i - 1];
			const cur = tracks[i];
			expect(cur && prev && cur.y >= prev.y + prev.h).toBe(true);
		}
		expect(tracks[0]?.x).toBeGreaterThan(junction.x + (junction.w ?? 0));
		// The spine passes through the junction centre and the series neighbours.
		const spine = junction.y + junction.h / 2;
		expect(box(layout, "first").y + SCHEMATIC.nodeH / 2).toBe(spine);
		expect(box(layout, "last").y + SCHEMATIC.nodeH / 2).toBe(spine);
		const firstTrack = box(layout, "x");
		expect(box(layout, "last").x).toBeGreaterThan(firstTrack.x + (firstTrack.w ?? 0));
		// Live branches pulse; settled branches get crisp ticks with duration markers.
		const branches = layout.edges.filter((e) => e.role === "branch");
		expect(branches.map((e) => [e.id, e.live])).toEqual([
			["g<x", false],
			["g<y", true],
			["g<z", false],
		]);
		expect(layout.markers.map((m) => [m.id, m.label])).toEqual([["g|x", "1.5s"]]);
	});

	it("lays nested series inside a parallel branch and keeps the group as wide as its widest track", () => {
		const seq = n("s", "sequence", [n("s1", "tool"), n("s2", "tool")]);
		const group = n("g", "all", [seq, n("solo", "infer")]);
		const layout = layoutYardSchematic(root([group]));
		const s1 = box(layout, "s1");
		const s2 = box(layout, "s2");
		expect(s2.x).toBe(s1.x + SCHEMATIC.nodeW + SCHEMATIC.seriesGap);
		expect(s1.y).toBe(s2.y);
		// The sequence itself is the branch's spine, not a box.
		expect(layout.boxes.some((b) => b.id === "s")).toBe(false);
		const trackW = 2 * SCHEMATIC.nodeW + SCHEMATIC.seriesGap;
		expect(layout.width).toBe(SCHEMATIC.junction + SCHEMATIC.forkGap + trackW + SCHEMATIC.joinGap);
		expect(layout.edges.find((e) => e.id === "s>s2")?.role).toBe("spine");
	});

	it("handles all() nested in all() and leads nested runs with a junction", () => {
		const inner = n("inner", "all", [n("i1", "tool"), n("i2", "tool")]);
		const nested = n("nested", "run", [n("r1", "aux")]);
		const layout = layoutYardSchematic(root([n("outer", "all", [inner, nested])]));
		expect(box(layout, "inner").role).toBe("junction");
		expect(box(layout, "nested").role).toBe("junction");
		expect(box(layout, "r1").role).toBe("step");
		const ids = layout.boxes.map((b) => b.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const b of layout.boxes) {
			expect(b.x + (b.w ?? 0)).toBeLessThanOrEqual(layout.width ?? 0);
			expect(b.y + b.h).toBeLessThanOrEqual(layout.height);
		}
	});

	it("renders an empty all() as a plain step box", () => {
		const layout = layoutYardSchematic(root([n("g", "all", [], "pending")]));
		expect(box(layout, "g").role).toBe("step");
	});
});

describe("layoutYardSchematic — stacked", () => {
	it("reflows parallel branches vertically, indented under their junction", () => {
		const group = n("g", "all", [n("x", "aux"), n("y", "aux", [], "running")], "running");
		const layout = layoutYardSchematic(root([n("first", "tool"), group]), "stacked");
		expect(layout.mode).toBe("stacked");
		expect(layout.width).toBeNull();
		const first = box(layout, "first");
		const junction = box(layout, "g");
		const x = box(layout, "x");
		const y = box(layout, "y");
		expect(first.w).toBeNull();
		expect(junction.y).toBeGreaterThanOrEqual(first.y + first.h);
		expect(x.x).toBe(SCHEMATIC.stackIndent);
		expect(y.x).toBe(SCHEMATIC.stackIndent);
		expect(x.y).toBeGreaterThanOrEqual(junction.y + junction.h);
		expect(y.y).toBeGreaterThanOrEqual(x.y + x.h);
		expect(layout.height).toBeGreaterThanOrEqual(y.y + y.h);
		expect(layout.edges.find((e) => e.id === "g<y")?.live).toBe(true);
		expect(layout.markers.map((m) => m.id)).toEqual(["g|x"]);
	});
});

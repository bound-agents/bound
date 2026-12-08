import { formatDuration, type YardTimelineNode, type YardTimelineStatus } from "./yard-timeline";

/**
 * Series-parallel layout for the Yard execution schematic (#499).
 *
 * The schematic is a pure projection of the runtime stage tree built by
 * `buildYardTimeline`: sequences and runs lay their children out in series
 * along a spine, `all()` groups fan their children out into parallel tracks
 * that rejoin after the group. Leaves (aux / infer / tool / dynamic) and empty
 * containers become fixed-size step boxes; `all()` groups and nested runs get
 * a small junction box so every structural node stays clickable.
 *
 * Two orientations:
 * - `wide`: the spine runs left to right and parallel tracks stack top to
 *   bottom between a fork and a join. Coordinates are absolute pixels.
 * - `stacked` (narrow viewports): the spine runs top to bottom and parallel
 *   branches reflow vertically, indented under their junction and hung off a
 *   rail. Boxes fill the remaining width (`w === null`), so only x offsets of
 *   rails are drawn in pixels.
 */
export type YardSchematicMode = "wide" | "stacked";

export interface YardSchematicBox {
	id: string;
	node: YardTimelineNode;
	role: "step" | "junction";
	x: number;
	y: number;
	/** Pixel width, or `null` to fill the remaining row width (stacked mode). */
	w: number | null;
	h: number;
}

interface YardSchematicEdge {
	id: string;
	/** SVG path data in pixel coordinates. */
	d: string;
	/** `spine` joins series neighbours; `branch` is one track of an `all()` group. */
	role: "spine" | "branch";
	status: YardTimelineStatus;
	/** True while the branch is in flight: rendered as a subtle flow pulse. */
	live: boolean;
}

interface YardSchematicMarker {
	id: string;
	/** Path data for the crisp settled tick. */
	tick: string;
	status: YardTimelineStatus;
	/** Duration label anchored at (`x`, `y`), when the branch recorded one. */
	label?: string;
	x: number;
	y: number;
}

export interface YardSchematicLayout {
	mode: YardSchematicMode;
	/** Total pixel width in wide mode; `null` in stacked mode (fills the container). */
	width: number | null;
	height: number;
	boxes: YardSchematicBox[];
	edges: YardSchematicEdge[];
	markers: YardSchematicMarker[];
}

export const SCHEMATIC = {
	nodeW: 152,
	nodeH: 40,
	junction: 22,
	seriesGap: 26,
	parallelGap: 10,
	forkGap: 20,
	joinGap: 54,
	stackGap: 10,
	stackNodeH: 40,
	stackJunctionH: 24,
	stackIndent: 22,
	rail: 11,
} as const;

const TERMINAL: ReadonlySet<YardTimelineStatus> = new Set(["ok", "error", "cancelled", "settled"]);

type Shape = "leaf" | "series" | "parallel";

function shapeOf(node: YardTimelineNode): Shape {
	if (!node.children.length) return "leaf";
	return node.kind === "all" ? "parallel" : "series";
}

/** A nested run (not the root) leads its series with a junction box. */
function hasLeadJunction(node: YardTimelineNode, isRoot: boolean): boolean {
	return !isRoot && node.kind === "run" && node.children.length > 0;
}

function round(n: number): number {
	return Math.round(n * 10) / 10;
}

interface WideSize {
	w: number;
	h: number;
	/** Distance from the block's top to its spine. */
	spine: number;
}

function layoutWide(root: YardTimelineNode): YardSchematicLayout {
	const S = SCHEMATIC;
	const sizes = new Map<YardTimelineNode, WideSize>();
	const junctionSize: WideSize = { w: S.junction, h: S.junction, spine: S.junction / 2 };

	const measure = (node: YardTimelineNode, isRoot: boolean): WideSize => {
		const cached = sizes.get(node);
		if (cached) return cached;
		let size: WideSize;
		const shape = shapeOf(node);
		if (shape === "leaf") {
			size = { w: S.nodeW, h: S.nodeH, spine: S.nodeH / 2 };
		} else if (shape === "series") {
			const items = node.children.map((child) => measure(child, false));
			if (hasLeadJunction(node, isRoot)) items.unshift(junctionSize);
			const spine = Math.max(...items.map((item) => item.spine));
			const h = Math.max(...items.map((item) => spine - item.spine + item.h));
			const w = items.reduce((sum, item) => sum + item.w, 0) + S.seriesGap * (items.length - 1);
			size = { w, h, spine };
		} else {
			const items = node.children.map((child) => measure(child, false));
			const branchesH =
				items.reduce((sum, item) => sum + item.h, 0) + S.parallelGap * (items.length - 1);
			const h = Math.max(branchesH, S.junction);
			const maxW = Math.max(...items.map((item) => item.w));
			size = { w: S.junction + S.forkGap + maxW + S.joinGap, h, spine: h / 2 };
		}
		sizes.set(node, size);
		return size;
	};

	const boxes: YardSchematicBox[] = [];
	const edges: YardSchematicEdge[] = [];
	const markers: YardSchematicMarker[] = [];

	const place = (node: YardTimelineNode, x: number, y: number, isRoot: boolean) => {
		const size = measure(node, isRoot);
		const shape = shapeOf(node);
		if (shape === "leaf") {
			boxes.push({ id: node.id, node, role: "step", x, y, w: size.w, h: size.h });
			return;
		}
		const spineY = y + size.spine;
		if (shape === "series") {
			let cursor = x;
			let prevExit: number | null = null;
			let prevStatus: YardTimelineStatus | null = null;
			const lead = hasLeadJunction(node, isRoot);
			if (lead) {
				boxes.push({
					id: node.id,
					node,
					role: "junction",
					x: cursor,
					y: spineY - S.junction / 2,
					w: S.junction,
					h: S.junction,
				});
				prevExit = cursor + S.junction;
				prevStatus = node.status;
				cursor += S.junction + S.seriesGap;
			}
			for (const child of node.children) {
				const childSize = measure(child, false);
				if (prevExit !== null) {
					edges.push({
						id: `${node.id}>${child.id}`,
						d: `M${round(prevExit)} ${round(spineY)}H${round(cursor)}`,
						role: "spine",
						status: prevStatus ?? child.status,
						live: false,
					});
				}
				place(child, cursor, spineY - childSize.spine, false);
				prevExit = cursor + childSize.w;
				prevStatus = child.status;
				cursor += childSize.w + S.seriesGap;
			}
			return;
		}
		// parallel: junction at the fork, tracks stacked, a join at the right edge.
		boxes.push({
			id: node.id,
			node,
			role: "junction",
			x,
			y: spineY - S.junction / 2,
			w: S.junction,
			h: S.junction,
		});
		const items = node.children.map((child) => measure(child, false));
		const branchesH =
			items.reduce((sum, item) => sum + item.h, 0) + S.parallelGap * (items.length - 1);
		const maxW = Math.max(...items.map((item) => item.w));
		const forkX = x + S.junction;
		const bx = forkX + S.forkGap;
		const trackEnd = bx + maxW;
		const joinX = x + size.w;
		let by = y + (size.h - branchesH) / 2;
		node.children.forEach((child, index) => {
			const childSize = items[index] as WideSize;
			const cy = by + childSize.spine;
			const midFork = forkX + S.forkGap / 2;
			const joinStart = trackEnd + S.joinGap - 14;
			const midJoin = (joinStart + joinX) / 2;
			const live = child.status === "running";
			edges.push({
				id: `${node.id}<${child.id}`,
				d:
					`M${round(forkX)} ${round(spineY)}C${round(midFork)} ${round(spineY)} ${round(midFork)} ${round(cy)} ${round(bx)} ${round(cy)}` +
					`M${round(bx + childSize.w)} ${round(cy)}H${round(joinStart)}` +
					`C${round(midJoin)} ${round(cy)} ${round(midJoin)} ${round(spineY)} ${round(joinX)} ${round(spineY)}`,
				role: "branch",
				status: child.status,
				live,
			});
			place(child, bx, by, false);
			if (TERMINAL.has(child.status)) {
				const tickX = trackEnd + 6;
				markers.push({
					id: `${node.id}|${child.id}`,
					tick: `M${round(tickX)} ${round(cy - 5)}V${round(cy + 5)}`,
					status: child.status,
					...(child.durationMs !== undefined ? { label: formatDuration(child.durationMs) } : {}),
					x: round(tickX + 4),
					y: round(cy - 4),
				});
			}
			by += childSize.h + S.parallelGap;
		});
	};

	const size = measure(root, true);
	if (shapeOf(root) === "leaf") return emptyLayout("wide");
	place(root, 0, 0, true);
	return { mode: "wide", width: size.w, height: size.h, boxes, edges, markers };
}

interface StackSize {
	h: number;
	/** Distance from the block's top to the centre of its first row. */
	head: number;
}

function layoutStacked(root: YardTimelineNode): YardSchematicLayout {
	const S = SCHEMATIC;
	const sizes = new Map<YardTimelineNode, StackSize>();

	const measure = (node: YardTimelineNode, isRoot: boolean): StackSize => {
		const cached = sizes.get(node);
		if (cached) return cached;
		let size: StackSize;
		const shape = shapeOf(node);
		if (shape === "leaf") {
			size = { h: S.stackNodeH, head: S.stackNodeH / 2 };
		} else if (shape === "series") {
			const items = node.children.map((child) => measure(child, false));
			const lead = hasLeadJunction(node, isRoot);
			if (lead) items.unshift({ h: S.stackJunctionH, head: S.stackJunctionH / 2 });
			const h = items.reduce((sum, item) => sum + item.h, 0) + S.stackGap * (items.length - 1);
			size = { h, head: (items[0] as StackSize).head };
		} else {
			const items = node.children.map((child) => measure(child, false));
			const h = S.stackJunctionH + items.reduce((sum, item) => sum + item.h + S.stackGap, 0);
			size = { h, head: S.stackJunctionH / 2 };
		}
		sizes.set(node, size);
		return size;
	};

	const boxes: YardSchematicBox[] = [];
	const edges: YardSchematicEdge[] = [];
	const markers: YardSchematicMarker[] = [];

	const place = (node: YardTimelineNode, indent: number, y: number, isRoot: boolean) => {
		const shape = shapeOf(node);
		const size = measure(node, isRoot);
		const railX = indent + S.rail;
		if (shape === "leaf") {
			boxes.push({ id: node.id, node, role: "step", x: indent, y, w: null, h: size.h });
			return;
		}
		if (shape === "series") {
			let cursor = y;
			let prevBottom: number | null = null;
			let prevStatus: YardTimelineStatus | null = null;
			if (hasLeadJunction(node, isRoot)) {
				boxes.push({
					id: node.id,
					node,
					role: "junction",
					x: indent,
					y: cursor,
					w: null,
					h: S.stackJunctionH,
				});
				prevBottom = cursor + S.stackJunctionH;
				prevStatus = node.status;
				cursor += S.stackJunctionH + S.stackGap;
			}
			for (const child of node.children) {
				const childSize = measure(child, false);
				if (prevBottom !== null) {
					edges.push({
						id: `${node.id}>${child.id}`,
						d: `M${round(railX)} ${round(prevBottom)}V${round(cursor)}`,
						role: "spine",
						status: prevStatus ?? child.status,
						live: false,
					});
				}
				place(child, indent, cursor, false);
				prevBottom = cursor + childSize.h;
				prevStatus = child.status;
				cursor += childSize.h + S.stackGap;
			}
			return;
		}
		boxes.push({
			id: node.id,
			node,
			role: "junction",
			x: indent,
			y,
			w: null,
			h: S.stackJunctionH,
		});
		const branchIndent = indent + S.stackIndent;
		let cursor = y + S.stackJunctionH + S.stackGap;
		const top = y + S.stackJunctionH;
		for (const child of node.children) {
			const childSize = measure(child, false);
			const stubY = cursor + childSize.head;
			const live = child.status === "running";
			edges.push({
				id: `${node.id}<${child.id}`,
				d: `M${round(railX)} ${round(top)}V${round(stubY)}H${round(branchIndent)}`,
				role: "branch",
				status: child.status,
				live,
			});
			place(child, branchIndent, cursor, false);
			if (TERMINAL.has(child.status)) {
				const tickX = branchIndent - 4;
				markers.push({
					id: `${node.id}|${child.id}`,
					tick: `M${round(tickX)} ${round(stubY - 4)}V${round(stubY + 4)}`,
					status: child.status,
					x: round(tickX),
					y: round(stubY),
				});
			}
			cursor += childSize.h + S.stackGap;
		}
	};

	const size = measure(root, true);
	if (shapeOf(root) === "leaf") return emptyLayout("stacked");
	place(root, 0, 0, true);
	return { mode: "stacked", width: null, height: size.h, boxes, edges, markers };
}

function emptyLayout(mode: YardSchematicMode): YardSchematicLayout {
	return { mode, width: mode === "wide" ? 0 : null, height: 0, boxes: [], edges: [], markers: [] };
}

/**
 * Lays out the runtime stage tree rooted at `root` (the timeline's root run).
 * The root itself is the spine, not a box; a root with no children lays out empty.
 */
export function layoutYardSchematic(
	root: YardTimelineNode,
	mode: YardSchematicMode = "wide",
): YardSchematicLayout {
	return mode === "wide" ? layoutWide(root) : layoutStacked(root);
}

import type { ModelRoutingInfo, RouteSupplyInfo } from "@bound/client";

/**
 * Pure geometry for the Model Routing rails schematic (#501). Each logical
 * model is a station on the left; its routes branch off a junction to the
 * right in priority order (the order `GET /api/routing/models` returns them).
 * The chosen route is the first route the router would serve from: healthy
 * before degraded before unknown, skipping drained routes and routes whose
 * host is offline. Routes ranked above the chosen one are bypassed, which the
 * schematic draws as a failover branch around them.
 *
 * Below 640px the layout reflows vertically: each model spans the full width
 * and its routes stack beneath it on a trunk line.
 */

export type RailState = "healthy" | "degraded" | "unknown" | "drained" | "offline";

export interface RailRoute {
	route: RouteSupplyInfo;
	/** 1-based priority within the model. */
	priority: number;
	state: RailState;
	label: string;
	x: number;
	y: number;
	w: number;
	h: number;
	/** Rail from the model's junction to this route's node. */
	path: string;
	chosen: boolean;
	/** Ranked above the chosen route, so traffic is routed around it. */
	bypassed: boolean;
}

interface RailModel {
	model: ModelRoutingInfo;
	label: string;
	x: number;
	y: number;
	w: number;
	h: number;
	junction: { x: number; y: number };
	/** Rail from the model node to its junction. */
	feed: string;
	/** Curved switch-blade segment along the serving branch, clear of the junction circle. */
	blade: string | null;
	routes: RailRoute[];
	chosenIndex: number | null;
	/** True when the chosen route is not the first-priority route. */
	failover: boolean;
}

export interface RailsLayout {
	width: number;
	height: number;
	narrow: boolean;
	models: RailModel[];
}

export interface RailsOptions {
	narrow: boolean;
	/** Route label (`provider:model`); defaults to the raw route id. */
	routeLabel?: (routeId: string) => string;
	/** Host liveness from network state: false = offline, undefined = unknown. */
	hostOnline?: (siteId: string) => boolean | undefined;
}

/** Node height; every clickable node is at least 44px tall at 1x. */
const NODE_H = 44;
const ROW_GAP = 8;
const BLOCK_GAP = 20;
const PAD = 16;

const WIDE = { width: 960, modelX: PAD, modelW: 220, junctionX: 320, routeX: 500, routeW: 444 };
const NARROW = { width: 360, modelX: 12, modelW: 336, trunkX: 28, routeX: 52, routeW: 296 };

/** Approximate character budgets so SVG text never overruns its node. */
const CHARS = {
	wideModel: 24,
	wideRoute: 46,
	narrowModel: 38,
	narrowRoute: 30,
};

function clip(s: string, max: number): string {
	return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}\u2026`;
}

function routeState(
	r: RouteSupplyInfo,
	hostOnline?: (siteId: string) => boolean | undefined,
): RailState {
	if (r.drained) return "drained";
	if (hostOnline?.(r.site_id) === false) return "offline";
	if (r.health === "healthy") return "healthy";
	if (r.health === "backoff" || r.health === "half_open") return "degraded";
	return "unknown";
}

/** Subdivide a cubic Bézier `(p0, p1, p2, p3)` onto `[t0, t1]` via de Casteljau. */
function cubicSubsegment(
	p0: [number, number],
	p1: [number, number],
	p2: [number, number],
	p3: [number, number],
	t0: number,
	t1: number,
): string {
	const lerp = (a: [number, number], b: [number, number], t: number): [number, number] => [
		a[0] + (b[0] - a[0]) * t,
		a[1] + (b[1] - a[1]) * t,
	];
	// Split at t1 → left segment [0, t1].
	const q0 = lerp(p0, p1, t1);
	const q1 = lerp(p1, p2, t1);
	const q2 = lerp(p2, p3, t1);
	const r0 = lerp(q0, q1, t1);
	const r1 = lerp(q1, q2, t1);
	const s0 = lerp(r0, r1, t1);
	// Split [0, t1] at u = t0 / t1 → right segment [t0, t1].
	const u = t0 / t1;
	const a0 = lerp(p0, q0, u);
	const a1 = lerp(q0, r0, u);
	const a2 = lerp(r0, s0, u);
	const b0 = lerp(a0, a1, u);
	const b1 = lerp(a1, a2, u);
	const c0 = lerp(b0, b1, u);
	const f = (n: number) => Number(n.toFixed(2));
	return `M${f(c0[0])} ${f(c0[1])} C${f(b1[0])} ${f(b1[1])} ${f(a2[0])} ${f(a2[1])} ${f(s0[0])} ${f(s0[1])}`;
}

/** First serving route by preference rank, then priority; null when none can serve. */
function chooseRoute(states: readonly RailState[]): number | null {
	for (const want of ["healthy", "degraded", "unknown"] as const) {
		const i = states.indexOf(want);
		if (i >= 0) return i;
	}
	return null;
}

export function layoutRoutingRails(
	models: readonly ModelRoutingInfo[],
	opts: RailsOptions,
): RailsLayout {
	const label = opts.routeLabel ?? ((id: string) => id);
	const out: RailModel[] = [];
	let y = PAD;
	for (const model of models) {
		const states = model.routes.map((r) => routeState(r, opts.hostOnline));
		const chosenIndex = chooseRoute(states);
		const routeText = (r: RouteSupplyInfo, max: number) =>
			clip(`${label(r.route_id)} on ${r.host_name}`, max);
		if (opts.narrow) {
			const mY = y;
			const junction = { x: NARROW.trunkX, y: mY + NODE_H };
			const routes = model.routes.map((route, i): RailRoute => {
				const ry = mY + NODE_H + ROW_GAP + i * (NODE_H + ROW_GAP);
				const cy = ry + NODE_H / 2;
				return {
					route,
					priority: i + 1,
					state: states[i] as RailState,
					label: routeText(route, CHARS.narrowRoute),
					x: NARROW.routeX,
					y: ry,
					w: NARROW.routeW,
					h: NODE_H,
					path: `M${junction.x} ${junction.y} L${junction.x} ${cy - 8} Q${junction.x} ${cy} ${junction.x + 8} ${cy} L${NARROW.routeX} ${cy}`,
					chosen: i === chosenIndex,
					bypassed: chosenIndex !== null && i < chosenIndex,
				};
			});
			const rows = Math.max(routes.length, 1);
			const chosenRoute = chosenIndex === null ? undefined : routes[chosenIndex];
			const blade = chosenRoute
				? `M${junction.x} ${junction.y + 10} L${junction.x} ${Math.min(chosenRoute.y + NODE_H / 2 - 8, junction.y + 24)}`
				: null;
			out.push({
				model,
				label: clip(model.display_name, CHARS.narrowModel),
				x: NARROW.modelX,
				y: mY,
				w: NARROW.modelW,
				h: NODE_H,
				junction,
				feed: `M${junction.x} ${mY + NODE_H / 2} L${junction.x} ${junction.y}`,
				blade,
				routes,
				chosenIndex,
				failover: chosenIndex !== null && chosenIndex > 0,
			});
			y = mY + NODE_H + ROW_GAP + rows * (NODE_H + ROW_GAP) + BLOCK_GAP - ROW_GAP;
			continue;
		}
		const rows = Math.max(model.routes.length, 1);
		const blockH = rows * NODE_H + (rows - 1) * ROW_GAP;
		const cy = y + blockH / 2;
		const junction = { x: WIDE.junctionX, y: cy };
		const routes = model.routes.map((route, i): RailRoute => {
			const ry = y + i * (NODE_H + ROW_GAP);
			const rcy = ry + NODE_H / 2;
			const bend = (WIDE.routeX - WIDE.junctionX) / 2;
			return {
				route,
				priority: i + 1,
				state: states[i] as RailState,
				label: routeText(route, CHARS.wideRoute),
				x: WIDE.routeX,
				y: ry,
				w: WIDE.routeW,
				h: NODE_H,
				path: `M${junction.x} ${cy} C${junction.x + bend} ${cy} ${WIDE.routeX - bend} ${rcy} ${WIDE.routeX} ${rcy}`,
				chosen: i === chosenIndex,
				bypassed: chosenIndex !== null && i < chosenIndex,
			};
		});
		const chosenRoute = chosenIndex === null ? undefined : routes[chosenIndex];
		const bend = (WIDE.routeX - WIDE.junctionX) / 2;
		const blade = chosenRoute
			? cubicSubsegment(
					[junction.x, cy],
					[junction.x + bend, cy],
					[WIDE.routeX - bend, chosenRoute.y + NODE_H / 2],
					[WIDE.routeX, chosenRoute.y + NODE_H / 2],
					0.04,
					0.25,
				)
			: null;
		out.push({
			model,
			label: clip(model.display_name, CHARS.wideModel),
			x: WIDE.modelX,
			y: cy - NODE_H / 2,
			w: WIDE.modelW,
			h: NODE_H,
			junction,
			feed: `M${WIDE.modelX + WIDE.modelW} ${cy} L${junction.x} ${cy}`,
			blade,
			routes,
			chosenIndex,
			failover: chosenIndex !== null && chosenIndex > 0,
		});
		y += blockH + BLOCK_GAP;
	}
	const height = out.length === 0 ? PAD * 2 + NODE_H : y - BLOCK_GAP + PAD;
	return {
		width: opts.narrow ? NARROW.width : WIDE.width,
		height,
		narrow: opts.narrow,
		models: out,
	};
}

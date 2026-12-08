/**
 * Pure layout model for the Memory Graph schematic (#498).
 *
 * The graph renders at two semantic levels instead of a single pannable
 * canvas:
 *
 * - Macro: pinned entries as a labeled trunk, every other entry aggregated
 *   into 10–25 cluster "stations" by key namespace, and raw edges bundled into
 *   weighted cross-cluster interchange lines.
 * - Micro: a bounded 1–2 hop ego-graph around one entry (or one cluster's
 *   best-connected member), capped so every node and relation stays labeled.
 *
 * Everything here is deterministic over its inputs so the component can
 * derive it with `$derived` and tests can assert exact shapes.
 */
import type { MemoryGraphEdge, MemoryGraphNode } from "@bound/client";

export type Tier = "pinned" | "summary" | "default" | "detail";

const TIER_ORDER: Tier[] = ["pinned", "summary", "default", "detail"];
const TIER_RANK: Record<Tier, number> = { pinned: 0, summary: 1, default: 2, detail: 3 };

/** Cluster-count targets for the Macro level. */
export const MIN_CLUSTERS = 10;
export const MAX_CLUSTERS = 24;
/** Interchange lines drawn at the Macro level, heaviest first. */
const MAX_INTERCHANGES = 36;
/** Ego-graph bounds for the Micro level. */
export const EGO_MAX_NODES = 16;
const EGO_MAX_HOP1 = 9;
const EGO_MAX_EXTRA_EDGES = 12;

const ROOT_PREFIX = "";
export const OTHER_CLUSTER_ID = "__other__";

export function tierOf(node: Pick<MemoryGraphNode, "tier">): Tier {
	return (TIER_ORDER as string[]).includes(node.tier) ? (node.tier as Tier) : "default";
}

function keySegments(key: string): string[] {
	return key.split(":").filter((s) => s.length > 0);
}

function prefixFromSegments(segs: string[], depth: number): string {
	const take = Math.min(depth, segs.length - 1);
	return take <= 0 ? ROOT_PREFIX : `${segs.slice(0, take).join(":")}:`;
}

/**
 * Namespace prefix of `key` at `depth` segments, always ending in ":".
 * The last segment is the entry's own name, so a key never forms a prefix of
 * itself: `a:b` at depth 3 is still `a:`. Keys without a namespace map to
 * `ROOT_PREFIX`.
 */
export function prefixAt(key: string, depth: number): string {
	return prefixFromSegments(keySegments(key), depth);
}

/**
 * Memoized `prefixAt` for one `buildSchematic` pass: cluster refinement calls
 * it for every key on every split attempt, so segments are split once per key
 * and each `(key, depth)` result is cached.
 */
function createPrefixCache(): (key: string, depth: number) => string {
	const segments = new Map<string, string[]>();
	const byDepth = new Map<number, Map<string, string>>();
	return (key, depth) => {
		let cache = byDepth.get(depth);
		if (!cache) {
			cache = new Map();
			byDepth.set(depth, cache);
		}
		const hit = cache.get(key);
		if (hit !== undefined) return hit;
		let segs = segments.get(key);
		if (!segs) {
			segs = keySegments(key);
			segments.set(key, segs);
		}
		const p = prefixFromSegments(segs, depth);
		cache.set(key, p);
		return p;
	};
}

interface TierMix {
	summary: number;
	default: number;
	detail: number;
}

export interface Cluster {
	id: string;
	/** Display label (prefix without the trailing colon). */
	label: string;
	/** Literal key prefix for prune; null when the cluster is not prefix-shaped. */
	prefix: string | null;
	keys: string[];
	count: number;
	tierMix: TierMix;
	/** Source thread ids of member entries. */
	sources: Set<string>;
}

interface Interchange {
	a: string;
	b: string;
	weight: number;
	/** Most frequent relation on the bundle. */
	relation: string;
}

export interface Schematic {
	pinned: MemoryGraphNode[];
	clusters: Cluster[];
	interchanges: Interchange[];
	/** key -> cluster id for every non-pinned entry. */
	clusterOf: Map<string, string>;
	/** Edges inside a single cluster (not drawn at Macro level). */
	internalEdges: number;
}

interface Group {
	prefix: string;
	depth: number;
	keys: string[];
}

function splitGroup(group: Group, prefixOf: (key: string, depth: number) => string): Group[] {
	const depth = group.depth + 1;
	const byPrefix = new Map<string, string[]>();
	for (const key of group.keys) {
		// Keys too shallow to refine (or absorbed from the root) stay with the parent.
		const deeper = prefixOf(key, depth);
		const p = deeper.startsWith(group.prefix) && deeper !== ROOT_PREFIX ? deeper : group.prefix;
		const list = byPrefix.get(p);
		if (list) list.push(key);
		else byPrefix.set(p, [key]);
	}
	return [...byPrefix.entries()].map(([prefix, keys]) => ({ prefix, depth, keys }));
}

function labelFor(prefix: string): string {
	return prefix === ROOT_PREFIX ? "(no namespace)" : prefix.slice(0, -1);
}

/**
 * Build the Macro schematic: pinned trunk, namespace clusters, and bundled
 * interchanges. Clusters start at the first key segment, the largest
 * splittable cluster is refined one segment deeper until at least
 * `MIN_CLUSTERS` exist (never past `MAX_CLUSTERS`), and the long tail beyond
 * `MAX_CLUSTERS` folds into one "other" station. Namespace-less entries join
 * the cluster of a linked summary entry (the summary-hub component) when they
 * have one.
 */
export function buildSchematic(nodes: MemoryGraphNode[], edges: MemoryGraphEdge[]): Schematic {
	const byKey = new Map(nodes.map((n) => [n.key, n] as const));
	const prefixOf = createPrefixCache();
	const pinned = nodes
		.filter((n) => tierOf(n) === "pinned")
		.sort((a, b) => a.key.localeCompare(b.key));
	const rest = nodes.filter((n) => tierOf(n) !== "pinned");

	const groupMap = new Map<string, Group>();
	for (const n of rest) {
		const prefix = prefixOf(n.key, 1);
		const g = groupMap.get(prefix);
		if (g) g.keys.push(n.key);
		else groupMap.set(prefix, { prefix, depth: 1, keys: [n.key] });
	}

	// Summary-hub absorption for namespace-less entries. Neighbours are indexed
	// once (in edge order, so the first matching edge still wins) instead of
	// rescanning every edge for every root key.
	const root = groupMap.get(ROOT_PREFIX);
	if (root) {
		const rootKeys = new Set(root.keys);
		const neighbours = new Map<string, string[]>();
		const link = (k: string, other: string) => {
			if (!rootKeys.has(k)) return;
			const list = neighbours.get(k);
			if (list) list.push(other);
			else neighbours.set(k, [other]);
		};
		for (const e of edges) {
			link(e.sourceKey, e.targetKey);
			if (e.targetKey !== e.sourceKey) link(e.targetKey, e.sourceKey);
		}
		const keep: string[] = [];
		for (const key of root.keys) {
			let target: string | null = null;
			for (const other of neighbours.get(key) ?? []) {
				const on = byKey.get(other);
				if (!on || tierOf(on) !== "summary") continue;
				const p = prefixOf(other, 1);
				if (p !== ROOT_PREFIX && groupMap.has(p)) {
					target = p;
					break;
				}
			}
			if (target) groupMap.get(target)?.keys.push(key);
			else keep.push(key);
		}
		if (keep.length === 0) groupMap.delete(ROOT_PREFIX);
		else root.keys = keep;
	}

	let groups = [...groupMap.values()];
	for (let guard = 0; guard < 64 && groups.length < MIN_CLUSTERS; guard++) {
		const candidates = groups
			.filter((g) => g.prefix !== ROOT_PREFIX)
			.map((g) => ({ g, parts: splitGroup(g, prefixOf) }))
			.filter((c) => c.parts.length > 1)
			.sort((x, y) => y.g.keys.length - x.g.keys.length);
		const pick = candidates.find((c) => groups.length - 1 + c.parts.length <= MAX_CLUSTERS);
		if (!pick) break;
		groups = [...groups.filter((g) => g !== pick.g), ...pick.parts];
	}
	// A prefix that cannot split further but gained depth keeps its own keys.

	groups.sort((a, b) => b.keys.length - a.keys.length || a.prefix.localeCompare(b.prefix));
	let kept = groups;
	let overflow: Group[] = [];
	if (groups.length > MAX_CLUSTERS) {
		kept = groups.slice(0, MAX_CLUSTERS - 1);
		overflow = groups.slice(MAX_CLUSTERS - 1);
	}

	// A leftover group from a split keeps its parent prefix while sibling groups
	// sit deeper under it; pruning that prefix would wipe the siblings too, so
	// such a cluster is not prefix-shaped.
	const shadowsSibling = (g: Group): boolean =>
		groups.some((o) => o !== g && o.prefix !== g.prefix && o.prefix.startsWith(g.prefix));
	const clusters: Cluster[] = kept.map((g) => ({
		id: g.prefix === ROOT_PREFIX ? "__root__" : g.prefix,
		label: labelFor(g.prefix),
		prefix: g.prefix === ROOT_PREFIX || shadowsSibling(g) ? null : g.prefix,
		keys: [...g.keys].sort(),
		count: g.keys.length,
		tierMix: { summary: 0, default: 0, detail: 0 },
		sources: new Set<string>(),
	}));
	if (overflow.length > 0) {
		const keys = overflow.flatMap((g) => g.keys).sort();
		clusters.push({
			id: OTHER_CLUSTER_ID,
			label: `other (${overflow.length} namespaces)`,
			prefix: null,
			keys,
			count: keys.length,
			tierMix: { summary: 0, default: 0, detail: 0 },
			sources: new Set<string>(),
		});
	}

	const clusterOf = new Map<string, string>();
	for (const c of clusters) {
		for (const key of c.keys) {
			clusterOf.set(key, c.id);
			const n = byKey.get(key);
			if (!n) continue;
			const t = tierOf(n);
			if (t !== "pinned") c.tierMix[t]++;
			if (n.source) c.sources.add(n.source);
		}
	}

	const bundles = new Map<
		string,
		{ a: string; b: string; weight: number; rel: Map<string, number> }
	>();
	let internalEdges = 0;
	for (const e of edges) {
		const ca = clusterOf.get(e.sourceKey);
		const cb = clusterOf.get(e.targetKey);
		if (!ca || !cb) continue;
		if (ca === cb) {
			internalEdges++;
			continue;
		}
		const [a, b] = ca < cb ? [ca, cb] : [cb, ca];
		const id = `${a}\u0000${b}`;
		let bundle = bundles.get(id);
		if (!bundle) {
			bundle = { a, b, weight: 0, rel: new Map() };
			bundles.set(id, bundle);
		}
		bundle.weight++;
		bundle.rel.set(e.relation, (bundle.rel.get(e.relation) ?? 0) + 1);
	}
	const interchanges: Interchange[] = [...bundles.values()]
		.map((b) => ({
			a: b.a,
			b: b.b,
			weight: b.weight,
			relation: [...b.rel.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0][0],
		}))
		.sort((x, y) => y.weight - x.weight || x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
		.slice(0, MAX_INTERCHANGES);

	return { pinned, clusters, interchanges, clusterOf, internalEdges };
}

export interface HubPosition {
	id: string;
	x: number;
	y: number;
	r: number;
}

export interface MacroLayout {
	width: number;
	height: number;
	cellW: number;
	cellH: number;
	hubs: Map<string, HubPosition>;
}

/** Grid placement for cluster stations. `columns` is 5 wide, 2 below 640px. */
export function layoutMacro(clusters: Cluster[], narrow: boolean): MacroLayout {
	const columns = narrow ? 2 : 5;
	const cellW = narrow ? 180 : 200;
	const cellH = 132;
	const width = columns * cellW;
	const rows = Math.max(1, Math.ceil(clusters.length / columns));
	const height = rows * cellH + 8;
	const maxCount = Math.max(1, ...clusters.map((c) => c.count));
	const hubs = new Map<string, HubPosition>();
	clusters.forEach((c, i) => {
		const col = i % columns;
		const row = Math.floor(i / columns);
		hubs.set(c.id, {
			id: c.id,
			x: col * cellW + cellW / 2,
			y: row * cellH + 46,
			r: 10 + 14 * Math.sqrt(c.count / maxCount),
		});
	});
	return { width, height, cellW, cellH, hubs };
}

/** Quadratic interchange path that bows away from hubs sitting on the chord. */
export function interchangePath(a: HubPosition, b: HubPosition): string {
	const mx = (a.x + b.x) / 2;
	const my = (a.y + b.y) / 2;
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const len = Math.hypot(dx, dy) || 1;
	const bow = Math.min(60, len * 0.18);
	const cx = mx - (dy / len) * bow;
	const cy = my + (dx / len) * bow;
	const f = (v: number) => Math.round(v * 10) / 10;
	return `M ${f(a.x)} ${f(a.y)} Q ${f(cx)} ${f(cy)} ${f(b.x)} ${f(b.y)}`;
}

export interface EgoNode {
	key: string;
	tier: Tier;
	hop: 0 | 1 | 2;
	x: number;
	y: number;
}

interface EgoEdge {
	source: string;
	target: string;
	relation: string;
	/** Tree edges carry a relation label; extra edges among shown nodes do not. */
	labeled: boolean;
}

export interface EgoGraph {
	center: string;
	nodes: EgoNode[];
	edges: EgoEdge[];
	/** Neighbours within two hops that the cap left out. */
	hidden: number;
	width: number;
	height: number;
}

/**
 * Key, degree, and adjacency lookups over one graph snapshot. Build it once
 * per graph load and hand it to {@link clusterCenter} / {@link buildEgoGraph}
 * so focusing a cluster does not rebuild the maps twice.
 */
export interface GraphIndex {
	byKey: Map<string, MemoryGraphNode>;
	degree: Map<string, number>;
	/** Neighbours of each live key (self-loops and dangling edges excluded), in edge order. */
	adjacency: Map<string, Array<{ other: string; relation: string }>>;
}

export function buildGraphIndex(nodes: MemoryGraphNode[], edges: MemoryGraphEdge[]): GraphIndex {
	const byKey = new Map(nodes.map((n) => [n.key, n] as const));
	const degree = new Map<string, number>();
	const adjacency = new Map<string, Array<{ other: string; relation: string }>>();
	const push = (k: string, other: string, relation: string) => {
		const list = adjacency.get(k);
		if (list) list.push({ other, relation });
		else adjacency.set(k, [{ other, relation }]);
	};
	for (const e of edges) {
		degree.set(e.sourceKey, (degree.get(e.sourceKey) ?? 0) + 1);
		degree.set(e.targetKey, (degree.get(e.targetKey) ?? 0) + 1);
		if (!byKey.has(e.sourceKey) || !byKey.has(e.targetKey) || e.sourceKey === e.targetKey) continue;
		push(e.sourceKey, e.targetKey, e.relation);
		push(e.targetKey, e.sourceKey, e.relation);
	}
	return { byKey, degree, adjacency };
}

/** Best entry point into a cluster: summary tier first, then degree, then key. */
export function clusterCenter(
	cluster: Cluster,
	nodes: MemoryGraphNode[],
	edges: MemoryGraphEdge[],
	index: GraphIndex = buildGraphIndex(nodes, edges),
): string | null {
	const { byKey, degree: deg } = index;
	const members = cluster.keys.filter((k) => byKey.has(k));
	if (members.length === 0) return null;
	return [...members].sort((a, b) => {
		const ta = TIER_RANK[tierOf(byKey.get(a) as MemoryGraphNode)];
		const tb = TIER_RANK[tierOf(byKey.get(b) as MemoryGraphNode)];
		return ta - tb || (deg.get(b) ?? 0) - (deg.get(a) ?? 0) || a.localeCompare(b);
	})[0];
}

/**
 * Bounded 1–2 hop ego-graph around `center`. When `fill` is set (cluster
 * focus), remaining slots after the BFS are filled with cluster members so a
 * sparsely linked cluster still shows its contents.
 */
export function buildEgoGraph(
	center: string,
	nodes: MemoryGraphNode[],
	edges: MemoryGraphEdge[],
	narrow: boolean,
	fill: string[] = [],
	index: GraphIndex = buildGraphIndex(nodes, edges),
): EgoGraph {
	const { byKey, degree: deg, adjacency: adj } = index;
	const rank = (k: string) => {
		const n = byKey.get(k);
		return n ? TIER_RANK[tierOf(n)] : 9;
	};
	const order = (a: string, b: string) =>
		rank(a) - rank(b) || (deg.get(b) ?? 0) - (deg.get(a) ?? 0) || a.localeCompare(b);

	const hopOf = new Map<string, 0 | 1 | 2>([[center, 0]]);
	const treeEdges: EgoEdge[] = [];
	const hop1All = [...new Set((adj.get(center) ?? []).map((x) => x.other))].sort(order);
	const hop1 = hop1All.slice(0, EGO_MAX_HOP1);
	for (const k of hop1) {
		hopOf.set(k, 1);
		const rel = (adj.get(center) ?? []).find((x) => x.other === k)?.relation ?? "";
		treeEdges.push({ source: center, target: k, relation: rel, labeled: true });
	}
	const hop2Candidates: Array<{ key: string; parent: string; relation: string }> = [];
	const seen2 = new Set<string>();
	for (const parent of hop1) {
		for (const { other, relation } of adj.get(parent) ?? []) {
			if (hopOf.has(other) || seen2.has(other)) continue;
			seen2.add(other);
			hop2Candidates.push({ key: other, parent, relation });
		}
	}
	hop2Candidates.sort((x, y) => order(x.key, y.key));
	for (const c of hop2Candidates) {
		if (hopOf.size >= EGO_MAX_NODES) break;
		hopOf.set(c.key, 2);
		treeEdges.push({ source: c.parent, target: c.key, relation: c.relation, labeled: true });
	}
	let hidden =
		hop1All.length - hop1.length + (hop2Candidates.length - (hopOf.size - 1 - hop1.length));
	const fillCandidates = fill.filter((k) => byKey.has(k) && !hopOf.has(k)).sort(order);
	for (const k of fillCandidates) {
		if (hopOf.size >= EGO_MAX_NODES) {
			hidden++;
			continue;
		}
		hopOf.set(k, 2);
	}

	const extra: EgoEdge[] = [];
	const treeIds = new Set(treeEdges.map((e) => [e.source, e.target].sort().join("\u0000")));
	for (const e of edges) {
		if (extra.length >= EGO_MAX_EXTRA_EDGES) break;
		if (!hopOf.has(e.sourceKey) || !hopOf.has(e.targetKey) || e.sourceKey === e.targetKey) continue;
		const id = [e.sourceKey, e.targetKey].sort().join("\u0000");
		if (treeIds.has(id)) continue;
		treeIds.add(id);
		extra.push({ source: e.sourceKey, target: e.targetKey, relation: e.relation, labeled: false });
	}

	const ring1 = [...hopOf.entries()].filter(([, h]) => h === 1).map(([k]) => k);
	const ring2 = [...hopOf.entries()].filter(([, h]) => h === 2).map(([k]) => k);
	const placed = new Map<string, { x: number; y: number }>();
	let width: number;
	let height: number;
	if (narrow) {
		// Vertical reflow: center on top, then two-column rows per hop.
		width = 360;
		const rowH = 64;
		placed.set(center, { x: width / 2, y: 36 });
		let y = 36 + rowH + 8;
		for (const ring of [ring1, ring2]) {
			ring.forEach((k, i) => {
				placed.set(k, { x: i % 2 === 0 ? 92 : 268, y: y + Math.floor(i / 2) * rowH });
			});
			if (ring.length > 0) y += Math.ceil(ring.length / 2) * rowH + 8;
		}
		height = Math.max(160, y);
	} else {
		width = 1000;
		height = 520;
		const cx = width / 2;
		const cy = height / 2;
		placed.set(center, { x: cx, y: cy });
		const ring = (keys: string[], rx: number, ry: number, offset: number) => {
			keys.forEach((k, i) => {
				const a = -Math.PI / 2 + offset + (i / Math.max(1, keys.length)) * Math.PI * 2;
				placed.set(k, { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
			});
		};
		ring(ring1, 250, 140, 0);
		ring(ring2, 430, 220, ring2.length > 0 ? Math.PI / Math.max(2, ring2.length) : 0);
	}

	const egoNodes: EgoNode[] = [...hopOf.entries()].map(([key, hop]) => {
		const p = placed.get(key) ?? { x: 0, y: 0 };
		const n = byKey.get(key);
		return { key, hop, tier: n ? tierOf(n) : "default", x: p.x, y: p.y };
	});
	return {
		center,
		nodes: egoNodes,
		edges: [...treeEdges, ...extra],
		hidden: Math.max(0, hidden),
		width,
		height,
	};
}

/** Lower-cased search haystacks, built once per graph load rather than per keystroke. */
export interface SearchEntry {
	node: MemoryGraphNode;
	key: string;
	value: string;
}

export function buildSearchIndex(nodes: MemoryGraphNode[]): SearchEntry[] {
	return nodes.map((node) => ({
		node,
		key: node.key.toLowerCase(),
		value: node.value.toLowerCase(),
	}));
}

/** Search hits over a prebuilt {@link buildSearchIndex} index. */
export function searchIndex(index: SearchEntry[], query: string, limit = 8): MemoryGraphNode[] {
	const q = query.trim().toLowerCase();
	if (!q) return [];
	const keyHits: MemoryGraphNode[] = [];
	const valueHits: MemoryGraphNode[] = [];
	for (const e of index) {
		if (e.key.includes(q)) keyHits.push(e.node);
		else if (e.value.includes(q)) valueHits.push(e.node);
	}
	keyHits.sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key));
	valueHits.sort((a, b) => a.key.localeCompare(b.key));
	return [...keyHits, ...valueHits].slice(0, limit);
}

/** Search hits over key (preferred) then value, capped at `limit`. */
export function searchNodes(nodes: MemoryGraphNode[], query: string, limit = 8): MemoryGraphNode[] {
	if (!query.trim()) return [];
	return searchIndex(buildSearchIndex(nodes), query, limit);
}

/** What one source thread wrote: pinned keys, per-cluster member counts, and the total. */
export interface SourceFootprint {
	pinnedKeys: Set<string>;
	clusterCounts: Map<string, number>;
	total: number;
}

/**
 * Index every entry by its `source` thread so hovering a thread card is a map
 * lookup instead of a scan over every node.
 */
export function indexBySource(
	nodes: MemoryGraphNode[],
	schematic: Pick<Schematic, "clusterOf">,
): Map<string, SourceFootprint> {
	const out = new Map<string, SourceFootprint>();
	for (const n of nodes) {
		if (!n.source) continue;
		let fp = out.get(n.source);
		if (!fp) {
			fp = { pinnedKeys: new Set(), clusterCounts: new Map(), total: 0 };
			out.set(n.source, fp);
		}
		fp.total++;
		if (tierOf(n) === "pinned") {
			fp.pinnedKeys.add(n.key);
			continue;
		}
		const cluster = schematic.clusterOf.get(n.key);
		if (cluster) fp.clusterCounts.set(cluster, (fp.clusterCounts.get(cluster) ?? 0) + 1);
	}
	return out;
}

/** Truncate a label for SVG text so neighbouring stations never collide. */
export function shortLabel(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

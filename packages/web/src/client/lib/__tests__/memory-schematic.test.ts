import { describe, expect, it } from "bun:test";
import type { MemoryGraphEdge, MemoryGraphNode } from "@bound/client";
import {
	buildEgoGraph,
	buildGraphIndex,
	buildSchematic,
	buildSearchIndex,
	clusterCenter,
	EGO_MAX_NODES,
	indexBySource,
	interchangePath,
	layoutMacro,
	MAX_CLUSTERS,
	MIN_CLUSTERS,
	OTHER_CLUSTER_ID,
	prefixAt,
	searchIndex,
	searchNodes,
	shortLabel,
} from "../memory-schematic";

const n = (key: string, tier = "default", source: string | null = null): MemoryGraphNode => ({
	key,
	value: `value of ${key}`,
	tier: tier as MemoryGraphNode["tier"],
	source,
	sourceThreadTitle: null,
	lineIndex: null,
	modifiedAt: "2026-12-01T00:00:00.000Z",
});
const e = (a: string, b: string, relation = "related_to"): MemoryGraphEdge => ({
	sourceKey: a,
	targetKey: b,
	relation,
	modifiedAt: "2026-12-01T00:00:00.000Z",
});

describe("prefixAt", () => {
	it("never makes a key its own prefix", () => {
		expect(prefixAt("a:b:c", 1)).toBe("a:");
		expect(prefixAt("a:b:c", 2)).toBe("a:b:");
		expect(prefixAt("a:b:c", 5)).toBe("a:b:");
		expect(prefixAt("plain", 1)).toBe("");
	});
});

describe("buildSchematic", () => {
	it("separates pinned entries and clusters the rest by namespace", () => {
		const s = buildSchematic(
			[n("_rule:a", "pinned"), n("ops:x", "summary"), n("ops:y", "detail"), n("lab:z")],
			[],
		);
		expect(s.pinned.map((p) => p.key)).toEqual(["_rule:a"]);
		const ops = s.clusters.find((c) => c.label === "ops");
		expect(ops?.prefix).toBe("ops:");
		expect(ops?.tierMix).toEqual({ summary: 1, default: 0, detail: 1 });
	});

	it("refines the largest namespace until it reaches the cluster floor", () => {
		const nodes = Array.from({ length: 60 }, (_, i) => n(`big:s${i % 12}:e${i}`));
		const s = buildSchematic(nodes, []);
		expect(s.clusters.length).toBeGreaterThanOrEqual(MIN_CLUSTERS);
		expect(s.clusters.every((c) => c.prefix?.startsWith("big:s"))).toBe(true);
	});

	it("folds the long tail into one 'other' station at the cap", () => {
		const nodes = Array.from({ length: 80 }, (_, i) => n(`ns${i}:e`));
		const s = buildSchematic(nodes, []);
		expect(s.clusters.length).toBe(MAX_CLUSTERS);
		const other = s.clusters.find((c) => c.id === OTHER_CLUSTER_ID);
		expect(other?.prefix).toBeNull();
		expect(s.clusters.reduce((sum, c) => sum + c.count, 0)).toBe(80);
	});

	it("drops the prune prefix from a split leftover whose siblings sit below it", () => {
		// Mixed depth: shallow `big:eN` keys stay with the `big:` leftover while
		// deeper `big:sN:eM` keys split into sibling sub-clusters.
		const nodes = [
			...Array.from({ length: 8 }, (_, i) => n(`big:e${i}`)),
			...Array.from({ length: 60 }, (_, i) => n(`big:s${i % 12}:e${i}`)),
		];
		const s = buildSchematic(nodes, []);
		const leftover = s.clusters.find((c) => c.id === "big:");
		expect(leftover?.keys).toContain("big:e0");
		expect(leftover?.prefix).toBeNull();
		const subs = s.clusters.filter((c) => c.id.startsWith("big:s"));
		expect(subs.length).toBeGreaterThan(1);
		for (const c of subs) {
			expect(c.prefix).toBe(c.id);
			// A non-null prefix never covers keys outside its own cluster.
			const covered = nodes.filter((x) => x.key.startsWith(c.prefix ?? "")).map((x) => x.key);
			expect(covered.sort()).toEqual(c.keys);
		}
	});

	it("absorbs namespace-less entries into a linked summary's cluster", () => {
		const s = buildSchematic([n("ops:sum", "summary"), n("loose")], [e("ops:sum", "loose")]);
		expect(s.clusterOf.get("loose")).toBe("ops:");
		expect(s.clusters.length).toBe(1);
	});

	it("bundles cross-cluster edges by weight and counts internal edges", () => {
		const s = buildSchematic(
			[n("a:1"), n("a:2"), n("b:1")],
			[e("a:1", "b:1", "informs"), e("a:2", "b:1", "informs"), e("b:1", "a:1"), e("a:1", "a:2")],
		);
		expect(s.interchanges).toEqual([{ a: "a:", b: "b:", weight: 3, relation: "informs" }]);
		expect(s.internalEdges).toBe(1);
	});
});

describe("layout", () => {
	it("reflows to two columns when narrow", () => {
		const s = buildSchematic(
			Array.from({ length: 5 }, (_, i) => n(`ns${i}:e`)),
			[],
		);
		const wide = layoutMacro(s.clusters, false);
		const narrow = layoutMacro(s.clusters, true);
		expect(wide.width).toBe(1000);
		expect(narrow.width).toBe(360);
		expect(narrow.height).toBeGreaterThan(wide.height);
		expect(interchangePath({ id: "a", x: 0, y: 0, r: 1 }, { id: "b", x: 100, y: 0, r: 1 })).toBe(
			"M 0 0 Q 50 18 100 0",
		);
	});
});

describe("buildEgoGraph", () => {
	it("caps a dense neighbourhood and reports the hidden remainder", () => {
		const nodes = [n("c:center", "summary"), ...Array.from({ length: 40 }, (_, i) => n(`x:${i}`))];
		const edges = nodes.slice(1).map((m) => e("c:center", m.key));
		const ego = buildEgoGraph("c:center", nodes, edges, false);
		expect(ego.nodes.length).toBeLessThanOrEqual(EGO_MAX_NODES);
		expect(ego.hidden).toBe(40 - (ego.nodes.length - 1));
		expect(ego.edges.every((x) => x.labeled)).toBe(true);
	});

	it("fills cluster members after the BFS and stacks vertically when narrow", () => {
		const nodes = [n("ops:a", "summary"), n("ops:b"), n("ops:c")];
		const ego = buildEgoGraph("ops:a", nodes, [], true, ["ops:a", "ops:b", "ops:c"]);
		expect(ego.nodes.map((x) => x.key).sort()).toEqual(["ops:a", "ops:b", "ops:c"]);
		expect(ego.width).toBe(360);
		const center = ego.nodes.find((x) => x.hop === 0);
		expect(ego.nodes.every((x) => x.y >= (center?.y ?? 0))).toBe(true);
	});

	it("picks a summary member with the highest degree as the cluster center", () => {
		const nodes = [n("ops:a"), n("ops:s1", "summary"), n("ops:s2", "summary")];
		const s = buildSchematic(nodes, [e("ops:s2", "ops:a")]);
		expect(clusterCenter(s.clusters[0], nodes, [e("ops:s2", "ops:a")])).toBe("ops:s2");
	});
});

describe("searchNodes / shortLabel", () => {
	it("ranks key hits before value hits", () => {
		const hits = searchNodes([n("zeta:other"), n("alpha:zeta"), n("beta")], "zeta");
		expect(hits.map((h) => h.key)).toEqual(["alpha:zeta", "zeta:other"]);
		expect(searchNodes([n("a")], "  ")).toEqual([]);
		expect(shortLabel("abcdef", 4)).toBe("abc…");
	});
});

describe("prebuilt indexes (#257)", () => {
	it("absorbs root keys through the first linked summary hub in edge order", () => {
		const nodes = [
			n("plain"),
			n("ops:hub", "summary"),
			n("dev:hub", "summary"),
			n("ops:x"),
			n("dev:y"),
		];
		const s = buildSchematic(nodes, [
			e("dev:y", "ops:x"),
			e("plain", "dev:hub"),
			e("ops:hub", "plain"),
		]);
		expect(s.clusterOf.get("plain")).toBe(s.clusterOf.get("dev:hub"));
	});

	it("gives clusterCenter and buildEgoGraph the same answer with a shared index", () => {
		const nodes = [n("ops:a", "summary"), n("ops:b"), n("ops:c"), n("dev:d")];
		const edges = [e("ops:a", "ops:b"), e("ops:b", "ops:c"), e("ops:b", "dev:d")];
		const cluster = buildSchematic(nodes, edges).clusters.find((c) => c.keys.includes("ops:a"));
		if (!cluster) throw new Error("expected an ops cluster");
		const index = buildGraphIndex(nodes, edges);
		expect(clusterCenter(cluster, nodes, edges, index)).toBe(clusterCenter(cluster, nodes, edges));
		expect(buildEgoGraph("ops:b", nodes, edges, false, [], index)).toEqual(
			buildEgoGraph("ops:b", nodes, edges, false),
		);
		expect(index.degree.get("ops:b")).toBe(3);
		expect(index.adjacency.get("ops:b")?.map((x) => x.other)).toEqual(["ops:a", "ops:c", "dev:d"]);
	});

	it("searches a prebuilt lower-cased index like searchNodes", () => {
		const nodes = [n("Alpha:Zeta"), { ...n("beta:one"), value: "Mentions ZETA" }];
		const index = buildSearchIndex(nodes);
		expect(searchIndex(index, "zeta").map((h) => h.key)).toEqual(["Alpha:Zeta", "beta:one"]);
		expect(searchIndex(index, "zeta")).toEqual(searchNodes(nodes, "zeta"));
		expect(searchIndex(index, " ")).toEqual([]);
	});

	it("indexes pinned keys, cluster counts, and totals per source thread", () => {
		const nodes = [
			n("rule", "pinned", "t1"),
			n("ops:a", "default", "t1"),
			n("ops:b", "detail", "t1"),
			n("dev:c", "default", "t2"),
			n("dev:d", "default", null),
		];
		const s = buildSchematic(nodes, []);
		const idx = indexBySource(nodes, s);
		const t1 = idx.get("t1");
		expect(t1?.total).toBe(3);
		expect([...(t1?.pinnedKeys ?? [])]).toEqual(["rule"]);
		expect(t1?.clusterCounts.get(s.clusterOf.get("ops:a") as string)).toBe(2);
		expect(idx.get("t2")?.total).toBe(1);
		expect(idx.has("")).toBe(false);
	});
});

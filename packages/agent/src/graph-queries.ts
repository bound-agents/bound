import type { Database } from "bun:sqlite";
import {
	findActiveEdgeIdById,
	findEdgeIdentityById,
	InvalidRelationError,
	insertRow,
	isCanonicalRelation,
	listActiveEdgeIdsBySourceAndTarget,
	listActiveEdgeIdsReferencingKey,
	listIncomingNeighbors,
	listOutgoingNeighbors,
	softDelete,
	traverseMemoryGraph,
	updateRow,
} from "@bound/core";
import { BOUND_NAMESPACE, deterministicUUID } from "@bound/shared";

/**
 * Compute the deterministic edge ID from the (source, target, relation) triple.
 * Uses the same deterministicUUID pattern as semantic_memory keys.
 */
function edgeId(
	db: Database,
	sourceKey: string,
	targetKey: string,
	relation: string,
	agentId: string | null,
): string {
	const base = `${sourceKey}|${targetKey}|${relation}`;
	const legacy = deterministicUUID(
		BOUND_NAMESPACE,
		agentId === null ? base : `${base}\x00${agentId}`,
	);
	if (!sourceKey.includes("|") && !targetKey.includes("|")) return legacy;

	// Preserve existing IDs, including tombstones, but never mistake a different
	// tuple for this edge. The NUL prefix separates framed seeds from legacy keys.
	const framed = deterministicUUID(
		BOUND_NAMESPACE,
		`\x00edge:${JSON.stringify([sourceKey, targetKey, relation, agentId])}`,
	);
	if (findEdgeIdentityById(db, framed)) return framed;
	const prior = findEdgeIdentityById(db, legacy);
	return prior?.source_key === sourceKey &&
		prior.target_key === targetKey &&
		prior.relation === relation &&
		prior.agent_id === agentId
		? legacy
		: framed;
}

/**
 * Create or restore a graph edge between two memory keys.
 *
 * If a soft-deleted edge with the same triple exists, restores it
 * with the new weight. If an active edge exists, updates its weight
 * and modified_at. Otherwise creates a new edge.
 *
 * Returns the edge ID.
 */
export function upsertEdge(
	db: Database,
	sourceKey: string,
	targetKey: string,
	relation: string,
	weight: number,
	siteId: string,
	context?: string,
	agentId: string | null = null,
): string {
	if (!isCanonicalRelation(relation)) {
		throw new InvalidRelationError(relation);
	}

	const id = edgeId(db, sourceKey, targetKey, relation, agentId);
	const now = new Date().toISOString();

	// Check for existing edge (including soft-deleted) by deterministic ID
	const existing = findEdgeIdentityById(db, id);

	if (existing) {
		// Update existing (active or soft-deleted) — restores if deleted
		updateRow(
			db,
			"memory_edges",
			id,
			{
				weight,
				deleted: 0,
				...(context !== undefined && { context }),
			},
			siteId,
		);
	} else {
		// Create new edge
		insertRow(
			db,
			"memory_edges",
			{
				id,
				source_key: sourceKey,
				target_key: targetKey,
				relation,
				weight,
				context: context ?? null,
				agent_id: agentId,
				created_at: now,
				modified_at: now,
				deleted: 0,
			},
			siteId,
		);
	}

	return id;
}

/**
 * Soft-delete edges between two keys.
 * If relation is provided, deletes only that specific edge.
 * If relation is omitted, deletes all relations in the source-to-target direction.
 */
export function removeEdges(
	db: Database,
	sourceKey: string,
	targetKey: string,
	relation: string | undefined,
	siteId: string,
	agentId: string | null = null,
): number {
	if (relation) {
		// Delete specific edge by triple (+ namespace)
		const id = edgeId(db, sourceKey, targetKey, relation, agentId);
		const existing = findActiveEdgeIdById(db, id);
		if (existing) {
			softDelete(db, "memory_edges", id, siteId);
			return 1;
		}
		return 0;
	}

	// Delete all edges between the two keys (source->target direction only,
	// matching the design: disconnect <src> <tgt>)
	const edges = listActiveEdgeIdsBySourceAndTarget(db, sourceKey, targetKey, agentId);

	for (const edge of edges) {
		softDelete(db, "memory_edges", edge.id, siteId);
	}

	return edges.length;
}

/**
 * Soft-delete ALL edges referencing a memory key (as source OR target).
 * Used when a memory entry is forgotten — prevents dangling edges.
 */
export function cascadeDeleteEdges(
	db: Database,
	memoryKey: string,
	siteId: string,
	agentId: string | null = null,
): number {
	const edges = listActiveEdgeIdsReferencingKey(db, memoryKey, agentId);

	for (const edge of edges) {
		softDelete(db, "memory_edges", edge.id, siteId);
	}

	return edges.length;
}

export interface TraversalResult {
	key: string;
	value: string;
	depth: number;
	viaRelation: string | null;
	viaWeight: number | null;
	viaContext: string | null;
	modifiedAt: string;
	source: string | null;
	tier?: string; // Added for L2 stage tier filtering
}

export interface NeighborResult {
	key: string;
	value: string;
	relation: string;
	weight: number;
	direction: "out" | "in";
	context: string | null;
	modifiedAt: string;
}

const MAX_DEPTH = 3;

/**
 * Walk the memory graph from a starting key using a recursive CTE.
 * Returns all reachable entries up to the given depth.
 * Cycle prevention compares whole keys, including keys containing delimiters.
 *
 * @param depth - Max traversal depth (1-3, default 2, clamped to MAX_DEPTH)
 * @param relation - Optional filter to only follow edges of this type
 */
export function traverseGraph(
	db: Database,
	startKey: string,
	depth = 2,
	relation?: string,
	agentId: string | null = null,
): TraversalResult[] {
	const effectiveDepth = Math.min(Math.max(depth, 1), MAX_DEPTH);
	const relationParam = relation ?? null;

	const rows = traverseMemoryGraph(db, startKey, effectiveDepth, relationParam, agentId);

	// Deduplicate results by key, keeping the shallowest depth version
	const seenKeys = new Map<string, TraversalResult>();
	for (const r of rows) {
		const result = {
			key: r.key,
			value: r.value,
			depth: r.depth,
			viaRelation: r.via_relation,
			viaWeight: r.via_weight,
			viaContext: r.via_context,
			modifiedAt: r.modified_at,
			source: r.source,
			tier: r.tier,
		};
		if (
			!seenKeys.has(r.key) ||
			(seenKeys.get(r.key)?.depth ?? Number.POSITIVE_INFINITY) > r.depth
		) {
			seenKeys.set(r.key, result);
		}
	}

	return Array.from(seenKeys.values());
}

/**
 * Return one-hop connections for a memory key.
 * Direction: "out" = edges where key is source, "in" = edges where key is target, "both" = both.
 */
export function getNeighbors(
	db: Database,
	key: string,
	direction: "out" | "in" | "both" = "both",
	agentId: string | null = null,
): NeighborResult[] {
	const results: NeighborResult[] = [];

	if (direction === "out" || direction === "both") {
		const outEdges = listOutgoingNeighbors(db, key, agentId);

		for (const e of outEdges) {
			results.push({
				key: e.key,
				value: e.value,
				relation: e.relation,
				weight: e.weight,
				direction: "out",
				context: e.context,
				modifiedAt: e.modified_at,
			});
		}
	}

	if (direction === "in" || direction === "both") {
		const inEdges = listIncomingNeighbors(db, key, agentId);

		for (const e of inEdges) {
			results.push({
				key: e.key,
				value: e.value,
				relation: e.relation,
				weight: e.weight,
				direction: "in",
				context: e.context,
				modifiedAt: e.modified_at,
			});
		}
	}

	return results;
}

export interface GraphRetrievalResult {
	key: string;
	value: string;
	source: string | null;
	modifiedAt: string;
	retrievalMethod: "seed" | "graph" | "recency";
	depth?: number;
	viaRelation?: string;
	tier?: string; // Added for L2 stage to preserve tier information
}

/**
 * Graph-seeded retrieval for context assembly.
 * 1. Find seed memories via keyword matching
 * 2. Run depth-2 traversal from each seed
 * 3. Deduplicate and cap at maxResults
 * 4. Return results tagged with retrieval method
 *
 * @param excludeKeys - Optional set of keys to exclude from results (used for L2 stage)
 *                      When provided, also filters to only retrieve `default` tier entries
 *                      and includes orphaned detail entries (detail tier with no incoming summarizes edge)
 */
/**
 * Maximum number of keywords to use in graph-seeded retrieval.
 * Each keyword adds one OR group to the SQL WHERE clause. SQLite's expression
 * tree depth limit is 1000, so exceeding ~999 keywords causes a fatal error.
 * 30 keywords is more than enough for semantic matching; large keyword lists
 * (e.g., from file attachments) add noise without improving retrieval.
 */
export const MAX_GRAPH_KEYWORDS = 30;

/**
 * Convert an array of keywords into an FTS5 OR-joined query string.
 * Caps at MAX_GRAPH_KEYWORDS to prevent overly broad queries.
 */
function buildFts5SeedQuery(keywords: string[]): string {
	const effective = keywords.slice(0, MAX_GRAPH_KEYWORDS);
	// Join with OR for permissive matching (any keyword can match)
	return effective.join(" OR ");
}

export function graphSeededRetrieval(
	db: Database,
	keywords: string[],
	maxResults: number,
	depth = 2,
	excludeKeys?: Set<string>,
	agentId: string | null = null,
): GraphRetrievalResult[] {
	if (keywords.length === 0) return [];

	const ftsQuery = buildFts5SeedQuery(keywords);
	if (!ftsQuery) return [];

	// Step 1: Find seed memories via FTS5 full-text search.
	// FTS5 handles tokenization, stemming (porter), and relevance ranking internally.
	// R-VC27: per-turn retrieval dedups against the stable prefix by EXACT KEY via
	// `excludeKeys` (built from L0 pinned + L1 summaries), so no tier-based proxy is
	// needed. The prior clamp ("default tier + orphaned details only") additionally
	// dropped keyword-relevant NON-orphan detail entries — the most specific content
	// in a cluster — even when the turn matched them directly. Removing the clamp lets
	// any relevant entry surface per-turn; pinned/summary stay deduped because their
	// keys ride in excludeKeys.
	let seeds: Array<{
		key: string;
		value: string;
		source: string | null;
		modified_at: string;
		tier: string;
	}>;

	try {
		seeds = db
			.prepare(
				`SELECT m.key, m.value, m.source, m.modified_at, m.tier
				 FROM semantic_memory_fts fts
				 JOIN semantic_memory m ON m.key = fts.key AND m.agent_id IS fts.agent_id
				 WHERE m.deleted = 0
				   AND m.key NOT LIKE '_internal.%'
				   AND m.agent_id ${agentId === null ? "IS NULL" : "= ?"}
				   AND semantic_memory_fts MATCH ?
				 ORDER BY fts.rank
				 LIMIT 10`,
			)
			.all(...(agentId === null ? [ftsQuery] : [agentId, ftsQuery])) as Array<{
			key: string;
			value: string;
			source: string | null;
			modified_at: string;
			tier: string;
		}>;
	} catch {
		// FTS5 query syntax error — fall back to empty seeds
		seeds = [];
	}

	if (seeds.length === 0) return [];

	// Build result set with dedup
	const seen = new Set<string>();
	const results: GraphRetrievalResult[] = [];

	// Add seeds first (excluding keys already in the exclusion set)
	for (const seed of seeds) {
		if (seen.has(seed.key)) continue;
		if (excludeKeys?.has(seed.key)) continue;
		seen.add(seed.key);
		results.push({
			key: seed.key,
			value: seed.value,
			source: seed.source,
			modifiedAt: seed.modified_at,
			retrievalMethod: "seed",
			tier: seed.tier,
		});
	}

	// Step 2: Traverse from each seed
	for (const seed of seeds) {
		if (results.length >= maxResults) break;

		const traversed = traverseGraph(db, seed.key, depth, undefined, agentId);
		for (const t of traversed) {
			if (seen.has(t.key)) continue;
			if (excludeKeys?.has(t.key)) continue;

			seen.add(t.key);

			results.push({
				key: t.key,
				value: t.value,
				source: t.source,
				modifiedAt: t.modifiedAt,
				retrievalMethod: "graph",
				depth: t.depth,
				viaRelation: t.viaRelation ?? undefined,
				tier: t.tier,
			});

			if (results.length >= maxResults) break;
		}
	}

	return results.slice(0, maxResults);
}

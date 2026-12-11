import type { Database } from "bun:sqlite";
import {
	type CurationError,
	connectCuratedMemory,
	disconnectCuratedMemory,
	forgetCuratedMemory,
	forgetCuratedMemoryByPrefix,
	getCuratedMemory,
	getMemoryCurationMeta,
	isMemoryTier,
	listCuratedMemory,
	type PinnedMemoryLimits,
	setCuratedMemory,
} from "@bound/agent";
import { getSiteId } from "@bound/core";
import { Hono } from "hono";
import { traceApiStep } from "../lib/api-tracing";

interface MemoryGraphNode {
	key: string;
	value: string;
	tier: string;
	source: string | null;
	sourceThreadTitle: string | null;
	lineIndex: number | null;
	modifiedAt: string;
}

interface MemoryGraphEdge {
	sourceKey: string;
	targetKey: string;
	relation: string;
	modifiedAt: string;
}

interface MemoryGraphResponse {
	nodes: MemoryGraphNode[];
	edges: MemoryGraphEdge[];
}

/** Live pinned-cap getter so a SIGHUP memory reload reaches the next write. */
export type MemoryLimitsGetter = () => PinnedMemoryLimits | undefined;

function curationFailure(error: CurationError) {
	return { error: error.message } as const;
}

async function readBody(c: {
	req: { json: () => Promise<unknown> };
}): Promise<Record<string, unknown> | null> {
	try {
		const body = await c.req.json();
		return body && typeof body === "object" && !Array.isArray(body)
			? (body as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

const optString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * Characters of each entry body that `/graph` ships as `value`. The graph only
 * needs a preview for search; the curator reads the full body from `/entry`,
 * so thousands of multi-KB bodies never cross the wire on page load.
 */
export const GRAPH_VALUE_PREVIEW_CHARS = 200;

/**
 * Memory routes. `/graph` feeds the System Map force graph; the rest are the
 * operator curation surface (#469) shared by the web UI and `boundctl memory`.
 * Keys travel as query parameters (they routinely contain `:` and `/`), and
 * every write runs through the agent package's curation service, which uses
 * the change-log outbox so edits replicate across the cluster.
 */
export function createMemoryRoutes(
	db: Database,
	options: { siteId?: string; memoryLimits?: MemoryLimitsGetter } = {},
) {
	const siteId = () => options.siteId ?? getSiteId(db);
	const limits = () => options.memoryLimits?.();
	const app = new Hono()
		// GET /api/memory/meta?agent= — tiers, relations, namespaces, pinned budget.
		.get("/meta", (c) => {
			const result = traceApiStep("web.api.memory.meta", () =>
				getMemoryCurationMeta(db, c.req.query("agent"), limits()),
			);
			if (!result.ok) return c.json(curationFailure(result.error), result.error.status);
			return c.json(result.value);
		})
		// GET /api/memory/entries?tier=&prefix=&q=&agent=&limit=&offset=
		.get("/entries", (c) => {
			const limit = c.req.query("limit");
			const offset = c.req.query("offset");
			const result = traceApiStep("web.api.memory.entries", () =>
				listCuratedMemory(db, {
					agent: c.req.query("agent"),
					tier: c.req.query("tier") || undefined,
					prefix: c.req.query("prefix") || undefined,
					query: c.req.query("q") || undefined,
					limit: limit ? Number(limit) : undefined,
					offset: offset ? Number(offset) : undefined,
				}),
			);
			if (!result.ok) return c.json(curationFailure(result.error), result.error.status);
			return c.json(result.value);
		})
		// GET /api/memory/entry?key=&agent= — body, metadata, and connected edges.
		.get("/entry", (c) => {
			const result = traceApiStep("web.api.memory.entry", () =>
				getCuratedMemory(db, c.req.query("key") ?? "", c.req.query("agent")),
			);
			if (!result.ok) return c.json(curationFailure(result.error), result.error.status);
			return c.json(result.value);
		})
		// PUT /api/memory/entry — { key, value?, tier?, agent? }: create or edit.
		.put("/entry", async (c) => {
			const body = await readBody(c);
			if (!body) return c.json({ error: "Invalid JSON body" }, 400);
			if (body.tier !== undefined && !isMemoryTier(body.tier)) {
				return c.json({ error: "tier must be one of pinned, summary, default, detail" }, 400);
			}
			if (body.value !== undefined && typeof body.value !== "string") {
				return c.json({ error: "value must be a string" }, 400);
			}
			const result = setCuratedMemory(
				db,
				siteId(),
				{
					key: optString(body.key) ?? "",
					value: optString(body.value),
					tier: isMemoryTier(body.tier) ? body.tier : undefined,
					agent: optString(body.agent),
				},
				limits(),
			);
			if (!result.ok) return c.json(curationFailure(result.error), result.error.status);
			return c.json(result.value, result.value.created ? 201 : 200);
		})
		// DELETE /api/memory/entry?key=&agent= — soft-delete one entry + its edges.
		.delete("/entry", (c) => {
			const result = forgetCuratedMemory(
				db,
				siteId(),
				c.req.query("key") ?? "",
				c.req.query("agent"),
			);
			if (!result.ok) return c.json(curationFailure(result.error), result.error.status);
			return c.json(result.value);
		})
		// POST /api/memory/forget — { prefix, agent? }: prune every entry under a prefix.
		.post("/forget", async (c) => {
			const body = await readBody(c);
			if (!body) return c.json({ error: "Invalid JSON body" }, 400);
			const result = forgetCuratedMemoryByPrefix(
				db,
				siteId(),
				optString(body.prefix) ?? "",
				optString(body.agent),
			);
			if (!result.ok) return c.json(curationFailure(result.error), result.error.status);
			return c.json(result.value);
		})
		// POST /api/memory/edges — { source_key, target_key, relation, weight?, context?, agent? }.
		.post("/edges", async (c) => {
			const body = await readBody(c);
			if (!body) return c.json({ error: "Invalid JSON body" }, 400);
			if (body.weight !== undefined && typeof body.weight !== "number") {
				return c.json({ error: "weight must be a number between 0 and 10" }, 400);
			}
			const result = connectCuratedMemory(db, siteId(), {
				source_key: optString(body.source_key) ?? "",
				target_key: optString(body.target_key) ?? "",
				relation: optString(body.relation) ?? "",
				weight: typeof body.weight === "number" ? body.weight : undefined,
				context: optString(body.context),
				agent: optString(body.agent),
			});
			if (!result.ok) return c.json(curationFailure(result.error), result.error.status);
			return c.json(result.value, 201);
		})
		// DELETE /api/memory/edges?source_key=&target_key=&relation=&agent=
		.delete("/edges", (c) => {
			const result = disconnectCuratedMemory(db, siteId(), {
				source_key: c.req.query("source_key") ?? "",
				target_key: c.req.query("target_key") ?? "",
				relation: c.req.query("relation") || undefined,
				agent: c.req.query("agent"),
			});
			if (!result.ok) return c.json(curationFailure(result.error), result.error.status);
			return c.json(result.value);
		})
		.get("/graph", (c) => {
			try {
				// Query all non-deleted memories
				const memoryRows = traceApiStep("web.api.memory.graph.nodes", () =>
					db
						.query(
							`
				SELECT sm.id, sm.key, substr(sm.value, 1, ?) AS value, sm.tier, sm.source, sm.modified_at,
					   t.title as source_thread_title, t.color as source_color
				FROM semantic_memory sm
				LEFT JOIN threads t ON sm.source = t.id AND t.deleted = 0
				WHERE sm.deleted = 0 AND sm.agent_id IS NULL
			`,
						)
						.all(GRAPH_VALUE_PREVIEW_CHARS),
				) as Array<{
					id: string;
					key: string;
					value: string;
					tier: string;
					source: string | null;
					modified_at: string;
					source_thread_title: string | null;
					source_color: number | null;
				}>;

				// Query all non-deleted edges
				const edgeRows = traceApiStep("web.api.memory.graph.edges", () =>
					db
						.query(
							`
				SELECT source_key, target_key, relation, modified_at
				FROM memory_edges
				WHERE deleted = 0 AND agent_id IS NULL
			`,
						)
						.all(),
				) as Array<{
					source_key: string;
					target_key: string;
					relation: string;
					modified_at: string;
				}>;

				// Build nodes response
				const nodes: MemoryGraphNode[] = memoryRows.map((row) => ({
					key: row.key,
					value: row.value,
					tier: row.tier,
					source: row.source,
					sourceThreadTitle: row.source_thread_title,
					lineIndex: row.source_color,
					modifiedAt: row.modified_at,
				}));

				// Build edges response
				// Drop edges whose endpoints are not live main-namespace nodes.
				const nodeKeys = new Set(memoryRows.map((row) => row.key));
				const edges: MemoryGraphEdge[] = edgeRows
					.filter((row) => nodeKeys.has(row.source_key) && nodeKeys.has(row.target_key))
					.map((row) => ({
						sourceKey: row.source_key,
						targetKey: row.target_key,
						relation: row.relation,
						modifiedAt: row.modified_at,
					}));

				const response: MemoryGraphResponse = {
					nodes,
					edges,
				};

				return c.json(response);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to get memory graph",
						details: message,
					},
					500,
				);
			}
		});

	return app;
}

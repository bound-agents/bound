import type { Database } from "bun:sqlite";
import { loadRolloutView } from "@bound/core";
import { Hono } from "hono";

/**
 * Staged rollout status (#344): the synced `release.target`, the canary
 * order with each host's state, and any `release.halt`. Read-only; the
 * target is set with `boundctl rollout set`.
 */
export function createRolloutRoutes(db: Database, hubSiteId?: string | null) {
	return new Hono().get("/", (c) => {
		try {
			return c.json(loadRolloutView(db, hubSiteId));
		} catch (error) {
			return c.json(
				{
					error: "Failed to read rollout state",
					details: error instanceof Error ? error.message : String(error),
				},
				500,
			);
		}
	});
}

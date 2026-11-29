import type { Database } from "bun:sqlite";
import {
	findClusterConfigEntryByKey,
	findClusterConfigKeyByKeyIncludingDeleted,
	getSiteId,
	insertRow,
	softDelete,
	updateRow,
} from "@bound/core";
import { AGENT_NAME_CLUSTER_CONFIG_KEY, MAX_AGENT_NAME_LENGTH } from "@bound/shared";
import { normalizeAgentName } from "@bound/shared/agent-name";
import { Hono } from "hono";

/**
 * Agent-name routes (#339) — read and set the cluster-wide main-agent name.
 *
 * The name is a single synced `cluster_config['agent_name']` LWW row, read live
 * (no cache). It is stamped onto each main→aux seed message at insert, so aux
 * threads see `<user-message from="<name>" role="main" ...>`.
 *
 * Unlike the persona route, there is no `expected_modified_at` OCC: the value
 * is at most 64 characters and set rather than edited, so a lost concurrent
 * write is replaced by retyping it, not by losing a draft.
 */
export function createAgentNameRoutes(db: Database) {
	const app = new Hono()

		// GET /api/agent-name — current name (null when unset).
		.get("/", (c) => {
			try {
				const row = findClusterConfigEntryByKey(db, AGENT_NAME_CLUSTER_CONFIG_KEY);
				const agentName = row?.value.trim() || null;
				return c.json({
					agent_name: agentName,
					modified_at: agentName ? (row?.modified_at ?? null) : null,
					max_length: MAX_AGENT_NAME_LENGTH,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to read agent name", details: message }, 500);
			}
		})

		// POST /api/agent-name — set or clear the name. Body: { agent_name: string | null }.
		// null or "" (after trimming) clears it via softDelete.
		.post("/", async (c) => {
			let body: { agent_name?: unknown };
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Invalid JSON body" }, 400);
			}

			const raw = body.agent_name;
			if (raw !== null && typeof raw !== "string") {
				return c.json({ error: "Field 'agent_name' must be a string or null" }, 400);
			}

			try {
				const siteId = getSiteId(db);
				// Probe ignoring `deleted`: a tombstoned row still holds the `key` PK,
				// so a re-set must UPDATE (un-tombstone), never INSERT.
				const existing = findClusterConfigKeyByKeyIncludingDeleted(
					db,
					AGENT_NAME_CLUSTER_CONFIG_KEY,
				);

				if (raw === null || raw.trim().length === 0) {
					if (findClusterConfigEntryByKey(db, AGENT_NAME_CLUSTER_CONFIG_KEY)) {
						softDelete(db, "cluster_config", AGENT_NAME_CLUSTER_CONFIG_KEY, siteId);
					}
					return c.json({ ok: true, agent_name: null });
				}

				const normalized = normalizeAgentName(raw);
				if (!normalized.ok) {
					return c.json({ error: normalized.error }, 400);
				}

				if (existing) {
					updateRow(
						db,
						"cluster_config",
						AGENT_NAME_CLUSTER_CONFIG_KEY,
						{ value: normalized.value, deleted: 0 },
						siteId,
					);
				} else {
					insertRow(
						db,
						"cluster_config",
						{
							key: AGENT_NAME_CLUSTER_CONFIG_KEY,
							value: normalized.value,
							modified_at: new Date().toISOString(),
							deleted: 0,
						},
						siteId,
					);
				}
				return c.json({ ok: true, agent_name: normalized.value });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to set agent name", details: message }, 500);
			}
		});

	return app;
}

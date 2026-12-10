import type { Database } from "bun:sqlite";
import {
	clearMcpServerToggle,
	deleteClusterBmsMcpServer,
	getClusterBmsMcpServer,
	listClusterBmsMcpServers,
	listHostMcpInfo,
} from "@bound/core";
import {
	type ClusterBmsMcpServerStatus,
	clusterRemoteMcpNameSchema,
	toClusterBmsMcpMetadata,
} from "@bound/shared";
import { Hono } from "hono";

/**
 * Operator surface for BMS-jailed local MCP servers (#467), mounted at
 * `/api/mcp/bms` on the web router. Servers are installed from `bms_bash`
 * (`bms-mcp install`); the web UI observes, inspects, and removes them.
 */

/** This host's live view of one server's MCP client. */
export type McpBmsConnectionProbe = (name: string) => ClusterBmsMcpServerStatus["connection"];

export interface McpBmsRoutesDeps {
	siteId: string;
	/** Live connection state on this host; absent → `unknown`. */
	connectionOf?: McpBmsConnectionProbe;
	/** Whether a guest path is a directory in this host's ClusterFs; absent → null. */
	directoryExists?: (path: string) => Promise<boolean>;
}

/** Tool names this host advertised for `name` in `hosts.mcp_capabilities`. */
function advertisedTools(db: Database, siteId: string, name: string): string[] {
	for (const host of listHostMcpInfo(db)) {
		if (host.site_id !== siteId) continue;
		try {
			const caps = JSON.parse(host.mcp_capabilities ?? "{}") as Record<
				string,
				{ tools?: Array<{ name?: unknown }> }
			>;
			const tools = caps?.[name]?.tools;
			if (Array.isArray(tools)) {
				return tools
					.map((tool) => tool?.name)
					.filter((tool): tool is string => typeof tool === "string")
					.sort();
			}
		} catch {
			// Malformed inventory: report no tools.
		}
	}
	return [];
}

export function createMcpBmsRoutes(db: Database, deps: McpBmsRoutesDeps) {
	const connection = (name: string): ClusterBmsMcpServerStatus["connection"] =>
		deps.connectionOf?.(name) ?? "unknown";

	return new Hono()
		.get("/", (c) => {
			const servers = listClusterBmsMcpServers(db).map((entry) => ({
				...toClusterBmsMcpMetadata(entry.server, entry.modified_at),
				connection: connection(entry.server.name),
			}));
			return c.json({ servers });
		})
		.get("/:name", async (c) => {
			const name = c.req.param("name");
			if (!clusterRemoteMcpNameSchema.safeParse(name).success) {
				return c.json({ error: "invalid_name" }, 400);
			}
			const entry = getClusterBmsMcpServer(db, name);
			if (!entry) return c.json({ error: "not_found" }, 404);
			const meta = toClusterBmsMcpMetadata(entry.server, entry.modified_at);
			let directoryExists: boolean | null = null;
			if (deps.directoryExists) {
				try {
					directoryExists = await deps.directoryExists(meta.cwd);
				} catch {
					directoryExists = false;
				}
			}
			const server: ClusterBmsMcpServerStatus = {
				...meta,
				directory_exists: directoryExists,
				connection: connection(name),
				tools: advertisedTools(db, deps.siteId, name),
			};
			return c.json({ server });
		})
		.delete("/:name", (c) => {
			const name = c.req.param("name");
			if (!clusterRemoteMcpNameSchema.safeParse(name).success) {
				return c.json({ error: "invalid_name" }, 400);
			}
			if (!deleteClusterBmsMcpServer(db, name, deps.siteId)) {
				return c.json({ error: "not_found" }, 404);
			}
			// A removed server's on/off toggle is orphaned state (#557).
			clearMcpServerToggle(db, name, deps.siteId);
			return c.json({ deleted: true as const, name });
		});
}

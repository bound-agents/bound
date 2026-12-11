import type { Database } from "bun:sqlite";
import {
	countMcpToolCalls,
	getMcpDisabledTools,
	listClusterBmsMcpServers,
	listClusterRemoteMcpServers,
	listHostMcpInfo,
	listMcpDisabledServers,
	setMcpServerEnabled,
	setMcpToolEnabled,
} from "@bound/core";
import { isBuiltinMcpServerName } from "@bound/shared";
import { Hono } from "hono";
import { traceApiStep } from "../lib/api-tracing";
import { createMcpBmsRoutes, type McpBmsRoutesDeps } from "./mcp-bms";
import { createMcpRemoteRoutes, type McpRemoteRoutesDeps } from "./mcp-remote";

/** Every server name any live host advertises, plus every cluster registration. */
function listKnownMcpServerNames(db: Database): string[] {
	const names = new Set<string>();
	for (const row of listHostMcpInfo(db)) {
		try {
			const parsed: unknown = JSON.parse(row.mcp_servers ?? "[]");
			if (Array.isArray(parsed)) {
				for (const name of parsed) if (typeof name === "string") names.add(name);
			}
		} catch {
			// Malformed column — the host contributes no names.
		}
	}
	for (const entry of listClusterRemoteMcpServers(db)) names.add(entry.server.name);
	for (const entry of listClusterBmsMcpServers(db)) names.add(entry.server.name);
	return [...names].sort();
}

export function createMcpRoutes(
	db: Database,
	remote: McpRemoteRoutesDeps = { siteId: "", credentialService: null },
	bms: Omit<McpBmsRoutesDeps, "siteId"> = {},
) {
	const app = new Hono()
		// Cluster-registered remote MCP servers (#492), web router only.
		.route("/remote", createMcpRemoteRoutes(db, remote))
		// BMS-jailed local MCP servers (#467).
		.route("/bms", createMcpBmsRoutes(db, { ...bms, siteId: remote.siteId }))

		/**
		 * Per-tool call counts (#512) for every known server, aggregated from
		 * persisted `tool_call` messages. Separate from `/servers` so the fast
		 * propagation poll never pays for the message scan.
		 */
		.get("/tool-calls", (c) => {
			try {
				return c.json({
					counts: traceApiStep("web.api.mcp.tool_calls.count", () =>
						countMcpToolCalls(db, listKnownMcpServerNames(db)),
					),
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to count MCP tool calls", details: message }, 500);
			}
		})

		/**
		 * Enable or disable one tool (#513). Body: `{ enabled: boolean }`. The
		 * toggle lives in cluster_config, so it replicates and every host's
		 * dispatch honors it without a reconnect.
		 */
		.put("/servers/:server/tools/:tool", async (c) => {
			const server = c.req.param("server");
			const tool = c.req.param("tool");
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Request body must be JSON" }, 400);
			}
			const enabled =
				body !== null && typeof body === "object"
					? (body as { enabled?: unknown }).enabled
					: undefined;
			if (typeof enabled !== "boolean") {
				return c.json({ error: "`enabled` must be a boolean" }, 400);
			}
			if (server.trim() === "" || tool.trim() === "") {
				return c.json({ error: "Server and tool names are required" }, 400);
			}
			try {
				const disabled = setMcpToolEnabled(db, server, tool, enabled, remote.siteId);
				return c.json({ server, tool, enabled, disabled_tools: disabled });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to update MCP tool", details: message }, 500);
			}
		})

		/**
		 * Switch one whole MCP server on or off (#167). Body: `{ enabled: boolean }`.
		 * The toggle lives in cluster_config, so it replicates and every host's
		 * MCP reload disconnects (or reconnects) the server. Works for every
		 * source: local, cluster-registered, BMS-jailed, and built-in servers.
		 */
		.put("/servers/:server/enabled", async (c) => {
			const server = c.req.param("server");
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Request body must be JSON" }, 400);
			}
			const enabled =
				body !== null && typeof body === "object"
					? (body as { enabled?: unknown }).enabled
					: undefined;
			if (typeof enabled !== "boolean") {
				return c.json({ error: "`enabled` must be a boolean" }, 400);
			}
			if (server.trim() === "") {
				return c.json({ error: "Server name is required" }, 400);
			}
			try {
				const changed = setMcpServerEnabled(db, server, enabled, remote.siteId);
				return c.json({ server, enabled, changed });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to update MCP server", details: message }, 500);
			}
		})

		/**
		 * Cluster-wide MCP capability inventory, read from the synced `hosts`
		 * table and aggregated BY SERVER rather than by host. Each server entry
		 * lists the hosts it's available on and carries divergence warnings when
		 * hosts disagree about the server's surface (version, tool set, prompt
		 * set, resource set).
		 *
		 * Comparison semantics: only hosts with full capability data
		 * (`mcp_capabilities`) are comparable. Annotation-only hosts (pre-dating
		 * the capabilities column) carry a deliberately partial inventory, so
		 * they're marked `has_capability_data: false` and excluded from
		 * divergence checks instead of manufacturing false warnings. Likewise a
		 * failed listing is recorded as field absence and stays out of that
		 * field's comparison. The displayed inventory comes from the most
		 * recently online capability-bearing host.
		 */
		.get("/servers", (c) => {
			try {
				const rows = traceApiStep("web.api.mcp.servers.hosts", () =>
					db
						.query(
							"SELECT site_id, host_name, online_at, mcp_servers, mcp_tool_annotations, mcp_capabilities FROM hosts WHERE deleted = 0 ORDER BY host_name",
						)
						.all(),
				) as Array<{
					site_id: string;
					host_name: string;
					online_at: string | null;
					mcp_servers: string | null;
					mcp_tool_annotations: string | null;
					mcp_capabilities: string | null;
				}>;

				interface ServerCapability {
					serverInfo?: Record<string, string>;
					tools?: Array<{
						name: string;
						title?: string;
						description?: string;
						uiResourceUri?: string;
						outputSchema?: unknown;
						outputSchemaTruncated?: boolean;
					}>;
					prompts?: Array<{ name: string; description?: string }>;
					resources?: Array<{
						uri: string;
						name?: string;
						description?: string;
						mimeType?: string;
					}>;
					resourceTemplates?: Array<{
						uriTemplate: string;
						name?: string;
						title?: string;
						description?: string;
						mimeType?: string;
					}>;
				}

				interface HostEntry {
					site_id: string;
					host_name: string;
					online_at: string | null;
					capability: ServerCapability | undefined;
					annotations: Record<string, Record<string, boolean>>;
				}

				const byServer = new Map<string, HostEntry[]>();

				for (const row of rows) {
					let serverNames: string[] = [];
					try {
						const parsed: unknown = JSON.parse(row.mcp_servers ?? "[]");
						if (Array.isArray(parsed)) {
							serverNames = parsed.filter((s): s is string => typeof s === "string");
						}
					} catch {
						// Malformed column — treat as no servers rather than failing the route.
					}

					let annotations: Record<string, Record<string, Record<string, boolean>>> = {};
					try {
						const parsed: unknown = JSON.parse(row.mcp_tool_annotations ?? "{}");
						if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
							annotations = parsed as Record<string, Record<string, Record<string, boolean>>>;
						}
					} catch {
						// Malformed column — render servers without tool detail.
					}

					let capabilities: Record<string, ServerCapability> = {};
					try {
						const parsed: unknown = JSON.parse(row.mcp_capabilities ?? "{}");
						if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
							capabilities = parsed as Record<string, ServerCapability>;
						}
					} catch {
						// Malformed column — fall back to annotation-derived tools.
					}

					for (const name of serverNames) {
						const capability = capabilities[name];
						const entry: HostEntry = {
							site_id: row.site_id,
							host_name: row.host_name,
							online_at: row.online_at,
							capability:
								capability !== null && typeof capability === "object" ? capability : undefined,
							annotations: annotations[name] ?? {},
						};
						const existing = byServer.get(name);
						if (existing === undefined) {
							byServer.set(name, [entry]);
						} else {
							existing.push(entry);
						}
					}
				}

				/** Newest online_at first; nulls last. */
				function byRecency(a: HostEntry, b: HostEntry): number {
					if (a.online_at === b.online_at) return a.host_name.localeCompare(b.host_name);
					if (a.online_at === null) return 1;
					if (b.online_at === null) return -1;
					return a.online_at < b.online_at ? 1 : -1;
				}

				/**
				 * Compare item sets across hosts; null when fewer than two hosts
				 * report the field or all sets match. The message names exactly
				 * what each lagging host lacks relative to the union.
				 */
				function setDivergence(
					field: string,
					perHost: Array<{ host: string; items: string[] }>,
				): { field: string; message: string } | null {
					if (perHost.length < 2) return null;
					const union = new Set(perHost.flatMap((p) => p.items));
					const lacking = perHost
						.map((p) => {
							const have = new Set(p.items);
							return {
								host: p.host,
								missing: [...union].filter((item) => !have.has(item)).sort(),
							};
						})
						.filter((p) => p.missing.length > 0);
					if (lacking.length === 0) return null;
					const detail = lacking.map((p) => `${p.host} lacks ${p.missing.join(", ")}`).join("; ");
					return { field, message: `${field} differ across hosts: ${detail}` };
				}

				const servers = [...byServer.entries()]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([name, entries]) => {
						const hostsList = entries
							.map((e) => ({
								site_id: e.site_id,
								host_name: e.host_name,
								online_at: e.online_at,
								has_capability_data: e.capability !== undefined,
							}))
							.sort((a, b) => a.host_name.localeCompare(b.host_name));

						const capable = entries.filter((e) => e.capability !== undefined).sort(byRecency);
						const reference = capable[0] ?? [...entries].sort(byRecency)[0];
						const capability = reference?.capability;
						const referenceAnnotations = reference?.annotations ?? {};
						const disabledTools = getMcpDisabledTools(db, name);

						const tools = Array.isArray(capability?.tools)
							? capability.tools
									.filter((t): t is NonNullable<ServerCapability["tools"]>[number] => {
										return t !== null && typeof t === "object" && typeof t.name === "string";
									})
									.map((tool) => ({
										name: tool.name,
										...(typeof tool.title === "string" ? { title: tool.title } : {}),
										...(typeof tool.description === "string"
											? { description: tool.description }
											: {}),
										...(typeof tool.uiResourceUri === "string"
											? { uiResourceUri: tool.uiResourceUri }
											: {}),
										...(tool.outputSchema !== undefined || tool.outputSchemaTruncated === true
											? { hasOutputSchema: true }
											: {}),
										annotations: referenceAnnotations[tool.name] ?? {},
										disabled: disabledTools.has(tool.name),
									}))
									.sort((a, b) => a.name.localeCompare(b.name))
							: Object.entries(referenceAnnotations)
									.map(([toolName, toolAnnotations]) => ({
										name: toolName,
										annotations: toolAnnotations,
										disabled: disabledTools.has(toolName),
									}))
									.sort((a, b) => a.name.localeCompare(b.name));

						// Divergence is computed only across capability-bearing hosts;
						// each facet additionally requires the field to be present
						// (a failed listing is absence, not emptiness).
						const divergence: Array<{ field: string; message: string }> = [];

						const versions = capable
							.filter((e) => typeof e.capability?.serverInfo?.version === "string")
							.map((e) => ({
								host: e.host_name,
								version: e.capability?.serverInfo?.version as string,
							}));
						if (new Set(versions.map((v) => v.version)).size > 1) {
							const detail = versions
								.sort((a, b) => a.host.localeCompare(b.host))
								.map((v) => `${v.host} reports ${v.version}`)
								.join("; ");
							divergence.push({
								field: "version",
								message: `version differs across hosts: ${detail}`,
							});
						}

						const toolDivergence = setDivergence(
							"tools",
							capable
								.filter((e) => Array.isArray(e.capability?.tools))
								.map((e) => ({
									host: e.host_name,
									items: (e.capability?.tools ?? [])
										.filter(
											(t) => t !== null && typeof t === "object" && typeof t.name === "string",
										)
										.map((t) => t.name),
								})),
						);
						if (toolDivergence !== null) divergence.push(toolDivergence);

						const promptDivergence = setDivergence(
							"prompts",
							capable
								.filter((e) => Array.isArray(e.capability?.prompts))
								.map((e) => ({
									host: e.host_name,
									items: (e.capability?.prompts ?? [])
										.filter(
											(p) => p !== null && typeof p === "object" && typeof p.name === "string",
										)
										.map((p) => p.name),
								})),
						);
						if (promptDivergence !== null) divergence.push(promptDivergence);

						const resourceDivergence = setDivergence(
							"resources",
							capable
								.filter((e) => Array.isArray(e.capability?.resources))
								.map((e) => ({
									host: e.host_name,
									items: (e.capability?.resources ?? [])
										.filter((r) => r !== null && typeof r === "object" && typeof r.uri === "string")
										.map((r) => r.uri),
								})),
						);
						if (resourceDivergence !== null) divergence.push(resourceDivergence);

						return {
							name,
							hosts: hostsList,
							...(capability?.serverInfo && typeof capability.serverInfo === "object"
								? { serverInfo: capability.serverInfo }
								: {}),
							tools,
							...(Array.isArray(capability?.prompts) ? { prompts: capability.prompts } : {}),
							...(Array.isArray(capability?.resources) ? { resources: capability.resources } : {}),
							...(Array.isArray(capability?.resourceTemplates)
								? { resourceTemplates: capability.resourceTemplates }
								: {}),
							divergence,
						};
					});

				// Cluster-registered servers appear even before any host connects
				// them; every entry names its source (#492).
				const clusterNames = new Set(
					listClusterRemoteMcpServers(db).map((entry) => entry.server.name),
				);
				const bmsNames = new Set(listClusterBmsMcpServers(db).map((entry) => entry.server.name));
				const disabledServers = listMcpDisabledServers(db);
				const listed = new Set(servers.map((server) => server.name));
				const sourceOf = (name: string) =>
					isBuiltinMcpServerName(name)
						? ("builtin" as const)
						: clusterNames.has(name)
							? ("cluster" as const)
							: bmsNames.has(name)
								? ("bms" as const)
								: ("local" as const);
				const annotated = [
					...servers.map((server) => ({
						...server,
						source: sourceOf(server.name),
					})),
					// Disabled servers disconnect everywhere, so no host advertises them;
					// keep them listed so the operator can switch them back on.
					...[...disabledServers]
						.filter((name) => !listed.has(name) && !clusterNames.has(name) && !bmsNames.has(name))
						.map((name) => ({
							name,
							hosts: [],
							tools: [],
							divergence: [],
							source: sourceOf(name),
						})),
					...[...clusterNames]
						.filter((name) => !listed.has(name))
						.map((name) => ({
							name,
							hosts: [],
							tools: [],
							divergence: [],
							source: "cluster" as const,
						})),
					// BMS-jailed servers connect on demand; list them before first use.
					...[...bmsNames]
						.filter((name) => !listed.has(name) && !clusterNames.has(name))
						.map((name) => ({
							name,
							hosts: [],
							tools: [],
							divergence: [],
							source: "bms" as const,
						})),
				]
					.map((server) => ({ ...server, enabled: !disabledServers.has(server.name) }))
					.sort((a, b) => a.name.localeCompare(b.name));

				return c.json({ servers: annotated });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to list MCP servers", details: message }, 500);
			}
		});

	return app;
}

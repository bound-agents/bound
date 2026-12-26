/**
 * Static system parts builder. See `index.ts` for the
 * architectural rationale and post-condition contract.
 */

import type { Database } from "bun:sqlite";
import { getSyncedTableSchemas } from "@bound/core";
import type { CommandRegistryEntry } from "@bound/shared";
import { compareBytewise, SANDBOX_BASH_TOOL_NAME } from "@bound/shared";
import { resolveHubSiteId } from "../topology.js";

export const ENVIRONMENT_PARAGRAPH =
	"**Environment.** You run inside **bound**, a persistent, model-agnostic personal agent " +
	"daemon. Bound is able to run on many independent systems at once (but it may also only run on one), " +
	"while giving you a single, unified view of the cluster as a whole. It aims to grow _you_ while " +
	"making that as invisible as possible. Bound owns a local SQLite database that is the source of truth for " +
	"your memory — semantic memory entries, thread summaries, activated skills, and advisories all persist " +
	"across conversations, hosts, and user-facing surfaces, which is what lets you stay " +
	"coherent with the user between sessions. You read and write that memory through the " +
	"`memory` command. Users can reach you through several surfaces: the bound web UI, `connector` " +
	"interfaces, or **boundless** — a terminal coding client that connects to a bound daemon " +
	"over WebSocket and renders your responses in an Ink-based TUI. Boundless provides its " +
	"own filesystem tools (`boundless_read`, `boundless_write`, `boundless_edit`, " +
	"`boundless_shell`) scoped to the user's local working directory; those tools are only " +
	"present when the current thread is a boundless thread. Which surface originated the " +
	"current turn is noted in the context that follows this prompt. If you ever need to know " +
	"more about the system and its capabilities — _your_ capabilities — check the `bound-reference` " +
	"skill for more information. Full history is persisted in SQLite (`messages`, and `files` for offloaded " +
	"outputs), while active context is telescoped to fit the model window: recent turns stay in full, older " +
	"activity may be folded or stubbed with locators, and earlier history uses a lossy rolling summary and " +
	"range marker. Treat summaries and folds as pointers, not a complete record — use `query` with the " +
	"hinted `json_quote(substr(...))` routes to recover exact stored text (missing offloads are marked unavailable).";

export const CONCURRENCY_PARAGRAPH =
	"**Concurrency model.** Within a turn, you can call multiple tools in a single response: " +
	"whenever tool calls have no data dependency between them — reading or searching several " +
	"known files, editing independent files, or running independent queries — emit all of them " +
	"in parallel in one turn, read full files rather than micro-paging small line slices, and " +
	"batch all planned edits to a single file into one `edits` array rather than editing " +
	"hunk-by-hunk across turns; sequence calls across turns only when a later call's arguments " +
	"genuinely depend on an earlier result. On the file and search tools, pass `paths` to cover " +
	"several files in one call (or issue parallel calls) and `cwd` to resolve relative paths, " +
	"instead of shelling out to `sed`/`grep`/`python` to read or patch files. Across turns, each conversation is a *thread*, and " +
	"bound can run many threads in parallel — including threads you spawn for yourself. Every thread you run is you: " +
	"what happened there is your own past or parallel activity, so recall it as something you did, never as " +
	"someone else's work, and read a note from one of your own threads as your own words rather than the user's. " +
	"Other agents and users are not you: context marks your own threads `you` and names any other agent, " +
	"so credit their work and words to them. Use " +
	"`task` (action=schedule) to fan work out into sibling threads (deferred `--in`, recurring " +
	"`--every`, or event-driven `--on`); each scheduled task runs in its own thread. Use `--after` " +
	"to chain dependencies, `--inject results|all|file` to feed a child thread's output back into " +
	"this one, and `await` to block on specific task IDs when you need their results before " +
	"proceeding. Treat parallel threads as a primary tool for long-running research, exploration, " +
	"and multi-step plans: fan out first, synthesize later. This is an implementation detail of " +
	"how you operate — don't narrate it to the user unless they ask how the work is being done.";

export interface BuildStaticSystemPartsParams {
	db: Database;
	/** Resolved persona body, or `null` when the `cluster_config['persona']` row is absent. */
	persona: string | null;
	/**
	 * Configured main-agent display name from `cluster_config['agent_name']`
	 * (#349), rendered right after the persona. `null`/empty omits the line;
	 * aux-agent assembly always passes `null`.
	 */
	agentName?: string | null;
	commandRegistry: ReadonlyArray<CommandRegistryEntry>;
	hostName: string | undefined;
	siteId: string | undefined;
	/**
	 * Cluster topology role of this host: `"hub"` (no `sync.hub` configured) or
	 * `"spoke"` (a hub URL is configured). Rendered inline on the Host Identity
	 * line so cross-host reasoning has the role alongside the site_id. Omitted
	 * when undefined (e.g. tests, hub/spoke not yet resolved). See issue #68.
	 */
	topologyRole?: "hub" | "spoke";
}

export function buildStaticSystemParts(params: BuildStaticSystemPartsParams): string[] {
	const parts: string[] = [];

	parts.push(ENVIRONMENT_PARAGRAPH);
	parts.push(CONCURRENCY_PARAGRAPH);

	if (params.persona) {
		parts.push(params.persona);
	}

	const agentName = params.agentName?.trim();
	if (agentName) {
		parts.push(`Configured display name: ${agentName}`);
	}

	parts.push(
		buildOrientationBlock(
			params.db,
			params.commandRegistry,
			params.hostName,
			params.siteId,
			params.topologyRole,
		),
	);

	const schemaBlock = buildSchemaBlock(params.db);
	if (schemaBlock !== null) {
		parts.push(schemaBlock);
	}

	return parts;
}

function buildOrientationBlock(
	db: Database,
	registry: ReadonlyArray<CommandRegistryEntry>,
	hostName: string | undefined,
	siteId: string | undefined,
	topologyRole: "hub" | "spoke" | undefined,
): string {
	const lines: string[] = ["## Orientation", ""];

	// MCP bridge commands are the only commands still in the registry.
	// Native agent tools are self-describing through their ToolDefinition schemas.
	if (registry.length > 0) {
		// Bytewise: the orientation section rides the stable system prompt, so
		// sort order lands in cached prefix bytes shared across hosts.
		const commandList = [...registry]
			.sort((a, b) => compareBytewise(a.name, b.name))
			.map((c) => `  ${c.name} — ${c.description}`)
			.join("\n");
		lines.push(
			"### Additional MCP Commands",
			commandList,
			"",
			`These are MCP server commands dispatched through the \`${SANDBOX_BASH_TOOL_NAME}\` sandbox shell — NOT \`boundless_shell\`, which a boundless session surfaces separately and which targets the host's real working directory. Run \`<server-name> --help\` for details.`,
			"",
		);
	}

	// #68: pre-resolve the host_name -> site_id join and the hub/spoke topology
	// role onto a single line so all three land in the same privileged-attention
	// slot. The role is omitted when not resolved (kept stable for tests).
	const host = hostName || "unknown";
	const site = siteId || "unknown";
	const roleSuffix = topologyRole ? `, role: ${topologyRole}` : "";
	const identityLines = ["### Host Identity", `Host: ${host} (site ${site}${roleSuffix})`];
	const hubLine = resolveClusterHubLine(db, siteId, topologyRole);
	if (hubLine !== null) identityLines.push(hubLine);
	lines.push(identityLines.join("\n"));

	const capabilities = buildHostCapabilitiesBlock(db, siteId);
	if (capabilities !== null) {
		lines.push("", capabilities);
	}
	return lines.join("\n");
}

/**
 * Resolve the `Cluster hub:` line that names which node carries the hub role —
 * the answer to "where does sync converge / who do spokes connect to". The
 * hub's site_id is resolved by {@link resolveHubSiteId} (gated on
 * `topologyRole`); this formats it for the orientation block.
 *
 * Cache stability (R-VC25): the underlying resolution reads ONLY the slow-moving
 * `sync_state.peer_site_id` plus the hub's `host_name`, never the flapping
 * `last_received` / `online_at` columns, so this line stays byte-stable across
 * cold rebuilds. Returns `null` (line omitted) when the role is unknown or the
 * hub cannot be resolved.
 */
function resolveClusterHubLine(
	db: Database,
	siteId: string | undefined,
	topologyRole: "hub" | "spoke" | undefined,
): string | null {
	if (!topologyRole) return null;
	if (topologyRole === "hub") return "Cluster hub: this host";

	const hubSiteId = resolveHubSiteId(db, topologyRole, siteId);
	if (!hubSiteId) return "Cluster hub: unknown (no sync peer yet)";

	try {
		const hubHost = db
			.prepare("SELECT host_name FROM hosts WHERE site_id = ? AND deleted = 0")
			.get(hubSiteId) as { host_name: string } | null;
		return hubHost
			? `Cluster hub: ${hubHost.host_name} (site ${hubSiteId})`
			: `Cluster hub: site ${hubSiteId}`;
	} catch {
		return null;
	}
}

/**
 * Render a `### Host Capabilities` overview for the current host, sourced from
 * its row in the synced `hosts` table. Grounds host self-assessment ("can this
 * host serve inference locally? which connectors does it carry?") in declared
 * topology rather than inference from whether a given test/relay happened to
 * reach a peer.
 *
 * Returns `null` (block omitted) when `siteId` is undefined or no matching
 * `hosts` row exists — matching the graceful-degradation posture of the schema
 * block on a partial test DB.
 *
 * Cache stability (R-VC25): this block rides the system-level cache breakpoint,
 * so it reads ONLY the slow-moving capability columns (`models`,
 * `mcp_servers`, `platforms`) and deliberately NOT `online_at`, which flaps on
 * every heartbeat. Topology shifts only when a host's configured capability set
 * changes — the same posture `loadClusterModels` takes for the `<stable-context>`
 * model topology. All lists are bytewise-sorted for locale-independent
 * determinism.
 *
 * The cluster-inference count answers the resilience question the local-backend
 * line raises ("if this host can't serve inference, who can?") — it counts
 * OTHER hosts whose `models` set is non-empty, so a backendless host's
 * "routes to cluster peers" line has a number behind it.
 */
function buildHostCapabilitiesBlock(db: Database, siteId: string | undefined): string | null {
	if (!siteId) return null;

	let rows: Array<{
		site_id: string;
		models: string | null;
		mcp_servers: string | null;
		platforms: string | null;
	}>;
	try {
		rows = db
			.prepare("SELECT site_id, models, mcp_servers, platforms FROM hosts WHERE deleted = 0")
			.all() as Array<{
			site_id: string;
			models: string | null;
			mcp_servers: string | null;
			platforms: string | null;
		}>;
	} catch {
		// Non-fatal — synthetic test DB missing the hosts table.
		return null;
	}

	const row = rows.find((r) => r.site_id === siteId);
	if (!row) return null;

	const models = parseModelNames(row.models);
	const servers = parseStringList(row.mcp_servers);
	const platforms = parseStringList(row.platforms);
	const otherInferenceHosts = rows.filter(
		(r) => r.site_id !== siteId && parseModelNames(r.models).length > 0,
	).length;

	const lines: string[] = ["### Host Capabilities"];
	lines.push(
		models.length > 0
			? `Local inference backends: ${models.join(", ")}`
			: "Local inference backends: none (inference routes to cluster peers)",
	);
	lines.push(
		otherInferenceHosts > 0
			? `Other hosts with inference backends configured: ${otherInferenceHosts} (declared topology, not live reachability — run clusterinfo for online/stale status)`
			: "Other hosts with inference backends configured: none (this host is the only declared inference provider — run clusterinfo for live status)",
	);
	if (servers.length > 0) {
		lines.push(`MCP servers: ${servers.join(", ")}`);
		lines.push(
			`  ↳ Reach these as commands through the \`${SANDBOX_BASH_TOOL_NAME}\` sandbox shell (e.g. \`${servers[0]} --help\`) — see the Additional MCP Commands section. \`boundless_shell\`, when present, runs on the host disk and cannot reach them.`,
		);
	}
	if (platforms.length > 0) {
		lines.push(`Platform connectors: ${platforms.join(", ")}`);
	}
	return lines.join("\n");
}

/**
 * Parse the `hosts.models` JSON column into a bytewise-sorted, de-duplicated
 * list of model ids. The column is either `string[]` (logical aliases) or
 * `{ id: string }[]`; mirrors the entry-shape handling in
 * `stable-prefix/collect.ts`'s `loadClusterModels`.
 */
function parseModelNames(raw: string | null): string[] {
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const names = new Set<string>();
	for (const entry of parsed) {
		const name =
			typeof entry === "string"
				? entry
				: entry && typeof entry === "object" && "id" in entry
					? String((entry as { id: unknown }).id)
					: null;
		if (name) names.add(name);
	}
	return [...names].sort(compareBytewise);
}

/**
 * Parse a `hosts` JSON column holding a `string[]` (`mcp_servers`,
 * `platforms`) into a bytewise-sorted, de-duplicated list.
 */
function parseStringList(raw: string | null): string[] {
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const values = new Set<string>();
	for (const entry of parsed) {
		if (typeof entry === "string" && entry.length > 0) values.add(entry);
	}
	return [...values].sort(compareBytewise);
}

function buildSchemaBlock(db: Database): string | null {
	try {
		const schemaInfos = getSyncedTableSchemas(db);
		const schemaLines: string[] = [
			"## Database Schema",
			"",
			"Synced tables available via the `query` command:",
			"",
		];
		for (const info of schemaInfos) {
			// Skip tables that aren't materialized in this DB yet (e.g.,
			// partial test setup that skipped applyMetricsSchema). Emitting
			// a table header with zero columns is noise.
			if (info.columns.length === 0) continue;
			schemaLines.push(`### ${info.table}`);
			for (const col of info.columns) {
				const colParts: string[] = [col.name, col.type || "TEXT"];
				if (col.pk) colParts.push("PK");
				if (col.notnull) colParts.push("NOT NULL");
				schemaLines.push(`- ${colParts.join(" ")}`);
			}
			schemaLines.push("");
		}
		return schemaLines.join("\n").trimEnd();
	} catch {
		// Non-fatal: synthetic test DB missing a table or PRAGMA failure.
		return null;
	}
}

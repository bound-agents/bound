import {
	getSyncCryptoStatus,
	listSyncRecoveryConflictLines,
	listSyncRecoveryObligations,
	listSyncRecoveryRetryLines,
	listSyncRecoveryTransferLines,
	listSyncRecoveryVerificationFailures,
	parseSyncCryptoStatus,
	type SyncCryptoStatus,
	syncRecoveryConflictHeading,
} from "@bound/core";
import { formatError, HLC_ZERO, parseHlc } from "@bound/shared";
import { z } from "zod";
import { getClientSessions } from "../delegation.js";
import { resolveHubSiteId } from "../topology.js";
import type { RegisteredTool, ToolContext } from "../types.js";
import { defineToolSchema } from "./tool-schema.js";

interface HostRow {
	site_id: string;
	host_name: string;
	version: string | null;
	commit_hash: string | null;
	sync_url: string | null;
	mcp_servers: string | null;
	mcp_tools: string | null;
	models: string | null;
	online_at: string | null;
	modified_at: string;
	platforms: string | null;
	sync_crypto: string | null;
}

const STALE_THRESHOLD_S = 120; // 2 minutes

function relativeTime(iso: string | null): string {
	if (!iso) return "never";
	const diffMs = Date.now() - new Date(iso).getTime();
	if (diffMs < 0) return "just now";
	const seconds = Math.floor(diffMs / 1000);
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Relative age from an HLC's physical-time prefix. Used for `last_received` on
 * the sync mesh — the only signal that reflects whether a peer is actually
 * feeding us data. `last_sync_at` is bumped by our OWN outbound sends
 * (peer-cursor.ts), so it reads fresh even when inbound replication has stalled;
 * a one-directional stall is only legible through inbound age.
 */
function relativeTimeFromHlc(hlc: string | null): string {
	if (!hlc || hlc === HLC_ZERO) return "never";
	const [ts] = parseHlc(hlc);
	if (Number.isNaN(new Date(ts).getTime())) return "never";
	return relativeTime(ts);
}

function lookupStats<T>(map: Map<string, T>, host: HostRow): T | undefined {
	return map.get(host.site_id) || map.get(host.host_name);
}

interface ModelInfo {
	id: string;
	capabilities?: { max_context?: number };
}

const clusterinfoSchema = z.object({});

export function createClusterinfoTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema(
		"clusterinfo",
		"Display registered host information, cluster topology, and per-host capabilities",
		clusterinfoSchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		// Read-only: queries the hosts table and formats topology. No mutations.
		idempotent: true,
		readOnly: true,
		execute: async (raw: Record<string, unknown>): Promise<string> => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;

			try {
				const hosts = ctx.db
					.prepare("SELECT * FROM hosts WHERE deleted = 0 ORDER BY host_name ASC")
					.all() as HostRow[];

				const gaps = listSyncRecoveryObligations(ctx.db);
				const conflicts = listSyncRecoveryConflictLines(ctx.db);
				const peerLabel = (id: string) => {
					const name = hosts.find((host) => host.site_id === id)?.host_name;
					return name ? `${name} (${id})` : id;
				};
				const recoveryLines: string[] = [];
				for (const { peer_site_id: id, first_missed_hlc: hlc } of gaps) {
					recoveryLines.push(
						`  ${peerLabel(id)}: outbound replay paused (first missed write: ${parseHlc(hlc)[0]})`,
						...(conflicts.get(id) ?? []),
					);
					conflicts.delete(id);
				}
				for (const [id, diagnostics] of conflicts) {
					recoveryLines.push(
						`  ${peerLabel(id)}: ${syncRecoveryConflictHeading(diagnostics)}`,
						...diagnostics,
					);
				}
				for (const { peer_site_id: id, reason } of listSyncRecoveryVerificationFailures(ctx.db)) {
					recoveryLines.push(`  ${peerLabel(id)}: recovery verification blocked: ${reason}`);
				}
				for (const [id, line] of listSyncRecoveryRetryLines(ctx.db)) {
					recoveryLines.push(`  ${peerLabel(id)}: ${line}`);
				}
				for (const [id, line] of listSyncRecoveryTransferLines(ctx.db)) {
					recoveryLines.push(`  ${peerLabel(id)}: ${line}`);
				}
				if (recoveryLines.length > 0) {
					recoveryLines.unshift("Pending sync recovery (local to this host):");
					recoveryLines.push("");
				}
				if (hosts.length === 0) {
					return [...recoveryLines, "No hosts registered."].join("\n");
				}

				// Local site_id for marking local node
				const localMeta = ctx.db
					.prepare("SELECT value FROM host_meta WHERE key = 'site_id'")
					.get() as { value: string } | null;
				const localSiteId = localMeta?.value;

				// Sync state by peer
				const syncStates = ctx.db
					.prepare("SELECT peer_site_id, sync_errors, last_sync_at, last_received FROM sync_state")
					.all() as {
					peer_site_id: string;
					sync_errors: number;
					last_sync_at: string | null;
					last_received: string | null;
				}[];
				const syncByPeer = new Map(syncStates.map((s) => [s.peer_site_id, s]));

				// #430: every host advertises its booted sync crypto on its synced
				// hosts row (membership only, never key material). The local node
				// prefers its own host_meta record (#427), which is current even
				// before the hosts-row update has been written.
				const advertised = new Map<string, SyncCryptoStatus | null>(
					hosts.map((h) => [h.site_id, parseSyncCryptoStatus(h.sync_crypto)]),
				);
				const crypto =
					getSyncCryptoStatus(ctx.db) ??
					(localSiteId ? (advertised.get(localSiteId) ?? null) : null);
				if (localSiteId && crypto) advertised.set(localSiteId, crypto);
				const hostNameOf = (id: string): string =>
					hosts.find((h) => h.site_id === id)?.host_name ?? id;
				const pskPeers = new Set(crypto?.pskPeers ?? []);
				const pskLabel = (peerSiteId: string): string =>
					crypto ? (pskPeers.has(peerSiteId) ? "psk on" : "psk off") : "psk unknown";

				// Which node carries the hub role. Gated on topologyRole because an
				// ungated sync_state read makes a hub misidentify one of its spokes
				// as the hub (see resolveHubSiteId).
				const hubSiteId = resolveHubSiteId(ctx.db, ctx.topologyRole, localSiteId);

				// Task stats by claimed_by
				const taskStats = ctx.db
					.prepare(
						`SELECT claimed_by,
								COUNT(*) as total,
								SUM(CASE WHEN consecutive_failures > 0 THEN 1 ELSE 0 END) as failing
							 FROM tasks
							 WHERE status = 'pending' AND deleted = 0
							 GROUP BY claimed_by`,
					)
					.all() as { claimed_by: string; total: number; failing: number }[];
				const tasksByHost = new Map(taskStats.map((t) => [t.claimed_by, t]));

				// Message counts per host_origin in last hour
				const cutoff = new Date(Date.now() - 3600_000).toISOString();
				const msgStats = ctx.db
					.prepare(
						`SELECT host_origin,
								COUNT(*) as count,
								MAX(created_at) as latest
							 FROM messages
							 WHERE created_at > ?
								AND host_origin IS NOT NULL
								AND host_origin != ''
							 GROUP BY host_origin`,
					)
					.all(cutoff) as { host_origin: string; count: number; latest: string }[];

				// Advisory counts per created_by
				const advisoryStats = ctx.db
					.prepare(
						`SELECT created_by, COUNT(*) as count
							 FROM advisories
							 WHERE deleted = 0 AND status = 'proposed'
							 GROUP BY created_by`,
					)
					.all() as { created_by: string; count: number }[];
				const advisoriesByNode = new Map(advisoryStats.map((a) => [a.created_by, a]));

				const clusterModels = new Map<string, string[]>();
				const clusterTools = new Map<string, string[]>();
				let onlineCount = 0;
				let staleCount = 0;

				for (const host of hosts) {
					const staleSec = (Date.now() - new Date(host.modified_at).getTime()) / 1000;
					if (staleSec < STALE_THRESHOLD_S) {
						onlineCount++;
					} else {
						staleCount++;
					}

					// Parse models
					if (host.models) {
						try {
							const models: ModelInfo[] | string[] = JSON.parse(host.models);
							for (const m of models) {
								const id = typeof m === "string" ? m : m.id;
								const arr = clusterModels.get(id) ?? [];
								arr.push(host.host_name);
								clusterModels.set(id, arr);
							}
						} catch {
							// Malformed JSON — skip
						}
					}

					// Parse MCP servers
					if (host.mcp_servers) {
						try {
							const servers: string[] = JSON.parse(host.mcp_servers);
							for (const s of servers) {
								const arr = clusterTools.get(s) ?? [];
								arr.push(host.host_name);
								clusterTools.set(s, arr);
							}
						} catch {
							// Malformed JSON — skip
						}
					}
				}

				const lines: string[] = [];

				// Topology header
				const statusParts: string[] = [];
				if (onlineCount > 0) statusParts.push(`${onlineCount} online`);
				if (staleCount > 0) statusParts.push(`${staleCount} stale`);
				lines.push(`═══ Cluster: ${hosts.length} nodes, ${statusParts.join(", ")} ═══`);
				if (hubSiteId) {
					const hubName = hosts.find((h) => h.site_id === hubSiteId)?.host_name;
					lines.push(`Hub: ${hubName ? `${hubName} (${hubSiteId})` : hubSiteId}`);
				}
				lines.push(`Sync crypto: ${crypto?.suite ?? "unknown"}`);
				lines.push("", ...recoveryLines);

				// A PSK is mixed into both ends' key schedule, so a pair where only
				// one side holds a key for the other cannot complete a handshake.
				// Only flag pairs where both hosts advertise a status.
				const pskMismatches: string[] = [];
				const suiteMismatches = new Set<string>();
				for (const [a, aStatus] of advertised) {
					if (!aStatus) continue;
					for (const [b, bStatus] of advertised) {
						if (!bStatus || a >= b) continue;
						const aHas = aStatus.pskPeers.includes(b);
						const bHas = bStatus.pskPeers.includes(a);
						if (aHas !== bHas) {
							const [holder, missing] = aHas ? [a, b] : [b, a];
							pskMismatches.push(
								`${hostNameOf(holder)} has a PSK for ${hostNameOf(missing)}, but not the reverse`,
							);
						}
						if (aStatus.suite !== bStatus.suite) {
							suiteMismatches.add(
								`${hostNameOf(a)}=${aStatus.suite} vs ${hostNameOf(b)}=${bStatus.suite}`,
							);
						}
					}
				}
				if (pskMismatches.length > 0 || suiteMismatches.size > 0) {
					lines.push("⚠ Sync crypto mismatches:");
					for (const m of suiteMismatches) lines.push(`  suite: ${m}`);
					for (const m of pskMismatches) lines.push(`  psk: ${m}`);
					if (pskMismatches.length > 0) {
						lines.push(
							"  fix: a PSK pair fails its handshake until both ends hold the same key; add the missing side (spoke data/host.psk + hub psk.json peers.<spoke site_id>) or remove the extra one, then `boundctl config reload psk` on both hosts",
						);
					}
					lines.push("");
				}

				// Model distribution
				if (clusterModels.size > 0) {
					lines.push("Models:");
					const maxLen = Math.max(...[...clusterModels.keys()].map((k) => k.length));
					for (const [id, hostNames] of clusterModels) {
						lines.push(`  ${id.padEnd(maxLen)} → ${hostNames.join(", ")}`);
					}
					lines.push("");
				}

				// MCP distribution
				if (clusterTools.size > 0) {
					lines.push("MCP Servers:");
					const maxLen = Math.max(...[...clusterTools.keys()].map((k) => k.length));
					for (const [name, hostNames] of clusterTools) {
						lines.push(`  ${name.padEnd(maxLen)} → ${hostNames.join(", ")}`);
					}
					lines.push("");
				}

				// Sync mesh (only if multiple hosts)
				if (hosts.length > 1 && syncStates.length > 0) {
					lines.push("Sync Mesh:");
					const localName =
						hosts.find((h) => h.site_id === localSiteId)?.host_name ?? localSiteId ?? "local";
					for (const sync of syncStates) {
						const peerHost = hosts.find((h) => h.site_id === sync.peer_site_id);
						const peerName = peerHost?.host_name ?? sync.peer_site_id;
						lines.push(
							`  ${localName} ↔ ${peerName} (${sync.sync_errors} errors, inbound ${relativeTimeFromHlc(sync.last_received)}, activity ${relativeTime(sync.last_sync_at)}, ${pskLabel(sync.peer_site_id)})`,
						);
					}
					lines.push("");
				}

				// Client (WS) sessions — boundless / BoundClient connections (issue #96).
				// A thread's client tools (boundless_*) can only run on the host
				// holding a live session; notify/introspect consults this before
				// delegating. "stale" means the holding host's heartbeat is past the
				// liveness window — the session row exists but can't serve tool calls.
				const sessions = getClientSessions(ctx.db);
				if (sessions.length > 0) {
					lines.push("Client Sessions:");
					for (const s of sessions) {
						const tag = s.threadInterface ? `${s.threadInterface} ` : "";
						lines.push(`  ${s.threadId} → ${tag}@ ${s.hostName} (${s.live ? "live" : "stale"})`);
					}
					lines.push("");
				}

				// SPOF detection (only for multi-node clusters)
				if (hosts.length > 1) {
					const spofs: string[] = [];
					for (const [model, hostNames] of clusterModels) {
						if (hostNames.length === 1) spofs.push(`model:${model} (only on ${hostNames[0]})`);
					}
					for (const [server, hostNames] of clusterTools) {
						if (hostNames.length === 1) spofs.push(`mcp:${server} (only on ${hostNames[0]})`);
					}
					if (spofs.length > 0) {
						lines.push("⚠ Single points of failure:");
						for (const spof of spofs) {
							lines.push(`  ${spof}`);
						}
						lines.push("");
					}
				}

				if (hosts.length > 1 || clusterModels.size > 0 || clusterTools.size > 0) {
					lines.push("═══ Nodes ═══");
					lines.push("");
				}

				for (const host of hosts) {
					const isLocal = host.site_id === localSiteId;
					const isHub = hubSiteId !== undefined && host.site_id === hubSiteId;
					const staleSec = (Date.now() - new Date(host.modified_at).getTime()) / 1000;
					const status = staleSec < STALE_THRESHOLD_S ? "ONLINE" : "STALE";

					const tags = [isLocal ? "local" : null, isHub ? "hub" : null].filter(
						(t): t is string => t !== null,
					);
					const tagSuffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
					lines.push(
						`Host: ${host.host_name}${tagSuffix} — ${status} (${relativeTime(host.modified_at)})`,
					);
					lines.push(`  site_id:     ${host.site_id}`);

					if (host.commit_hash) lines.push(`  commit:      ${host.commit_hash}`);
					if (host.version) lines.push(`  version:     ${host.version}`);
					if (host.sync_url) lines.push(`  sync_url:    ${host.sync_url}`);
					const hostCrypto = advertised.get(host.site_id) ?? null;
					if (hostCrypto) {
						lines.push(`  crypto:      ${hostCrypto.suite}`);
						const peers = hostCrypto.pskPeers.map(hostNameOf).sort((x, y) => x.localeCompare(y));
						lines.push(`  psk peers:   ${peers.length > 0 ? peers.join(", ") : "none"}`);
					}

					// Display parsed model IDs instead of raw JSON
					if (host.models) {
						try {
							const models: ModelInfo[] | string[] = JSON.parse(host.models);
							const ids = models.map((m) => (typeof m === "string" ? m : m.id));
							lines.push(`  models:      ${ids.join(", ")}`);
						} catch {
							lines.push(`  models:      ${host.models}`);
						}
					}
					if (host.mcp_servers) {
						try {
							const servers: string[] = JSON.parse(host.mcp_servers);
							lines.push(`  mcp_servers: ${servers.join(", ")}`);
						} catch {
							lines.push(`  mcp_servers: ${host.mcp_servers}`);
						}
					}

					// Sync health (for remote peers)
					const sync = syncByPeer.get(host.site_id);
					if (sync) {
						lines.push(
							`  sync:        ${sync.sync_errors} errors, last ${relativeTime(sync.last_sync_at)}, ${pskLabel(host.site_id)}`,
						);
					}

					// Tasks
					const tasks = lookupStats(tasksByHost, host);
					if (tasks) {
						lines.push(`  tasks:       ${tasks.total} claimed, ${tasks.failing} failing`);
					} else {
						lines.push("  tasks:       0 claimed");
					}

					// Messages — aggregate across hostname and site_id variants
					const matchingMsgs = [host.host_name, host.site_id]
						.map((id) => msgStats.find((m) => m.host_origin === id))
						.filter(Boolean);
					const totalMsgs = matchingMsgs.reduce((sum, m) => sum + (m?.count ?? 0), 0);
					const latestMsg = matchingMsgs
						.map((m) => m?.latest ?? "")
						.sort()
						.pop();
					lines.push(
						`  messages:    ${totalMsgs}/hr${latestMsg ? `, latest ${relativeTime(latestMsg)}` : ""}`,
					);

					// Advisories
					const advCount =
						(advisoriesByNode.get(host.site_id)?.count ?? 0) +
						(advisoriesByNode.get(host.host_name)?.count ?? 0);
					if (advCount > 0) {
						lines.push(`  advisories:  ${advCount} open`);
					}

					lines.push("");
				}

				return lines.join("\n");
			} catch (error) {
				const message = formatError(error);
				return `Error: ${message}`;
			}
		},
	};
}

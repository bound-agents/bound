import type { Database } from "bun:sqlite";
import {
	compareAllTables,
	countRunningTasks,
	countUnsyncableLocalOnly,
	findHostSiteIdAndNameById,
	getPeerSiteId,
	getSiteId,
	isHostFresh,
	listDrainedRouteIds,
	listHostSiteIdNameAndModels,
	listHostsOrderedByName,
	listLiveClientSessionConnections,
	listRemoteHostModelLiveness,
	listSyncRecoveryConflictLines,
	listSyncRecoveryObligations,
	listSyncRecoveryVerificationFailures,
	listSyncState,
	parseSyncCryptoStatus,
	syncRecoveryConflictHeading,
} from "@bound/core";
import {
	createLogger,
	type HostModelEntry,
	hostModelsSchema,
	parseHlc,
	parseJsonSafe,
	type TypedEventEmitter,
} from "@bound/shared";
import type { ModelReasoning } from "@bound/shared/reasoning-ladder";
import { Hono } from "hono";
import { z } from "zod";
import { traceApiStep } from "../lib/api-tracing";
import type {
	CancelBeforeTurn,
	CancelLiveRun,
	EmitToolCancel,
	ForceSyncReconnect,
	ForwardThreadCancel,
	HostCancelReport,
	RefreshModelsDev,
	ReportCancelledErrand,
	RequestConsistency,
} from "../lib/handler-types";
import {
	collectReasoning,
	collectSupply,
	disambiguateDisplayNames,
	resolveModelDisplayName,
} from "../lib/model-supply";
import { createThreadCanceller } from "../lib/thread-canceller";

/** The last message the cancelling client had sent, by its own count (#993). */
const cancelBoundarySchema = z.object({
	client_id: z.string().min(1).max(100),
	last_seq: z.number().int().nonnegative(),
});

interface ModelInfo {
	id: string;
	provider: string;
}

interface ClusterModelInfo {
	id: string;
	/** Logical model this backend serves (spec §2.1); the picker's selection key. Falls back to the id. */
	logical_model: string;
	/** User-facing display name (spec §2.1) of the logical model; never a backend id when a logical model is known. */
	display_name: string;
	provider: string;
	host: string;
	via: "local" | "relay";
	status: "local" | "online" | "offline?";
	/** True when every advertised route of this logical model is drained by an operator. */
	drained: boolean;
	/** Reasoning surface merged across the logical model's routes; absent when no route advertises one. */
	reasoning?: ModelReasoning;
}

export interface ModelsConfig {
	models: ModelInfo[];
	default: string;
}

/**
 * Host-local sync recovery state for one peer (#1125), the same sources
 * `boundctl sync-status` reports. `replay_paused` means outbound replay to the
 * peer is held until recovery completes.
 */
interface SyncRecoveryPeerStatus {
	peer_site_id: string;
	replay_paused: boolean;
	/** Wall-clock time of the first write the peer missed; null when not paused. */
	first_missed_at: string | null;
	/** Fixed reason recovery verification is blocked, e.g. `deadline-exceeded`. */
	verification_blocked: string | null;
	/** Heading for held recovery merges, e.g. `recovery merge blocked`. */
	merge_blocked: string | null;
}

function listSyncRecoveryPeerStatus(db: Database): SyncRecoveryPeerStatus[] {
	const byPeer = new Map<string, SyncRecoveryPeerStatus>();
	const entry = (peer: string) => {
		let status = byPeer.get(peer);
		if (!status) {
			status = {
				peer_site_id: peer,
				replay_paused: false,
				first_missed_at: null,
				verification_blocked: null,
				merge_blocked: null,
			};
			byPeer.set(peer, status);
		}
		return status;
	};
	for (const gap of listSyncRecoveryObligations(db)) {
		const status = entry(gap.peer_site_id);
		status.replay_paused = true;
		status.first_missed_at = parseHlc(gap.first_missed_hlc)[0] ?? null;
	}
	for (const [peer, diagnostics] of listSyncRecoveryConflictLines(db)) {
		entry(peer).merge_blocked = syncRecoveryConflictHeading(diagnostics);
	}
	for (const { peer_site_id, reason } of listSyncRecoveryVerificationFailures(db)) {
		entry(peer_site_id).verification_blocked = reason;
	}
	return [...byPeer.values()].sort((a, b) => a.peer_site_id.localeCompare(b.peer_site_id));
}

export function createStatusRoutes(
	db: Database,
	eventBus: TypedEventEmitter,
	hostName: string,
	siteId: string,
	modelsConfig?: ModelsConfig | (() => ModelsConfig | undefined),
	logger?: ReturnType<typeof createLogger>,
	emitToolCancel?: EmitToolCancel,
	requestConsistency?: RequestConsistency,
	operatorActions?: {
		/** #377: cycle the spoke's hub socket without a daemon restart. */
		forceSyncReconnect?: ForceSyncReconnect;
		/** #372: force a models.dev refresh and re-run the readiness gate. */
		refreshModelsDev?: RefreshModelsDev;
	},
	cancelLiveRun?: CancelLiveRun,
	reportCancelledErrand?: ReportCancelledErrand,
	cancelBeforeTurn?: CancelBeforeTurn,
	forwardThreadCancel?: ForwardThreadCancel,
) {
	const log = logger ?? createLogger("@bound/web", "status");
	const cancelThread = createThreadCanceller({
		db,
		eventBus,
		siteId,
		log,
		emitToolCancel,
		cancelLiveRun,
		reportCancelledErrand,
		cancelBeforeTurn,
	});
	const app = new Hono()

		.get("/", (c) => {
			try {
				const uptime = process.uptime();
				const activeLoops = countRunningTasks(db);

				const status = {
					host_info: {
						uptime_seconds: Math.floor(uptime),
						active_loops: activeLoops?.count ?? 0,
					},
				};

				return c.json(status);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to get status",
						details: message,
					},
					500,
				);
			}
		})

		.get("/network", (c) => {
			try {
				// #430: expand each host's synced sync_crypto advertisement into
				// flat fields. Null means the host advertised nothing (sync not
				// configured, or a build that predates the column).
				const hosts = traceApiStep("web.api.status.network.hosts", () =>
					listHostsOrderedByName(db).map((host) => {
						const crypto = parseSyncCryptoStatus(host.sync_crypto);
						return {
							...host,
							crypto_suite: crypto?.suite ?? null,
							psk_peers: crypto?.pskPeers ?? null,
						};
					}),
				);

				const { syncState, clientSessions, syncRecovery } = traceApiStep(
					"web.api.status.network.sync_state",
					() => ({
						syncState: listSyncState(db),
						clientSessions: listLiveClientSessionConnections(db),
						syncRecovery: listSyncRecoveryPeerStatus(db),
					}),
				);
				const localSiteId = getSiteId(db);

				// Determine hub: if we have a sync_state peer, that's our hub (spoke mode).
				// Otherwise we ARE the hub.
				let hub: { siteId: string; hostName: string } | null = null;
				const hubSiteId = getPeerSiteId(db) ?? localSiteId;
				const hubHostRow = findHostSiteIdAndNameById(db, hubSiteId);
				if (hubHostRow) {
					hub = { siteId: hubHostRow.site_id, hostName: hubHostRow.host_name };
				}

				return c.json({
					hosts,
					hub,
					syncState,
					syncRecovery,
					localSiteId,
					clientSessions,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to get network status",
						details: message,
					},
					500,
				);
			}
		})

		.get("/models", (c) => {
			// modelsConfig may be a live getter (so SIGHUP reloads propagate to the
			// discovery endpoint) or a static snapshot — resolve per request.
			const resolved = typeof modelsConfig === "function" ? modelsConfig() : modelsConfig;

			// Use the local advertisement to classify configured backends. Backend IDs
			// can repeat on peers; only the serving host's entry describes a route.
			const localAdvertisement = listHostSiteIdNameAndModels(db).find(
				(host) => host.site_id === siteId,
			)?.models;
			const localEntries = parseJsonSafe(
				hostModelsSchema,
				localAdvertisement ?? "[]",
				"host.models",
			);
			const localById = new Map<string, HostModelEntry[]>();
			for (const entry of localEntries.ok ? localEntries.value : []) {
				if (typeof entry === "string") continue;
				const entries = localById.get(entry.id) ?? [];
				entries.push(entry);
				localById.set(entry.id, entries);
			}
			const supply = traceApiStep("web.api.status.models.supply", () => collectSupply(db));
			const reasoningByModel = collectReasoning(db);
			const withReasoning = (logical: string) => {
				const reasoning = reasoningByModel.get(logical);
				return reasoning ? { reasoning } : {};
			};
			const drainedIds = new Set(listDrainedRouteIds(db));
			const named = [...supply].flatMap(([logical, routes]) => {
				const chatRoutes = routes.filter((r) => r.modality === "chat");
				return chatRoutes.length === 0
					? []
					: [
							{
								logical_model: logical,
								display_name: resolveModelDisplayName(logical, chatRoutes),
								routes: chatRoutes,
							},
						];
			});
			disambiguateDisplayNames(named);
			const chatByLogical = new Map(named.map((n) => [n.logical_model, n]));
			const displayNameFor = (logical: string): string =>
				chatByLogical.get(logical)?.display_name ?? logical;
			const isDrained = (logical: string): boolean => {
				const routes = chatByLogical.get(logical)?.routes ?? [];
				return routes.length > 0 && routes.every((r) => drainedIds.has(r.route_id));
			};

			const localModels: ClusterModelInfo[] = [];
			const addLocal = (id: string, logical: string, provider: string): void => {
				localModels.push({
					id,
					logical_model: logical,
					display_name: displayNameFor(logical),
					provider,
					host: hostName,
					via: "local",
					status: "local",
					drained: isDrained(logical),
					...withReasoning(logical),
				});
			};
			const configured = resolved?.models ?? [];
			for (const m of configured) {
				const entries = localById.get(m.id);
				if (!entries) addLocal(m.id, m.id, m.provider);
				for (const entry of entries ?? []) {
					const provider = entry.route_id?.split(":")[1];
					if (
						entry.capabilities?.modality !== "decision" &&
						(!provider || provider === m.provider)
					) {
						addLocal(m.id, entry.logical_model ?? m.id, m.provider);
					}
				}
			}
			// Expanded namespace routes need not occur in the static config list.
			for (const entries of localById.values()) {
				for (const entry of entries) {
					if (entry.route_id && entry.capabilities?.modality !== "decision") {
						addLocal(
							entry.id,
							entry.logical_model ?? entry.id,
							entry.route_id.split(":")[1] ?? "unknown",
						);
					}
				}
			}

			// Exclude local host by site_id (unique key) not host_name (not guaranteed unique)
			const remoteHosts = listRemoteHostModelLiveness(db, siteId);

			const remoteModels: ClusterModelInfo[] = [];
			for (const host of remoteHosts) {
				const modelsResult = parseJsonSafe(hostModelsSchema, host.models, "host.models");
				if (!modelsResult.ok) {
					log.warn("Invalid host models JSON", {
						hostName: host.host_name,
						error: modelsResult.error,
					});
					continue;
				}

				const isStale = !isHostFresh(host);

				// #271: same-id models across hosts (or local+remote) collapse to one
				// entry in the final dedup below. The router resolves the provider
				// dynamically per call, so the display list carries one row per id.
				for (const raw of modelsResult.value) {
					const entry = typeof raw === "string" ? { id: raw } : raw;
					if (entry.capabilities?.modality === "decision") continue;
					const logical = entry.logical_model ?? entry.id;
					remoteModels.push({
						id: entry.id,
						logical_model: logical,
						display_name: displayNameFor(logical),
						provider: "remote",
						host: host.host_name,
						via: "relay" as const,
						status: isStale ? ("offline?" as const) : ("online" as const),
						drained: isDrained(logical),
						...withReasoning(logical),
					});
				}
			}

			// #271 / spec §9.1: one row per LOGICAL model. Expanded backends of the same
			// logical model (pooled providers, several hosts, local + remote) collapse
			// to the first-seen entry; localModels come first so a locally servable
			// model keeps the local annotation. Presentational only — routing re-picks
			// an eligible provider per call.
			const deduped: ClusterModelInfo[] = [];
			const seenModelIds = new Set<string>();
			for (const model of [...localModels, ...remoteModels]) {
				if (seenModelIds.has(model.logical_model)) continue;
				seenModelIds.add(model.logical_model);
				deduped.push(model);
			}
			deduped.sort((a, b) =>
				a.display_name.localeCompare(b.display_name, undefined, { sensitivity: "base" }),
			);

			const defaultModel = resolved?.default ?? "";
			const defaultEntries = localById.get(defaultModel);
			const incompatibleDefault = defaultEntries
				? defaultEntries.every((entry) => entry.capabilities?.modality === "decision")
				: supply.has(defaultModel) && !chatByLogical.has(defaultModel);
			return c.json({ models: deduped, default: incompatibleDefault ? "" : defaultModel });
		})

		.post("/cancel/:threadId", async (c) => {
			const { threadId } = c.req.param();
			// Older clients send no body, and so no boundary (#993).
			const body = cancelBoundarySchema.safeParse(await c.req.json().catch(() => null));
			const boundary = body.success ? body.data : undefined;
			let local: ReturnType<typeof cancelThread>;
			try {
				local = cancelThread(threadId, boundary);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to cancel agent loop",
						details: message,
					},
					500,
				);
			}
			if (!local.found) return c.json({ error: "Thread not found" }, 404);
			if (!forwardThreadCancel) return c.json(local.body);
			// The local cancel is done; asking the other hosts can neither undo it nor fail it (#1077).
			let hosts: HostCancelReport[] = [];
			try {
				hosts = await forwardThreadCancel(threadId, boundary);
			} catch (error) {
				log.error("[cancel] Forwarding the stop failed", {
					threadId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			// No other host may run the turn: the answer is the local one, unchanged.
			if (hosts.length === 0) return c.json(local.body);
			// Only a host that answered can say it stopped the run.
			const answered = hosts.filter((host) => host.status === "answered");
			const stopped = [
				...new Set([
					...(local.body.stopped ?? []),
					...answered.flatMap((host) => host.stopped ?? []),
				]),
			];
			const runStopped =
				local.body.run_stopped === true || answered.some((host) => host.run_stopped === true);
			return c.json({ ...local.body, run_stopped: runStopped, stopped, hosts });
		})

		.post("/consistency", async (c) => {
			if (!requestConsistency) {
				return c.json({ error: "Consistency check not available (not connected to hub)" }, 503);
			}

			try {
				const body = await c.req.json().catch(() => ({}));
				const tables = (body as { tables?: string[] }).tables ?? [];
				const remoteTables = await requestConsistency(tables);

				const diffs = compareAllTables(db, remoteTables);
				const localSiteId = getSiteId(db);
				const msgDiff = diffs.find((d) => d.table === "messages");
				const unsyncable = msgDiff ? countUnsyncableLocalOnly(db, msgDiff.localOnly) : [];

				return c.json({
					localSiteId,
					tables: diffs,
					unsyncable,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Consistency check failed", details: message }, 500);
			}
		})

		// POST /sync-reconnect — operator escape hatch for a partially wedged hub
		// session (#377). Cycles the WebSocket through WsSyncClient.forceReconnect;
		// the reconnect's own handleOpen re-drains the changelog and schedules the
		// reconnect backfill, so no separate backfill starts here.
		.post("/sync-reconnect", (c) => {
			const action = operatorActions?.forceSyncReconnect;
			if (!action) {
				return c.json(
					{ error: "Sync reconnect not available on this host", reason: "no_client" },
					503,
				);
			}
			try {
				const outcome = action();
				if (outcome.ok) return c.json({ result: outcome.result }, 202);
				const status = outcome.reason === "hub_role" ? 409 : 503;
				return c.json({ error: outcome.message, reason: outcome.reason }, status);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Sync reconnect failed", details: message }, 500);
			}
		})

		// POST /catalog-refresh — force a conditional models.dev refresh and re-run
		// the R-MC4 readiness gate without a restart (#372). The action awaits the
		// coalesced resolve → gate → apply → advertise pass; a failed pass is a
		// 500, because `not_ready` would otherwise report stale readiness as fresh.
		.post("/catalog-refresh", async (c) => {
			const action = operatorActions?.refreshModelsDev;
			if (!action) {
				return c.json(
					{ error: "models.dev refresh not available (models_dev disabled or no model router)" },
					503,
				);
			}
			try {
				const result = await action();
				const body = {
					status: result.status,
					fetched_at: result.fetchedAt,
					not_ready: result.notReady,
				};
				if (!result.catalogPass.ok) {
					return c.json(
						{
							error: "Catalog resolve/gate/apply/advertise pass failed",
							details: result.catalogPass.error,
							...body,
						},
						500,
					);
				}
				return c.json(body);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "models.dev refresh failed", details: message }, 500);
			}
		});

	return app;
}

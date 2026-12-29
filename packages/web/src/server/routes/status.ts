import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { cancelRateLimitParkTasks } from "@bound/agent";
import {
	cancelClientToolCalls,
	cancelQueuedWork,
	cancelWorkBefore,
	compareAllTables,
	countRunningTasks,
	countUnsyncableLocalOnly,
	countWaitingNotifications,
	findHostSiteIdAndNameById,
	findLaterTurn,
	findLiveThreadById,
	findWaitingTurnMessages,
	getHostMetaHostName,
	getPeerSiteId,
	getPendingClientToolCalls,
	getSiteId,
	hasPending,
	hasPendingClientToolCalls,
	insertMessageRow,
	isHostFresh,
	listDrainedRouteIds,
	listHostSiteIdNameAndModels,
	listHostsOrderedByName,
	listLiveClientSessionConnections,
	listRemoteHostModelLiveness,
	listSyncState,
	noteCancelBoundary,
	parseSyncCryptoStatus,
	THREAD_CANCEL_NOTICE_PREFIX,
	threadCancelNoticeMetadata,
} from "@bound/core";
import {
	createLogger,
	type HostModelEntry,
	hostModelsSchema,
	parseJsonSafe,
	type TypedEventEmitter,
} from "@bound/shared";
import { Hono } from "hono";
import { z } from "zod";
import { traceApiStep } from "../lib/api-tracing";
import type {
	CancelBeforeTurn,
	CancelLiveRun,
	EmitToolCancel,
	ForceSyncReconnect,
	RefreshModelsDev,
	ReportCancelledErrand,
	RequestConsistency,
} from "../lib/handler-types";
import {
	collectSupply,
	disambiguateDisplayNames,
	resolveModelDisplayName,
} from "../lib/model-supply";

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
}

export interface ModelsConfig {
	models: ModelInfo[];
	default: string;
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
) {
	const log = logger ?? createLogger("@bound/web", "status");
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

				const { syncState, clientSessions } = traceApiStep(
					"web.api.status.network.sync_state",
					() => ({
						syncState: listSyncState(db),
						clientSessions: listLiveClientSessionConnections(db),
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
			let live: ReturnType<CancelLiveRun> | undefined;
			let aborted = false;
			// Stop the run live on this host (#987). The executor stops a platform intake
			// turn or a background aux run; agent:cancel stops an ordinary turn and the
			// thread's background tools. In-flight relayed inference is cancelled by the
			// loop's own relay cancel path. A run on another host is not reached.
			const abortRun = (): void => {
				aborted = true;
				try {
					live = cancelLiveRun?.(threadId);
				} finally {
					eventBus.emit("agent:cancel", { thread_id: threadId });
				}
			};
			const failedSteps: string[] = [];
			/** One failed step must not keep the others from running (#993). */
			const attempt = <T>(step: string, fn: () => T): T | undefined => {
				try {
					return fn();
				} catch (error) {
					if (!failedSteps.includes(step)) failedSteps.push(step);
					log.error(`[cancel] Step ${step} failed`, {
						threadId,
						error: error instanceof Error ? error.message : String(error),
					});
					return undefined;
				}
			};
			try {
				if (!findLiveThreadById(db, threadId)) {
					return c.json({ error: "Thread not found" }, 404);
				}

				if (boundary) noteCancelBoundary(db, threadId, boundary);
				// The daemon can handle a message sent after this cancel first. If that message has
				// started a turn, the turn goes on, and only what is older than it is stopped (#998).
				const later =
					boundary && attempt("queued_work", () => findLaterTurn(db, threadId, boundary));
				if (boundary && later) {
					const dropped = attempt("queued_work", () =>
						cancelWorkBefore(db, threadId, boundary, later),
					);
					const stoppedTool = attempt("abort", () =>
						cancelBeforeTurn?.(threadId, boundary, later.background),
					);
					if (dropped?.calls.length) {
						attempt("client_calls", () =>
							emitToolCancel?.(dropped.calls, threadId, "thread_canceled"),
						);
					}
					if (dropped?.cancelled.length) {
						eventBus.emit("messages:cancelled", {
							thread_id: threadId,
							messages: dropped.cancelled,
						});
					}
					// The later turn's own result may have been held back only by an older call.
					if (attempt("queued_work", () => hasPending(db, threadId))) {
						eventBus.emit("notify:enqueued", { thread_id: threadId });
					}
					return c.json({
						cancelled: true,
						thread_id: threadId,
						run_stopped: dropped?.waitingTurn === true || stoppedTool === true,
						stopped: [
							...(dropped?.waitingTurn ? ["waiting_turn"] : []),
							...(stoppedTool ? ["background_tool"] : []),
							...(dropped?.queued ? ["queued_work"] : []),
						],
						...(failedSteps.length > 0 && { failed_steps: failedSteps }),
					});
				}

				// Read pending client tool calls BEFORE aborting or expiring them: either can
				// clear the rows tool:cancel needs.
				const calls = attempt("client_calls", () => ({
					pending: getPendingClientToolCalls(db, threadId),
					// A call that a live run awaits says nothing about a stopped turn here: that run can
					// be on another host, scheduled or nested, and goes on (#987).
					holdTurn: hasPendingClientToolCalls(db, threadId),
					turnMessages: findWaitingTurnMessages(db, threadId),
				}));

				// Before every write: a full disk must not keep the run going (#993).
				attempt("abort", abortRun);

				const expired = attempt("client_calls", () => cancelClientToolCalls(db, threadId));
				// The abort may have expired some already, so count those read before it.
				const cancelledToolCalls =
					expired === undefined ? 0 : Math.max(expired, calls?.pending.length ?? 0);
				if (cancelledToolCalls > 0) {
					attempt("client_calls", () => {
						if (calls) emitToolCancel?.(calls.pending, threadId, "thread_canceled");
					});
					log.info(
						`[cancel] Expired ${cancelledToolCalls} pending client tool call(s) for thread ${threadId}`,
					);
				}

				// Nothing queued before the cancel may start a turn (#947, #993). An errand whose
				// parent could not be told stays queued.
				const work = attempt("queued_work", () => {
					reportCancelledErrand?.(threadId, boundary);
					return cancelQueuedWork(db, threadId, boundary, calls?.turnMessages);
				});
				if (work?.cancelled.length) {
					eventBus.emit("messages:cancelled", { thread_id: threadId, messages: work.cancelled });
				}

				// #387: a cancel also drops a pending usage-limit resume so a parked
				// turn never restarts on its own after the operator stopped it.
				const cancelledResumes =
					attempt("usage_limit_resume", () => cancelRateLimitParkTasks(db, siteId, threadId)) ?? [];
				if (cancelledResumes.length > 0) {
					eventBus.emit("llm:rate_limit_park_cleared", {
						thread_id: threadId,
						reason: "cancelled",
						cancelled_task_ids: cancelledResumes,
					});
				}

				// A later message that is already queued starts the turn that takes them.
				const waiting =
					attempt("notice", () =>
						hasPending(db, threadId) ? 0 : countWaitingNotifications(db, threadId),
					) ?? 0;
				attempt("notice", () => {
					const localSiteId = getSiteId(db);
					const hostNameValue = getHostMetaHostName(db) ?? "unknown";
					const addNotice = (
						content: string,
						writer: string,
						metadata: string | null = null,
					): void => {
						const now = new Date().toISOString();
						insertMessageRow(
							db,
							{
								id: randomUUID(),
								thread_id: threadId,
								role: "developer",
								content,
								model_id: null,
								tool_name: null,
								created_at: now,
								modified_at: now,
								host_origin: hostNameValue,
								deleted: 0,
								exit_code: null,
								metadata,
							},
							writer,
						);
					};
					if (cancelledToolCalls > 0) {
						addNotice(
							"[Client tool calls cancelled] Pending client tool calls were cancelled by user request.",
							localSiteId,
						);
					}
					// Persist cancellation message per spec R-E14
					const waits =
						waiting === 0
							? ""
							: `. ${waiting} queued ${waiting === 1 ? "notification waits" : "notifications wait"} for the next turn.`;
					// The site ID lets this host's boot reap tell its own cancel from a peer's (#1057).
					addNotice(
						`${THREAD_CANCEL_NOTICE_PREFIX} on host ${hostNameValue}${waits}`,
						siteId,
						threadCancelNoticeMetadata(siteId),
					);
				});

				// A turn that waits for client calls or a usage limit holds no run, but it is
				// stopped here too.
				const waitingTurn =
					(calls?.holdTurn === true && cancelledToolCalls > 0) || cancelledResumes.length > 0;
				// A live run's own claims are part of that run, not of the queue.
				const queuedWork = work && (work.queued > 0 || (!live?.run && work.claimed > 0));
				return c.json({
					cancelled: true,
					thread_id: threadId,
					...(live && {
						run_stopped: live.run || live.backgroundTool || waitingTurn,
						stopped: [
							...(live.run ? ["run"] : []),
							...(waitingTurn ? ["waiting_turn"] : []),
							...(live.backgroundTool ? ["background_tool"] : []),
							...(queuedWork ? ["queued_work"] : []),
						],
					}),
					...(waiting > 0 && { waiting_notifications: waiting }),
					...(failedSteps.length > 0 && { failed_steps: failedSteps }),
				});
			} catch (error) {
				if (!aborted) attempt("abort", abortRun);
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to cancel agent loop",
						details: message,
					},
					500,
				);
			}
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

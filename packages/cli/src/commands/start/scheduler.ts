/** Scheduler subsystem: heartbeat/consolidation seeding and scheduler start. */

import {
	type ClientToolResolver,
	type ExternalWakeEvictionProbe,
	generateThreadTitle,
	registerAdvisoryEventDelivery,
	resolveModel,
	Scheduler,
	type SchedulerClientToolResolution,
	seedConsolidation,
	seedHeartbeat,
} from "@bound/agent";
import type { AppContext } from "@bound/core";
import type { ModelRouter } from "@bound/llm";
import {
	type PlatformMcpRegistry,
	type PlatformRegisteredTool,
	registerConnectorEventDelivery,
} from "@bound/platforms";
import { BOUND_NAMESPACE, deterministicUUID, formatError } from "@bound/shared";
import type { AgentLoopFactory } from "./agent-factory.js";
import type { ExternalTurnDeps } from "./external-turn-deps.js";
import {
	type ConnectorToolSource,
	connectorTaskCancel,
	createPlatformConnectorTool,
	createThreadConnectorTools,
	resolvePlatformToolsForThread,
} from "./platform-tools.js";
import { createRemotePlatformRequest, resolveThreadClientTools } from "./server.js";

export interface SchedulerResult {
	schedulerHandle: ReturnType<Scheduler["start"]> | null;
	/**
	 * The unified connector tool built for this node, or null when no platform
	 * MCP registry was supplied. Exposed so callers (and tests) can reach the
	 * tool's `remotePlatformRequest`-backed actions without reconstructing the
	 * closure; `index.ts` ignores this field (reads only `schedulerHandle`).
	 */
	connectorTool: PlatformRegisteredTool | null;
	/**
	 * The modelRouter-gated resolver closures handed to the `Scheduler` — model
	 * validation, default/tier resolution, and post-run title generation — plus
	 * the platformMcpRegistry-gated platform-tool and platform-instructions
	 * resolvers. The model closures are null when no `modelRouter` was supplied
	 * (all four then `undefined`); the two platform closures are `undefined` when
	 * no `platformMcpRegistry` was supplied. Exposed so callers (and tests) can
	 * drive these closures directly instead of waiting out the scheduler's 30s
	 * poll to reach them through a task run; `index.ts` ignores this field (reads
	 * only `schedulerHandle`).
	 */
	resolvers: {
		modelValidator?: (
			modelId: string,
		) => { ok: true } | { ok: false; error: string; permanent?: boolean };
		generateTitle?: (threadId: string) => Promise<void>;
		platformToolResolver?: (threadId: string) => PlatformRegisteredTool[];
		platformInstructionsResolver?: (threadId: string) => string | undefined;
		clientToolResolver?: (threadId: string) => SchedulerClientToolResolution;
	} | null;
}

/** What holds a scheduler back at startup; see {@link resolveStartupHold}. */
type StartupHold = { caughtUp: () => boolean; maxWaitMs: number };

const SPOKE_CATCH_UP_WAIT_MS = 5 * 60_000;
const HUB_CATCH_UP_WAIT_MS = 60_000;

/**
 * How long due tasks wait after startup for peers' takeovers to sync (#942). A
 * spoke waits for its first backfill. A hub has no such signal, because spokes
 * push to it, so it only waits the bound. A host with no peers does not wait.
 */
export function resolveStartupHold(
	transport: { hasCaughtUpTasks(): boolean } | undefined,
	isSpoke: boolean,
): StartupHold | undefined {
	if (!transport) return undefined;
	return {
		caughtUp: () => transport.hasCaughtUpTasks(),
		maxWaitMs: isSpoke ? SPOKE_CATCH_UP_WAIT_MS : HUB_CATCH_UP_WAIT_MS,
	};
}

export function initScheduler(
	appContext: AppContext,
	agentLoopFactory: AgentLoopFactory,
	modelRouter: ModelRouter | null,
	platformMcpRegistry?: PlatformMcpRegistry | null,
	/** WS connection registry; workspace-bound task firings resolve session client tools through it (#697). */
	wsRegistry?: ClientToolResolver | null,
	startupHold?: StartupHold,
	/** #1085 S5e: the host's external-turn wiring, handed to each task run. */
	externalTurnDeps?: ExternalTurnDeps,
	/** #1085 R-ET178: asked before a task with an external wake mark is evicted. */
	externalWakeEvictionProbe?: ExternalWakeEvictionProbe,
): SchedulerResult {
	try {
		seedHeartbeat(appContext.db, appContext.siteId);
		appContext.logger.info("[scheduler] Heartbeat task seeded");
	} catch (error) {
		appContext.logger.warn("[scheduler] Failed to seed heartbeat", {
			error: formatError(error),
		});
	}

	try {
		seedConsolidation(appContext.db, appContext.siteId);
		appContext.logger.info("[scheduler] Consolidation task seeded");
	} catch (error) {
		appContext.logger.warn("[scheduler] Failed to seed consolidation", {
			error: formatError(error),
		});
	}

	appContext.logger.info("Starting scheduler...");
	let schedulerHandle: SchedulerResult["schedulerHandle"] = null;
	let connectorTool: PlatformRegisteredTool | null = null;
	let threadConnectorTools: ConnectorToolSource = null;
	let resolvers: SchedulerResult["resolvers"] = null;
	try {
		if (platformMcpRegistry) {
			const connectorCtx = {
				registry: platformMcpRegistry,
				db: appContext.db,
				siteId: appContext.siteId,
				remotePlatformRequest: createRemotePlatformRequest(appContext),
				logger: appContext.logger,
				cancelTask: connectorTaskCancel(appContext.db, appContext.siteId),
			};
			// Trusted in-process handle (tests, diagnostics); agent loops get a
			// per-thread tool that acts as the thread's owner.
			connectorTool = createPlatformConnectorTool(connectorCtx);
			const defaultUser = appContext.config?.allowlist?.default_web_user;
			threadConnectorTools = createThreadConnectorTools(
				connectorCtx,
				defaultUser ? deterministicUUID(BOUND_NAMESPACE, defaultUser) : undefined,
			);
		}

		resolvers = {
			modelValidator: modelRouter
				? (modelId: string) => {
						const resolution = resolveModel(modelId, modelRouter, appContext.db, appContext.siteId);
						if (resolution.kind === "error") {
							return {
								ok: false as const,
								error: resolution.error,
								// Permanent iff the model is registered nowhere in the cluster
								// (decommissioned). Drives poison-pill parking in the scheduler:
								// a permanent failure parks the task instead of rescheduling it
								// forever. A transient/capability reason stays retryable.
								permanent: resolution.reason === "unknown-model",
							};
						}
						return { ok: true as const };
					}
				: undefined,
			generateTitle:
				modelRouter && modelRouter.listBackends().length > 0
					? async (threadId: string) => {
							const result = await generateThreadTitle(
								appContext.db,
								threadId,
								modelRouter.getDefault(),
								appContext.siteId,
								appContext.eventBus,
							);
							if (result.ok) {
								appContext.logger.info(`[scheduler] Thread title: ${result.value}`);
							}
						}
					: undefined,
			platformToolResolver: platformMcpRegistry
				? (threadId: string) =>
						resolvePlatformToolsForThread(platformMcpRegistry, threadId, threadConnectorTools)
				: undefined,
			platformInstructionsResolver: platformMcpRegistry
				? (threadId: string) => platformMcpRegistry.getInstructionsForThread(threadId)
				: undefined,
			clientToolResolver: wsRegistry
				? (threadId: string) => resolveThreadClientTools(wsRegistry, threadId)
				: undefined,
		};

		const scheduler = new Scheduler(appContext, agentLoopFactory, {
			modelValidator: resolvers.modelValidator,
			generateTitle: resolvers.generateTitle,
			platformToolResolver: resolvers.platformToolResolver,
			platformInstructionsResolver: resolvers.platformInstructionsResolver,
			clientToolResolver: resolvers.clientToolResolver,
			startupHold,
			...(externalTurnDeps && { externalTurnDeps }),
			...(externalWakeEvictionProbe && { externalWakeEvictionProbe }),
		});
		schedulerHandle = scheduler.start(30_000);
		appContext.logger.info("[scheduler] Scheduler started (30s poll interval)");

		// Wire connector event listeners to scheduler for task wakeups (AC7.1)
		registerConnectorEventDelivery(appContext.eventBus, scheduler);
		// Advisory transitions (local or synced in) become advisory_event intake
		// rows plus connector:event wakeups for waiting advisory:* tasks (#343).
		registerAdvisoryEventDelivery(
			appContext.eventBus,
			appContext.db,
			appContext.siteId,
			appContext.logger,
		);
		appContext.logger.info("[scheduler] Connector event listeners registered");
	} catch (error) {
		appContext.logger.warn("[scheduler] Failed to start scheduler", {
			error: formatError(error),
		});
	}

	return { schedulerHandle, connectorTool, resolvers };
}

/**
 * Inference subsystem: ModelRouter creation, host capability registration,
 * and post-restart summary extraction.
 */

import { dirname, join } from "node:path";
import {
	classifyRouteError,
	createRelayBackend,
	createSummaryFailoverBackend,
	extractSummaryAndMemories,
	resolveModel,
	resolveTopologyRole,
} from "@bound/agent";
import type { AppContext } from "@bound/core";
import { listModelAliases, resolveRelayConfig, updateRow } from "@bound/core";
import type {
	BackendConfig,
	CatalogBackendInput,
	DiscoveredModel,
	LLMBackend,
	MetadataLayer,
	ModelBackendsConfig,
	ModelDescriptor,
	ModelRegistrar,
	RefreshStatus,
	ResolvedBackend,
} from "@bound/llm";
import {
	createModelRouter,
	ModelsDevCache,
	makeRouteId,
	resolveCatalog,
	resolveTokenStorePath,
	supportsModelDiscovery,
} from "@bound/llm";
import type { IFileSystem } from "@bound/sandbox";
import type {
	HostModelEntry,
	ModelBackendsConfig as SharedModelBackendsConfig,
} from "@bound/shared";
import { createLogger, formatError } from "@bound/shared";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { createRefusalCaptureService } from "./refusal-captures";

type SharedBackendRow = SharedModelBackendsConfig["backends"][number];

const CATALOG_CONTENTION_MAX_RETRIES = 8;
const CATALOG_CONTENTION_BASE_DELAY_MS = 100;
const CATALOG_CONTENTION_MAX_DELAY_MS = 5_000;

/** True for a transient SQLite lock error (`SQLITE_BUSY` / `SQLITE_LOCKED`, #698). */
export function isSqliteContention(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	if (typeof code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(code)) return true;
	const message = error instanceof Error ? error.message : String(error);
	return /database (table )?is locked|SQLITE_(BUSY|LOCKED)/i.test(message);
}

/** Probe connection state without issuing SQL. */
function isDbClosed(db: AppContext["db"]): boolean {
	try {
		void db.inTransaction;
		return false;
	} catch {
		return true;
	}
}

export interface InferenceResult {
	modelRouter: ReturnType<typeof createModelRouter> | null;
	routerConfig: ModelBackendsConfig;
	backendModelMap: Map<string, string>;
	/**
	 * The detached `models.dev` background-refresh promise, when a cache was
	 * built. `initInference` does NOT await it (an unreachable registry must not
	 * block startup, R-MC6), so the node lifecycle owns it: `startNode`'s `stop()`
	 * awaits it at teardown and tests await it for determinism. Resolves to the
	 * refresh status; never rejects. Absent when no cache was built (models.dev
	 * disabled or no router).
	 */
	modelsDevRefresh?: Promise<RefreshStatus>;
	/**
	 * The local-only `models.dev` cache built for this router, when enabled. The
	 * SIGHUP config-reload path (`index.ts`) needs it to re-resolve the catalog
	 * after `reload()` rebuilds the router from scratch (which drops applied
	 * metadata), so it is surfaced here rather than re-constructed. Absent when
	 * `models.dev` is disabled or no router was built.
	 */
	modelsDevCache?: ModelsDevCache | null;
	/**
	 * Operator trigger for the `models.dev` cache (#372): forces a conditional
	 * refresh through the cache's serialized run queue and re-runs the catalog
	 * resolve → R-MC4 gate → apply → advertise pass in the result hook, even when
	 * the registry answers 304. Absent when no cache was built.
	 */
	refreshModelsDev?: () => Promise<ModelsDevRefreshOutcome>;
}

/** What an operator-triggered `models.dev` refresh observed. */
interface ModelsDevRefreshOutcome {
	/** The refresh run's status (`stopped` when the node is tearing down). */
	status: RefreshStatus;
	/** ISO time of the snapshot now held, or null when none was ever loaded. */
	fetchedAt: string | null;
	/** Backends still gated unready (R-MC4) after the re-resolution pass. */
	notReady: string[];
	/**
	 * The resolve → gate → apply → advertise pass this refresh ran (or joined).
	 * `ok: false` carries the formatted error; the route turns it into a non-2xx.
	 */
	catalogPass: { ok: true } | { ok: false; error: string };
}

/** Startup lifecycle dependencies and injectable catalog fetch. */
export interface InitInferenceOptions {
	/**
	 * Injectable fetch for the `models.dev` cache (R-MC5/R-MC6). Defaults to
	 * `globalThis.fetch`. Tests inject a controllable fetch so the background
	 * refresh resolves deterministically without touching the live registry.
	 */
	modelsDevFetch?: typeof globalThis.fetch;
	/**
	 * The `--config-dir` the daemon loaded config from. OAuth token store paths
	 * resolve against it (default `"config"`, matching `bound login`).
	 */
	configDir?: string;
	fs?: IFileSystem;
	registerCleanup?: (stop: () => Promise<void>) => void;
	/**
	 * True once sync and the relay can carry inference to a peer. The startup
	 * summary catch-up waits for it before using a default served by another
	 * host (#1073). Omitted means ready.
	 */
	summaryRelayReady?: () => boolean;
	/**
	 * Builds the backend of an `antigravity` entry (#1085). Without it such an
	 * entry reaches the provider factory, which refuses it. The host's
	 * Antigravity runtime passes `createAntigravityBackendFactory`.
	 */
	createAntigravityBackend?: (config: {
		id: string;
		model: string;
		logicalModel?: string;
		contextWindow?: number;
	}) => LLMBackend;
}

const ANTIGRAVITY_PROVIDER = "antigravity";

/** The router's `createBackend` hook for `antigravity` entries; null for every other entry. */
export function antigravityBackendHook(
	create: InitInferenceOptions["createAntigravityBackend"],
): ((config: BackendConfig) => LLMBackend | null) | undefined {
	if (!create) return undefined;
	return (config) =>
		config.provider === ANTIGRAVITY_PROVIDER
			? create({
					id: config.id,
					model: config.model ?? config.id,
					...(config.logicalModel !== undefined && { logicalModel: config.logicalModel }),
					...(config.contextWindow !== undefined && { contextWindow: config.contextWindow }),
				})
			: null;
}

/**
 * Select the bounded post-restart summary backlog (#480).
 *
 * Eligible: live threads with at least one live assistant row whose summary is
 * absent, whose last attempt failed, or whose cursor trails a live user/assistant
 * row (the only roles extraction summarizes). Tool-only or developer-only deltas
 * past the cursor do not make a thread stale, so they cannot crowd failed
 * threads out of the limit. Ordering: absent, then failed, then stale; ties by
 * most-recent activity.
 */
export function selectThreadsNeedingSummary(
	db: Pick<AppContext["db"], "query">,
	limit = 10,
): Array<{ id: string }> {
	return db
		.query(
			`SELECT c.id FROM (
			   SELECT t.id, t.last_message_at,
			     CASE
			       WHEN t.summary IS NULL THEN 0
			       WHEN json_extract(t.summary_coverage, '$.status') = 'failed' THEN 1
			       ELSE 2
			     END AS priority
			   FROM threads t
			   WHERE t.deleted = 0
			   AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.deleted = 0 AND m.role = 'assistant')
			   AND (
			     t.summary IS NULL
			     OR json_extract(t.summary_coverage, '$.status') = 'failed'
			     OR t.summary_through IS NULL
			     OR EXISTS (
			       SELECT 1 FROM messages m2
			       WHERE m2.thread_id = t.id AND m2.deleted = 0
			       AND m2.role IN ('user', 'assistant')
			       AND m2.created_at > t.summary_through
			     )
			   )
			 ) c
			 ORDER BY c.priority ASC, c.last_message_at DESC
			 LIMIT ?`,
		)
		.all(limit) as Array<{ id: string }>;
}

/** Run the bounded, post-restart summary backlog under one startup lifecycle. */
export async function runStartupSummaryRecovery(
	threadIds: readonly string[],
	extract: (threadId: string) => Promise<unknown>,
	logger?: Pick<AppContext["logger"], "warn">,
	isStopped?: () => boolean,
	/**
	 * Returns a warning when a failure means every later thread would fail the
	 * same way (an account-level refusal); the catch-up then ends with that one
	 * warning instead of one per thread (#1073).
	 */
	stopOn?: (err: unknown) => string | null,
): Promise<void> {
	const tracer = trace.getTracer("bound.cli");
	const recovery = tracer.startSpan("startup.summary-recovery", {
		attributes: { "startup.summary_recovery.queue_count": threadIds.length },
	});
	const recoveryContext = trace.setSpan(context.active(), recovery);
	let failedCount = 0;
	try {
		await context.with(recoveryContext, async () => {
			for (const threadId of threadIds) {
				if (isStopped?.()) break;
				const extraction = tracer.startSpan("startup.summary-extraction", {
					attributes: { "thread.id": threadId },
				});
				const extractionContext = trace.setSpan(context.active(), extraction);
				try {
					await context.with(extractionContext, () => extract(threadId));
					extraction.setAttribute("outcome", "success");
					extraction.setStatus({ code: SpanStatusCode.OK });
				} catch (err) {
					failedCount++;
					const message = formatError(err as Error);
					extraction.setAttribute("outcome", "error");
					extraction.recordException(err as Error);
					extraction.setStatus({ code: SpanStatusCode.ERROR, message });
					// Shutdown ended this thread's work, so its failure says nothing useful.
					if (isStopped?.()) break;
					const stopMessage = stopOn?.(err) ?? null;
					if (stopMessage !== null) {
						logger?.warn(stopMessage);
						break;
					}
					logger?.warn(`[recovery] Summary extraction failed for ${threadId}:`, { error: message });
				} finally {
					extraction.end();
				}
			}
		});
		recovery.setAttribute("startup.summary_recovery.failed_count", failedCount);
		recovery.setAttribute("outcome", failedCount === 0 ? "success" : "partial_failure");
		recovery.setStatus({ code: failedCount === 0 ? SpanStatusCode.OK : SpanStatusCode.ERROR });
	} catch (err) {
		const message = formatError(err as Error);
		recovery.setAttribute("outcome", "error");
		recovery.recordException(err as Error);
		recovery.setStatus({ code: SpanStatusCode.ERROR, message });
		throw err;
	} finally {
		recovery.end();
	}
}

/** Default bound on waiting for the default model to become callable (#1070). */
const STARTUP_RECOVERY_READY_TIMEOUT_MS = 10 * 60_000;
const STARTUP_RECOVERY_POLL_INTERVAL_MS = 1_000;

interface StartupSummaryRecoveryOptions {
	/** Give up waiting for a callable default after this long. */
	readyTimeoutMs?: number;
	/** How often to re-check the default while it is warming. */
	pollIntervalMs?: number;
	/** Builds the relay backend for a default served by another host (tests inject one). */
	relayBackend?: (hosts: Parameters<typeof createRelayBackend>[1], modelId: string) => LLMBackend;
	/** True once the relay is wired, though not always connected; until then the catch-up waits. */
	relayReady?: () => boolean;
}

/**
 * Failures that end the catch-up (#1073). The walk has already tried every route
 * of the model, so these mean no route of it will serve this run.
 */
const ACCOUNT_LEVEL_FAILURES = new Set(["rate_limit", "auth", "model_unavailable"]);

/** The model stayed unreachable for the whole mid-run wait (#1073). */
class SummaryModelUnavailableError extends Error {}

interface StartupSummaryRecoveryHandle {
	/** Resolves when the catch-up finished, gave up, or was stopped. Never rejects. */
	done: Promise<void>;
	/**
	 * Cancel the wait, or stop before the next thread. `done` resolves at once: a model
	 * call in progress is left behind, so shutdown never waits for a provider.
	 */
	stop(): void;
	/** True until the catch-up finished, gave up, or was stopped. */
	isActive(): boolean;
}

/**
 * Start the post-restart summary catch-up without blocking startup (#1070).
 *
 * The model is the one a hintless turn would use (#1073): `resolveModel` with
 * no hint, so the synced `routing.model_roles.default` wins and a model served
 * only by another host is reached over the inference relay. A model the cluster
 * knows but cannot serve right now is waited for: after time offline, this host's
 * copy of the serving host's heartbeat is stale until sync refreshes it. The
 * host's own default is used only when the role is unset or names an unknown
 * model, or when the wait runs out.
 *
 * A self-configuring namespace default is a placeholder until its lineup
 * lands (the registrar then redirects the default to a concrete model), and
 * calling it throws "not directly invokable". While nothing callable resolves,
 * the catch-up polls, then selects the backlog and runs it, resolving the
 * model per thread. A model that never becomes callable ends the wait after
 * `readyTimeoutMs` with one warning. A route that fails before any output hands
 * the call to the next route of the same logical model, local or relayed, and
 * each outcome is recorded in route health, so later threads skip a refused
 * route. When every route of the model refused with a rate limit or no credit,
 * auth, or model unavailable to the account (by `classifyRouteError`), the
 * catch-up ends at once with one warning; it does not wait out the backoff those
 * refusals record. A model lost partway through is waited for
 * again, for up to `readyTimeoutMs` in total, before one warning ends the
 * catch-up. A callable model runs in the same tick.
 */
export function startStartupSummaryRecovery(
	appContext: AppContext,
	modelRouter: ReturnType<typeof createModelRouter>,
	options?: StartupSummaryRecoveryOptions,
): StartupSummaryRecoveryHandle {
	const readyTimeoutMs = options?.readyTimeoutMs ?? STARTUP_RECOVERY_READY_TIMEOUT_MS;
	const pollIntervalMs = options?.pollIntervalMs ?? STARTUP_RECOVERY_POLL_INTERVAL_MS;
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	/** Ends a mid-run pause early, so shutdown does not leave the run suspended. */
	let endPause: (() => void) | null = null;
	let active = true;
	let settle!: () => void;
	const done = new Promise<void>((resolve) => {
		settle = () => {
			active = false;
			resolve();
		};
	});
	const isStopped = () => stopped || isDbClosed(appContext.db);

	const sync = appContext.optionalConfig?.sync;
	const relayConfig = resolveRelayConfig(sync?.ok ? sync.value : undefined);
	// Every target walks the remaining routes of its model on a refusal before
	// output, recording each outcome in route health (#1073). This is the walk
	// extraction after a run uses, with local routes walked as well.
	const failover = (start: Parameters<typeof createSummaryFailoverBackend>[2]): LLMBackend =>
		createSummaryFailoverBackend(
			{
				db: appContext.db,
				siteId: appContext.siteId,
				logger: appContext.logger,
				modelRouter,
				localFailover: true,
				createRelay: (route, ref) =>
					options?.relayBackend
						? options.relayBackend(route.hosts, route.modelId)
						: createRelayBackend(
								{
									db: appContext.db,
									eventBus: appContext.eventBus,
									siteId: appContext.siteId,
									logger: appContext.logger,
									topologyRole: resolveTopologyRole(appContext.optionalConfig),
								},
								route.hosts,
								route.modelId,
								relayConfig.inference_timeout_ms,
								{
									firstTokenTimeoutMs: relayConfig.first_token_timeout_ms,
									relayMetadataRef: ref,
								},
							),
			},
			start.modelId,
			start,
		);

	const isCallable = (backend: LLMBackend): boolean =>
		!backend.readiness || backend.readiness.isReady();

	const relayReady = options?.relayReady ?? (() => true);

	/**
	 * The model a hintless turn would use, else the host default; null while
	 * nothing is callable. A cluster default that is only unreachable for now (the
	 * relay is not up, or no route can serve it yet) is waited for, unless
	 * `useOwnWhileUnreachable`, which takes the host default.
	 */
	const resolveTarget = (
		useOwnWhileUnreachable = false,
	): { backend: LLMBackend; modelId: string } | null => {
		let resolution: ReturnType<typeof resolveModel> | null = null;
		try {
			resolution = resolveModel(undefined, modelRouter, appContext.db, appContext.siteId);
		} catch {
			resolution = null;
		}
		if (resolution?.kind === "local" && isCallable(resolution.backend)) {
			return { backend: failover(resolution), modelId: resolution.modelId };
		}
		if (resolution?.kind === "remote" && relayReady()) {
			return { backend: failover(resolution), modelId: resolution.modelId };
		}
		const unreachableForNow =
			resolution?.kind === "remote" ||
			(resolution?.kind === "error" && resolution.reason === "transient-unavailable");
		if (unreachableForNow && !useOwnWhileUnreachable) return null;
		const id = modelRouter.getDefaultId();
		const backend = modelRouter.tryGetBackend(id);
		return backend && isCallable(backend)
			? { backend: failover({ kind: "local", backend, modelId: id }), modelId: id }
			: null;
	};
	const defaultCallable = (): boolean => resolveTarget() !== null;
	// Set once the wait ends at its bound with only the host default callable.
	let useOwnDefault = false;
	let currentModel = modelRouter.getDefaultId();

	const pause = (): Promise<void> =>
		new Promise((resolve) => {
			endPause = resolve;
			timer = setTimeout(resolve, pollIntervalMs);
			(timer as { unref?: () => void }).unref?.();
		});
	let midRunWaitMs = 0;
	/**
	 * The next thread's model. A route can drop out briefly between threads (another
	 * caller's failure backs it off, or a heartbeat is late), so wait for it again.
	 * Null once stopped, or once the waits add up to `readyTimeoutMs`.
	 */
	const waitForTarget = async (): Promise<ReturnType<typeof resolveTarget>> => {
		while (!isStopped()) {
			const target = resolveTarget(useOwnDefault);
			if (target || midRunWaitMs >= readyTimeoutMs) return target;
			const pausedAt = performance.now();
			await pause();
			midRunWaitMs += performance.now() - pausedAt;
		}
		return null;
	};

	const run = (): void => {
		let threadIds: string[];
		try {
			threadIds = selectThreadsNeedingSummary(appContext.db).map(({ id }) => id);
		} catch (err) {
			// This can run from the poll timer, where a throw would be uncaught.
			appContext.logger.warn("[recovery] Skipped startup summary catch-up: thread lookup failed", {
				error: formatError(err as Error),
			});
			settle();
			return;
		}
		if (threadIds.length === 0) {
			settle();
			return;
		}
		appContext.logger.info(
			`[recovery] Queued summary extraction for ${threadIds.length} thread(s)`,
		);
		// Process sequentially to avoid flooding the LLM backend with
		// concurrent requests that trigger rate-limiting at startup.
		runStartupSummaryRecovery(
			threadIds,
			async (id) => {
				const target = await waitForTarget();
				if (!target) {
					throw new SummaryModelUnavailableError("the model is no longer reachable");
				}
				currentModel = target.modelId;
				// #480: surface returned failures so recovery counts them.
				const result = await extractSummaryAndMemories(
					appContext.db,
					id,
					target.backend,
					appContext.siteId,
				);
				if (!result.ok) throw result.error;
				return result;
			},
			appContext.logger,
			isStopped,
			(err) => {
				if (err instanceof SummaryModelUnavailableError) {
					return `[recovery] Ended startup summary catch-up: model ${currentModel} is no longer reachable`;
				}
				const kind = classifyRouteError(err);
				if (!ACCOUNT_LEVEL_FAILURES.has(kind)) return null;
				return `[recovery] Ended startup summary catch-up: model ${currentModel} refused the request (${kind}): ${formatError(err as Error)}`;
			},
		)
			.catch(() => {
				// The recovery span already recorded it; never an unhandled rejection.
			})
			.finally(settle);
	};

	if (defaultCallable()) {
		run();
	} else {
		// Monotonic, so a wall-clock step does not change the bound.
		const deadline = performance.now() + readyTimeoutMs;
		const poll = (): void => {
			timer = null;
			if (isStopped()) {
				settle();
				return;
			}
			if (defaultCallable()) {
				run();
				return;
			}
			if (performance.now() >= deadline) {
				// The cluster default stayed unreachable for the whole wait: use the host default.
				if (resolveTarget(true) !== null) {
					useOwnDefault = true;
					run();
					return;
				}
				appContext.logger.warn(
					`[recovery] Skipped startup summary catch-up: neither the cluster default model nor this host's default ${modelRouter.getDefaultId()} was callable after ${Math.round(readyTimeoutMs / 1000)}s`,
				);
				settle();
				return;
			}
			timer = setTimeout(poll, pollIntervalMs);
			(timer as { unref?: () => void }).unref?.();
		};
		timer = setTimeout(poll, pollIntervalMs);
		(timer as { unref?: () => void }).unref?.();
	}

	return {
		done,
		stop() {
			stopped = true;
			if (timer) clearTimeout(timer);
			timer = null;
			endPause?.();
			settle();
		},
		isActive: () => active,
	};
}

/**
 * Translates a schema-validated ModelBackendsConfig (snake_case, Zod-typed)
 * into the ModelRouter's BackendConfig shape (camelCase, loose interface).
 *
 * This is a pure, allocation-only function — extracted so that the
 * hand-off can be covered by a focused regression test. Historically any
 * field omitted here was silently dropped on the way to the router; the
 * `thinking` field was one such casualty. When adding
 * a new backend config field, update this mapping AND add a test in
 * packages/cli/src/__tests__/inference-config.test.ts asserting the field
 * is observable on the resulting router.
 */
export function toRouterConfig(
	rawBackends: SharedModelBackendsConfig,
	configDir = "config",
): ModelBackendsConfig {
	const defaults = rawBackends.defaults;
	return {
		backends: rawBackends.backends.map((b): BackendConfig => ({
			id: b.id,
			provider: b.provider,
			providerMode: b.provider_mode,
			// Self-configuring namespace entries (umans, github-copilot, bedrock,
			// bedrock-mantle) omit `model` so the router detects the namespace form
			// (`!config.model`) and constructs the readiness-bearing namespace driver.
			// Do NOT coerce `undefined` to `""` here.
			model: b.model,
			baseUrl: b.base_url,
			contextWindow: b.context_window,
			apiKey: b.api_key,
			// OAuth token stores resolve against configDir exactly as `bound login`
			// writes them (relative paths too), so a non-default `--config-dir`
			// reads the file login wrote rather than a cwd-relative default.
			tokenStorePath:
				b.provider === "chatgpt-oauth" || b.provider === "github-copilot"
					? resolveTokenStorePath(configDir, b.provider, b.token_store_path)
					: b.token_store_path,
			region: b.region,
			profile: b.profile,
			crossRegion: b.cross_region,
			capabilities: b.capabilities,
			pricePerMInput: b.price_per_m_input,
			thinking: b.thinking,
			// Top-level `defaults` fill cache_ttl only when this backend sets none
			// (requirement 3: a per-backend value always wins). `defaults.effort` is
			// accepted and ignored: there is no cross-model effort default.
			effort: b.effort,
			maxOutputTokens: b.max_output_tokens,
			systemPromptSuffix: b.system_prompt_suffix,
			logicalModel: b.logical_model,
			// R-ET1: the Antigravity route is always external; never read from configuration.
			...((b as { provider: string }).provider === ANTIGRAVITY_PROVIDER && {
				turnMode: "external" as const,
			}),
			cacheTtl: b.cache_ttl ?? defaults?.cache_ttl,
			cacheWarming: b.cache_warming
				? {
						enabled: b.cache_warming.enabled,
						maxPokes: b.cache_warming.max_pokes,
					}
				: undefined,
			connectTimeoutMs: b.connect_timeout_ms,
			additionalHeaders: b.additional_headers,
			// Per-model overrides for a self-configuring namespace entry (invariant #17:
			// a per-backend field must be copied here or it never reaches the
			// router/driver). Provider-agnostic across every namespace provider. The
			// `price` turn callback is intentionally NOT copied: it lives on the
			// JS-config override object and the loader compiles it into the pricing
			// registry separately, exactly as the top-level per-backend `price` does.
			// snake_case → camelCase per key.
			modelOverrides: b.model_overrides
				? Object.fromEntries(
						Object.entries(b.model_overrides).map(([modelId, ov]) => [
							modelId,
							{
								thinking: ov.thinking,
								effort: ov.effort,
								cacheTtl: ov.cache_ttl,
								logicalModel: ov.logical_model,
								maxOutputTokens: ov.max_output_tokens,
								contextWindow: ov.context_window,
								systemPromptSuffix: ov.system_prompt_suffix,
								pricePerMInput: ov.price_per_m_input,
								pricePerMOutput: ov.price_per_m_output,
								pricePerMCacheWrite: ov.price_per_m_cache_write,
								pricePerMCacheWrite1h: ov.price_per_m_cache_write_1h,
								pricePerMCacheRead: ov.price_per_m_cache_read,
								promptCaching: ov.prompt_caching,
								vision: ov.vision,
							},
						]),
					)
				: undefined,
		})),
		default: rawBackends.default,
	};
}

/**
 * Writes the current router's backend set to hosts.models so peers learn
 * what we can serve. Idempotent — safe to call both at startup and after
 * a SIGHUP-driven router reload.
 */
export function advertiseLocalModels(
	appContext: AppContext,
	modelRouter: ReturnType<typeof createModelRouter>,
	rawBackends: SharedModelBackendsConfig,
	/**
	 * Resolved per-backend catalog metadata (slice 6, R-MC2/R-MC9) keyed by
	 * backend id. When present, each advertised route carries its resolved
	 * `logical_model` (alias/config/normalization) and resolved `max_context`
	 * from the three-layer merge instead of the backend-id placeholder. Absent
	 * on early boot or when catalog resolution produced nothing (R-MC6: never
	 * blocks advertisement).
	 */
	catalog?: ReadonlyMap<string, ResolvedBackend>,
): void {
	const modelEntries: HostModelEntry[] = modelRouter.listBackends().map((b) => {
		const rawBackend = rawBackends.backends.find((rb) => rb.id === b.id);
		const resolved = catalog?.get(b.id);
		// R-RT2/R-MC9: advertise route identity + metadata; `tier` is gone (R-RT3).
		// `logical_model` comes from catalog grouping when resolved, else the
		// backend id as a conservative pre-resolution placeholder.
		const resolvedMaxContext = resolved?.metadata.capabilities.max_context;
		const entry: HostModelEntry = {
			id: b.id,
			route_id: modelRouter.getRouteId(b.id) ?? undefined,
			logical_model: resolved ? (resolved.logicalModel ?? undefined) : b.id,
			// User-facing display name resolved by the catalog (spec §2.1); absent
			// pre-resolution so a reader never shows the grouping key as a name.
			display_name: resolved?.metadata.display_name,
			// models.dev family seeds the cluster's default model groups (#568).
			family: resolved?.metadata.family,
			provider_model_id: rawBackend?.model,
			max_output_tokens: modelRouter.getMaxOutputTokens(b.id),
			cache_ttl: modelRouter.getCacheTtl(b.id),
			thinking_mode:
				typeof rawBackend?.thinking === "object" && rawBackend.thinking?.type === "tool"
					? "tool"
					: undefined,
			// R-ET2: only an external route carries the field, so a native route's
			// advertisement is unchanged and an absent value reads as `native`.
			...(modelRouter.getTurnMode(b.id) === "external" ? { turn_mode: "external" as const } : {}),
			reasoning: modelRouter.getAdvertisedReasoning(b.id),
			capabilities:
				resolvedMaxContext !== undefined
					? { ...b.capabilities, max_context: resolvedMaxContext }
					: b.capabilities,
		};
		return entry;
	});

	const existingHost = appContext.db
		.query("SELECT site_id FROM hosts WHERE site_id = ?")
		.get(appContext.siteId) as { site_id: string } | null;

	if (existingHost) {
		const previous = appContext.db
			.query("SELECT models FROM hosts WHERE site_id = ?")
			.get(appContext.siteId) as { models: string | null } | null;
		const advertised = [
			...modelEntries,
			...carriedLoadingEntries(
				previous?.models ?? null,
				modelRouter.listPendingLineupIds(),
				modelEntries,
			),
		];
		updateRow(
			appContext.db,
			"hosts",
			appContext.siteId,
			{ models: JSON.stringify(advertised) },
			appContext.siteId,
		);
	}
}

/**
 * While a namespace's first lineup fetch is still pending, the router holds
 * only its placeholder, so a fresh advertisement would drop every model the
 * namespace served before the restart and peers would read them as removed
 * (#1080). Keep this host's previously advertised entries for each pending
 * namespace, with a `loading_until` deadline, until its discovery settles.
 */
function carriedLoadingEntries(
	previousModels: string | null,
	pendingNamespaceIds: string[],
	current: HostModelEntry[],
): HostModelEntry[] {
	if (!previousModels || pendingNamespaceIds.length === 0) return [];
	let previous: unknown;
	try {
		previous = JSON.parse(previousModels);
	} catch {
		return [];
	}
	if (!Array.isArray(previous)) return [];
	const currentIds = new Set(current.map((entry) => entry.id));
	const startedAt = Date.now() - process.uptime() * 1000;
	const carried: HostModelEntry[] = [];
	for (const entry of previous) {
		if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
		const hostEntry = entry as HostModelEntry;
		if (currentIds.has(hostEntry.id)) continue;
		if (!pendingNamespaceIds.some((ns) => hostEntry.id.startsWith(`${ns}-`))) continue;
		// Each process start gets a fresh deadline; repeated passes within one do not extend it.
		const deadline = Date.parse(hostEntry.loading_until ?? "");
		const stampedHere = deadline - LOADING_ADVERTISEMENT_TTL_MS >= startedAt;
		carried.push({
			...hostEntry,
			loading_until: stampedHere
				? hostEntry.loading_until
				: new Date(Date.now() + LOADING_ADVERTISEMENT_TTL_MS).toISOString(),
		});
	}
	return carried;
}

/**
 * R-MC4 readiness gate (slice 6, `2026-11-21-model-catalog.md` §3.2). The pure
 * `resolveCatalog` decides per backend whether `max_context` resolved across the
 * three metadata layers (`ready`) and, when it did not, a human-readable
 * `configGap`. This is the production consumer of that decision: it marks every
 * unready backend not-ready on the router — so `listBackends`/`listEligible`/
 * `resolveModel` exclude it, which in turn keeps it out of `advertiseLocalModels`
 * (R-MC4: "shall not be advertised as routable") and out of local routing — and
 * logs its gap once so an operator knows which `context_window` to set. It
 * reuses the router's existing not-ready mechanism rather than inventing a
 * parallel gate.
 *
 * Idempotent and reversible: a backend the catalog now reports as ready has its
 * not-ready flag CLEARED. This is the hinge of the first-boot trap fix — after a
 * `models.dev` refresh supplies a previously-missing `max_context`, re-resolving
 * and re-calling this flips newly-ready backends back on without a restart. Only
 * backends present in `catalog` are touched; readiness-bearing namespace
 * placeholders (umans) are absent from the catalog and keep their own
 * expansion-driven not-ready state untouched.
 *
 * Returns the set of backend ids that were newly gated unready on this call, so
 * the caller can decide whether a re-advertise is warranted.
 */
export function gateUnreadyBackends(
	modelRouter: ReturnType<typeof createModelRouter>,
	catalog: ReadonlyMap<string, ResolvedBackend>,
	logger: Pick<AppContext["logger"], "warn">,
): Set<string> {
	const newlyGated = new Set<string>();
	for (const [backendId, resolved] of catalog) {
		if (resolved.ready) {
			// A previously-gapped backend whose metadata now resolves (e.g. after a
			// models.dev refresh) becomes selectable again. No-op when already ready.
			if (modelRouter.isNotReady(backendId)) modelRouter.clearNotReady(backendId);
			continue;
		}
		// Unready: exclude from selection + advertisement and surface the gap once.
		if (!modelRouter.isNotReady(backendId)) {
			modelRouter.markNotReady(backendId);
			newlyGated.add(backendId);
			logger.warn(
				"[llm] Backend unready — excluded from advertisement + routing until its model metadata (e.g. context window) resolves",
				{
					backend: backendId,
					configGap: resolved.configGap,
				},
			);
		}
	}
	return newlyGated;
}

/**
 * Tracks, per dynamic-provider namespace id, the model ids it last registered
 * — so a re-expansion (after a config reload) replaces the prior set rather
 * than accumulating stale rows/backends. Module-level so it survives across
 * `wireBackendReadiness` re-invocations (the registrar itself is rebuilt fresh
 * each call to capture the current live config object).
 *
 * Bounded by the number of distinct dynamic-provider namespace ids an operator
 * has ever configured this process (today: at most one, `"umans"`). An entry
 * is not eagerly cleared when a provider is removed from config across a
 * reload — it simply goes unused (the next register for that id, if any,
 * replaces it). This is intentional: the only consumer is the drop-set
 * computation on a *subsequent* register of the same id.
 */
const lastRegisteredByProvider = new Map<string, string[]>();

/**
 * Backend ids currently materialized by a self-configuring namespace, mapped to
 * the provider-layer {@link DiscoveredModel} captured during namespace lineup
 * expansion (or `undefined` when the namespace supplied none). Catalog
 * resolution skips per-model `discoverModels()` calls for these (avoiding one
 * control-plane request per model per pass) while still feeding the captured
 * discovery row into the provider metadata layer — preserving provider-only
 * facts such as Copilot's `adaptive_thinking` flag.
 */
const expandedBackendDiscovery = new Map<string, DiscoveredModel | undefined>();

/**
 * Runtime-only provider-callable ids (e.g. a Bedrock inference-profile id) for
 * expanded backends, keyed by backend id. Catalog resolution probes the exact
 * `models.dev` row for this id before the bare provider model id; it never
 * reaches the shared config row, the advertised `provider_model_id`, or
 * grouping. Replaced on every re-registration with the same lifecycle as
 * {@link expandedBackendDiscovery}.
 */
const expandedBackendCallableIds = new Map<string, string>();

/** Outcome of one coalesced catalog pass, delivered to every schedule() it covered. */
export type CatalogPassOutcome = { ok: true } | { ok: false; error: unknown };

/**
 * A coalescing runner for an async pass. `schedule()` starts a pass on the next
 * microtask when idle, so N synchronous schedules (N namespaces registering in
 * one tick) run once; a schedule that lands while a pass is running queues
 * exactly one trailing pass, so the last state is always resolved without
 * passes ever running concurrently. A failing pass is reported through
 * `onError` (background logging) and never rejects. `schedule()` resolves with
 * the outcome of the pass that covers that request, so a caller that must
 * report failure (the operator refresh) can await it; fire-and-forget callers
 * ignore it. `settled()` resolves once the queue drains.
 */
export function createCoalescedPass(
	run: (coverPending: () => void) => Promise<void>,
	onError: (error: unknown) => void,
): { schedule(): Promise<CatalogPassOutcome>; settled(): Promise<void> } {
	let draining: Promise<void> | null = null;
	let pending = false;
	let waiters: Array<(outcome: CatalogPassOutcome) => void> = [];
	const drain = async (): Promise<void> => {
		await Promise.resolve();
		while (pending) {
			pending = false;
			// Requests that arrived before this pass started are covered by it;
			// later ones wait for the trailing pass.
			const covered = waiters;
			waiters = [];
			let outcome: CatalogPassOutcome;
			try {
				await run(() => {
					// A retry re-reads the live config. Schedules since the previous
					// attempt are covered by that retry, not a new retry budget.
					covered.push(...waiters);
					waiters = [];
					pending = false;
				});
				outcome = { ok: true };
			} catch (error) {
				onError(error);
				outcome = { ok: false, error };
			}
			for (const resolve of covered) resolve(outcome);
		}
		draining = null;
	};
	return {
		schedule() {
			pending = true;
			const result = new Promise<CatalogPassOutcome>((resolve) => waiters.push(resolve));
			if (!draining) draining = drain();
			return result;
		},
		settled() {
			return draining ?? Promise.resolve();
		},
	};
}

/**
 * Per-router state for the post-registration catalog pass: the `models.dev`
 * cache it resolves against (kept across SIGHUP re-wiring) and its coalesced
 * runner. Weakly keyed so a discarded router releases its state.
 */
const expandedCatalogPasses = new WeakMap<
	ReturnType<typeof createModelRouter>,
	{
		cache: ModelsDevCache | null;
		pass: ReturnType<typeof createCoalescedPass>;
		stopped: boolean;
		cancelRetry?: () => void;
	}
>();

/**
 * Resolves once every scheduled post-registration catalog pass for `modelRouter`
 * including any backoff and retry. Tests await it to observe the settled advertisement.
 */
export function settleExpandedBackendPasses(
	modelRouter: ReturnType<typeof createModelRouter>,
): Promise<void> {
	return expandedCatalogPasses.get(modelRouter)?.pass.settled() ?? Promise.resolve();
}

/** Cancel a pending retry and drain any active pass before closing SQLite. */
export function stopExpandedBackendPasses(
	modelRouter: ReturnType<typeof createModelRouter>,
): Promise<void> {
	const state = expandedCatalogPasses.get(modelRouter);
	if (!state) return Promise.resolve();
	state.stopped = true;
	state.cancelRetry?.();
	return state.pass.settled();
}

export interface WireBackendReadinessOptions {
	/**
	 * The `models.dev` cache the post-registration catalog pass resolves
	 * against. When omitted, the cache from an earlier wiring of the same router
	 * is reused (null when there was none).
	 */
	modelsDevCache?: ModelsDevCache | null;
}

/**
 * Wires up any self-configuring (`readiness`-bearing) backends. Generic — no
 * provider-specific names. Called from `initInference` (after the router is
 * built) and from the SIGHUP `onModelBackendsChanged` handler (after
 * `reload()` + `advertiseLocalModels`).
 *
 * For each readiness backend the router reports, it calls
 * `backend.readiness.start(registrar)` with a FRESH registrar bound to the
 * CURRENT `appContext.config.modelBackends` (a SIGHUP reassigns that to a new
 * object; a startup-captured registrar would write the orphaned old array) and
 * the live `modelRouter`. The registrar — which lives in this CLI layer, where
 * the shared config + router are in scope — owns the package-boundary work the
 * router must not do: it appends snake_case pricing rows to the shared config
 * array (the source `calculateTurnCost` reads), then calls the provider-
 * agnostic router primitives to make the models selectable, removes the
 * namespace placeholder, redirects the default if it pointed at the
 * placeholder, and re-advertises. The driver only describes its models.
 */
export function wireBackendReadiness(
	appContext: AppContext,
	modelRouter: ReturnType<typeof createModelRouter>,
	options?: WireBackendReadinessOptions,
): void {
	const readinessBackends = modelRouter.getReadinessBackends();
	if (readinessBackends.length === 0) return;

	// The resolve → gate → apply → advertise pass that follows every
	// registration. register() is synchronous, so the pass is fire-and-forget
	// through a per-router coalescing runner: namespaces registering together at
	// boot share one pass, and a registration during a running pass gets one
	// trailing pass over the latest live config.
	const catalog = ensureCatalogPass(appContext, modelRouter, options?.modelsDevCache);

	for (const { id: namespaceId } of readinessBackends) {
		const registrar: ModelRegistrar = {
			register(providerId, models) {
				if (catalog.stopped) return;
				// Capture the CURRENT live config object on each register call.
				const sharedConfig = appContext.config.modelBackends;
				const placeholder = sharedConfig.backends.find((b) => b.id === namespaceId);

				// Remove the prior per-model rows this provider registered (replace,
				// not accumulate). Also remove anything we're about to re-add.
				const priorIds = new Set(lastRegisteredByProvider.get(providerId) ?? []);
				const newIds = new Set(models.map((m) => m.descriptor.id));
				const toDrop = new Set([...priorIds, ...newIds]);
				sharedConfig.backends = sharedConfig.backends.filter((b) => !toDrop.has(b.id));

				// 1. Append one snake_case pricing/context row per model id to the
				//    LIVE shared array BEFORE making the model selectable, so the
				//    first turn resolves its own pricing (no $0 interim).
				const rows = models.map(({ descriptor }) => buildSharedRow(descriptor, placeholder));
				sharedConfig.backends.push(...rows);

				// 2. Make each model selectable via the router primitives. Each
				//    backend's router config is derived from its shared row through
				//    `toRouterConfig` (invariant #17), the same translation a static
				//    row gets: provider, raw provider model id, request controls
				//    (model_overrides > namespace entry > top-level defaults), the
				//    output cap and the logical-model pin.
				const routerRows = toRouterConfig({
					backends: rows,
					default: "",
					defaults: sharedConfig.defaults,
				} as SharedModelBackendsConfig).backends;
				models.forEach(({ descriptor, backend }, i) => {
					// An operator vision override reaches the router's effective caps for
					// every namespace provider, not only drivers that fold it in themselves.
					const vision = modelOverrideFor(descriptor, placeholder)?.vision;
					const caps =
						vision === undefined ? descriptor.capabilities : { ...descriptor.capabilities, vision };
					modelRouter.addDynamicBackend(
						descriptor.id,
						backend,
						caps,
						descriptor.maxOutputTokens,
						{
							routeId: makeRouteId(appContext.siteId, providerId, descriptor.id),
							reasoningOrigin: `${appContext.siteId}:${providerId}`,
						},
						routerRows[i],
						namespaceId,
					);
					modelRouter.clearNotReady(descriptor.id);
				});

				// 3. Remove the namespace placeholder + redirect the default.
				const preferredId = models[0]?.descriptor.id;
				if (preferredId) {
					modelRouter.redirectDefault(namespaceId, preferredId);
				}
				modelRouter.removeBackend(namespaceId);
				sharedConfig.backends = sharedConfig.backends.filter((b) => b.id !== namespaceId);
				// The live shared config feeds the next full router reload (SIGHUP).
				// Once this namespace's placeholder is gone, a default naming none of
				// the remaining rows is unresolvable, and that reload would throw and
				// leave the process on its old routing config. Fall back to the
				// lineup's first id; reaching this branch means the operator named a
				// namespace-expanded default the lineup did not produce.
				// Another namespace whose placeholder is still pending may be the one
				// that produces the default; a lineup landing first must not steal it.
				const otherNamespacePending = sharedConfig.backends.some(
					(b) => !(b as { model?: string }).model,
				);
				if (
					preferredId &&
					!otherNamespacePending &&
					sharedConfig.default !== "" &&
					!sharedConfig.backends.some((b) => b.id === sharedConfig.default)
				) {
					appContext.logger.warn("[llm] Default backend not in expanded lineup; falling back", {
						default: sharedConfig.default,
						fallback: preferredId,
						namespace: namespaceId,
					});
					sharedConfig.default = preferredId;
				}

				lastRegisteredByProvider.set(providerId, [...newIds]);
				for (const id of priorIds) {
					expandedBackendDiscovery.delete(id);
					expandedBackendCallableIds.delete(id);
				}
				for (const { descriptor } of models) {
					expandedBackendDiscovery.set(descriptor.id, descriptor.discovered);
					if (descriptor.callableId) {
						expandedBackendCallableIds.set(descriptor.id, descriptor.callableId);
					} else {
						expandedBackendCallableIds.delete(descriptor.id);
					}
				}

				// 4. Re-advertise so peers learn the now-selectable model ids at once,
				//    then resolve the catalog over the live config so the advertised
				//    rows and the router carry resolved logical model, window,
				//    pricing and reasoning, and unready models are gated (R-MC4).
				//    A transient SQLITE_BUSY/LOCKED here must not strand the partial
				//    snapshot: the pass below re-advertises the latest lineup and retries
				//    contention with backoff (#698).
				if (!catalog.cancelRetry) {
					try {
						advertiseLocalModels(appContext, modelRouter, appContext.config.modelBackends);
					} catch (error) {
						if (!isSqliteContention(error)) throw error;
						appContext.logger.warn(
							"[llm] Model advertisement hit SQLite contention; deferring to catalog pass",
							{ providerId, error: formatError(error as Error) },
						);
					}
				}
				void catalog.pass.schedule();

				appContext.logger.info("[llm] Dynamic backend lineup registered", {
					providerId,
					models: [...newIds],
					default: modelRouter.getDefaultId(),
				});
			},
		};

		const backend = modelRouter.tryGetBackend(namespaceId);
		backend?.readiness?.start(registrar);
	}

	// Advertisement keeps a pending namespace's pre-restart models listed as
	// loading (#1080). A namespace whose discovery settles without a lineup
	// never calls the registrar, so re-advertise once the settle grace has
	// passed; the carried entries then drop and peers see the real inventory.
	const settleRecheck = setTimeout(() => {
		if (catalog.stopped || isDbClosed(appContext.db)) return;
		if (modelRouter.listPendingLineupIds().length === 0) void catalog.pass.schedule();
	}, LOADING_ADVERTISEMENT_RECHECK_MS);
	(settleRecheck as { unref?: () => void }).unref?.();
}

/** Just past the namespace settle grace (30 s), after which no lineup is pending. */
const LOADING_ADVERTISEMENT_RECHECK_MS = 31_000;
/** How long a peer trusts a carried loading entry before treating it as gone. */
const LOADING_ADVERTISEMENT_TTL_MS = 600_000;

/**
 * The per-router catalog pass (resolve → gate → apply → advertise over the LIVE
 * shared config), created once and reused by startup, expanded-backend
 * registration, and every `models.dev` refresh result. Its coalescing runner is
 * the single serialization point, so two triggers never gate or apply
 * concurrently. A later call with an explicit `cache` replaces the cache the
 * pass resolves against (SIGHUP re-wiring).
 */
function ensureCatalogPass(
	appContext: AppContext,
	modelRouter: ReturnType<typeof createModelRouter>,
	cache?: ModelsDevCache | null,
) {
	const existing = expandedCatalogPasses.get(modelRouter);
	if (existing) {
		if (cache !== undefined) existing.cache = cache;
		return existing;
	}
	const created: NonNullable<ReturnType<typeof expandedCatalogPasses.get>> = {
		cache: cache ?? null,
		stopped: false,
		pass: createCoalescedPass(
			async (coverPending) => {
				for (let retries = 0; !created.stopped && !isDbClosed(appContext.db); retries++) {
					try {
						const aliases = new Map<string, string | null>(
							listModelAliases(appContext.db).map((a) => [a.provider_key, a.logical_model]),
						);
						await resolveGateApplyAdvertise(
							appContext,
							modelRouter,
							appContext.config.modelBackends,
							created.cache,
							aliases,
							() => created.stopped,
						);
						return;
					} catch (error) {
						if (created.stopped) return;
						if (!isSqliteContention(error) || retries >= CATALOG_CONTENTION_MAX_RETRIES) {
							throw error;
						}
						const delayMs = Math.min(
							CATALOG_CONTENTION_BASE_DELAY_MS * 2 ** retries,
							CATALOG_CONTENTION_MAX_DELAY_MS,
						);
						const delay = new Promise<void>((resolve) => {
							const timer = setTimeout(resolve, delayMs);
							created.cancelRetry = () => {
								clearTimeout(timer);
								resolve();
							};
						});
						appContext.logger.warn("[llm] Catalog pass hit SQLite contention; retrying", {
							attempt: retries + 1,
							delayMs,
							error: formatError(error as Error),
						});
						await delay;
						created.cancelRetry = undefined;
						coverPending();
					}
				}
			},
			(error) => {
				appContext.logger.warn("[llm] Catalog resolve/gate/advertise pass failed", {
					error: formatError(error as Error),
				});
			},
		),
	};
	expandedCatalogPasses.set(modelRouter, created);
	return created;
}

/** The namespace entry's per-model override for an expanded descriptor, if any. */
function modelOverrideFor(
	descriptor: ModelDescriptor,
	placeholder: SharedBackendRow | undefined,
): NonNullable<SharedBackendRow["model_overrides"]>[string] | undefined {
	return descriptor.providerModelId
		? placeholder?.model_overrides?.[descriptor.providerModelId]
		: undefined;
}

/**
 * Per-M price fields for an expanded row. A `model_overrides` price wins over
 * the driver-published price, component by component. PRESENCE is the signal:
 * an explicit `0` is kept, and a component neither source sets stays absent so
 * `calculateTurnCost` falls through to catalog (`models.dev`) pricing instead of
 * recording a fabricated `$0` with `source: "config"`.
 */
function expandedRowPricing(
	descriptor: ModelDescriptor,
	override: NonNullable<SharedBackendRow["model_overrides"]>[string] | undefined,
): Partial<SharedBackendRow> {
	const fields: Array<[keyof SharedBackendRow, number | undefined]> = [
		["price_per_m_input", override?.price_per_m_input ?? descriptor.pricing?.inputPerM],
		["price_per_m_output", override?.price_per_m_output ?? descriptor.pricing?.outputPerM],
		[
			"price_per_m_cache_write",
			override?.price_per_m_cache_write ?? descriptor.pricing?.cacheWritePerM,
		],
		[
			"price_per_m_cache_write_1h",
			override?.price_per_m_cache_write_1h ?? descriptor.pricing?.cacheWrite1hPerM,
		],
		[
			"price_per_m_cache_read",
			override?.price_per_m_cache_read ?? descriptor.pricing?.cacheReadPerM,
		],
	];
	return Object.fromEntries(fields.filter(([, v]) => v !== undefined)) as Partial<SharedBackendRow>;
}

/**
 * Build a snake_case shared-config row for a registered model descriptor,
 * cloning provider/api_key/base_url from the namespace placeholder. The row
 * matches the loader's `ModelBackendsConfig` row shape so `calculateTurnCost`
 * (which reads `appContext.config.modelBackends.backends`) resolves pricing.
 * These rows are constructed in-memory and never re-validated against the
 * schema (they don't round-trip through the loader).
 *
 * Per-model request controls the operator sets once on the namespace entry
 * (`thinking`, `effort`, `cache_ttl`, `system_prompt_suffix`) are NOT
 * catalog-derivable, so they are propagated from the placeholder to every
 * expanded row (invariant #17): an operator configures a self-configuring
 * provider's reasoning/cache behavior in one place and the whole expanded
 * lineup inherits it. A per-model override is still possible later via
 * `model_aliases`-scoped config; absence here just means "inherit the
 * namespace's choice", matching how the 12 hand-written `copilot-*` rows each
 * carried their own `thinking`/`cache_ttl` today.
 */
function buildSharedRow(
	descriptor: ModelDescriptor,
	placeholder: SharedBackendRow | undefined,
): SharedBackendRow {
	// Per-model override for this expanded backend, keyed by the raw provider
	// model id (requirement 2). A matching override's request controls win over
	// the blanket namespace-entry inheritance below, so an operator pins ONE
	// model's reasoning/cache without listing every model. Non-namespace rows
	// (`placeholder` without `model_overrides`) see an empty override.
	const override = modelOverrideFor(descriptor, placeholder);
	const thinking = override?.thinking ?? placeholder?.thinking;
	const effort = override?.effort ?? placeholder?.effort;
	const cacheTtl = override?.cache_ttl ?? placeholder?.cache_ttl;
	const systemPromptSuffix = override?.system_prompt_suffix ?? placeholder?.system_prompt_suffix;
	return {
		id: descriptor.id,
		provider: placeholder?.provider ?? "umans",
		// The raw provider model id, not the namespace-prefixed backend id: catalog
		// grouping and models.dev lookup normalize this field, so a prefixed id would
		// leak the namespace entry's id into every expanded model's logical key
		// (e.g. `bedrock-us-east-1-anthropic.claude-opus-5-5` grouping as
		// `us-east-1-anthropic.claude-opus-5-5`). Drivers without a raw id (umans)
		// already use the raw id as the backend id.
		model: descriptor.providerModelId ?? descriptor.id,
		base_url: placeholder?.base_url,
		api_key: placeholder?.api_key,
		context_window: descriptor.capabilities.max_context,
		...expandedRowPricing(descriptor, override),
		// An operator vision override lands in the row's config layer, so catalog
		// resolution and advertisement carry it (including an explicit `false`).
		// Without one the row stays silent and discovery / models.dev decide.
		...(override?.vision !== undefined && { capabilities: { vision: override.vision } }),
		// A per-model override's max_output_tokens / logical_model win over the
		// catalog-derived values; otherwise the catalog values stand.
		max_output_tokens: override?.max_output_tokens ?? descriptor.maxOutputTokens,
		...(override?.logical_model !== undefined && { logical_model: override.logical_model }),
		// Per-model request controls: the override wins, else the namespace entry's
		// blanket value is inherited (invariant #17), else absent.
		...(thinking !== undefined && { thinking }),
		...(effort !== undefined && { effort }),
		...(cacheTtl !== undefined && { cache_ttl: cacheTtl }),
		...(systemPromptSuffix !== undefined && { system_prompt_suffix: systemPromptSuffix }),
	} as SharedBackendRow;
}

/**
 * Resolve the local model catalog (slice 6, R-MC2/R-MC3/R-MC4/R-MC9) for the
 * host's statically-configured backends: merge the three metadata layers and
 * group logical models across every backend.
 *
 * This is the production consumer of the catalog pipeline. For each backend it
 * collects the config layer from `rawBackends`, runs the driver's
 * `discoverModels()` hook (layer 2) when the driver implements it, and reads the
 * cached `models.dev` snapshot (layer 3) via the shared index, then hands all
 * three to `resolveCatalog`.
 *
 * Resilience (R-MC6): a driver whose discovery fetch throws (transport /
 * credential failure) contributes an empty provider layer and never blocks
 * startup — resolution still succeeds from config + `models.dev`. Dynamic
 * (readiness-bearing) namespaces are skipped here: their concrete per-model
 * backends are resolved on expansion, not from the static config rows.
 *
 * Pure dependencies are injected: `modelRouter` supplies the live backend set +
 * drivers, `cache` supplies the `models.dev` index. Aliases come from the
 * synced `model_aliases` table (slice 3); passed in as a map so this stays
 * testable without a DB.
 */
export async function resolveLocalCatalog(
	modelRouter: ReturnType<typeof createModelRouter>,
	rawBackends: SharedModelBackendsConfig,
	cache: ModelsDevCache | null,
	aliases: ReadonlyMap<string, string | null>,
	logger?: Pick<AppContext["logger"], "warn">,
): Promise<Map<string, ResolvedBackend>> {
	const modelsDev = cache?.getIndex() ?? new Map<string, MetadataLayer>();

	// Run discovery once per backend that implements the hook. A failing fetch
	// degrades to an empty lineup for that backend (R-MC6); it never rejects out
	// of here.
	const inputs: CatalogBackendInput[] = [];
	for (const backendId of modelRouter.listAllBackendIds()) {
		// Skip not-ready namespace placeholders of DYNAMIC (readiness-bearing)
		// providers like umans: their concrete per-model backends resolve on
		// readiness expansion, not from the static config rows. A static backend
		// gated not-ready purely by the R-MC4 window gate (NO `readiness`) is NOT
		// skipped — `listAllBackendIds` deliberately includes it so a first-boot-
		// unready static backend can recover a window from a later models.dev
		// refresh; skipping it (or using the not-ready-filtered `listBackends`)
		// would strand it unready forever.
		const candidate = modelRouter.tryGetBackend(backendId);
		if (modelRouter.isNotReady(backendId) && candidate?.readiness) continue;
		const rawBackend = rawBackends.backends.find((rb) => rb.id === backendId);
		if (!rawBackend) continue;

		const backend = modelRouter.tryGetBackend(backendId);
		let discovery: DiscoveredModel[] = [];
		if (expandedBackendDiscovery.has(backendId)) {
			const cached = expandedBackendDiscovery.get(backendId);
			if (cached) discovery = [cached];
		} else if (backend && supportsModelDiscovery(backend)) {
			try {
				discovery = await backend.discoverModels();
			} catch (error) {
				logger?.warn("[llm] Provider discovery failed; falling back to config + models.dev", {
					backend: backendId,
					error: formatError(error as Error),
				});
			}
		}

		const config: MetadataLayer = {};
		const configCaps: NonNullable<MetadataLayer["capabilities"]> = {};
		if (rawBackend.context_window !== undefined) {
			configCaps.max_context = rawBackend.context_window;
		}
		if (rawBackend.capabilities?.vision !== undefined) {
			configCaps.vision = rawBackend.capabilities.vision;
		}
		if (Object.keys(configCaps).length > 0) {
			config.capabilities = configCaps;
		}
		if (rawBackend.max_output_tokens !== undefined) {
			config.max_output_tokens = rawBackend.max_output_tokens;
		}
		if (typeof rawBackend.logical_model === "string") {
			config.logical_model = rawBackend.logical_model;
		}

		inputs.push({
			backendId,
			provider: rawBackend.provider,
			providerModelId: rawBackend.model ?? "",
			...(expandedBackendCallableIds.has(backendId) && {
				callableId: expandedBackendCallableIds.get(backendId),
			}),
			config,
			discovery,
		});
	}

	return resolveCatalog({ backends: inputs, modelsDev, aliases });
}

/**
 * Resolve the catalog, gate R-MC4 unready backends, apply resolved metadata to
 * the local routing path (requirement 1), and re-advertise — the shared
 * sequence used at startup, in the `models.dev` refresh continuation, and on
 * SIGHUP config reload. Extracted so all three paths apply the resolved
 * `max_context` / `max_output_tokens` identically rather than drifting.
 *
 * Ordering is load-bearing: the readiness gate runs first (so only ready
 * backends are touched), then `applyResolvedCatalog` writes the resolved
 * metadata onto the router, then advertisement publishes the applied values to
 * peers. Returns the resolved catalog so a caller that needs it (advertisement
 * already consumed it internally) can inspect readiness.
 */
export async function resolveGateApplyAdvertise(
	appContext: AppContext,
	modelRouter: ReturnType<typeof createModelRouter>,
	rawBackends: SharedModelBackendsConfig,
	cache: ModelsDevCache | null,
	aliases: ReadonlyMap<string, string | null>,
	isStopped?: () => boolean,
): Promise<Map<string, ResolvedBackend>> {
	const catalog = await resolveLocalCatalog(
		modelRouter,
		rawBackends,
		cache,
		aliases,
		appContext.logger,
	);
	// Resolution is async and can straddle node teardown; never advertise into a
	// closed DB.
	if (isStopped?.() || isDbClosed(appContext.db)) return catalog;
	gateUnreadyBackends(modelRouter, catalog, appContext.logger);
	modelRouter.applyResolvedCatalog(catalog, appContext.logger);
	advertiseLocalModels(appContext, modelRouter, rawBackends, catalog);
	return catalog;
}

export async function initInference(
	appContext: AppContext,
	commandContext: Record<string, unknown> | null,
	options?: InitInferenceOptions,
): Promise<InferenceResult> {
	appContext.logger.info("Initializing LLM...");
	const rawBackends = appContext.config.modelBackends;
	// loadModelBackendsConfig() has already compiled and atomically published
	// the JavaScript pricing callbacks. The schema-validated rows here no longer
	// contain those functions, so compiling them again would replace the live
	// registry with an empty one.
	const routerConfig = toRouterConfig(rawBackends, options?.configDir);

	// Map backend IDs to their provider-specific model names for chat() calls
	const backendModelMap = new Map<string, string>();
	for (const b of routerConfig.backends) {
		if (b.model !== undefined) backendModelMap.set(b.id, b.model);
	}

	// Debug-level logger that drivers use to intercept raw AI SDK request bodies.
	// Gated on LOG_LEVEL=debug inside createLoggingFetch; info-level runs pay no
	// cost beyond one `isLevelEnabled` check per request.
	const aiSdkFetchLogger = createLogger("@bound/llm", "ai-sdk-fetch");

	let modelsDevRefresh: Promise<RefreshStatus> | undefined;
	let modelsDevCache: ModelsDevCache | null = null;
	let refreshModelsDev: InferenceResult["refreshModelsDev"];
	let modelRouter: ReturnType<typeof createModelRouter> | null = null;
	// Retention is independent of the capture toggle and router availability.
	const dbFile = appContext.db.filename;
	const captureService = createRefusalCaptureService({
		db: appContext.db,
		siteId: appContext.siteId,
		fs: options?.fs,
		config: rawBackends.refusal_capture,
		logger: appContext.logger,
		eventBus: appContext.eventBus,
		legacyDir:
			dbFile !== ":memory:" && dbFile !== ""
				? join(dirname(dbFile), "refusal-captures")
				: undefined,
	});
	options?.registerCleanup?.(() => captureService.stop());
	const refusalCapture = captureService.recorder;
	try {
		const createBackend = antigravityBackendHook(options?.createAntigravityBackend);
		modelRouter = createModelRouter(routerConfig, {
			logger: aiSdkFetchLogger,
			siteId: appContext.siteId,
			...(refusalCapture && { refusalCapture }),
			...(createBackend && { createBackend }),
		});
		const ids = [...new Set(routerConfig.backends.map((b) => b.id))].join(", ");
		appContext.logger.info(
			`[llm] Model router ready — backends: ${ids} (default: ${routerConfig.default})`,
		);
	} catch (error) {
		appContext.logger.warn("[llm] Failed to create model router", {
			error: formatError(error),
		});
	}

	// Inject modelRouter into the command context so schedule/model-hint can validate
	if (modelRouter && commandContext) {
		(commandContext as Record<string, unknown>).modelRouter = modelRouter;
	}

	// Register local model capabilities in hosts.models for sync advertisement
	if (modelRouter) {
		// Build the local-only `models.dev` cache (slice 6, R-MC5/R-MC6) from the
		// optional config block. Load the on-disk snapshot and kick off a
		// conditional ETag refresh; neither blocks startup — an unreachable
		// registry degrades to the cached snapshot or to config + provider
		// discovery alone (R-MC6). The cache lives beside the node's data, never in
		// a synced table.
		const modelsDevCfg = rawBackends.models_dev;
		modelsDevCache =
			modelsDevCfg?.enabled === false
				? null
				: new ModelsDevCache({
						// An in-memory DB has no data directory; dirname(":memory:") is the cwd,
						// so keep the snapshot in memory rather than writing it there.
						cachePath:
							appContext.db.filename === ":memory:" || appContext.db.filename === ""
								? null
								: join(dirname(appContext.db.filename), "models-dev-cache.json"),
						...(modelsDevCfg?.url && { url: modelsDevCfg.url }),
						...(modelsDevCfg?.refresh_interval_ms !== undefined && {
							refreshIntervalMs: modelsDevCfg.refresh_interval_ms,
						}),
						...(options?.modelsDevFetch && { fetchImpl: options.modelsDevFetch }),
					});
		// One catalog pass per router (resolve → gate → apply → advertise), shared
		// by startup, every models.dev refresh result, and expanded-backend
		// registration; its coalescing runner serializes them.
		const catalog = ensureCatalogPass(appContext, modelRouter, modelsDevCache);
		if (modelsDevCache) {
			const cache = modelsDevCache;
			const router = modelRouter;
			await cache.load();
			// Every refresh — startup, periodic (R-MC5), operator — goes through the
			// cache's serialized run queue and lands here. The cache awaits this hook
			// before starting another run, and `stop()` awaits a hook already running,
			// so teardown never closes the DB under it. First-boot trap (R-MC4): a
			// backend gated unready against an empty snapshot flips ready when an
			// `updated` run lands, with no restart. The returned outcome rides on the
			// run (`refreshRun().hookResult`) so the operator trigger reports the pass
			// its own run executed; background runs ignore it (onError already logged).
			const onResult = async (status: RefreshStatus): Promise<CatalogPassOutcome | undefined> => {
				if (isDbClosed(appContext.db)) return undefined;
				appContext.logger.info(`[llm] models.dev cache refresh: ${status}`);
				if (status !== "updated") return undefined;
				return catalog.pass.schedule();
			};
			// The startup refresh is DETACHED (R-MC6: an unreachable registry must not
			// block startup). The node lifecycle owns the promise and awaits it after
			// `cache.stop()` at teardown. Issued before start() so the periodic timer
			// arms off this run's completion instead of firing a second fetch.
			modelsDevRefresh = cache.refresh();
			cache.start({ onResult });
			refreshModelsDev = async () => {
				const run = await cache.refreshRun();
				const snapshot = () => {
					const fetchedAtMs = cache.getFetchedAtMs();
					return {
						fetchedAt: fetchedAtMs === null ? null : new Date(fetchedAtMs).toISOString(),
						notReady: router.listAllBackendIds().filter((id) => router.isNotReady(id)),
					};
				};
				if (run.status === "stopped" || isDbClosed(appContext.db)) {
					return { status: "stopped", ...snapshot(), catalogPass: { ok: true } };
				}
				// An `updated` run already re-resolved inside its hook; reuse that pass's
				// outcome. A 304 / fetch error (or a hook that bailed) gets its own pass so
				// the operator trigger always re-runs the R-MC4 gate over the live config.
				const hookOutcome = run.hookResult as CatalogPassOutcome | undefined;
				const outcome = hookOutcome ?? (await catalog.pass.schedule());
				return {
					status: run.status,
					...snapshot(),
					catalogPass: outcome.ok
						? { ok: true }
						: { ok: false, error: formatError(outcome.error as Error) },
				};
			};
		}

		// The startup resolve → gate → apply → advertise, through the same pass so
		// it cannot interleave with a fast-landing refresh result.
		void catalog.pass.schedule();
		await catalog.pass.settled();
		// Kick off any self-configuring backends' background lineup fetch. Does
		// NOT block startup — readiness backends stay not-ready (excluded from
		// selection) until their fetch lands. Generic; umans is the first user.
		wireBackendReadiness(appContext, modelRouter, { modelsDevCache });
	}

	// Post-restart summary extraction. Counts not-ready backends too: a host
	// whose only backend is a warming namespace still owes the catch-up once
	// its lineup lands (#1070).
	if (modelRouter && modelRouter.listAllBackendIds().length > 0) {
		const recovery = startStartupSummaryRecovery(appContext, modelRouter, {
			...(options?.summaryRelayReady && { relayReady: options.summaryRelayReady }),
		});
		// Only a catch-up still waiting or running needs teardown.
		if (recovery.isActive()) {
			options?.registerCleanup?.(async () => {
				recovery.stop();
				await recovery.done;
			});
		}
	}

	return {
		modelRouter,
		routerConfig,
		backendModelMap,
		modelsDevRefresh,
		modelsDevCache,
		...(refreshModelsDev && { refreshModelsDev }),
	};
}

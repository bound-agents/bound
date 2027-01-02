import type { Database } from "bun:sqlite";
import {
	computeEffectiveCacheWindowMs,
	findClusterConfigValueByKey,
	findLatestOkTurnRouteByThread,
	hostReachability,
	listAllHostModels,
	listRemoteHostModelLiveness,
} from "@bound/core";
import {
	type BackendCapabilities,
	type CapabilityRequirements,
	type ChatParams,
	DEFAULT_BACKEND_CAPABILITIES,
	type LLMBackend,
	LLMRefusalError,
	type ModelRouter,
	normalizeModelKey,
	type RouteRequest,
	type StreamChunk,
	type TurnMode,
	turnModeExcludes,
} from "@bound/llm";
import { classifyRouteError, getLlmRetryAfterMs } from "@bound/loop";
import {
	type ClusterModelRoles,
	type HostModelEntry,
	hintMatchesLogicalModel,
	ROUTING_MODEL_ROLES_KEY,
	resolveModelRoleTarget,
} from "@bound/shared";
import { type EffortRequest, resolveRuntimeEffort } from "./effort-resolution";
import {
	type EligibleHost,
	findAnyRemoteModel,
	findEligibleHostsByModel,
	relayHostRouteKey,
} from "./relay-router";
import {
	cacheTtlToMs,
	loadDrainedRouteIds,
	loadRouteOrder,
	resolveStickyRoute,
} from "./routing-preferences";

export type ModelResolution =
	| {
			kind: "local";
			backend: LLMBackend;
			modelId: string;
			reResolved?: boolean;
			// Carries provider-native thinking config; tool mode resolves to explicit
			// disabled native reasoning so drivers never fall back to their default.
			thinkingConfig?: ChatParams["thinking"];
			/** Expose Bound's synthetic think tool for this backend. */
			thinkingTool?: boolean;
			// Top-level output_config.effort — depth control for Opus 4.7.
			effort?: ChatParams["effort"];
			// Per-backend cap on `maxOutputTokens`. When set, the agent-loop
			// takes `min(maxOutputTokens, configuredMax)` so
			// backends with tight limits (e.g. Nova Pro = 10_000) don't 400
			// with "max_tokens exceeds model limit of N".
			maxOutputTokens?: number;
			systemPromptSuffix?: string;
			// Cache TTL hint for the provider's cachePoint. "5m" or "1h".
			// See ChatParams.cache_ttl for provider support details.
			cacheTtl?: ChatParams["cache_ttl"];
			// Context window in tokens, from the backend's capabilities.
			// Populated at resolution time so consumers (prepareFrame, etc.)
			// don't need a separate getEffectiveCapabilities() call. Required:
			// a resolution that can't determine the window is a `kind: "error"`,
			// never a live resolution carrying a guessed default.
			max_context: number;
			/** Turn mode of the picked route (R-ET1); absent means `native`. */
			turnMode?: TurnMode;
			/**
			 * Set when thread stickiness resolved onto a refusal SUBSTITUTE (§7.3
			 * step 4, R-RT20): the originally requested logical model, so the loop
			 * keeps stamping `turns.substituted_from` and walks this model's
			 * fallback chain on a later refusal.
			 */
			substitutedFrom?: string;
			/**
			 * Set when this resolution CLAIMED the route's single per-host half-open
			 * trial slot (#361, R-RT12): the caller passed `claimTrial` and the route
			 * was half_open. The caller owns the claim and MUST settle it with exactly
			 * one recordRouteSuccess / recordRouteFailure, or release it via
			 * releaseRouteTrial on an exit that records neither (abort/refusal).
			 */
			trialClaimed?: boolean;
	  }
	| {
			kind: "remote";
			hosts: EligibleHost[];
			modelId: string;
			reResolved?: boolean;
			/** Mirrored from the serving host's advertised config. */
			thinkingTool?: boolean;
			thinkingConfig?: ChatParams["thinking"];
			maxOutputTokens?: number;
			/** Mirrored from the serving host's `HostModelEntry.reasoning` advertisement. */
			reasoning?: { supported: boolean; effort_values?: string[] };
			max_context: number;
			/** Turn mode advertised with the picked route (R-ET2); absent means `native`. */
			turnMode?: TurnMode;
			/** See the local variant: the requested logical model a sticky substitute serves. */
			substitutedFrom?: string;
			/**
			 * Set when this resolution CLAIMED the single per-host half-open trial slot
			 * of its first remote route (#549, R-RT12). `trialRouteKey` names the claimed
			 * route key (`relayHostRouteKey` of `hosts[0]`). The caller settles it like
			 * the local variant: recordRouteSuccess / recordRouteFailure on that key, or
			 * releaseRouteTrial on an exit that records neither.
			 */
			trialClaimed?: boolean;
			trialRouteKey?: string;
	  }
	| {
			kind: "error";
			error: string;
			// "unknown-model" is PERMANENT: the model is registered nowhere in the cluster
			// (decommissioned). The scheduler parks such tasks instead of rescheduling them
			// forever (poison-pill parking). A capability mismatch is also permanent for
			// the request; only transient-unavailable is eligible for recovery polling.
			reason?: "capability-mismatch" | "transient-unavailable" | "unknown-model";
			unmetCapabilities?: string[];
			alternatives?: string[];
			earliestRecovery?: number;
	  };

/**
 * Target backend capabilities for a resolution, used to gate Stage 5b
 * content substitution (image→text when the backend lacks vision).
 *
 * The remote branch MUST return the serving host's advertised
 * capabilities, not `undefined`: a remote non-vision backend that resolved
 * to `undefined` here bypassed the vision substitution gate and shipped
 * raw image blocks to a text-only provider, hard-failing the turn with
 * "messages.content.type is invalid, allowed values: ['text']". This
 * mirrors the fallback that `cacheMarkerCaps` already used in the loop.
 */
export function resolveTargetCapabilities(
	resolution: ModelResolution,
	modelRouter: Pick<ModelRouter, "getEffectiveCapabilities">,
): BackendCapabilities | null {
	if (resolution.kind === "local") {
		return modelRouter.getEffectiveCapabilities(resolution.modelId);
	}
	if (resolution.kind === "remote") {
		// The wire-advertised host caps are a partial shape (all fields
		// optional, no extended_thinking). Normalize to a full
		// BackendCapabilities, defaulting vision to false when unadvertised so
		// we never ship raw image blocks to a backend we can't confirm
		// supports them.
		const caps = resolution.hosts[0]?.capabilities;
		if (!caps) return null;
		const d = DEFAULT_BACKEND_CAPABILITIES;
		return {
			streaming: caps.streaming ?? d.streaming,
			tool_use: caps.tool_use ?? d.tool_use,
			system_prompt: caps.system_prompt ?? d.system_prompt,
			prompt_caching: caps.prompt_caching ?? d.prompt_caching,
			vision: caps.vision ?? d.vision,
			extended_thinking: d.extended_thinking,
			max_context: caps.max_context,
		};
	}
	return null;
}

/**
 * Checks whether caps satisfy all requirements. Returns an array of unmet requirement
 * field names (empty if all requirements are met).
 */
function getUnmetCapabilities(
	caps: BackendCapabilities,
	requirements: CapabilityRequirements,
): string[] {
	const unmet: string[] = [];
	if (requirements.vision && !caps.vision) unmet.push("vision");
	if (requirements.tool_use && !caps.tool_use) unmet.push("tool_use");
	if (requirements.system_prompt && !caps.system_prompt) unmet.push("system_prompt");
	if (requirements.prompt_caching && !caps.prompt_caching) unmet.push("prompt_caching");
	const wantsDecision = requirements.modality === "decision";
	if (wantsDecision !== (caps.modality === "decision")) {
		unmet.push(wantsDecision ? "decision" : "chat");
	}
	return unmet;
}

function modalityMismatch(modelId: string, requirements: CapabilityRequirements): ModelResolution {
	const wantsDecision = requirements.modality === "decision";
	return {
		kind: "error",
		error: wantsDecision
			? `Model "${modelId}" is a chat model; decide() requires a decision model. Name one explicitly or set the "decision" role in routing.model_roles.`
			: `Model "${modelId}" is a decision model (System One); it serves decide() calls only. Pick a chat model for inference, or call it through decide().`,
		reason: "capability-mismatch",
		unmetCapabilities: [wantsDecision ? "decision" : "chat"],
		alternatives: [],
	};
}

/**
 * Builds a `kind: "local"` resolution, or `null` when the backend advertises
 * no context window. A ready local backend always has one — config requires
 * `context_window` for non-umans backends, umans fetches it at warmup, and the
 * not-ready gate keeps self-configuring placeholders out of resolution — so
 * `null` here means a genuine misconfiguration. Callers surface it as
 * `kind: "error"` (or skip the candidate) rather than dispatching a real turn
 * on a guessed window.
 */
function buildLocalResolution(
	modelRouter: ModelRouter,
	backend: LLMBackend,
	modelId: string,
	reResolved: boolean,
): Extract<ModelResolution, { kind: "local" }> | null {
	const max_context = modelRouter.getEffectiveCapabilities(modelId)?.max_context;
	if (max_context === undefined) return null;
	return {
		kind: "local",
		backend,
		modelId,
		...(reResolved ? { reResolved: true } : {}),
		thinkingConfig: modelRouter.getThinkingConfig(modelId),
		thinkingTool: modelRouter.usesThinkingTool(modelId),
		effort: modelRouter.getEffort(modelId),
		maxOutputTokens: modelRouter.getMaxOutputTokens(modelId),
		systemPromptSuffix: modelRouter.getSystemPromptSuffix(modelId),
		cacheTtl: modelRouter.getCacheTtl(modelId),
		max_context,
		...(modelRouter.getTurnMode(modelId) === "external" ? { turnMode: "external" as const } : {}),
	};
}

/**
 * Open the request that owns this resolution's route health (#1003), with the
 * half-open trial the resolution claimed unless `withTrial` is false. Call it in
 * the same tick as the resolution, before anything else can change the trial.
 */
export function openRouteRequest(
	modelRouter: Pick<ModelRouter, "openRouteRequest">,
	resolution: Exclude<ModelResolution, { kind: "error" }>,
	withTrial = true,
): RouteRequest {
	const claimed = withTrial && resolution.trialClaimed === true;
	if (resolution.kind === "local") {
		return modelRouter.openRouteRequest({
			keys: [resolution.modelId],
			trialKey: claimed ? resolution.modelId : null,
			backend: resolution.backend,
		});
	}
	return modelRouter.openRouteRequest({
		keys: resolution.hosts.map(relayHostRouteKey),
		trialKey: claimed ? resolution.trialRouteKey : null,
	});
}

/**
 * Wrap a local inference stream so a claimed half-open trial (#361, R-RT12)
 * settles exactly once. A clean completion records route SUCCESS (promoting a
 * recovering route to healthy); a provider failure records route FAILURE
 * (backing it off with its classified kind and any Retry-After); an abort or a
 * model refusal (R-RT15, which must never touch route health) releases the slot
 * without settling. Callers wrap ONLY when they hold a claimed trial
 * (`resolution.trialClaimed`), so success/failure recording never fires on a
 * route the caller does not own.
 */
export async function* withRouteTrialSettlement(
	stream: AsyncIterable<StreamChunk>,
	modelRouter: Pick<
		RouteRequest,
		"recordRouteSuccess" | "recordRouteFailure" | "releaseRouteTrial"
	>,
	modelId: string,
	opts?: { signal?: AbortSignal },
): AsyncIterable<StreamChunk> {
	let settled = false;
	try {
		for await (const chunk of stream) {
			yield chunk;
		}
		if (!opts?.signal?.aborted) {
			modelRouter.recordRouteSuccess(modelId);
			settled = true;
		}
	} catch (err) {
		const aborted =
			opts?.signal?.aborted === true || (err instanceof Error && err.name === "AbortError");
		const errorKind = classifyRouteError(err);
		// A refusal or a 413 is request-scoped: the route answered, so neither
		// touches route health; the unsettled trial is released in `finally`.
		if (!aborted && !(err instanceof LLMRefusalError) && errorKind !== "payload_too_large") {
			modelRouter.recordRouteFailure(modelId, {
				errorKind,
				retryAfterMs: getLlmRetryAfterMs(err),
			});
			settled = true;
		}
		throw err;
	} finally {
		if (!settled) modelRouter.releaseRouteTrial(modelId);
	}
}

/**
 * Wrap a local {@link LLMBackend} so a half-open trial (#361, R-RT12) is claimed
 * LAZILY — only when a `chat()` stream is actually iterated — and then settles
 * exactly once through {@link withRouteTrialSettlement}. Used by callers that
 * hand a backend off to be driven elsewhere (summary extraction), which may
 * never call `chat()` at all (no new input since the last summary): resolving
 * with an up-front claim there would leave `trial_in_flight` set forever. A
 * stream on a route that is not half-open, or whose slot another caller holds,
 * passes through unclaimed and never touches route health. A Proxy preserves
 * every other member (`capabilities`, `fallbackSupport`, `readiness`,
 * `refreshAuth`) untouched.
 */
export function wrapLocalBackendLazyTrialClaim(
	backend: LLMBackend,
	modelRouter: Pick<ModelRouter, "openRouteRequest" | "canTrialRoute" | "getRouteHealthState">,
	modelId: string,
): LLMBackend {
	async function* claimThenChat(
		target: LLMBackend,
		params: ChatParams,
	): AsyncIterable<StreamChunk> {
		const claimed =
			!params.signal?.aborted &&
			modelRouter.getRouteHealthState(modelId).status === "half_open" &&
			modelRouter.canTrialRoute(modelId, { coldOrNewThread: true, claim: true });
		if (!claimed) {
			yield* target.chat(params);
			return;
		}
		const request = modelRouter.openRouteRequest({
			keys: [modelId],
			trialKey: modelId,
			backend: target,
		});
		let stream: AsyncIterable<StreamChunk>;
		try {
			stream = target.chat(params);
		} catch (err) {
			// A synchronous chat() throw never reaches the settlement wrapper.
			request.releaseRouteTrial();
			throw err;
		}
		yield* withRouteTrialSettlement(stream, request, modelId, { signal: params.signal });
	}
	return new Proxy(backend, {
		get(target, prop, receiver) {
			if (prop === "chat") {
				return (params: ChatParams): AsyncIterable<StreamChunk> => claimThenChat(target, params);
			}
			return Reflect.get(target, prop, receiver);
		},
	});
}

const MODEL_RECONNECT_POLL_INTERVAL_MS = 1_000;
export const MAX_MODEL_RECONNECT_WAIT_MS = 120_000;

export interface WaitForModelResolutionOptions {
	initial: ModelResolution;
	resolve: () => ModelResolution;
	timeoutMs: number;
	pollIntervalMs?: number;
	signal?: AbortSignal;
}

/**
 * Wait for a model which is known to exist but is temporarily unavailable, such
 * as one advertised by a remote host whose heartbeat has gone stale. This is
 * intentionally separate from resolveModel(): model listing and configuration
 * validation must remain instantaneous; inference callers opt into the wait.
 */
export async function waitForModelResolution({
	initial,
	resolve,
	timeoutMs,
	pollIntervalMs = MODEL_RECONNECT_POLL_INTERVAL_MS,
	signal,
}: WaitForModelResolutionOptions): Promise<ModelResolution> {
	if (initial.kind !== "error" || initial.reason !== "transient-unavailable" || timeoutMs <= 0) {
		return initial;
	}

	let latest: ModelResolution = initial;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline && !signal?.aborted) {
		await new Promise<void>((resolveSleep) => {
			const finish = () => {
				signal?.removeEventListener("abort", abort);
				resolveSleep();
			};
			const abort = () => {
				clearTimeout(timeout);
				finish();
			};
			const timeout = setTimeout(finish, Math.min(pollIntervalMs, deadline - Date.now()));
			if (signal) signal.addEventListener("abort", abort, { once: true });
		});
		if (signal?.aborted) break;
		latest = resolve();
		if (latest.kind !== "error" || latest.reason !== "transient-unavailable") return latest;
	}
	return latest;
}

export interface ResolveModelPrefs {
	/**
	 * The thread whose latest ok turn drives stickiness (§5.3). When absent,
	 * stickiness is skipped and resolution behaves as pure ranked selection.
	 */
	threadId?: string;
	/**
	 * A hard route pin (§5.4). When present, candidate selection considers ONLY
	 * this RouteId and failover/substitution are disabled — the caller enforces
	 * the raw-error surface. resolveModel restricts to the pinned route here.
	 */
	pin?: { routeId: string } | null;
	/** `now` in ms for the sticky cache-window test; defaults to `Date.now()`. */
	nowMs?: number;
	/**
	 * Called when the thread's sticky route was eligible but could not be turned
	 * into a resolution, so ranked resolution runs instead (#343 friction
	 * opt-in). Resolution itself stays side-effect free.
	 */
	onStickyUnresolvable?: (info: { routeId: string; modelId: string }) => void;
	/**
	 * Opt in to CLAIMING a half-open route's single per-host trial slot (#361,
	 * R-RT12). Default false: validation / listing / provenance callers resolve a
	 * half-open route WITHOUT ever setting `trial_in_flight`. Only an inference
	 * caller that will dispatch a turn and settle the claim sets this.
	 */
	claimTrial?: boolean;
	/**
	 * Effort inputs above the synced cluster rows (§5.6). A local resolution's
	 * `effort` is resolved on this host from these, `routing.model_efforts`,
	 * `routing.default_effort`, then the static backend config.
	 */
	effort?: EffortRequest;
	/**
	 * RouteIds this caller already consumed in the current turn's failover walk
	 * (§7.1). They are removed from EVERY selection path — sticky reuse, local
	 * siblings, the local short-circuit, and the remote candidate list — exactly
	 * as an operator drain would, so a ranked walk visits each route at most once
	 * and stickiness can never reselect a route that just failed. Operator drain
	 * reporting in unavailable-route errors is unaffected.
	 */
	excludeRouteIds?: ReadonlySet<string>;
	/**
	 * Restrict every selection path to routes serving the requested logical
	 * model (§7.1). A route-failure walk sets this: failover never crosses to a
	 * different model, so the capability-substitution path that would reroute a
	 * capability-gated local backend to another model's backend is closed. A
	 * capability mismatch then resolves to an error and the walk ends. Ordinary
	 * initial resolution leaves it unset and keeps capability substitution.
	 */
	sameLogicalModelOnly?: boolean;
	/**
	 * This call is a run's first model resolution (D9-1). Only then does the
	 * `whole_turn` requirement admit an external route; every later resolution
	 * of the run (inline substitute, changed hint, failover walk) drops it.
	 */
	firstResolution?: true;
	/**
	 * #1085 piece 14d (R-ET34): this failover walk starts at a step boundary: no model
	 * output reached the caller and every tool call the turn started has a known
	 * outcome. Only then may a walk keep `whole_turn` and continue on an external route.
	 */
	atStepBoundary?: true;
}

/**
 * `whole_turn` is kept on a run's first resolution that is not a route-failure walk,
 * and on a failover walk marked `atStepBoundary` (R-ET34: the work continues in a new
 * turn on the external route). A walk after partial output or with a tool call of
 * unknown outcome drops it, so a started step never moves to an external route.
 */
function normaliseWholeTurn(
	requirements: CapabilityRequirements,
	prefs: ResolveModelPrefs | undefined,
): CapabilityRequirements {
	if (requirements.whole_turn === undefined) return requirements;
	if (prefs?.atStepBoundary === true) return requirements;
	if (prefs?.firstResolution === true && prefs.sameLogicalModelOnly !== true) return requirements;
	const { whole_turn: _wholeTurn, ...rest } = requirements;
	return rest;
}

/**
 * Resolve `modelId` to a dispatch target. A local result carries the runtime
 * effort resolved on this host at call time (§5.6), so a `cluster_config` edit
 * reaches the next inference without a restart. A remote result carries none:
 * the executing host resolves effort from its own replica.
 */
export function resolveModel(
	modelId: string | undefined,
	modelRouter: ModelRouter,
	db: Database,
	localSiteId: string,
	requirements: CapabilityRequirements = {},
	prefs?: ResolveModelPrefs,
): ModelResolution {
	// The whole-turn admission applies to a run's first resolution only (D9-1).
	const effective = normaliseWholeTurn(requirements, prefs);
	const resolution = resolveWithCooldownDemotion(
		modelId,
		modelRouter,
		db,
		localSiteId,
		effective,
		prefs,
	);
	if (resolution.kind === "local") {
		resolution.effort = resolveRuntimeEffort(db, modelRouter, resolution.modelId, prefs?.effort);
	}
	if (resolution.kind === "remote" && prefs?.claimTrial === true) {
		claimRemoteTrial(resolution, modelRouter);
	}
	return resolution;
}

/**
 * Claim the single per-host half-open trial slot of the remote route a relay
 * dispatches to first (#549, R-RT12). Demotion already kept every caller that
 * may not trial off a half_open remote route while another route serves the
 * model; this marks the one caller that does take it, so a second thread sees
 * `trialInFlight` and stays off the route until the trial settles.
 */
function claimRemoteTrial(
	resolution: Extract<ModelResolution, { kind: "remote" }>,
	modelRouter: ModelRouter,
): void {
	const first = resolution.hosts[0];
	if (!first || typeof modelRouter.getRouteHealthState !== "function") return;
	const key = relayHostRouteKey(first);
	if (modelRouter.getRouteHealthState(key).status !== "half_open") return;
	if (modelRouter.canTrialRoute(key, { coldOrNewThread: true, claim: true })) {
		resolution.trialClaimed = true;
		resolution.trialRouteKey = key;
	}
}

/**
 * Route health is local per host (R-RT11), and a loop host records a pre-output
 * relay failure against the remote RouteId it dispatched to. Those remote routes
 * are demoted, not removed: resolve first with every backed-off RouteId excluded
 * like a drain, and only when that leaves nothing servable fall back to the
 * ordinary resolution, so a model whose only route is cooling still dispatches
 * there instead of waiting out the backoff. Local backends keep their own
 * backoff handling (isRateLimited) unchanged. A hard pin is never demoted.
 *
 * Half-open remote routes follow R-RT12 like local ones (#549): once a remote
 * route's backoff expires, only ONE new or cold thread per host trials it. The
 * first pass also demotes a half_open remote route when its trial slot is
 * taken, when the caller does not claim trials, or when the caller is a warm
 * thread. The fallback re-admits backed-off and claimable half_open routes but
 * never one whose trial is already in flight: with no other route, the caller
 * waits (transient-unavailable) until that trial settles, exactly as a local
 * half_open route with its slot taken.
 *
 * A remote route backed off until a provider-reported usage-limit reset (#720)
 * is never re-admitted by the fallback: the provider already said it rejects
 * every request before the reset. A model whose only routes are in that state
 * resolves to a transient-unavailable error naming the route and its reset, so
 * a refusal walk lists the candidate under `skipped` without dispatching.
 */
function resolveWithCooldownDemotion(
	modelId: string | undefined,
	modelRouter: ModelRouter,
	db: Database,
	localSiteId: string,
	requirements: CapabilityRequirements,
	prefs?: ResolveModelPrefs,
): ModelResolution {
	if (prefs?.pin || typeof modelRouter.listBackedOffRouteIds !== "function") {
		return resolveModelRoute(modelId, modelRouter, db, localSiteId, requirements, prefs);
	}
	const keep = (id: string) => !prefs?.excludeRouteIds?.has(id) && !modelRouter.tryGetBackend(id);
	const cooling = modelRouter
		.listBackedOffRouteIds()
		.filter((id) => !prefs?.excludeRouteIds?.has(id));
	const resetHeld =
		typeof modelRouter.listResetBackedOffRouteIds === "function"
			? modelRouter.listResetBackedOffRouteIds().filter((entry) => keep(entry.id))
			: [];
	const halfOpen =
		typeof modelRouter.listHalfOpenRouteIds === "function"
			? modelRouter.listHalfOpenRouteIds().filter((entry) => keep(entry.id))
			: [];
	const trialBusy = halfOpen.filter((entry) => entry.trialInFlight).map((entry) => entry.id);
	const warmThread =
		halfOpen.length > 0 && prefs?.threadId
			? findLatestOkTurnRouteByThread(db, prefs.threadId) !== null
			: false;
	const untriable =
		prefs?.claimTrial === true && !warmThread ? trialBusy : halfOpen.map((entry) => entry.id);
	const demote = [...cooling, ...untriable];
	if (demote.length > 0) {
		const demoted = resolveModelRoute(modelId, modelRouter, db, localSiteId, requirements, {
			...prefs,
			excludeRouteIds: new Set([...(prefs?.excludeRouteIds ?? []), ...demote]),
		});
		if (demoted.kind !== "error") return demoted;
	}
	const held = [...trialBusy, ...resetHeld.map((entry) => entry.id)];
	const fallback =
		held.length === 0
			? resolveModelRoute(modelId, modelRouter, db, localSiteId, requirements, prefs)
			: resolveModelRoute(modelId, modelRouter, db, localSiteId, requirements, {
					...prefs,
					excludeRouteIds: new Set([...(prefs?.excludeRouteIds ?? []), ...held]),
				});
	if (fallback.kind !== "error" || resetHeld.length === 0) return fallback;
	// Name the reset-held routes of THIS model so the error says when it returns.
	const unfiltered = resolveModelRoute(modelId, modelRouter, db, localSiteId, requirements, prefs);
	const servedByHeld =
		unfiltered.kind === "remote"
			? resetHeld.filter((entry) =>
					unfiltered.hosts.some((host) => relayHostRouteKey(host) === entry.id),
				)
			: [];
	if (servedByHeld.length === 0) return fallback;
	const earliest = Math.min(...servedByHeld.map((entry) => entry.until));
	const detail = servedByHeld
		.map((entry) => `${entry.id}: usage limit resets at ${new Date(entry.until).toISOString()}`)
		.join("; ");
	return {
		kind: "error",
		error: `Model "${modelId ?? "default"}" has no route available before its usage-limit reset: ${detail}.`,
		reason: "transient-unavailable",
		earliestRecovery: earliest,
	};
}

function resolveModelRoute(
	modelId: string | undefined,
	modelRouter: ModelRouter,
	db: Database,
	localSiteId: string,
	requirements: CapabilityRequirements,
	prefs?: ResolveModelPrefs,
): ModelResolution {
	// Default-model resolution (§5.1, R-RT9/R-RT14): an omitted or "default"
	// request resolves to the synced cluster role `routing.model_roles.default`
	// first, then to the local `model_backends.default` as a bootstrap fallback.
	// A decision request instead resolves the `decision` role, and never the chat
	// default.
	const defaultResolved =
		!modelId || modelId === "default"
			? requirements.modality === "decision"
				? resolveDecisionRoleModelId(db)
				: resolveDefaultModelId(db, modelRouter)
			: modelId;

	// Role/alias resolution (§2.1, #281): a hint naming any OTHER cluster role or
	// operator-named alias in `routing.model_roles` follows the mapping to its
	// target logical model, exactly as `"default"` does above. Resolution is a
	// literal-id-first order: a hint that names a registered backend or an
	// advertised entry id is left untouched (an exact id beats an alias of the same
	// name), so this only fires for a bare name that is NOT itself a live id. `@pin`
	// hints never reach here — the pin is handled below on the raw hint.
	const effectiveModelId = resolveRoleAliasModelId(defaultResolved, modelRouter, db);

	// Routing preferences are keyed by the logical model, even when the hint
	// names a registered local backend literally.
	const requestedLogical = modelRouter.tryGetBackend(effectiveModelId)
		? modelRouter.getLogicalModel(effectiveModelId)
		: effectiveModelId;
	const routeOrder = loadRouteOrder(db, requestedLogical);
	const operatorDrainedRouteIds = loadDrainedRouteIds(db);
	// Per-turn failover exclusions block selection exactly like a drain.
	const drainedRouteIds: ReadonlySet<string> = prefs?.excludeRouteIds?.size
		? new Set([...operatorDrainedRouteIds, ...prefs.excludeRouteIds])
		: operatorDrainedRouteIds;
	const rank = (id: string | null | undefined) => {
		const index = id == null ? -1 : (routeOrder?.indexOf(id) ?? -1);
		return index < 0 ? Number.POSITIVE_INFINITY : index;
	};
	let remoteResult: ReturnType<typeof findEligibleHostsByModel> | undefined;
	const findRemote = () =>
		(remoteResult ??= findEligibleHostsByModel(db, effectiveModelId, localSiteId, requirements, {
			routeOrder,
			drainedRouteIds,
			normalizeKey: normalizeModelKey,
		}));

	// disables failover/substitution. Resolve it directly to that route (local
	// backend whose RouteId matches, else the remote host advertising it). The
	// caller is responsible for surfacing any error raw (no retry/substitution).
	if (prefs?.pin) {
		return resolvePinnedRoute(
			prefs.pin.routeId,
			effectiveModelId,
			modelRouter,
			db,
			localSiteId,
			requirements,
		);
	}

	// §5.3 thread-sticky routing: if the thread's latest ok turn ran an eligible
	// route still inside its cache window, reuse it directly even if a
	// higher-ranked route has since recovered. Skipped when no threadId is given
	// (startup/listing/validation callers) or no prior ok turn exists.
	if (prefs?.threadId) {
		const sticky = resolveStickyForThread(
			prefs.threadId,
			effectiveModelId,
			modelRouter,
			db,
			localSiteId,
			requirements,
			prefs.nowMs ?? Date.now(),
			routeOrder,
			drainedRouteIds,
			prefs.onStickyUnresolvable,
		);
		if (sticky) return sticky;
	}
	// Phase 1: Identify — check local backends first. A hint that matches no local
	// backend id literally can still resolve THROUGH the logical model (#281): an
	// expanded self-configuring backend (`bedrock-use1-openai.gpt-5.6-sol`) carries
	// the logical model the old hand-written hint (`gpt-5.6-sol`) normalizes to.
	// `resolveLocalBackendIdForHint` returns the literal id when it IS registered
	// (literal precedence), else the local backend under the same logical model.
	// Every subsequent local lookup keys off this resolved id.
	const localIdsForHint = modelRouter.listLocalBackendIdsForHint(effectiveModelId);
	const compatibleLocalIds = localIdsForHint.filter(
		(id) =>
			(modelRouter.getEffectiveCapabilities(id)?.modality === "decision") ===
				(requirements.modality === "decision") &&
			// R-ET20: an external route serves neither caller-run tools nor decisions.
			!turnModeExcludes(modelRouter.getTurnMode(id), requirements),
	);
	const preferredLocal = modelRouter.resolveLocalBackendIdForHint(effectiveModelId);
	const primaryLocalModelId =
		preferredLocal && compatibleLocalIds.includes(preferredLocal)
			? preferredLocal
			: (compatibleLocalIds.find((id) => !modelRouter.isRateLimited(id)) ??
				compatibleLocalIds[0] ??
				effectiveModelId);
	const eligibleLocalSiblings = compatibleLocalIds
		.filter((id) => {
			if (id === primaryLocalModelId || !modelRouter.isHealthyForSticky(id)) return false;
			const routeKey = modelRouter.getRouteId(id) ?? id;
			const caps = modelRouter.getEffectiveCapabilities(id);
			return (
				!drainedRouteIds.has(routeKey) &&
				!!caps?.max_context &&
				getUnmetCapabilities(caps, requirements).length === 0
			);
		})
		.sort((a, b) => {
			const aRoute = modelRouter.getRouteId(a);
			const bRoute = modelRouter.getRouteId(b);
			const aRank = rank(aRoute);
			const bRank = rank(bRoute);
			const aKey = aRoute ?? a;
			const bKey = bRoute ?? b;
			return (aRank === bRank ? 0 : aRank - bRank) || (aKey < bKey ? -1 : aKey > bKey ? 1 : 0);
		});
	const primaryRouteId = modelRouter.getRouteId(primaryLocalModelId);
	const primaryCaps = modelRouter.getEffectiveCapabilities(primaryLocalModelId);
	const healthyAlternative = eligibleLocalSiblings[0];
	const preferAlternative =
		healthyAlternative !== undefined &&
		(!modelRouter.tryGetBackend(primaryLocalModelId) ||
			modelRouter.isRateLimited(primaryLocalModelId) ||
			drainedRouteIds.has(primaryRouteId ?? primaryLocalModelId) ||
			!primaryCaps?.max_context ||
			getUnmetCapabilities(primaryCaps, requirements).length > 0 ||
			rank(modelRouter.getRouteId(healthyAlternative)) < rank(primaryRouteId) ||
			(effectiveModelId !== primaryLocalModelId &&
				modelRouter.isHealthyForSticky(primaryLocalModelId) &&
				rank(modelRouter.getRouteId(healthyAlternative)) === rank(primaryRouteId) &&
				(modelRouter.getRouteId(healthyAlternative) ?? healthyAlternative) <
					(primaryRouteId ?? primaryLocalModelId)));
	// A warm thread never takes a half_open route's trial slot while another
	// eligible route serves the model (R-RT12). A healthy local sibling under the
	// same logical model is such a route: prefer it over the half_open backend.
	const warmThread = prefs?.threadId
		? findLatestOkTurnRouteByThread(db, prefs.threadId) !== null
		: false;
	// When the primary local route is half_open, prefer a healthy undrained local
	// sibling under the same logical model unless THIS caller can take the single
	// per-host trial slot itself. A warm sticky thread never trials (R-RT12); a
	// cold/new thread can only trial when the slot is free. The canTrialRoute probe
	// below is NON-mutating (no claim) — the claim is deferred to the dispatch point
	// and happens only for a claimTrial caller after qualification.
	const primaryIsHalfOpen =
		!!modelRouter.tryGetBackend(primaryLocalModelId) &&
		modelRouter.getRouteHealthState(primaryLocalModelId).status === "half_open";
	const callerCanTrialPrimary =
		primaryIsHalfOpen &&
		!warmThread &&
		modelRouter.canTrialRoute(primaryLocalModelId, { coldOrNewThread: true });
	const healthyLocalSibling =
		preferAlternative || (primaryIsHalfOpen && !callerCanTrialPrimary)
			? (healthyAlternative ?? null)
			: null;
	const localModelId = healthyLocalSibling ?? primaryLocalModelId;
	const localBackend = compatibleLocalIds.includes(localModelId)
		? modelRouter.tryGetBackend(localModelId)
		: null;
	const localRouteId = localBackend ? modelRouter.getRouteId(localModelId) : null;

	// A local route no longer wins just by existing (R-RT7): when this backend
	// id is within its per-RouteId cooldown (rate-limited / backoff), skip the
	// local short-circuit so resolution falls through to a remote route serving
	// the SAME logical model. Failover never crosses to a different model. A
	// drained local route (§6.2) is likewise skipped — an operator drain removes
	// the route from normal selection on first/cold/no-prior-turn resolutions,
	// not only inside the sticky pool — so resolution falls through to a
	// non-drained remote route for the same model.
	//
	// Half-open trial gating (#285/#361, R-RT12): when the local route is
	// `half_open` (its backoff window expired and it is selectable again) it
	// accepts at most ONE concurrent trial turn per host, and only from a NEW or
	// cold-cache thread — never a warm sticky thread (the sticky pool already
	// excluded it via isHealthyForSticky, so a warm thread arrives here only with
	// no prior turn). Selection here is NON-MUTATING: the probe never claims the
	// slot. The claim is deferred to the dispatch point below and fires only for a
	// `claimTrial` caller, after capability qualification succeeds — so a default
	// validation caller and a capability-rejected candidate never set
	// `trial_in_flight`. A half_open route this caller cannot trial (slot already
	// in flight) drops from THIS resolution so it falls through to a healthy local
	// sibling (preferred above) or a remote route for the same model.
	const localTrialSelectable = (() => {
		if (!localBackend) return true; // no local route; condition below handles it
		if (modelRouter.getRouteHealthState(localModelId).status !== "half_open") {
			return true; // healthy (or backoff, excluded by isRateLimited) — no claim needed
		}
		if (!warmThread) {
			// Non-mutating probe: a cold/new thread may trial only when the slot is free.
			return modelRouter.canTrialRoute(localModelId, { coldOrNewThread: true });
		}
		// A warm thread stays off a half_open route only so it can keep working on
		// another eligible route. A healthy local sibling was already preferred
		// above, so only a remote route remains to check. With neither, refusing
		// the trial leaves the thread unresolvable until some unrelated cold thread
		// trials the route, so the warm thread takes the per-host trial slot.
		const remoteAlternative = findRemote();
		if (
			remoteAlternative.ok &&
			remoteAlternative.hosts.some((host) => host.capabilities?.max_context)
		)
			return false;
		return modelRouter.canTrialRoute(localModelId, { coldOrNewThread: true });
	})();
	if (
		localBackend &&
		!modelRouter.isRateLimited(localModelId) &&
		!drainedRouteIds.has(localRouteId ?? localModelId) &&
		localTrialSelectable
	) {
		// Phase 2: Qualify (local)
		{
			const caps = modelRouter.getEffectiveCapabilities(localModelId);
			// `caller_runs_tools` is about turn mode, checked above, not a capability.
			const unmet = caps
				? getUnmetCapabilities(caps, requirements)
				: Object.keys(requirements).filter(
						(key) => key !== "caller_runs_tools" && key !== "whole_turn" && key !== "agent_loop",
					);

			if (unmet.length > 0) {
				// A capable route for this model takes priority over general capability rerouting.
				const sameModel = findRemote();
				const sameModelResolution = sameModel.ok
					? buildRankedRemoteResolution(sameModel.hosts, effectiveModelId)
					: null;
				if (sameModelResolution) return sameModelResolution;

				// Preserve capability substitution, but never dispatch on a drained or
				// half-open route through this path (it does not claim trials).
				for (const { id: altId } of modelRouter.listEligible(requirements)) {
					// A route-failure walk never substitutes another logical model.
					if (
						prefs?.sameLogicalModelOnly === true &&
						modelRouter.getLogicalModel(altId) !== requestedLogical
					)
						continue;
					const altRouteKey = modelRouter.getRouteId(altId) ?? altId;
					if (drainedRouteIds.has(altRouteKey) || !modelRouter.isHealthyForSticky(altId)) continue;
					const altBackend = modelRouter.tryGetBackend(altId);
					const altResolution = altBackend
						? buildLocalResolution(modelRouter, altBackend, altId, true)
						: null;
					if (altResolution) return altResolution;
				}

				// No eligible alternative — distinguish transient vs permanent
				const earliestRecovery = modelRouter.getEarliestCapableRecovery(requirements);
				if (earliestRecovery !== null) {
					// Capable backends exist but are all rate-limited
					return {
						kind: "error",
						error: "No backends available — all capable backends are rate-limited",
						reason: "transient-unavailable",
						unmetCapabilities: unmet,
						earliestRecovery,
					};
				}

				// No backend in cluster has the required capability
				return {
					kind: "error",
					error: `No backends support required capabilities: ${unmet.join(", ")}`,
					reason: "capability-mismatch",
					unmetCapabilities: unmet,
					alternatives: [],
				};
			}
		}

		// Phase 3: Dispatch (local, qualification passed). Claim the single per-host
		// half-open trial slot ONLY now — after capability qualification and a
		// successful build — and ONLY for a caller that opted in (claimTrial). This is
		// the sole mutation of route-health trial state in resolveModel (#361): a
		// default validation caller and a capability-rejected candidate never reach a
		// claim. The caller settles it with exactly one recordRouteSuccess /
		// recordRouteFailure, or releaseRouteTrial on an exit recording neither.
		const localResolution = buildLocalResolution(modelRouter, localBackend, localModelId, false);
		if (localResolution) {
			if (routeOrder?.length) {
				const remote = findRemote();
				const ranked = remote.ok
					? buildRankedRemoteResolution(remote.hosts, effectiveModelId)
					: null;
				if (ranked && rank(ranked.hosts[0]?.routeId) < rank(localRouteId)) {
					// Hand the relay only the remote run that outranks this local route.
					// Remote routes ranked below it stay for a later failover step, so a
					// walk over remote A → local → remote B reaches local before B.
					const localRank = rank(localRouteId);
					const ahead = ranked.hosts.filter((host) => rank(host.routeId) < localRank);
					return ahead.length === ranked.hosts.length ? ranked : { ...ranked, hosts: ahead };
				}
			}
			if (
				prefs?.claimTrial === true &&
				modelRouter.getRouteHealthState(localModelId).status === "half_open" &&
				modelRouter.canTrialRoute(localModelId, { coldOrNewThread: true, claim: true })
			) {
				localResolution.trialClaimed = true;
			}
			return localResolution;
		}
		// A ready local backend that advertises no context window is a
		// misconfiguration; another eligible route can still serve the model.
		const fallback = findRemote();
		const ranked = fallback.ok
			? buildRankedRemoteResolution(fallback.hosts, effectiveModelId)
			: null;
		if (ranked) return ranked;
		return {
			kind: "error",
			error: `Model "${effectiveModelId}" resolved to a local backend that advertises no context window`,
			reason: "transient-unavailable",
		};
	}

	// Hub-only mode: if effectiveModelId is empty (no local backends, no user-specified model),
	// fall back to discovering any available remote model in the cluster.
	if (!effectiveModelId) {
		const anyRemote = findAnyRemoteModel(db, localSiteId, requirements, drainedRouteIds);
		if (anyRemote.ok) {
			const max_context = anyRemote.hosts[0]?.capabilities?.max_context;
			if (max_context === undefined) {
				return {
					kind: "error",
					error: `Remote model "${anyRemote.modelId}" resolved but the host advertises no context window`,
					reason: "transient-unavailable",
				};
			}
			return {
				kind: "remote",
				hosts: anyRemote.hosts,
				modelId: anyRemote.modelId,
				thinkingTool: anyRemote.hosts[0]?.thinkingMode === "tool",
				thinkingConfig:
					anyRemote.hosts[0]?.thinkingMode === "tool" ? { type: "disabled" } : undefined,
				maxOutputTokens: anyRemote.hosts[0]?.maxOutputTokens,
				reasoning: anyRemote.hosts[0]?.reasoning,
				max_context,
				...(anyRemote.hosts[0]?.turnMode === "external" ? { turnMode: "external" as const } : {}),
			};
		}
		return {
			kind: "error",
			error: `Hub-only mode: no remote inference backends available. ${anyRemote.error}`,
		};
	}

	// A ranked remote candidate needs an advertised context window.
	const remote = findRemote();
	if (remote.ok) {
		const ranked = buildRankedRemoteResolution(remote.hosts, effectiveModelId);
		if (ranked) return ranked;
		return {
			kind: "error",
			error: `Remote model "${effectiveModelId}" resolved but the host advertises no context window`,
			reason: "transient-unavailable",
		};
	}

	// Phase 3: Error (not found anywhere)
	const localIds = modelRouter.listBackends().map((b) => b.id);
	// Distinguish a decommissioned model (registered NOWHERE → permanent → park) from a
	// model that is real but transiently unreachable (registered on an offline/stale host
	// → retry). Liveness is deliberately ignored here: an offline host that still
	// advertises the model means the model may return when the host reconnects.
	const availableModalities = modelModalitiesInCluster(effectiveModelId, modelRouter, db);
	if (availableModalities.size > 0) {
		if (!availableModalities.has(requirements.modality ?? "chat")) {
			return modalityMismatch(effectiveModelId, requirements);
		}
		if (servedOnlyByExcludedExternalRoutes(effectiveModelId, modelRouter, db, requirements)) {
			return externalTurnMismatch(
				`Model "${effectiveModelId}" is served only by routes that run whole turns in an external harness; ${externalExclusionReason(requirements, "they")}`,
				requirements,
			);
		}
		const routes = describeUnavailableLocalRoutes(
			effectiveModelId,
			modelRouter,
			operatorDrainedRouteIds,
			requirements.modality,
			requirements,
		);
		const states = [
			...routes.states,
			...describeUnavailableRemoteRoutes(
				effectiveModelId,
				modelRouter,
				db,
				localSiteId,
				operatorDrainedRouteIds,
				requirements.modality,
				requirements,
			),
		].map(formatRouteState);
		// Named route states say why; the generic remote error is the fallback only
		// when no route condition could be named.
		const routeDetail = states.length > 0 ? `: ${states.join("; ")}.` : `. ${remote.error}`;
		return {
			kind: "error",
			error: `Model "${effectiveModelId}" is known in the cluster, but no route can serve it right now${routeDetail}`,
			reason: "transient-unavailable",
			...(routes.earliestRecovery !== null ? { earliestRecovery: routes.earliestRecovery } : {}),
		};
	}
	// A self-configuring namespace whose lineup is still loading leaves the local
	// inventory partial (#667): the model may be one that lineup is about to
	// register, so its absence cannot establish removal. Report it
	// transient-unavailable so the loop waits and re-resolves after readiness;
	// once every lineup settles, a still-missing model is unknown for real.
	const pendingLineups = modelRouter.listPendingLineupIds();
	if (pendingLineups.length > 0) {
		return {
			kind: "error",
			error: `Model "${effectiveModelId}" is not registered yet: model discovery is still running for [${pendingLineups.join(", ")}]. Local backends: [${localIds.join(", ")}].`,
			reason: "transient-unavailable",
		};
	}
	return {
		kind: "error",
		error: `Unknown model "${effectiveModelId}". Local backends: [${localIds.join(", ")}]. ${remote.error}`,
		reason: "unknown-model",
	};
}

function buildRankedRemoteResolution(
	hosts: EligibleHost[],
	modelId: string,
): Extract<ModelResolution, { kind: "remote" }> | null {
	const usable = hosts.filter((host) => host.capabilities?.max_context !== undefined);
	const winner = usable[0];
	if (!winner) return null;
	const resolution = buildSingleRemoteResolution(winner, modelId);
	if (!resolution) return null;
	// Relay failover walks these hosts, and it must not cross turn modes (R-ET6).
	return { ...resolution, hosts: usable.filter((host) => host.turnMode === winner.turnMode) };
}

/** One route that cannot serve a request right now, and why. */
export interface IneligibleRoute {
	route: string;
	state: string;
}

function formatRouteState(entry: IneligibleRoute): string {
	return `${entry.route}: ${entry.state}`;
}

/**
 * Every route for `modelId` (local and remote) that is not eligible right now,
 * with the reason: drained, warming up, backoff, half-open, or host offline.
 * Healthy fresh routes are omitted. The loop appends these to a terminal
 * failover error so an exhausted chain names the routes it never tried (#684).
 */
export function describeIneligibleRoutes(
	modelId: string,
	modelRouter: ModelRouter,
	db: Database,
	localSiteId: string,
	modality: CapabilityRequirements["modality"],
): IneligibleRoute[] {
	const drained = loadDrainedRouteIds(db);
	return [
		...describeUnavailableLocalRoutes(modelId, modelRouter, drained, modality).states,
		...describeUnavailableRemoteRoutes(modelId, modelRouter, db, localSiteId, drained, modality),
	];
}

/**
 * Names why each matching local route of the requested modality is ineligible
 * (drained, warming, backoff, or half-open), plus the earliest backoff expiry.
 * Healthy routes are omitted: they are not
 * the reason resolution failed.
 */
function describeUnavailableLocalRoutes(
	modelId: string,
	modelRouter: ModelRouter,
	drainedRouteIds: Set<string>,
	modality: CapabilityRequirements["modality"],
	/** The turn-mode requirements: external routes they exclude are skipped (R-ET20). */
	turnRequirements?: TurnModeRequirements,
): { states: IneligibleRoute[]; earliestRecovery: number | null } {
	const states: IneligibleRoute[] = [];
	let earliestRecovery: number | null = null;
	for (const id of modelRouter.listRegisteredBackendIdsForHint(modelId)) {
		const caps = modelRouter.getEffectiveCapabilities(id);
		if ((caps?.modality === "decision") !== (modality === "decision")) continue;
		if (turnModeExcludes(modelRouter.getTurnMode(id), turnModeFilter(modality, turnRequirements)))
			continue;
		const routeId = modelRouter.getRouteId(id);
		const label = routeId ?? id;
		if (routeId && drainedRouteIds.has(routeId)) {
			states.push({ route: label, state: "drained" });
			continue;
		}
		if (modelRouter.isNotReady(id)) {
			states.push({ route: label, state: "backend warming up" });
			continue;
		}
		const state = modelRouter.getRouteHealthState(id);
		if (state.status === "backoff") {
			states.push({
				route: label,
				state: `backoff until ${new Date(state.next_trial_at).toISOString()}`,
			});
			if (earliestRecovery === null || state.next_trial_at < earliestRecovery) {
				earliestRecovery = state.next_trial_at;
			}
		} else if (state.status === "half_open") {
			states.push({
				route: label,
				state: state.trial_in_flight
					? "half-open trial in flight"
					: "half-open, trial reserved for a new or cold thread",
			});
		}
	}
	return { states, earliestRecovery };
}

/**
 * Names why each remote route advertising `modelId` is ineligible right now:
 * drained, its host offline (stale heartbeat), or held by THIS host's health
 * for that RouteId (backoff, including a usage-limit reset, or half-open) after
 * an earlier relay attempt failed here (R-RT11). Fresh, undrained, healthy
 * routes are omitted; they failed for a reason findEligibleHostsByModel
 * already states (capability or context-window filtering).
 */
function describeUnavailableRemoteRoutes(
	modelId: string,
	modelRouter: Pick<ModelRouter, "getRouteHealthState">,
	db: Database,
	localSiteId: string,
	drainedRouteIds: Set<string>,
	modality: CapabilityRequirements["modality"],
	/** The turn-mode requirements: external routes they exclude are skipped (R-ET20). */
	turnRequirements?: TurnModeRequirements,
): IneligibleRoute[] {
	const states: IneligibleRoute[] = [];
	const reachable = hostReachability(db);
	for (const row of listRemoteHostModelLiveness(db, localSiteId)) {
		let rawModels: unknown;
		try {
			rawModels = JSON.parse(row.models);
		} catch {
			continue;
		}
		if (!Array.isArray(rawModels)) continue;
		const fresh = reachable(row);
		for (const entry of rawModels) {
			const hostEntry: HostModelEntry | null =
				typeof entry === "string"
					? { id: entry }
					: entry && typeof entry === "object" && typeof (entry as HostModelEntry).id === "string"
						? (entry as HostModelEntry)
						: null;
			if (!hostEntry) continue;
			if ((hostEntry.capabilities?.modality === "decision") !== (modality === "decision")) continue;
			if (turnModeExcludes(hostEntry.turn_mode, turnModeFilter(modality, turnRequirements)))
				continue;
			const matches =
				hostEntry.id === modelId ||
				hintMatchesLogicalModel(
					modelId,
					hostEntry.logical_model ?? hostEntry.id,
					normalizeModelKey,
				);
			if (!matches) continue;
			const label = hostEntry.route_id ?? `${row.host_name}:${hostEntry.id}`;
			if (hostEntry.route_id && drainedRouteIds.has(hostEntry.route_id)) {
				states.push({ route: label, state: "drained" });
			} else if (!fresh) {
				const lastSeen = row.modified_at ?? row.online_at ?? "never";
				states.push({
					route: label,
					state: `host "${row.host_name}" offline (last heartbeat ${lastSeen})`,
				});
			} else if (hostEntry.route_id && typeof modelRouter.getRouteHealthState === "function") {
				const health = modelRouter.getRouteHealthState(hostEntry.route_id);
				if (health.status === "backoff") {
					states.push({
						route: label,
						state: `backoff until ${new Date(health.next_trial_at).toISOString()}`,
					});
				} else if (health.status === "half_open") {
					states.push({
						route: label,
						state: health.trial_in_flight
							? "half-open trial in flight"
							: "half-open, trial reserved for a new or cold thread",
					});
				}
			}
		}
	}
	return states;
}

/** The requirement fields `turnModeExcludes` reads besides modality. */
type TurnModeRequirements = Pick<
	CapabilityRequirements,
	"tool_use" | "caller_runs_tools" | "whole_turn" | "agent_loop"
>;

function turnModeFilter(
	modality: CapabilityRequirements["modality"],
	turn: TurnModeRequirements | undefined,
): CapabilityRequirements {
	return {
		modality,
		tool_use: turn?.tool_use,
		caller_runs_tools: turn?.caller_runs_tools,
		whole_turn: turn?.whole_turn,
		agent_loop: turn?.agent_loop,
	};
}

/**
 * Inventory modalities independently of readiness, liveness, and route health.
 * A compatible route may become available; a model registered only for the
 * other modality cannot serve this request. Includes the local hosts row.
 */
function modelModalitiesInCluster(
	modelId: string,
	modelRouter: ModelRouter,
	db: Database,
	onlyRouteId?: string,
): Set<"chat" | "decision"> {
	const modalities = new Set<"chat" | "decision">();
	forEachClusterRoute(modelId, modelRouter, db, onlyRouteId, (caps) => {
		modalities.add(caps?.modality === "decision" ? "decision" : "chat");
	});
	return modalities;
}

/**
 * True when every route of the requested modality that serves `modelId`
 * (inventory, readiness and liveness ignored, like modelModalitiesInCluster)
 * runs whole turns externally and so cannot serve this request (R-ET20). A
 * model with any native route of that modality returns false, so its errors
 * keep their existing wording.
 */
function servedOnlyByExcludedExternalRoutes(
	modelId: string,
	modelRouter: ModelRouter,
	db: Database,
	requirements: CapabilityRequirements,
	onlyRouteId?: string,
): boolean {
	let excluded = false;
	let other = false;
	forEachClusterRoute(modelId, modelRouter, db, onlyRouteId, (caps, turnMode) => {
		if ((caps?.modality === "decision") !== (requirements.modality === "decision")) return;
		if (turnModeExcludes(turnMode, requirements)) excluded = true;
		else other = true;
	});
	return excluded && !other;
}

/** The request-scoped mismatch for a route that runs whole turns externally (R-ET20). */
function externalTurnMismatch(
	error: string,
	requirements: CapabilityRequirements,
): ModelResolution {
	return {
		kind: "error",
		error,
		reason: "capability-mismatch",
		unmetCapabilities:
			requirements.modality === "decision"
				? ["decision"]
				: loopTurnWithoutTools(requirements)
					? []
					: ["tool_use"],
		alternatives: [],
	};
}

/**
 * A loop turn whose caller runs no tools: it lacks no capability, it just is not asking
 * for the whole turn an external route serves (R-ET20).
 */
function loopTurnWithoutTools(requirements: CapabilityRequirements): boolean {
	const callerTools = requirements.caller_runs_tools === true || requirements.tool_use === true;
	return requirements.agent_loop === true && !callerTools && requirements.modality !== "decision";
}

/**
 * Why an external route cannot serve this request (R-ET20): a loop turn without tools
 * is excluded because it is not asking for a whole turn, not because its caller runs tools.
 */
function externalExclusionReason(
	requirements: CapabilityRequirements,
	subject: "it" | "they",
): string {
	if (loopTurnWithoutTools(requirements)) {
		return "a loop turn without tools cannot use external routes, which serve a loop only as a whole turn with its tools";
	}
	return `${subject} serve${subject === "it" ? "s" : ""} neither requests whose caller runs the tools nor decision calls`;
}

/**
 * Visits every route registered for `modelId` locally or advertised by any
 * host (the local hosts row included), staleness-ignored, with its
 * capabilities and turn mode. A legacy string entry has neither.
 */
function forEachClusterRoute(
	modelId: string,
	modelRouter: ModelRouter,
	db: Database,
	onlyRouteId: string | undefined,
	visit: (
		caps: { modality?: "chat" | "decision" } | null | undefined,
		turnMode: string | undefined,
	) => void,
): void {
	for (const id of modelRouter.listRegisteredBackendIdsForHint(modelId)) {
		if (!onlyRouteId || modelRouter.getRouteId(id) === onlyRouteId) {
			visit(modelRouter.getEffectiveCapabilities(id), modelRouter.getTurnMode(id));
		}
	}

	// Any host's advertised models, staleness-ignored, all sites included.
	const rows = listAllHostModels(db);
	for (const row of rows) {
		if (!row.models) continue;
		let rawModels: unknown;
		try {
			rawModels = JSON.parse(row.models);
		} catch {
			continue;
		}
		if (!Array.isArray(rawModels)) continue;
		for (const entry of rawModels) {
			if (typeof entry === "string") {
				if (
					!onlyRouteId &&
					(entry === modelId || hintMatchesLogicalModel(modelId, entry, normalizeModelKey))
				)
					visit(undefined, undefined);
			} else if (
				entry &&
				typeof entry === "object" &&
				typeof (entry as HostModelEntry).id === "string"
			) {
				const hostEntry = entry as HostModelEntry;
				if (onlyRouteId && hostEntry.route_id !== onlyRouteId) continue;
				// A restarting peer's carried entry counts only until its deadline, so a
				// peer that never finishes loading cannot defer removal forever (#1080).
				if (hostEntry.loading_until && !(Date.parse(hostEntry.loading_until) > Date.now()))
					continue;
				if (
					hostEntry.id === modelId ||
					hintMatchesLogicalModel(
						modelId,
						hostEntry.logical_model ?? hostEntry.id,
						normalizeModelKey,
					)
				) {
					visit(hostEntry.capabilities, hostEntry.turn_mode);
				}
			}
		}
	}
}

/** Inline replay uses a bare model name, not a dispatched route. Mixed and
 * unknown names must go through the normal route-aware fallback walk instead. */
export function isChatOnlyFallbackModel(
	modelId: string,
	modelRouter: ModelRouter,
	db: Database,
): boolean {
	const modalities = modelModalitiesInCluster(modelId, modelRouter, db);
	return modalities.size === 1 && modalities.has("chat");
}

/**
 * Resolve the model hint for an omitted/"default" request (R-RT7, R-MC10).
 * A configured synced cluster role `routing.model_roles.default` is
 * authoritative: its target is returned as-is and resolved downstream through
 * the same literal-id → logical-model → cross-host route machinery as any
 * explicit hint, so a hub with no local backends reaches the remote routes for
 * that model, and an unavailable configured default surfaces as a resolution
 * error instead of silently switching to another model. The local
 * `model_backends.default` bootstrap applies only when the role is unset —
 * no roles row, malformed JSON, a non-object value, or a missing/empty/
 * non-string `default`.
 */
export function resolveDefaultModelId(db: Database, modelRouter: ModelRouter): string {
	const row = findClusterConfigValueByKey(db, ROUTING_MODEL_ROLES_KEY);
	if (row) {
		try {
			const roles: unknown = JSON.parse(row.value);
			if (roles && typeof roles === "object" && !Array.isArray(roles)) {
				const target = resolveModelRoleTarget(roles as ClusterModelRoles, "default");
				if (target !== null) return target;
			}
		} catch {
			// Malformed roles JSON — the role is unset; use the local bootstrap.
		}
	}
	return modelRouter.getDefaultId();
}

/**
 * Resolve the hint for an omitted/"default" DECISION request: the
 * `routing.model_roles.decision` target, or `"decision"` itself when unset so
 * resolution fails with an unknown-model error naming the missing role.
 */
function resolveDecisionRoleModelId(db: Database): string {
	const row = findClusterConfigValueByKey(db, ROUTING_MODEL_ROLES_KEY);
	if (row) {
		try {
			const roles: unknown = JSON.parse(row.value);
			if (roles && typeof roles === "object" && !Array.isArray(roles)) {
				const target = resolveModelRoleTarget(roles as ClusterModelRoles, "decision");
				if (target !== null) return target;
			}
		} catch {
			// Malformed roles JSON — the role is unset.
		}
	}
	return "decision";
}

/**
 * Resolve a hint that names a cluster role or operator-named alias to its target
 * logical model (§2.1, #281). The three reserved roles and arbitrary aliases are
 * the same mechanism (`routing.model_roles`: a name → logical model). This fires
 * ONLY when the hint is not itself a live id (literal precedence, R-exact-id): if
 * the hint already names a registered local backend or an advertised cluster
 * entry id, it is returned unchanged so an exact id always beats an alias of the
 * same name. A role/alias whose target is advertised nowhere resolves to that
 * (dead) target and fails downstream exactly as a direct dead hint would — the
 * dangling advisory is the operator's signal. Pins (`<name>@<RouteId>`) never
 * reach here; they carry an `@` and are handled on the raw hint.
 */
function resolveRoleAliasModelId(hint: string, modelRouter: ModelRouter, db: Database): string {
	// Literal precedence: a hint that is already a live id (local backend or any
	// advertised cluster entry) is never reinterpreted as a role/alias.
	if (modelRouter.tryGetBackend(hint)) return hint;
	if (modelModalitiesInCluster(hint, modelRouter, db).size > 0) return hint;

	const row = findClusterConfigValueByKey(db, ROUTING_MODEL_ROLES_KEY);
	if (!row) return hint;
	try {
		const roles = JSON.parse(row.value) as ClusterModelRoles;
		if (roles && typeof roles === "object") {
			const target = resolveModelRoleTarget(roles, hint);
			if (target !== null) return target;
		}
	} catch {
		// Malformed roles JSON — leave the hint untouched.
	}
	return hint;
}

/**
 * A remote resolution pinned to one already-selected host, or null when the
 * host advertises no `max_context` (no usable resolution can be built).
 */
function buildSingleRemoteResolution(
	host: EligibleHost,
	modelId: string,
): Extract<ModelResolution, { kind: "remote" }> | null {
	const max_context = host.capabilities?.max_context;
	if (max_context === undefined) return null;
	return {
		kind: "remote",
		hosts: [host],
		modelId,
		thinkingTool: host.thinkingMode === "tool",
		thinkingConfig: host.thinkingMode === "tool" ? { type: "disabled" } : undefined,
		maxOutputTokens: host.maxOutputTokens,
		reasoning: host.reasoning,
		max_context,
		...(host.turnMode === "external" ? { turnMode: "external" as const } : {}),
	};
}

/**
 * Resolve a hard `<name>@<RouteId>` route pin (§5.4) to a single route. Considers ONLY the pinned
 * `RouteId`: a local backend whose recorded RouteId matches, else the remote
 * host advertising it. Failover and substitution are disabled — if the pinned
 * route is not currently available the result is a typed error the caller
 * surfaces raw (no fallback to another route or model). When the pinned route
 * is gone entirely the error is permanent-shaped so the caller can report
 * "pinned route no longer exists" (§6.3).
 */
function resolvePinnedRoute(
	routeId: string,
	effectiveModelId: string,
	modelRouter: ModelRouter,
	db: Database,
	localSiteId: string,
	requirements: CapabilityRequirements,
): ModelResolution {
	// Local match: a registered backend whose recorded RouteId equals the pin.
	for (const id of modelRouter.listAllBackendIds()) {
		if (modelRouter.getRouteId(id) !== routeId) continue;
		const caps = modelRouter.getEffectiveCapabilities(id);
		if ((caps?.modality === "decision") !== (requirements.modality === "decision")) {
			return modalityMismatch(id, requirements);
		}
		if (turnModeExcludes(modelRouter.getTurnMode(id), requirements)) {
			return externalTurnMismatch(
				`Pinned route "${routeId}" runs whole turns in an external harness; ${externalExclusionReason(requirements, "it")}`,
				requirements,
			);
		}
		if (modelRouter.isNotReady(id)) {
			return {
				kind: "error",
				error: `Pinned route "${routeId}" is not ready yet (backend warming up)`,
				reason: "transient-unavailable",
			};
		}
		const backend = modelRouter.tryGetBackend(id);
		const resolution = backend ? buildLocalResolution(modelRouter, backend, id, false) : null;
		if (resolution) return resolution;
	}

	// Remote match: a non-stale host advertising exactly this RouteId for the model.
	// Matches through the logical model like every other remote lookup, so a pin
	// naming a logical model finds the expanded backend id its host advertises.
	const remote = findEligibleHostsByModel(
		db,
		effectiveModelId,
		localSiteId,
		{ modality: requirements.modality },
		{
			onlyRouteId: routeId,
			normalizeKey: normalizeModelKey,
		},
	);
	if (remote.ok) {
		const host = remote.hosts.find((h) => h.routeId === routeId);
		// The pinned lookup filters on modality only, so apply R-ET20 here.
		if (host && turnModeExcludes(host.turnMode, requirements)) {
			return externalTurnMismatch(
				`Pinned route "${routeId}" runs whole turns in an external harness; ${externalExclusionReason(requirements, "it")}`,
				requirements,
			);
		}
		const resolution = host ? buildSingleRemoteResolution(host, effectiveModelId) : null;
		if (resolution) return resolution;
	}
	const modalities = modelModalitiesInCluster(effectiveModelId, modelRouter, db, routeId);
	if (modalities.size > 0 && !modalities.has(requirements.modality ?? "chat")) {
		return modalityMismatch(effectiveModelId, requirements);
	}

	// Pinned route is not currently available. A pin disables failover, so this is
	// terminal for the caller. Distinguish "route gone from the whole cluster"
	// (permanent) from "momentarily unreachable" (retryable) using the drain/host
	// advertisement: if any host still advertises the RouteId it may return.
	const stillAdvertised = isRouteAdvertisedInCluster(routeId, modelRouter, db);
	// A pinned route a pending namespace lineup may still produce is not gone yet
	// (#667): keep the pin and wait for discovery instead of declaring it removed.
	const discoveryPending = !stillAdvertised && modelRouter.listPendingLineupIds().length > 0;
	if (discoveryPending) {
		return {
			kind: "error",
			error: `Pinned route "${routeId}" is not registered yet: model discovery is still running`,
			reason: "transient-unavailable",
		};
	}
	return {
		kind: "error",
		error: stillAdvertised
			? `Pinned route "${routeId}" is momentarily unavailable`
			: `Pinned route "${routeId}" no longer exists`,
		reason: stillAdvertised ? "transient-unavailable" : "unknown-model",
	};
}

/** True when any host (or the local router) advertises `routeId`, staleness-ignored. */
function isRouteAdvertisedInCluster(
	routeId: string,
	modelRouter: ModelRouter,
	db: Database,
): boolean {
	for (const id of modelRouter.listAllBackendIds()) {
		if (modelRouter.getRouteId(id) === routeId) return true;
	}
	const rows = listAllHostModels(db);
	for (const row of rows) {
		if (!row.models) continue;
		let rawModels: unknown;
		try {
			rawModels = JSON.parse(row.models);
		} catch {
			continue;
		}
		if (!Array.isArray(rawModels)) continue;
		for (const entry of rawModels) {
			if (entry && typeof entry === "object" && (entry as HostModelEntry).route_id === routeId) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Thread-sticky resolution (§5.3). Reads the thread's latest ok turn, builds the
 * set of currently-eligible routes for the requested model (local + remote,
 * drain-filtered), and reuses the prior route when it is still eligible and
 * within its cache window. Returns null to fall through to ranked selection.
 */
function resolveStickyForThread(
	threadId: string,
	effectiveModelId: string,
	modelRouter: ModelRouter,
	db: Database,
	localSiteId: string,
	requirements: CapabilityRequirements,
	nowMs: number,
	routeOrder: string[] | null,
	drained: ReadonlySet<string>,
	onStickyUnresolvable?: ResolveModelPrefs["onStickyUnresolvable"],
): ModelResolution | null {
	const prior = findLatestOkTurnRouteByThread(db, threadId);
	if (!prior?.route_id) return null;

	// §7.3 step 4 / R-RT20: after a refusal substitution the prior turn's route
	// belongs to the SUBSTITUTE (`prior.model_id`), not the requested model, so
	// the eligible pool must be built from the substitute's routes. A request can
	// name the original as its logical model or as a literal backend id.
	const requestedLogical = modelRouter.tryGetBackend(effectiveModelId)
		? modelRouter.getLogicalModel(effectiveModelId)
		: effectiveModelId;
	const inheritsSubstitution =
		prior.substituted_from !== null &&
		(prior.substituted_from === effectiveModelId || prior.substituted_from === requestedLogical) &&
		prior.model_id !== effectiveModelId;
	const poolModelId = inheritsSubstitution ? prior.model_id : effectiveModelId;
	const stickyRequestedModel = inheritsSubstitution
		? (prior.substituted_from as string)
		: effectiveModelId;
	// A substitute's operator route_order is its own, not the requested model's.
	// `route_order` keys on the logical model, while `prior.model_id` may be the
	// substitute's raw local backend id, so resolve its logical model first.
	const poolLogical =
		inheritsSubstitution && modelRouter.tryGetBackend(poolModelId)
			? modelRouter.getLogicalModel(poolModelId)
			: poolModelId;
	const poolRouteOrder = inheritsSubstitution ? loadRouteOrder(db, poolLogical) : routeOrder;

	// Build the eligible-route pool for the requested model and a RouteId -> TTL
	// lookup, spanning local backends and non-stale remote hosts (drain-filtered).
	// `drained` and `routeOrder` are the caller's single load (§5.2/§6.2).
	// Every pool entry carries the exact candidate it was admitted from, so the
	// sticky decision resolves the SAME candidate the eligibility check saw —
	// there is no second, differently-scoped lookup that can disagree with it.
	const eligible = new Set<string>();
	const ttlMsByRoute = new Map<string, number | null>();
	let localStickyRouteId: string | null = null;
	const remoteHostByRoute = new Map<string, EligibleHost>();

	// Local: the requested backend id, when registered, ready, HEALTHY (not in
	// backoff OR half_open), not drained, and meeting the turn's capability
	// requirements. A half_open route is deliberately excluded from the sticky
	// pool (#285, R-RT12): a warm sticky thread must never be used as the trial —
	// only a new/cold-cache thread may trial it, which it does via the ranked
	// first-resolution path below where isRateLimited (backoff-only) gates.
	const localBackend = modelRouter.tryGetBackend(poolModelId);
	if (
		localBackend &&
		!modelRouter.isNotReady(poolModelId) &&
		modelRouter.isHealthyForSticky(poolModelId)
	) {
		const localRouteId = modelRouter.getRouteId(poolModelId);
		const caps = modelRouter.getEffectiveCapabilities(poolModelId);
		const meets =
			caps &&
			getUnmetCapabilities(caps, requirements).length === 0 &&
			// R-ET20: a thread never sticks to an external route for caller-run tools.
			!turnModeExcludes(modelRouter.getTurnMode(poolModelId), requirements);
		if (localRouteId && !drained.has(localRouteId) && meets) {
			eligible.add(localRouteId);
			localStickyRouteId = localRouteId;
			ttlMsByRoute.set(localRouteId, cacheTtlToMs(modelRouter.getCacheTtl(poolModelId)));
		}
	}

	// Remote: non-stale hosts advertising the model, drain-filtered by the finder.
	const remote = findEligibleHostsByModel(db, poolModelId, localSiteId, requirements, {
		routeOrder: poolRouteOrder,
		drainedRouteIds: drained,
		normalizeKey: normalizeModelKey,
	});
	if (remote.ok) {
		for (const host of remote.hosts) {
			// A host advertising no max_context cannot be resolved to, so it is
			// not a sticky candidate either.
			if (host.routeId && host.capabilities?.max_context !== undefined) {
				eligible.add(host.routeId);
				if (!remoteHostByRoute.has(host.routeId)) remoteHostByRoute.set(host.routeId, host);
				// Remote hosts advertise cache_ttl via the HostModelEntry; the finder
				// does not surface it here, so fall back to the 5m floor (null).
				if (!ttlMsByRoute.has(host.routeId)) ttlMsByRoute.set(host.routeId, null);
			}
		}
	}

	const decision = resolveStickyRoute({
		priorTurn: {
			modelId: prior.model_id,
			routeId: prior.route_id,
			substitutedFrom: prior.substituted_from,
			createdAt: prior.created_at,
		},
		requestedModel: stickyRequestedModel,
		eligibleRouteIds: eligible,
		// Effective cache window (R-MC16): prefer the window measured from this
		// route's turn history on the serving host; fall back to the lifetime the
		// route last requested (its configured/advertised cache_ttl) when no history
		// exists. The measured window is read only for the local route — remote
		// routes carry no local history to measure from and keep their TTL fallback.
		cacheWindowMsByRoute: (routeId) =>
			computeEffectiveCacheWindowMs(db, routeId, { nowIso: new Date(nowMs).toISOString() }) ??
			ttlMsByRoute.get(routeId) ??
			null,
		nowMs,
	});
	if (decision.kind !== "sticky") return null;

	// The sticky route is eligible — resolve it from the candidate the pool
	// admitted. Stickiness never disables failover: if the route cannot be turned
	// into a resolution, return null so ranked resolution runs for the REQUESTED
	// model. A sticky route is never an error and never a wait.
	const resolved = resolveStickyCandidate(
		decision.routeId,
		poolModelId,
		modelRouter,
		localStickyRouteId,
		remoteHostByRoute,
	);
	if (!resolved) {
		onStickyUnresolvable?.({ routeId: decision.routeId, modelId: poolModelId });
		return null;
	}
	if (!inheritsSubstitution) return resolved;
	return { ...resolved, substitutedFrom: stickyRequestedModel };
}

/** Build the resolution for a sticky route from the pool's admitted candidate, or null. */
function resolveStickyCandidate(
	routeId: string,
	poolModelId: string,
	modelRouter: ModelRouter,
	localStickyRouteId: string | null,
	remoteHostByRoute: ReadonlyMap<string, EligibleHost>,
): Extract<ModelResolution, { kind: "local" | "remote" }> | null {
	if (routeId === localStickyRouteId) {
		const backend = modelRouter.tryGetBackend(poolModelId);
		return backend ? buildLocalResolution(modelRouter, backend, poolModelId, false) : null;
	}
	const host = remoteHostByRoute.get(routeId);
	return host ? buildSingleRemoteResolution(host, poolModelId) : null;
}

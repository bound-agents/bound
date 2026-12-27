/**
 * Agent-side decision-model dispatch (`decide()`): resolve a decision route,
 * run it locally or relay it to a peer advertising the route, settle route
 * health, record the call in `turns`, and emit an OTel span.
 *
 * Decision models answer typed questions (`noul` / `choice` / `score`) over one
 * shared `state` and bill input tokens only, so every recorded decision turn
 * carries `tokens_out: 0` and an input-only `cost_usd` / `cost_breakdown`.
 */

import type { Database } from "bun:sqlite";
import { recordTurn } from "@bound/core";
import type { DecisionParams, DecisionResult, LLMBackend, ModelRouter } from "@bound/llm";
import { LLMRefusalError } from "@bound/llm";
import { classifyRouteError, getLlmRetryAfterMs } from "@bound/loop";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import {
	type ModelResolution,
	openRouteRequest,
	resolveModel,
	waitForModelResolution,
} from "./model-resolution";
import { createRelayBackend } from "./relay-backend";
import type { TopologyRole } from "./topology";
import { type BackendPricing, resolveTurnCost } from "./turn-pricing";

/** Default per-host relay timeout for a relayed decision call. */
const DEFAULT_DECISION_TIMEOUT_MS = 120_000;

export interface DecisionDispatchDeps {
	db: Database;
	modelRouter: ModelRouter;
	siteId: string;
	eventBus: TypedEventEmitter;
	logger: Logger;
	topologyRole?: TopologyRole;
	/** This host's configured backends, for explicit operator pricing. */
	backends?: BackendPricing[];
}

export interface DecisionRequest extends Omit<DecisionParams, "model"> {
	/**
	 * Decision model hint: an exact backend id, a logical model, or a
	 * `routing.model_roles` role/alias. Omitted or `"default"` resolves the
	 * `decision` role.
	 */
	model?: string;
	threadId: string;
	taskId?: string;
	/** Per-host relay timeout (ms) when the route is remote. */
	timeoutMs?: number;
	/**
	 * Bounded wait (ms) for a known model whose every route is momentarily
	 * unavailable (`transient-unavailable`: backoff, a taken half-open trial
	 * slot, a warming backend). Omitted or 0 fails immediately. `signal` ends
	 * the wait early.
	 */
	waitForRouteMs?: number;
}

export interface DecisionOutcome extends DecisionResult {
	/** Router id (local) or advertised model id (remote) that served the call. */
	modelId: string;
	routeId: string | null;
	kind: "local" | "remote";
}

type Dispatchable = Extract<ModelResolution, { kind: "local" | "remote" }>;

/** Resolve a decision route; throws an `Error` carrying the resolution message on failure. */
async function resolveDecisionModel(
	deps: Pick<DecisionDispatchDeps, "db" | "modelRouter" | "siteId">,
	model: string | undefined,
	threadId?: string,
	wait?: { timeoutMs: number; signal?: AbortSignal },
): Promise<Dispatchable> {
	const resolve = () =>
		resolveModel(
			model,
			deps.modelRouter,
			deps.db,
			deps.siteId,
			{ modality: "decision" },
			{ ...(threadId !== undefined && { threadId }), claimTrial: true },
		);
	let resolution = resolve();
	if (
		resolution.kind === "error" &&
		resolution.reason === "transient-unavailable" &&
		wait !== undefined &&
		wait.timeoutMs > 0
	) {
		resolution = await waitForModelResolution({
			initial: resolution,
			resolve,
			timeoutMs: wait.timeoutMs,
			...(wait.signal && { signal: wait.signal }),
		});
	}
	if (resolution.kind === "error") {
		throw new Error(
			`decision model "${model ?? "decision"}" failed to resolve: ${resolution.error}`,
		);
	}
	return resolution;
}

function routeKeyFor(resolution: Dispatchable): string | null {
	if (resolution.kind === "local") return resolution.modelId;
	return resolution.trialRouteKey ?? null;
}

/**
 * Run one decision call end to end. Route health settles exactly like a chat
 * turn: a claimed half-open trial records success or a classified failure, and
 * an abort or refusal releases the slot without touching health.
 */
export async function runDecision(
	deps: DecisionDispatchDeps,
	request: DecisionRequest,
): Promise<DecisionOutcome> {
	const resolution = await resolveDecisionModel(
		deps,
		request.model,
		request.threadId,
		request.waitForRouteMs !== undefined
			? {
					timeoutMs: request.waitForRouteMs,
					...(request.signal && { signal: request.signal }),
				}
			: undefined,
	);
	const routeId =
		resolution.kind === "local"
			? deps.modelRouter.getRouteId(resolution.modelId)
			: (resolution.hosts[0]?.routeId ?? null);
	const backend: LLMBackend =
		resolution.kind === "local"
			? resolution.backend
			: createRelayBackend(
					{
						db: deps.db,
						eventBus: deps.eventBus,
						siteId: deps.siteId,
						logger: deps.logger,
						...(deps.topologyRole !== undefined && { topologyRole: deps.topologyRole }),
					},
					resolution.hosts,
					resolution.modelId,
					request.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS,
				);
	const trialKey = resolution.trialClaimed ? routeKeyFor(resolution) : null;
	const routeRequest = openRouteRequest(deps.modelRouter, resolution);
	const tracer = trace.getTracer("bound.agent");
	const span = tracer.startSpan(
		resolution.kind === "local" ? "llm.decision.request" : "llm.decision.relay",
		{
			attributes: {
				"llm.model": resolution.modelId,
				"llm.modality": "decision",
				"llm.route.kind": resolution.kind,
				...(routeId && { "llm.route.id": routeId }),
			},
		},
	);
	const createdAt = new Date().toISOString();
	let settled = false;
	try {
		if (typeof backend.decide !== "function") {
			throw new Error(`Model "${resolution.modelId}" has no decide() support on this host`);
		}
		const result = await backend.decide({
			// A local backend receives no model override (its own configured id is
			// the provider id); the relay carrier names the advertised model.
			threadId: request.threadId,
			state: request.state,
			questions: request.questions,
			...(request.signal && { signal: request.signal }),
		});
		if (trialKey) {
			routeRequest.recordRouteSuccess(trialKey);
			settled = true;
		}
		const priced = priceDecision(deps, resolution, result);
		recordTurn(
			deps.db,
			{
				thread_id: request.threadId,
				...(request.taskId !== undefined && { task_id: request.taskId }),
				model_id: resolution.modelId,
				tokens_in: result.usage.input_tokens,
				tokens_out: 0,
				tokens_cache_write: result.usage.cache_write_tokens,
				tokens_cache_read: result.usage.cache_read_tokens,
				cost_usd: priced.cost,
				cost_breakdown: priced.breakdown,
				route_id: routeId,
				created_at: createdAt,
				status: "ok",
			},
			deps.siteId,
		);
		span.setAttribute("llm.usage.input_tokens", result.usage.input_tokens);
		if (priced.cost !== null) span.setAttribute("llm.cost_usd", priced.cost);
		span.setStatus({ code: SpanStatusCode.OK });
		return {
			...result,
			...(priced.cost !== null && { cost_usd: priced.cost }),
			modelId: resolution.modelId,
			routeId,
			kind: resolution.kind,
		};
	} catch (err) {
		const error = err instanceof Error ? err : new Error(String(err));
		span.recordException(error);
		span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
		const aborted = request.signal?.aborted === true || error.name === "AbortError";
		const errorKind = classifyRouteError(err);
		if (
			trialKey &&
			!aborted &&
			!(err instanceof LLMRefusalError) &&
			errorKind !== "payload_too_large"
		) {
			routeRequest.recordRouteFailure(trialKey, {
				errorKind,
				retryAfterMs: getLlmRetryAfterMs(err),
			});
			settled = true;
		}
		recordTurn(
			deps.db,
			{
				thread_id: request.threadId,
				...(request.taskId !== undefined && { task_id: request.taskId }),
				model_id: resolution.modelId,
				tokens_in: 0,
				tokens_out: 0,
				tokens_cache_write: null,
				tokens_cache_read: null,
				cost_usd: null,
				route_id: routeId,
				created_at: createdAt,
				status: aborted ? "aborted" : "error",
			},
			deps.siteId,
		);
		throw err;
	} finally {
		if (!settled) routeRequest.releaseRouteTrial();
		span.end();
	}
}

/**
 * Input-only price for a decision call. A relayed result already carries the
 * executing host's authoritative cost (and source); a local one is priced here
 * under the shared precedence rule with `outputTokens: 0`.
 */
function priceDecision(
	deps: DecisionDispatchDeps,
	resolution: Dispatchable,
	result: DecisionResult,
): {
	cost: number | null;
	breakdown: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		source?: string;
	} | null;
} {
	if (resolution.kind === "remote") {
		const source = result.pricing_source;
		const breakdown = result.cost_breakdown
			? { ...result.cost_breakdown, ...(source !== undefined && { source }) }
			: source !== undefined
				? { source }
				: null;
		return { cost: result.cost_usd ?? null, breakdown };
	}
	const catalogPricing = deps.modelRouter.getResolvedPricing(resolution.modelId);
	const resolved = resolveTurnCost({
		modelId: resolution.modelId,
		usage: {
			inputTokens: result.usage.input_tokens,
			outputTokens: 0,
			cacheReadTokens: result.usage.cache_read_tokens,
			cacheWriteTokens: result.usage.cache_write_tokens,
			cacheWrite1hTokens: null,
		},
		backends: deps.backends ?? [],
		providerCostUsd: result.cost_usd,
		providerBreakdown: result.cost_breakdown ?? null,
		catalogPricing: catalogPricing?.pricing,
		catalogPricingSource: catalogPricing?.source,
	});
	const source = resolved.source !== "unknown" ? resolved.source : undefined;
	const breakdown = resolved.breakdown
		? { ...resolved.breakdown, ...(source !== undefined && { source }) }
		: source !== undefined
			? { source }
			: null;
	return { cost: resolved.cost, breakdown };
}

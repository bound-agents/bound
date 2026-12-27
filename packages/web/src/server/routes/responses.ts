import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	createRelayInferenceStream,
	getRelayAttemptInfo,
	openRouteRequest,
	priceTurn,
	relayHostRouteKey,
	resolveModel,
	withRouteTrialSettlement,
} from "@bound/agent";
import { type ApiUsageSource, recordApiUsage, resolveRelayConfig } from "@bound/core";
import type {
	ContentBlock,
	InferenceRequestPayload,
	LLMMessage,
	ModelRouter,
	StreamChunk,
	ToolDefinition,
} from "@bound/llm";
import {
	isContextLengthText,
	isModelOutputChunk,
	isModelRouteUnavailableError,
	LLMError,
	LLMRefusalError,
} from "@bound/llm";
import type { ContextSegment, Logger, TypedEventEmitter } from "@bound/shared";
import { createLogger, formatError } from "@bound/shared";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { BackendPricing } from "./metrics.js";

/**
 * POST /v1/responses — OpenAI Responses-API-compatible inference over HTTP.
 *
 * Speaks the OpenAI Responses wire format at both boundaries so arbitrary
 * applications (OpenAI SDKs, LangChain's Responses adapter, etc.) can point at
 * a bound host and drive any model the cluster can resolve — local backends
 * directly, remote cluster models via the relay, same path the agent loop
 * uses. It does NOT go through context assembly, tool execution, or the agent
 * loop: it's a thin translation shim over `resolveModel()` + `backend.chat()`.
 *
 * REQUEST (subset of the Responses schema that maps onto bound's inputs):
 *   - `model` (optional → router default)
 *   - `input`: string, OR an array of input items. Message items carry
 *       { role, content } (content string or parts array of
 *       { type: "input_text" | "output_text" | "text", text });
 *       function_call items carry { type, call_id, name, arguments };
 *       function_call_output items carry { type, call_id, output };
 *       reasoning items carry { type, summary, encrypted_content? } and are
 *       re-attached to the assistant turn that follows them.
 *   - `instructions` → system prompt
 *   - `tools`: Responses-flat function tools
 *       ({ type: "function", name, description?, parameters }) → ToolDefinition
 *   - `reasoning.effort` → effort
 *   - `max_output_tokens` → max_tokens
 *   - `temperature`
 *   - `stream`: boolean — SSE event stream when true, single JSON Response when false.
 * Unrecognized fields are ignored (forward-compatible with richer clients).
 *
 * AUTH: none. Localhost-only via the Host-header (DNS-rebinding) middleware,
 * same as every other route. A bearer token, if the client sends one, is
 * accepted and ignored so OpenAI SDKs that require an API key still work.
 *
 * STREAM (stream:true) — SSE events matching the Responses streaming contract,
 * each `event: <type>` + `data: <json>` with a monotonic `sequence_number`:
 *   response.created → response.in_progress
 *   → (reasoning)     output_item.added(reasoning)
 *                     → response.reasoning_summary_text.delta*
 *                     → response.reasoning_summary_text.done → output_item.done
 *   → (text)          output_item.added → content_part.added
 *                     → response.output_text.delta* → response.output_text.done
 *                     → content_part.done → output_item.done
 *   → (tool call)     output_item.added(function_call)
 *                     → response.function_call_arguments.delta*
 *                     → response.function_call_arguments.done → output_item.done
 *   → response.completed  (or response.failed on a stream error)
 *
 * NON-STREAM (stream:false | omitted) — a single `Response` object with a
 * fully-populated `output` array and `usage`.
 *
 * USAGE (#615): every call records one `api_usage` row (never `turns`) with its
 * token usage and cost, priced through `priceTurn()`, tagged with `source`
 * (`http` for the web port, `bms` for the internal listener behind
 * `http://bound`). A failed call records `status: "error"`, a cancelled one
 * `"aborted"`.
 */
export interface ResponsesUsageOptions {
	/** Which surface this route is mounted on. Default `http`. */
	source?: ApiUsageSource;
	/** Per-backend pricing (config `price_per_m_*`), read per call when a getter. */
	backends?: BackendPricing[] | (() => BackendPricing[]);
}

export function createResponsesRoutes(
	db: Database,
	modelRouter: ModelRouter | null,
	eventBus: TypedEventEmitter,
	siteId: string,
	logger?: Logger,
	topologyRole?: "hub" | "spoke",
	inferenceTimeoutMs: number = resolveRelayConfig(undefined).inference_timeout_ms,
	usageOptions: ResponsesUsageOptions = {},
	wait: typeof waitForRetry = waitForRetry,
) {
	const log = logger ?? createLogger("web", "responses");
	const usageSource: ApiUsageSource = usageOptions.source ?? "http";
	const readBackends = (): BackendPricing[] => {
		const backends = usageOptions.backends;
		return (typeof backends === "function" ? backends() : backends) ?? [];
	};
	const app = new Hono().post("/", async (c) => {
		if (!modelRouter) {
			return c.json(errorObject("No model router configured on this host", "server_error"), 503);
		}

		let body: ResponsesRequestBody;
		try {
			body = await c.req.json();
		} catch {
			return c.json(errorObject("Invalid JSON body", "invalid_request_error"), 400);
		}

		// Stateless endpoint: no server-side response store, so server-side
		// conversation chaining can't be honored. A client that opted into it
		// (previous_response_id / conversation) must instead re-send full history
		// in `input` under store:false — the default pattern for Codex and OpenCode.
		// Reject explicitly rather than silently dropping prior-turn context.
		if (body.previous_response_id || body.conversation) {
			return c.json(
				errorObject(
					"This endpoint is stateless: server-side conversation state (previous_response_id / conversation) is not supported. Send the full conversation in 'input' instead.",
					"invalid_request_error",
				),
				400,
			);
		}

		let messages: LLMMessage[];
		try {
			messages = inputToMessages(body.input);
		} catch (err) {
			return c.json(
				errorObject(
					err instanceof Error ? err.message : "Invalid 'input' field",
					"invalid_request_error",
				),
				400,
			);
		}
		if (messages.length === 0) {
			return c.json(errorObject("Missing or empty 'input' field", "invalid_request_error"), 400);
		}

		const system = body.instructions;
		const tools = responsesToolsToDefinitions(body.tools);
		const effort = body.reasoning?.effort;
		const requestedMaxTokens = body.max_output_tokens;
		const temperature = body.temperature;
		const topP = body.top_p;
		// Responses tool_choice wire shape → AI-SDK-neutral ChatParams.tool_choice.
		// Only forwarded to the driver when tools are actually present.
		const toolChoice = tools ? responsesToolChoiceToChatParam(body.tool_choice) : undefined;
		// Echoed back on the Response object / final event so strict SDK parsers
		// (which mark these non-optional) don't reject. tool_choice defaults to
		// "auto"; we don't yet forward it to the driver (follow-up), so echo the
		// requested value if present, else the default. parallel_tool_calls is
		// likewise not yet forwarded; echo the request or the API default (true).
		const echo: ResponseEcho = {
			tools: body.tools ?? [],
			toolChoice: body.tool_choice ?? "auto",
			parallelToolCalls: body.parallel_tool_calls ?? true,
		};

		// resolveModel checks local backends first, then remote hosts.
		// Handles "default"/undefined → default model, same as the agent loop.
		const resolution = resolveModel(body.model || undefined, modelRouter, db, siteId, undefined, {
			claimTrial: true,
		});
		if (resolution.kind === "error") {
			const status =
				resolution.reason === "unknown-model"
					? 404
					: resolution.reason === "capability-mismatch"
						? 400
						: 503;
			if (status === 503 && resolution.earliestRecovery !== undefined) {
				const waitMs = Math.max(0, resolution.earliestRecovery - Date.now());
				c.header("Retry-After", String(Math.ceil(waitMs / 1000)));
			}
			return c.json(
				errorObject(
					`Model '${body.model || modelRouter.getDefaultId()}' unavailable: ${resolution.error}`,
					status === 503 ? "server_error" : "invalid_request_error",
				),
				status,
			);
		}

		const modelId = resolution.modelId;
		// The Responses API is stateless, so one HTTP request is one provider session.
		const providerSessionId = `responses-${randomUUID()}`;
		// The route currently serving this request. A route that cannot serve the
		// model (#651) is swapped for the next route of the same logical model.
		let current = resolution;
		const routeKeyOf = (route: typeof current) =>
			route.kind === "local" ? route.modelId : relayHostRouteKey(route.hosts[0]);
		// This request's claim on the route's health, including a trial claimed just now.
		let routeRequest = openRouteRequest(modelRouter, current);
		// A rejected credential was replaced, so the failure no longer counts.
		let refreshed = false;
		// `messages` as well as the body: tool arguments are escaped JSON in the body.
		const callerNamesRetention = () =>
			/data retention mode/i.test(JSON.stringify([body, messages]));
		const failedRouteIds = new Set<string>();

		const createStream = (): AsyncIterable<StreamChunk> => {
			const active = current;
			if (active.kind === "local") {
				const thinking = active.thinkingConfig;
				const localEffort = effort ?? active.effort;
				const maxOutputCap = active.maxOutputTokens;
				const max_tokens = requestedMaxTokens
					? maxOutputCap
						? Math.min(requestedMaxTokens, maxOutputCap)
						: requestedMaxTokens
					: maxOutputCap;

				return active.backend.chat({
					threadId: providerSessionId,
					messages,
					tools,
					system,
					max_tokens,
					temperature,
					top_p: topP,
					tool_choice: toolChoice,
					thinking,
					effort: localEffort,
					cache_ttl: active.cacheTtl,
					// No resolveFileRef: input items are never file_refs, and this stateless
					// route has no thread whose user could own one (#865).
					signal: c.req.raw.signal,
				});
			}
			// Remote: relay through the cluster to a host that has this model.
			const segments: ContextSegment[] = messages.map((msg) => ({
				kind: "inline",
				message: msg,
			}));
			const payload: InferenceRequestPayload = {
				threadId: providerSessionId,
				model: active.modelId,
				segments,
				nowMs: Date.now(),
				tools,
				top_p: topP,
				tool_choice: toolChoice,
				system,
				max_tokens: requestedMaxTokens,
				temperature,
				effort,
				timeout_ms: inferenceTimeoutMs,
			};
			log.info("RESPONSES_RELAY: starting", {
				model: active.modelId,
				hosts: active.hosts.map((h) => h.host_name),
			});
			return createRelayInferenceStream(
				{ db, eventBus, siteId, logger: log, topologyRole },
				payload,
				active.hosts,
				c.req.raw.signal,
			);
		};

		/**
		 * Whether the current route may get the same request again (#997, #1000). A
		 * claimed half-open trial is one request. A local route gets a retry only while
		 * it is healthy: one that is cooling down waits for its trial, and one past its
		 * backoff belongs to the request that claims it. A remote route's executor
		 * keeps its own health, so only a trial or a stated reset stops a retry there.
		 */
		const mayRetryRoute = (): boolean => {
			if (current.trialClaimed === true) return false;
			if (current.kind === "local") {
				return modelRouter.getRouteHealthState(current.modelId).status === "healthy";
			}
			const state = modelRouter.getRouteHealthState(relayHostRouteKey(current.hosts[0]));
			return state.status === "healthy" || (state.status === "backoff" && !state.reset_backed);
		};

		/**
		 * Settle the current route once, after its last retry (#1000), by the agent
		 * loop's rules in `withRouteTrialSettlement`. Differences from the loop:
		 * - Only a failure the route is to blame for counts. A request the provider or
		 *   the SDK rejects does not, since the caller could otherwise block the model
		 *   for everyone, and neither does an error nobody can be blamed for.
		 * Whether the outcome still counts is `RouteRequest`'s rule, as in the loop.
		 */
		const withRouteSettlement = (
			attempts: AsyncIterable<StreamChunk>,
		): AsyncIterable<StreamChunk> => {
			const active = current;
			const signal = c.req.raw.signal;
			const routeKey = routeKeyOf(active);
			let lastError: unknown;
			async function* observed(): AsyncIterable<StreamChunk> {
				try {
					yield* attempts;
				} catch (err) {
					lastError = err;
					throw err;
				}
			}
			const recordFailure = (
				key: string,
				info: Parameters<ModelRouter["recordRouteFailure"]>[1],
				error: unknown,
			) => {
				if (!isRouteFault(error, info.errorKind)) return;
				// This class rests on wording alone, which a provider may only be quoting.
				if (info.errorKind === "model_unavailable" && callerNamesRetention()) return;
				routeRequest.recordRouteFailure(key, info);
			};
			return withRouteTrialSettlement(
				observed(),
				{
					releaseRouteTrial: () => routeRequest.releaseRouteTrial(),
					recordRouteSuccess: () => {
						// With several hosts the relay does not say which one served, so the
						// trial is only released.
						const isKnown = active.kind === "local" || active.hosts.length === 1;
						if (isKnown) routeRequest.recordRouteSuccess(routeKey);
						routeRequest.releaseRouteTrial();
					},
					recordRouteFailure: (_key, info) => {
						if (active.kind === "local") {
							if (!refreshed) recordFailure(routeKey, info, lastError);
						} else {
							for (const outcome of getRelayAttemptInfo(lastError)?.outcomes ?? []) {
								if (outcome.delivered || outcome.errorKind === "payload_too_large") continue;
								recordFailure(outcome.routeKey, outcome, outcome.error);
							}
						}
						// Frees a claimed trial that recorded nothing; otherwise a no-op.
						routeRequest.releaseRouteTrial();
					},
				},
				routeKey,
				{ signal },
			);
		};

		/**
		 * Replace a rejected credential (#1003). True when the same request may go out
		 * once more: never after output, and not on a claimed trial, which stays one
		 * request. There the next request uses the new credential.
		 */
		const refreshCredential = async (hasOutput: boolean): Promise<boolean> => {
			const { signal } = c.req.raw;
			refreshed = await routeRequest.refreshAuth(signal);
			if (!refreshed || hasOutput || signal.aborted || !mayRetryRoute()) return false;
			// From here the retry's own outcome counts.
			refreshed = false;
			return true;
		};

		/**
		 * Move the request to the next route for the same logical model after the
		 * current route reported it cannot serve the model (#651). The settlement has
		 * already recorded the failure (cooled down at the backoff ceiling), so later
		 * requests skip it. Returns false when no other route remains.
		 */
		const failOverUnavailableRoute = (error: unknown): boolean => {
			const failed = current;
			// Remote: a provider rejection ends the relay on the first host it reaches,
			// so only the routes the relay actually dispatched to failed. Untried
			// remote routes stay healthy and eligible for the re-resolution.
			const keys =
				failed.kind === "local"
					? [failed.modelId]
					: (getRelayAttemptInfo(error)?.attemptedRouteKeys ??
						failed.hosts.slice(0, 1).map(relayHostRouteKey));
			for (const key of keys) {
				failedRouteIds.add(key);
				const routeId = failed.kind === "local" ? modelRouter.getRouteId(key) : null;
				if (routeId) failedRouteIds.add(routeId);
			}
			const next = resolveModel(body.model || undefined, modelRouter, db, siteId, undefined, {
				claimTrial: true,
				excludeRouteIds: new Set(failedRouteIds),
				sameLogicalModelOnly: true,
			});
			if (next.kind === "error") return false;
			const repeats =
				next.kind === "local"
					? failedRouteIds.has(next.modelId)
					: next.hosts.every((host) => failedRouteIds.has(relayHostRouteKey(host)));
			if (repeats) {
				// The discarded re-resolution may have claimed a half-open trial slot.
				if (next.kind === "local" && next.trialClaimed) modelRouter.releaseRouteTrial(next.modelId);
				if (next.kind === "remote" && next.trialClaimed && next.trialRouteKey) {
					modelRouter.releaseRouteTrial(next.trialRouteKey);
				}
				return false;
			}
			log.warn("RESPONSES: route cannot serve the model, failing over", {
				from: keys,
				to: next.kind === "local" ? next.modelId : next.hosts.map((h) => h.host_name),
				error: formatError(error),
			});
			current = next;
			routeRequest = openRouteRequest(modelRouter, next);
			refreshed = false;
			return true;
		};

		// Log every terminal failure with request-size context. Without this the
		// only trace of a rejected request was the client's error text: a
		// "prompt is too long" left nothing in bound.log to compare the provider's
		// token count against what the caller actually sent.
		const stream = withFailureLog(
			withUnavailableRouteFailover(
				() =>
					withRouteSettlement(
						withTransientRetry(createStream, {
							maxRetries: RESPONSES_MAX_TRANSIENT_RETRIES,
							mayRetry: mayRetryRoute,
							refreshCredential,
							describeRoute: () =>
								current.kind === "local"
									? { model: current.modelId }
									: { model: current.modelId, hosts: current.hosts.map((h) => h.host_name) },
							signal: c.req.raw.signal,
							wait,
							log,
						}),
					),
				failOverUnavailableRoute,
			),
			log,
			{
				model: modelId,
				kind: resolution.kind,
				stream: body.stream === true,
				inputItems: Array.isArray(body.input) ? body.input.length : 1,
				messages: messages.length,
				inputChars: JSON.stringify(body.input ?? "").length,
				instructionsChars: system?.length ?? 0,
				tools: tools?.length ?? 0,
			},
		);
		const recorded = withUsageRecording(stream, c.req.raw.signal, (end) => {
			const served = current;
			const servedModelId = served.modelId;
			const remoteHost = served.kind === "remote" ? served.hosts[0] : undefined;
			const done = end.done;
			const usage = {
				inputTokens: done?.usage.input_tokens ?? 0,
				outputTokens: done?.usage.output_tokens ?? 0,
				cacheReadTokens: done?.usage.cache_read_tokens ?? null,
				cacheWriteTokens: done?.usage.cache_write_tokens ?? null,
				cacheWrite1hTokens: done?.usage.cache_write_1h_tokens ?? null,
				...(done?.usage.cache_write_split && {
					cacheWriteSplit: done.usage.cache_write_split,
				}),
				...(done?.usage.cache_write_default_lifetime && {
					cacheWriteDefaultLifetime: done.usage.cache_write_default_lifetime,
				}),
			};
			const catalog =
				served.kind === "local" ? modelRouter.getResolvedPricing(servedModelId) : undefined;
			const priced = done
				? priceTurn({
						modelId: servedModelId,
						usage,
						backends: readBackends(),
						providerCostUsd: done.cost_usd,
						providerBreakdown: done.cost_breakdown ?? null,
						catalogPricing: catalog?.pricing,
						catalogPricingSource: catalog?.source,
						...(served.kind === "remote" && {
							relayed: {
								costUsd: done.cost_usd,
								breakdown: done.cost_breakdown,
								source: done.pricing_source,
							},
						}),
					})
				: { cost: null, breakdown: null };
			try {
				recordApiUsage(
					db,
					{
						endpoint: "/v1/responses",
						source: usageSource,
						model_id: servedModelId,
						route_id:
							served.kind === "local"
								? (modelRouter.getRouteId(servedModelId) ?? null)
								: (remoteHost?.routeId ?? null),
						relay_target: remoteHost?.site_id ?? null,
						relay_latency_ms: remoteHost ? end.elapsedMs : null,
						tokens_in: usage.inputTokens,
						tokens_out: usage.outputTokens,
						tokens_cache_read: usage.cacheReadTokens,
						tokens_cache_write: usage.cacheWriteTokens,
						cost_usd: priced.cost,
						cost_breakdown: priced.breakdown,
						status: end.status,
						created_at: end.startedAt,
					},
					siteId,
				);
			} catch (error) {
				log.warn("RESPONSES_USAGE: failed to record api_usage", {
					model: modelId,
					error: formatError(error),
				});
			}
		});

		if (body.stream) {
			return streamSSE(c, async (sse) => {
				const emitter = new SseEmitter(sse, modelId, echo);
				await emitter.run(recorded);
			});
		}

		// Non-streaming: collect the full stream, then serialize one Response object.
		try {
			const collected = await collectResponse(recorded, modelId, echo);
			return c.json(collected);
		} catch (err) {
			const failure = describeFailure(err);
			if (failure.retryAfterSeconds !== undefined) {
				c.header("Retry-After", String(failure.retryAfterSeconds));
			}
			return c.json(errorObject(failure.message, failure.type, failure.code), failure.status);
		}
	});

	return app;
}

interface ResponsesRequestBody {
	model?: string;
	input?: ResponsesInput;
	instructions?: string;
	tools?: ResponsesTool[];
	reasoning?: { effort?: string };
	max_output_tokens?: number;
	temperature?: number;
	stream?: boolean;
	top_p?: number;
	tool_choice?: unknown;
	parallel_tool_calls?: boolean;
	// Stateless endpoint rejects these (see route body).
	previous_response_id?: string;
	conversation?: unknown;
}

type ResponsesInput = string | ResponsesInputItem[];

interface ResponsesInputItem {
	role?: "user" | "assistant" | "system" | "developer";
	content?: string | ResponsesContentPart[];
	type?: string;
	// function_call items: { type: "function_call", call_id, name, arguments }
	call_id?: string;
	name?: string;
	arguments?: string;
	// function_call_output items: { type: "function_call_output", call_id, output }.
	// `output` is a string OR an array of input_text / input_image / input_file
	// parts (screenshots, file reads) — the same part vocabulary as message content.
	output?: string | ResponsesContentPart[];
	// reasoning items: { type: "reasoning", id, summary: [{ type: "summary_text",
	// text }], encrypted_content? } — summary text + provider-encrypted state.
	summary?: Array<{ type?: string; text?: string }>;
	encrypted_content?: string;
}

interface ResponsesContentPart {
	type?: string;
	// input_text / output_text / text
	text?: string;
	// input_image: a `data:<mime>;base64,<...>` URL or an http(s) URL.
	image_url?: string | { url?: string; detail?: string };
	// input_file: `file_data` is a `data:<mime>;base64,<...>` URL; `filename`
	// names it. file_id / file_url reference an external store we don't have.
	file_data?: string;
	filename?: string;
	file_id?: string;
	file_url?: string;
}

interface ResponsesTool {
	type?: string;
	name?: string;
	description?: string;
	parameters?: Record<string, unknown>;
}

/**
 * Translate a Responses `input` into bound `LLMMessage[]`. A bare string is a
 * single user turn. An item array maps each item by its `type`:
 *
 *  - Message items ({ role, content }) → bound LLMMessage with the mapped
 *    role. Content is either a string (→ text) or a parts array. Text parts
 *    (input_text / output_text / text) become text; `input_image` and
 *    `input_file` parts with inline `data:` payloads become image / document
 *    ContentBlocks. Parts that reference an external store (file_id /
 *    file_url / an http image_url) are dropped with a text placeholder, since
 *    this endpoint is stateless and has no files store behind it.
 *
 *  - `function_call` items ({ type: "function_call", call_id, name, arguments })
 *    → bound `{ role: "tool_call", content: [{ type: "tool_use", ... }] }`.
 *    The arguments JSON string is parsed into the tool_use input object.
 *
 *  - `function_call_output` items ({ type: "function_call_output", call_id,
 *    output }) → bound `{ role: "tool_result", tool_use_id, content: output }`.
 *
 *  - `reasoning` items ({ type: "reasoning", summary, encrypted_content? })
 *    → thinking ContentBlocks attached to the NEXT assistant-side item (the
 *    function_call or assistant message they justify). `encrypted_content`
 *    rides on the block as `reasoning_encrypted_content`, which the bridge
 *    replays via providerOptions.openai.reasoningEncryptedContent — GPT-5.x
 *    under store:false reconstructs its prior chain-of-thought from it.
 *    Dropping these instead severs reasoning continuity on every shim turn,
 *    which degrades deep tool loops (observed as turn-ending degeneration
 *    loops in long goal-driver sessions). Reasoning orphaned by an
 *    intervening user/developer item, or trailing with no assistant item
 *    after it, is dropped.
 *
 * The Responses API separates tool calls and results into standalone item
 * types with no `role` field. They must map to bound's tool_call /
 * tool_result LLMMessage roles — otherwise the assistant's preceding message
 * sits at the tail of the array with no following user/tool turn, triggering
 * an "assistant message prefill" rejection on Anthropic-strict and several
 * GLM endpoints.
 */
export function inputToMessages(input: ResponsesInput | undefined): LLMMessage[] {
	if (input === undefined) return [];
	if (typeof input === "string") {
		return input.length > 0 ? [{ role: "user", content: input }] : [];
	}
	if (!Array.isArray(input)) {
		throw new Error("'input' must be a string or an array of message items");
	}
	const messages: LLMMessage[] = [];
	// Reasoning items precede the assistant output they justify; buffer them
	// until that item arrives.
	let pendingReasoning: ContentBlock[] = [];
	for (const item of input) {
		const itemType = item.type ?? "";
		if (itemType === "reasoning") {
			const text = (item.summary ?? [])
				.map((s) => (typeof s?.text === "string" ? s.text : ""))
				.join("");
			pendingReasoning.push({
				type: "thinking",
				thinking: text,
				...(item.encrypted_content && { reasoning_encrypted_content: item.encrypted_content }),
			});
			continue;
		}
		// Responses API separates tool calls and results into standalone item
		// types (no `role`). Map them to bound's tool_call / tool_result
		// LLMMessage roles so the bridge produces the correct assistant→tool
		// message sequence on the wire.
		if (itemType === "function_call") {
			if (!item.call_id || !item.name) continue;
			let parsedArgs: Record<string, unknown> = {};
			if (item.arguments) {
				try {
					parsedArgs = JSON.parse(item.arguments) as Record<string, unknown>;
				} catch {
					parsedArgs = { _raw: item.arguments };
				}
			}
			messages.push({
				role: "tool_call",
				content: [
					...pendingReasoning.splice(0),
					{ type: "tool_use", id: item.call_id, name: item.name, input: parsedArgs },
				],
			});
			continue;
		}
		if (itemType === "function_call_output") {
			if (!item.call_id) continue;
			// Parts arrays MUST go through the same part translation as message
			// content. Passed through raw, the Responses part objects
			// (`input_image` etc.) aren't ContentBlocks, so the bridge's
			// tool_result builder JSON-stringifies them — a base64 screenshot then
			// reaches the provider as text, inflating a ~1.5K-token image into
			// hundreds of thousands of tokens ("prompt is too long").
			messages.push({
				role: "tool_result",
				tool_use_id: item.call_id,
				content: partsToContent(item.output),
			});
			continue;
		}
		// Role-based message item (user / assistant / system / developer).
		const role = mapInputRole(item.role);
		if (role !== "assistant" && pendingReasoning.length > 0) {
			// Reasoning belongs to the assistant turn that follows it. A user /
			// developer item intervening means the buffered reasoning is
			// orphaned — attaching it forward would misattribute it.
			pendingReasoning = [];
		}
		const content = partsToContent(item.content);
		if (role === "assistant" && pendingReasoning.length > 0) {
			const tail: ContentBlock[] =
				typeof content === "string"
					? content.length > 0
						? [{ type: "text", text: content }]
						: []
					: content;
			messages.push({ role, content: [...pendingReasoning.splice(0), ...tail] });
			continue;
		}
		// Empty when the item carried no renderable text or media.
		if (typeof content === "string") {
			if (content.length === 0) continue;
		} else if (content.length === 0) {
			continue;
		}
		messages.push({ role, content });
	}
	return messages;
}

function mapInputRole(role: ResponsesInputItem["role"]): LLMMessage["role"] {
	switch (role) {
		case "assistant":
			return "assistant";
		case "system":
		case "developer":
			// bound forbids role:"system" in messages; carry as developer, which
			// the bridge folds into system context at its natural position.
			return "developer";
		default:
			return "user";
	}
}

/**
 * Translate a Responses content field into bound message content. A string
 * passes through as a text message. A parts array is folded into a
 * ContentBlock[] preserving order; when every part is text the blocks collapse
 * back to a single string so the common (text-only) path stays a plain string
 * message — the shape the bridge and every downstream test already expect.
 */
function partsToContent(
	content: string | ResponsesContentPart[] | undefined,
): string | ContentBlock[] {
	if (content === undefined) return "";
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";

	const blocks: ContentBlock[] = [];
	for (const part of content) {
		const type = part.type ?? "";
		if (type === "input_image" || (type === "" && part.image_url !== undefined)) {
			const block = imagePartToBlock(part);
			if (block) blocks.push(block);
			else
				blocks.push({
					type: "text",
					text: "[image omitted: only inline data: URLs are supported]",
				});
			continue;
		}
		if (type === "input_file" || (type === "" && part.file_data !== undefined)) {
			const block = filePartToBlock(part);
			if (block) blocks.push(block);
			else
				blocks.push({
					type: "text",
					text: "[file omitted: only inline file_data data: URLs are supported]",
				});
			continue;
		}
		// input_text / output_text / text, or any part carrying a `.text`.
		if (typeof part.text === "string" && part.text.length > 0) {
			blocks.push({ type: "text", text: part.text });
		}
	}

	// Collapse the all-text case to a plain string.
	if (blocks.every((b) => b.type === "text")) {
		const joined = blocks.map((b) => (b as { text: string }).text).join("");
		return joined;
	}
	return blocks;
}

/** Extract the URL out of an image_url part (string form or object form). */
function imageUrlOf(part: ResponsesContentPart): string | undefined {
	if (typeof part.image_url === "string") return part.image_url;
	if (part.image_url && typeof part.image_url === "object") return part.image_url.url;
	return undefined;
}

/**
 * Parse a `data:<mediatype>;base64,<payload>` URL into its media type and
 * base64 payload. Returns null for non-data URLs (http(s), file_url) or any
 * non-base64 data URL — the caller emits a placeholder for those.
 */
function parseDataUrl(url: string): { mediaType: string; base64: string } | null {
	if (!url.startsWith("data:")) return null;
	const comma = url.indexOf(",");
	if (comma === -1) return null;
	const header = url.slice(5, comma); // between "data:" and ","
	const payload = url.slice(comma + 1);
	if (!header.includes(";base64")) return null;
	const mediaType = header.slice(0, header.indexOf(";")) || "application/octet-stream";
	return { mediaType, base64: payload };
}

const IMAGE_MEDIA_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/**
 * input_image → image ContentBlock, only for inline `data:` base64 URLs. The
 * ContentBlock image source constrains media_type to the four AI-SDK image
 * types; a data URL outside that set (or a file_id / http image_url) returns
 * null so the caller can placeholder it.
 */
function imagePartToBlock(part: ResponsesContentPart): ContentBlock | null {
	const url = imageUrlOf(part);
	if (!url) return null;
	const parsed = parseDataUrl(url);
	if (!parsed) return null;
	if (!IMAGE_MEDIA_TYPES.has(parsed.mediaType)) return null;
	return {
		type: "image",
		source: {
			type: "base64",
			media_type: parsed.mediaType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
			data: parsed.base64,
		},
	};
}

/**
 * input_file → document ContentBlock, only for inline `file_data` base64 data
 * URLs. Documents take an open IANA media_type string. file_id / file_url
 * reference an external store we don't have → null.
 */
function filePartToBlock(part: ResponsesContentPart): ContentBlock | null {
	if (typeof part.file_data !== "string") return null;
	const parsed = parseDataUrl(part.file_data);
	if (!parsed) return null;
	return {
		type: "document",
		source: {
			type: "base64",
			media_type: parsed.mediaType,
			data: parsed.base64,
		},
		...(part.filename && { filename: part.filename }),
	};
}

/**
 * Responses flattens function tools to `{ type:"function", name, description,
 * parameters }` — no nesting under a `function` key (that's the older Chat
 * Completions shape). bound's ToolDefinition nests, so lift each here.
 */
function responsesToolsToDefinitions(
	tools: ResponsesTool[] | undefined,
): ToolDefinition[] | undefined {
	if (!tools || tools.length === 0) return undefined;
	const out: ToolDefinition[] = [];
	for (const t of tools) {
		if (t.type && t.type !== "function") continue; // ignore non-function tools
		if (!t.name) continue;
		out.push({
			type: "function",
			function: {
				name: t.name,
				description: t.description ?? "",
				parameters: t.parameters ?? { type: "object", properties: {} },
			},
		});
	}
	return out.length > 0 ? out : undefined;
}

/**
 * Translate a Responses `tool_choice` into the AI-SDK-neutral ChatParams shape.
 *   "auto" / "none" / "required"        → same string
 *   { type: "function", name }           → { type: "tool", toolName: name }
 *   { type: "allowed_tools", ... } etc.  → dropped (unset → provider default)
 * Unset / unrecognized → undefined so the driver omits toolChoice entirely.
 */
function responsesToolChoiceToChatParam(
	tc: unknown,
): "auto" | "none" | "required" | { type: "tool"; toolName: string } | undefined {
	if (tc === "auto" || tc === "none" || tc === "required") return tc;
	if (tc && typeof tc === "object") {
		const obj = tc as { type?: string; name?: string };
		if (obj.type === "function" && typeof obj.name === "string") {
			return { type: "tool", toolName: obj.name };
		}
	}
	return undefined;
}

// Output assembly (shared by streaming + non-streaming)

interface AssembledToolCall {
	id: string;
	callId: string;
	name: string;
	argsJson: string;
}

/**
 * One ordered segment of model output. `assembleOutput` folds the chunk
 * stream into these; `buildOutputItems` maps each to its Responses output
 * item, preserving reasoning ↔ tool-call ↔ text interleaving.
 */
type OutputPiece =
	| { kind: "reasoning"; text: string; encrypted?: string }
	| { kind: "text"; text: string }
	| { kind: "tool_call"; toolCall: AssembledToolCall };

interface UsageOut {
	input_tokens: number;
	output_tokens: number;
	total_tokens: number;
	cache_read_tokens: number;
}

/**
 * Request fields echoed back onto the Response object / final event. The
 * OpenAI SDK marks `tools`, `tool_choice`, and `parallel_tool_calls` as
 * non-optional on the Response model, so a strict parser rejects a response
 * that omits them. We don't yet forward tool_choice / parallel_tool_calls to
 * the driver (that's the driver-spanning follow-up), so these are pure echoes.
 */
interface ResponseEcho {
	tools: unknown[];
	toolChoice: unknown;
	parallelToolCalls: boolean;
}

/**
 * Shape a UsageOut into the ResponseUsage object the SDK expects, including the
 * required `input_tokens_details` / `output_tokens_details` sub-objects (their
 * fields are non-optional on the SDK model). We don't track reasoning-token or
 * cache-write splits here, so those report 0.
 */
function usageToResponsesShape(usage: UsageOut): Record<string, unknown> {
	return {
		input_tokens: usage.input_tokens,
		input_tokens_details: {
			cached_tokens: usage.cache_read_tokens,
			cache_write_tokens: 0,
		},
		output_tokens: usage.output_tokens,
		output_tokens_details: { reasoning_tokens: 0 },
		total_tokens: usage.total_tokens,
	};
}

const FINISH_TO_STATUS: Record<string, string> = {
	stop: "completed",
	"tool-calls": "completed",
	length: "incomplete",
	"content-filter": "incomplete",
	other: "completed",
	unknown: "completed",
};

/**
 * Fold a StreamChunk sequence into ordered OutputPieces plus usage/finish.
 * Reasoning (thinking) chunks become reasoning pieces — summary text plus the
 * provider's encrypted reasoning state when present — so the caller can emit
 * Responses `reasoning` output items instead of dropping chain-of-thought on
 * the floor. Text becomes text pieces; each tool call becomes a tool piece.
 * Interleaving order is preserved (reasoning → tool_call → reasoning → …).
 */
export function assembleOutput(chunks: StreamChunk[]): {
	pieces: OutputPiece[];
	usage: UsageOut;
	finishReason: string | null;
} {
	const pieces: OutputPiece[] = [];
	const toolById = new Map<string, AssembledToolCall>();
	let reasoning: { text: string; encrypted?: string } | null = null;
	let text: string | null = null;
	let usage: UsageOut = {
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		cache_read_tokens: 0,
	};
	let finishReason: string | null = null;

	const flushReasoning = () => {
		if (reasoning && (reasoning.text.length > 0 || reasoning.encrypted)) {
			pieces.push({
				kind: "reasoning",
				text: reasoning.text,
				...(reasoning.encrypted && { encrypted: reasoning.encrypted }),
			});
		}
		reasoning = null;
	};
	const flushText = () => {
		if (text !== null && text.length > 0) pieces.push({ kind: "text", text });
		text = null;
	};

	for (const chunk of chunks) {
		switch (chunk.type) {
			case "text":
				flushReasoning();
				text = (text ?? "") + chunk.content;
				break;
			case "thinking": {
				flushText();
				// A segment already carrying its encrypted state is complete —
				// the encrypted blob arrives on the reasoning-end event — so
				// further reasoning text opens a new segment.
				if (reasoning?.encrypted && chunk.content.length > 0) flushReasoning();
				if (chunk.content.length > 0 || chunk.reasoning_encrypted_content) {
					reasoning ??= { text: "" };
					reasoning.text += chunk.content;
					if (chunk.reasoning_encrypted_content) {
						reasoning.encrypted = chunk.reasoning_encrypted_content;
					}
				}
				break;
			}
			case "tool_use_start": {
				flushReasoning();
				flushText();
				const toolCall: AssembledToolCall = {
					id: `fc_${chunk.id}`,
					callId: chunk.id,
					name: chunk.name,
					argsJson: "",
				};
				toolById.set(chunk.id, toolCall);
				pieces.push({ kind: "tool_call", toolCall });
				break;
			}
			case "tool_use_args": {
				const toolCall = toolById.get(chunk.id);
				if (toolCall) toolCall.argsJson += chunk.partial_json;
				break;
			}
			case "tool_use_end":
				break;
			case "done":
				usage = {
					input_tokens: chunk.usage.input_tokens,
					output_tokens: chunk.usage.output_tokens,
					total_tokens: chunk.usage.input_tokens + chunk.usage.output_tokens,
					cache_read_tokens: chunk.usage.cache_read_tokens ?? 0,
				};
				finishReason = chunk.finish_reason ?? null;
				break;
			case "error":
				// chunk.error is typed string, but the value originates from an AI SDK
				// fullStream error event that forwards arbitrary provider objects.
				// formatError keeps a bare `{statusCode: 403}` from rendering as
				// "[object Object]" in response.failed.error.message.
				throw new Error(formatError(chunk.error, "provider stream error with no message"));
			default:
				break;
		}
	}
	flushReasoning();
	flushText();

	return { pieces, usage, finishReason };
}

export function buildOutputItems(pieces: OutputPiece[]): unknown[] {
	const items: unknown[] = [];
	for (const piece of pieces) {
		if (piece.kind === "reasoning") {
			items.push({
				type: "reasoning",
				id: `rs_${randomUUID().replace(/-/g, "")}`,
				summary: piece.text.length > 0 ? [{ type: "summary_text", text: piece.text }] : [],
				...(piece.encrypted && { encrypted_content: piece.encrypted }),
			});
		} else if (piece.kind === "text") {
			items.push({
				type: "message",
				id: `msg_${randomUUID().replace(/-/g, "")}`,
				status: "completed",
				role: "assistant",
				content: [{ type: "output_text", text: piece.text, annotations: [] }],
			});
		} else {
			items.push({
				type: "function_call",
				id: piece.toolCall.id,
				status: "completed",
				call_id: piece.toolCall.callId,
				name: piece.toolCall.name,
				arguments: piece.toolCall.argsJson,
			});
		}
	}
	return items;
}

async function collectResponse(
	stream: AsyncIterable<StreamChunk>,
	modelId: string,
	echo: ResponseEcho,
): Promise<Record<string, unknown>> {
	const chunks: StreamChunk[] = [];
	for await (const chunk of stream) chunks.push(chunk);
	const { pieces, usage, finishReason } = assembleOutput(chunks);
	const status = finishReason ? (FINISH_TO_STATUS[finishReason] ?? "completed") : "completed";
	return {
		id: `resp_${randomUUID().replace(/-/g, "")}`,
		object: "response",
		created_at: Math.floor(Date.now() / 1000),
		status,
		model: modelId,
		output: buildOutputItems(pieces),
		tools: echo.tools,
		tool_choice: echo.toolChoice,
		parallel_tool_calls: echo.parallelToolCalls,
		usage: usageToResponsesShape(usage),
	};
}

type SseWriter = {
	writeSSE(msg: { event?: string; data: string; id?: string }): Promise<void>;
};

/**
 * Translates a StreamChunk stream into the Responses SSE event protocol. Holds
 * the per-response id and a monotonic sequence counter; opens exactly one
 * reasoning item per thinking segment, one text item lazily on the first text
 * delta, and one function_call item per tool id, closing each in order before
 * `response.completed`. Completed items accumulate in order so the final
 * envelope's `output` mirrors the event stream (reasoning → message →
 * function_call interleaving preserved, ids stable).
 */
export class SseEmitter {
	private seq = 0;
	private readonly responseId = `resp_${randomUUID().replace(/-/g, "")}`;
	private outputIndex = 0;

	// Text-item state.
	private textItemId: string | null = null;
	private textOpened = false;
	private text = "";

	// Reasoning-item state — summary text plus the provider's encrypted
	// reasoning state (GPT-5.x under store:false). Dropping these instead of
	// emitting `reasoning` output items severs chain-of-thought continuity for
	// stateless Responses clients that replay full history.
	private reasoningItemId: string | null = null;
	private reasoningText = "";
	private reasoningEncrypted: string | undefined;

	// Output items in completion order, pushed as each item closes; becomes
	// the `output` array on the final response.completed envelope.
	private completedItems: unknown[] = [];

	// Tool-call state, keyed by the internal chunk id.
	private toolState = new Map<
		string,
		{
			itemId: string;
			callId: string;
			name: string;
			args: string;
			outputIndex: number;
			closed: boolean;
		}
	>();

	private usage: UsageOut = {
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		cache_read_tokens: 0,
	};
	private finishReason: string | null = null;

	constructor(
		private readonly sse: SseWriter,
		private readonly modelId: string,
		private readonly echo: ResponseEcho,
	) {}

	private async emit(type: string, payload: Record<string, unknown>): Promise<void> {
		await this.sse.writeSSE({
			event: type,
			data: JSON.stringify({ type, sequence_number: this.seq++, ...payload }),
		});
	}

	private responseEnvelope(status: string): Record<string, unknown> {
		return {
			id: this.responseId,
			object: "response",
			created_at: Math.floor(Date.now() / 1000),
			status,
			model: this.modelId,
			output: [],
			tools: this.echo.tools,
			tool_choice: this.echo.toolChoice,
			parallel_tool_calls: this.echo.parallelToolCalls,
			usage: null,
		};
	}

	async run(stream: AsyncIterable<StreamChunk>): Promise<void> {
		await this.emit("response.created", { response: this.responseEnvelope("in_progress") });
		await this.emit("response.in_progress", { response: this.responseEnvelope("in_progress") });

		// Heartbeat: send keepalive events while waiting for the first model
		// token. Large models (Opus with 155K input tokens) can take 10+ seconds
		// to TTFT, which exceeds Bun's default idleTimeout (10s). Once output
		// starts flowing, the connection is no longer idle and the heartbeat stops.
		// A driver's own heartbeat is not output: a retry wait can follow it (#997).
		let firstOutputReceived = false;
		const heartbeat = setInterval(async () => {
			if (firstOutputReceived) return;
			try {
				await this.emit("response.in_progress", { response: this.responseEnvelope("in_progress") });
			} catch {
				// Connection may have closed; the for-await will fail next
			}
		}, 5000);

		try {
			for await (const chunk of stream) {
				if (isModelOutputChunk(chunk)) firstOutputReceived = true;
				await this.handleChunk(chunk);
			}
		} catch (err) {
			await this.closeOpenItems();
			const failure = describeFailure(err);
			await this.emit("response.failed", {
				response: {
					...this.responseEnvelope("failed"),
					error: {
						code: failure.code ?? failure.type,
						message: failure.message,
					},
				},
			});
			return;
		} finally {
			clearInterval(heartbeat);
		}

		await this.closeOpenItems();

		const status = this.finishReason
			? (FINISH_TO_STATUS[this.finishReason] ?? "completed")
			: "completed";
		await this.emit("response.completed", {
			response: {
				...this.responseEnvelope(status),
				output: this.completedItems,
				usage: usageToResponsesShape(this.usage),
			},
		});
	}

	private async handleChunk(chunk: StreamChunk): Promise<void> {
		switch (chunk.type) {
			case "text":
				await this.handleText(chunk.content);
				break;
			case "thinking":
				await this.handleThinking(chunk.content, chunk.reasoning_encrypted_content);
				break;
			case "tool_use_start":
				await this.openToolItem(chunk.id, chunk.name);
				break;
			case "tool_use_args":
				await this.handleToolArgs(chunk.id, chunk.partial_json);
				break;
			case "tool_use_end":
				await this.closeToolItem(chunk.id);
				break;
			case "done":
				this.usage = {
					input_tokens: chunk.usage.input_tokens,
					output_tokens: chunk.usage.output_tokens,
					total_tokens: chunk.usage.input_tokens + chunk.usage.output_tokens,
					cache_read_tokens: chunk.usage.cache_read_tokens ?? 0,
				};
				this.finishReason = chunk.finish_reason ?? null;
				break;
			case "error":
				throw new Error(formatError(chunk.error, "provider stream error with no message"));
			default:
				// heartbeat: keepalive only, no output item.
				break;
		}
	}

	private async handleText(delta: string): Promise<void> {
		if (delta.length === 0) return;
		await this.closeReasoningItem();
		if (!this.textOpened) {
			this.textItemId = `msg_${randomUUID().replace(/-/g, "")}`;
			this.textOpened = true;
			await this.emit("response.output_item.added", {
				output_index: this.outputIndex,
				item: {
					type: "message",
					id: this.textItemId,
					status: "in_progress",
					role: "assistant",
					content: [],
				},
			});
			await this.emit("response.content_part.added", {
				item_id: this.textItemId,
				output_index: this.outputIndex,
				content_index: 0,
				part: { type: "output_text", text: "", annotations: [] },
			});
		}
		this.text += delta;
		await this.emit("response.output_text.delta", {
			item_id: this.textItemId,
			output_index: this.outputIndex,
			content_index: 0,
			delta,
		});
	}

	private async closeTextItem(): Promise<void> {
		if (!this.textOpened || this.textItemId === null) return;
		await this.emit("response.output_text.done", {
			item_id: this.textItemId,
			output_index: this.outputIndex,
			content_index: 0,
			text: this.text,
		});
		await this.emit("response.content_part.done", {
			item_id: this.textItemId,
			output_index: this.outputIndex,
			content_index: 0,
			part: { type: "output_text", text: this.text, annotations: [] },
		});
		const item = {
			type: "message",
			id: this.textItemId,
			status: "completed",
			role: "assistant",
			content: [{ type: "output_text", text: this.text, annotations: [] }],
		};
		await this.emit("response.output_item.done", {
			output_index: this.outputIndex,
			item,
		});
		this.completedItems.push(item);
		this.textOpened = false;
		this.textItemId = null;
		this.text = "";
		this.outputIndex++;
	}

	/**
	 * Reasoning (thinking) chunks → a Responses `reasoning` output item.
	 * Summary text streams as reasoning_summary_text deltas; the encrypted
	 * reasoning state (arriving on a content:"" chunk from the reasoning-end
	 * event) rides on the closing item as `encrypted_content`. A segment that
	 * already holds its encrypted state is complete, so further reasoning text
	 * opens a new item — mirrors assembleOutput on the non-streaming path.
	 */
	private async handleThinking(content: string, encrypted?: string): Promise<void> {
		if (content.length === 0 && !encrypted) return;
		if (this.reasoningItemId !== null && this.reasoningEncrypted && content.length > 0) {
			await this.closeReasoningItem();
		}
		await this.closeTextItem();
		if (this.reasoningItemId === null) {
			this.reasoningItemId = `rs_${randomUUID().replace(/-/g, "")}`;
			await this.emit("response.output_item.added", {
				output_index: this.outputIndex,
				item: { type: "reasoning", id: this.reasoningItemId, summary: [] },
			});
		}
		if (content.length > 0) {
			this.reasoningText += content;
			await this.emit("response.reasoning_summary_text.delta", {
				item_id: this.reasoningItemId,
				output_index: this.outputIndex,
				summary_index: 0,
				delta: content,
			});
		}
		if (encrypted) this.reasoningEncrypted = encrypted;
	}

	private async closeReasoningItem(): Promise<void> {
		if (this.reasoningItemId === null) return;
		if (this.reasoningText.length > 0) {
			await this.emit("response.reasoning_summary_text.done", {
				item_id: this.reasoningItemId,
				output_index: this.outputIndex,
				summary_index: 0,
				text: this.reasoningText,
			});
		}
		const item = {
			type: "reasoning",
			id: this.reasoningItemId,
			summary:
				this.reasoningText.length > 0 ? [{ type: "summary_text", text: this.reasoningText }] : [],
			...(this.reasoningEncrypted && { encrypted_content: this.reasoningEncrypted }),
		};
		await this.emit("response.output_item.done", {
			output_index: this.outputIndex,
			item,
		});
		this.completedItems.push(item);
		this.reasoningItemId = null;
		this.reasoningText = "";
		this.reasoningEncrypted = undefined;
		this.outputIndex++;
	}

	private async openToolItem(id: string, name: string): Promise<void> {
		// Close reasoning and text items first so output indices stay ordered.
		await this.closeReasoningItem();
		await this.closeTextItem();
		if (this.toolState.has(id)) return;
		const itemId = `fc_${id}`;
		const outputIndex = this.outputIndex++;
		this.toolState.set(id, { itemId, callId: id, name, args: "", outputIndex, closed: false });
		await this.emit("response.output_item.added", {
			output_index: outputIndex,
			item: {
				type: "function_call",
				id: itemId,
				status: "in_progress",
				call_id: id,
				name,
				arguments: "",
			},
		});
	}

	private async handleToolArgs(id: string, partial: string): Promise<void> {
		const state = this.toolState.get(id);
		if (!state) return;
		state.args += partial;
		await this.emit("response.function_call_arguments.delta", {
			item_id: state.itemId,
			output_index: state.outputIndex,
			delta: partial,
		});
	}

	private async closeToolItem(id: string): Promise<void> {
		const state = this.toolState.get(id);
		if (!state || state.closed) return;
		state.closed = true;
		await this.emit("response.function_call_arguments.done", {
			item_id: state.itemId,
			output_index: state.outputIndex,
			arguments: state.args,
		});
		const item = {
			type: "function_call",
			id: state.itemId,
			status: "completed",
			call_id: state.callId,
			name: state.name,
			arguments: state.args,
		};
		await this.emit("response.output_item.done", {
			output_index: state.outputIndex,
			item,
		});
		this.completedItems.push(item);
	}

	/**
	 * Close any item still open at stream end (reasoning with no following
	 * text, text with no explicit end, or a tool item whose tool_use_end never
	 * arrived). Closes are idempotent, so items already closed in order are
	 * no-ops here.
	 */
	private async closeOpenItems(): Promise<void> {
		await this.closeReasoningItem();
		await this.closeTextItem();
		for (const id of this.toolState.keys()) {
			await this.closeToolItem(id);
		}
	}
}

const RESPONSES_MAX_TRANSIENT_RETRIES = 2;
const RESPONSES_RETRY_BASE_MS = 1000;
/** The longest stated wait to sit out while the caller's request stays open (#994). */
const RESPONSES_MAX_RETRY_WAIT_MS = 30_000;

/** SDK errors about the request's own values, raised before anything is sent. */
const UNSENDABLE_ERROR_NAMES: ReadonlySet<unknown> = new Set([
	"AI_UnsupportedFunctionalityError",
	"AI_InvalidPromptError",
	"AI_InvalidArgumentError",
	"AI_InvalidDataContentError",
	"AI_InvalidMessageRoleError",
	"AI_MessageConversionError",
	"AI_MissingToolResultsError",
	"AI_NoSuchProviderReferenceError",
]);
/** `AI_InvalidArgumentError` is also raised for these backend settings. */
const BACKEND_ARGUMENTS: ReadonlySet<unknown> = new Set(["region", "baseURL", "apiKey/authToken"]);

/** What the drivers, the SDK's retries and a relay put before the original text. */
const ERROR_PREFIX =
	/^(?:(?:LLM|Type|Timeout)?Error: )*(?:[\w-]+ request failed: )?(?:Failed after \d+ attempts?\. Last error: )?/;
/** The same errors by wording, for a relayed error, which keeps only its text. */
const UNSENDABLE_TEXT = new RegExp(
	[
		"^Invalid (?:argument for parameter |prompt: |data content|message role: )",
		"^invalid [\\w-]+ provider options",
		"^'[^]*' functionality not supported",
		"^Unsupported (?:image|file|video) mime type: ",
		"^Tool results? (?:is|are) missing for tool calls? ",
		"^(?:Audio|Video) understanding is only supported by ",
		"^OpenAI (?:Responses API audio|video) understanding ",
		"^Raw PCM audio requires ",
	].join("|"),
);
/** Error codes of a connection that failed: sockets, DNS, TLS, and Bun's own names. */
const CONNECTION_CODE =
	"(?:E(?:NOTFOUND|AI_AGAIN|CONNREFUSED|CONNRESET|CONNABORTED|NETUNREACH|HOSTUNREACH|PIPE|TIMEDOUT|PROTO)|UND_ERR_(?:SOCKET|(?:CONNECT|HEADERS|BODY)_TIMEOUT)|(?:CERT|ERR_TLS|ERR_SSL|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED)_[A-Z_]+|ConnectionRefused|ConnectionClosed|FailedToOpenSocket)";
const IS_CONNECTION_CODE = new RegExp(`^${CONNECTION_CODE}$`);
/** The same codes where the runtime and `mapError` put them, since a relay keeps only text. */
const CONNECTION_TEXT = new RegExp(
	`^(?:Cannot connect to API: |(?:(?:Failed to process successful response|fetch failed|terminated) — )?(?:getaddrinfo )?${CONNECTION_CODE}\\b)`,
);
/** Bound's and the runtime's own deadlines. */
const DEADLINE_TEXT =
	/^(?:Remote inference timed out |bound: no inference response headers |The operation timed out\.?$)/;
/** Credential and certificate errors that no request can cause. */
const CREDENTIAL_TEXT = new RegExp(
	[
		"^AWS (?:credential|SigV4)",
		"^(?:token (?:refresh|exchange|response) |id_token |invalid JWT)",
		"^Copilot (?:login expired|account lookup|chat is not enabled)",
		"^(?:[\\w-]+ ){1,3}API key is missing",
		"^(?:unknown |self[- ]signed )?certificate\\b",
		"^unable to (?:verify|get) [\\w ]*certificate",
	].join("|"),
	"i",
);

function originalText(err: unknown): string {
	return (err instanceof Error ? err.message : String(err)).replace(ERROR_PREFIX, "");
}

/** The AI SDK refused the request's own values, so no provider saw it (#1000). */
function isUnsendableRequest(err: unknown): boolean {
	if (err instanceof LLMError && err.statusCode !== undefined) return false;
	let current = err;
	for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
		if (UNSENDABLE_ERROR_NAMES.has(current.name)) {
			return !BACKEND_ARGUMENTS.has((current as { argument?: unknown }).argument);
		}
		current = current.cause;
	}
	return UNSENDABLE_TEXT.test(originalText(err));
}

function hasConnectionCode(err: unknown): boolean {
	let current = err;
	for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
		if (IS_CONNECTION_CODE.test(String((current as { code?: unknown }).code))) return true;
		current = current.cause;
	}
	return false;
}

/**
 * Whether a failure may pause the route (#1000): by its status, a connection error
 * code, a deadline, or a listed credential error. `mapError` gives a structured limit
 * a 429. Anything else pauses nothing: a wrong pause blocks the model for everyone,
 * while a missing one costs each request its own failed attempt.
 */
function isRouteFault(err: unknown, errorKind: string): boolean {
	if (errorKind === "model_unavailable") return true;
	const { statusCode, wordingIgnored } =
		err instanceof LLMError ? err : { statusCode: undefined, wordingIgnored: undefined };
	if (statusCode !== undefined && statusCode >= 300) {
		// In a stream the SDK gives any error code it does not know a 500, including
		// codes for a bad request, so there a 500 says nothing.
		if (statusCode === 500) return !wordingIgnored;
		return [401, 402, 403, 429].includes(statusCode) || statusCode > 500;
	}
	// The provider wrote this message, and it may be quoting the caller.
	if (wordingIgnored) return false;
	if (hasConnectionCode(err)) return true;
	const text = originalText(err);
	return CONNECTION_TEXT.test(text) || DEADLINE_TEXT.test(text) || CREDENTIAL_TEXT.test(text);
}

/** A rejected credential, unless the provider says the account lacks the model (#651). */
function isAuthFailure(err: unknown): boolean {
	return (
		err instanceof LLMError &&
		(err.statusCode === 401 || err.statusCode === 403) &&
		!isModelRouteUnavailableError(err)
	);
}

function isTransientStatus(statusCode?: number): boolean {
	if (statusCode === undefined) return false;
	return (
		statusCode === 429 ||
		statusCode === 500 ||
		statusCode === 502 ||
		statusCode === 503 ||
		statusCode === 529
	);
}

/** Wait before a retry. Rejects as soon as `signal` aborts. */
export function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(signal.reason ?? new Error("aborted"));
			},
			{ once: true },
		);
	});
}

/**
 * Wrap a stream factory with bounded retry for transient upstream errors
 * (429, 500, 502, 503, 529). Only retries if NO output has been yielded
 * yet — a mid-stream error cannot be retried without duplicating partial
 * output, so it re-throws. A heartbeat is not output (#997). A stated wait of up
 * to 30 s is respected. After a longer one a 429 is returned at once, since a
 * retry would only hit the limit again. Any other error uses the normal backoff.
 * `mayRetry` is asked before and after the wait. A rejected credential is replaced
 * once, and `refreshCredential` says whether to send the request again (#1003).
 */
async function* withTransientRetry(
	createStream: () => AsyncIterable<StreamChunk>,
	opts: {
		maxRetries: number;
		mayRetry: () => boolean;
		refreshCredential: (hasOutput: boolean) => Promise<boolean>;
		describeRoute: () => Record<string, unknown>;
		signal?: AbortSignal;
		wait: typeof waitForRetry;
		log: Logger;
	},
): AsyncIterable<StreamChunk> {
	let attempt = 0;
	let outputYielded = false;
	let credentialTried = false;
	while (true) {
		const stream = createStream();
		try {
			for await (const chunk of stream) {
				if (isModelOutputChunk(chunk)) outputYielded = true;
				yield chunk;
			}
			return;
		} catch (err) {
			if (isAuthFailure(err) && !credentialTried && !opts.signal?.aborted) {
				credentialTried = true;
				if (await opts.refreshCredential(outputYielded)) continue;
				throw err;
			}
			if (outputYielded) throw err;
			if (attempt >= opts.maxRetries) throw err;
			const llmErr = err instanceof LLMError ? err : null;
			if (!isTransientStatus(llmErr?.statusCode)) throw err;
			if (opts.signal?.aborted || !opts.mayRetry()) throw err;
			const stated = llmErr?.retryAfterMs;
			const isTooLong = stated !== undefined && stated > RESPONSES_MAX_RETRY_WAIT_MS;
			if (isTooLong && llmErr?.statusCode === 429) throw err;
			const backoff =
				stated === undefined || isTooLong
					? RESPONSES_RETRY_BASE_MS * 2 ** attempt + Math.random() * 500
					: stated;
			opts.log.warn("RESPONSES_RETRY: transient error, retrying", {
				...opts.describeRoute(),
				attempt: attempt + 1,
				maxRetries: opts.maxRetries,
				statusCode: llmErr?.statusCode,
				backoffMs: Math.round(backoff),
			});
			await opts.wait(backoff, opts.signal);
			if (!opts.mayRetry()) throw err;
			attempt++;
		}
	}
}

/**
 * Re-run the stream on another route when the current one reports it cannot
 * serve the model (#651, e.g. Bedrock's "data retention mode '<x>' is not
 * available for this model"). Only before any output reached the caller, so none
 * is replayed. A heartbeat is not output (#997). `failOver` swaps the route and
 * returns false when no other route for the same logical model remains; the
 * original error then surfaces.
 */
async function* withUnavailableRouteFailover(
	createStream: () => AsyncIterable<StreamChunk>,
	failOver: (error: unknown) => boolean,
): AsyncIterable<StreamChunk> {
	while (true) {
		let outputYielded = false;
		try {
			for await (const chunk of createStream()) {
				if (isModelOutputChunk(chunk)) outputYielded = true;
				yield chunk;
			}
			return;
		} catch (err) {
			if (outputYielded || !isModelRouteUnavailableError(err) || !failOver(err)) throw err;
		}
	}
}

/**
 * Pass chunks through unchanged; on a terminal error, log it with the
 * request-size context before re-throwing. The context carries sizes and
 * counts only, never request content.
 */
async function* withFailureLog(
	stream: AsyncIterable<StreamChunk>,
	log: Logger,
	context: Record<string, unknown>,
): AsyncIterable<StreamChunk> {
	try {
		yield* stream;
	} catch (err) {
		log.error("RESPONSES: request failed", {
			...context,
			errorType: describeFailure(err).type,
			statusCode: err instanceof LLMError ? err.statusCode : undefined,
			error: err instanceof Error ? err.message : String(err),
		});
		throw err;
	}
}

type DoneChunk = Extract<StreamChunk, { type: "done" }>;

/** How one Responses call ended, handed to the usage recorder exactly once. */
interface UsageEnd {
	/** The last `done` chunk, or undefined when the stream never finished. */
	done: DoneChunk | undefined;
	status: "ok" | "error" | "aborted";
	startedAt: string;
	elapsedMs: number;
}

/**
 * Pass chunks through and call `record` once when the stream ends: `ok` after a
 * `done` chunk, `aborted` when the client cancelled (signal aborted or the
 * consumer stopped reading), `error` on a thrown provider failure. A throwing
 * recorder never breaks the response.
 */
export async function* withUsageRecording(
	stream: AsyncIterable<StreamChunk>,
	signal: AbortSignal | undefined,
	record: (end: UsageEnd) => void,
): AsyncIterable<StreamChunk> {
	const startedMs = Date.now();
	const startedAt = new Date(startedMs).toISOString();
	let done: DoneChunk | undefined;
	let failed = false;
	try {
		for await (const chunk of stream) {
			if (chunk.type === "done") done = chunk;
			yield chunk;
		}
	} catch (err) {
		failed = true;
		throw err;
	} finally {
		const status = done ? "ok" : failed && signal?.aborted !== true ? "error" : "aborted";
		try {
			record({ done, status, startedAt, elapsedMs: Date.now() - startedMs });
		} catch {
			// Recording is best-effort; the response already went out.
		}
	}
}

/**
 * Classify an error message from the upstream model into an OpenAI-style error
 * type. Context-length and message-ordering rejections are client errors
 * (invalid_request_error / 400), not server errors — the caller sent a
 * malformed request and retrying won't help.
 */
export function classifyErrorType(message: string): string {
	const lower = message.toLowerCase();
	if (
		isContextLengthText(message) ||
		lower.includes("prompt is too long") ||
		lower.includes("context_length_exceeded") ||
		lower.includes("context length") ||
		lower.includes("context window") ||
		lower.includes("does not support assistant message prefill") ||
		lower.includes("must end with a user") ||
		lower.includes("must end with a tool")
	) {
		return "invalid_request_error";
	}
	return "server_error";
}

interface ResponsesFailure {
	status: 400 | 413 | 429 | 502;
	type: string;
	message: string;
	code: string | null;
	retryAfterSeconds?: number;
}

/**
 * What a failed request tells the client (#997, #1000): the HTTP answer, or the
 * code and message of a streamed `response.failed`. A usage limit (429, 402) and a
 * 413 keep their meaning, since the caller has to wait or send less. Any other
 * upstream status, such as a rejected key, is a fault behind this endpoint and
 * stays a 502. The provider's text can name the account, so it is passed on only
 * when it says what is wrong with the request; the log always has it.
 */
function describeFailure(err: unknown): ResponsesFailure {
	const statusCode = err instanceof LLMError ? err.statusCode : undefined;
	if (err instanceof LLMError && (statusCode === 429 || statusCode === 402)) {
		const waitMs =
			err.retryAfterMs ?? (err.resetsAt === undefined ? undefined : err.resetsAt - Date.now());
		const seconds = waitMs === undefined ? undefined : Math.max(0, Math.ceil(waitMs / 1000));
		return {
			status: 429,
			type: "rate_limit_error",
			message: "The model's rate or usage limit was reached. Try again later.",
			code: "rate_limit_exceeded",
			...(Number.isSafeInteger(seconds) && { retryAfterSeconds: seconds }),
		};
	}
	const message = err instanceof Error ? err.message : String(err);
	// A rejected key or a server fault is never the caller's, whatever its text says (#1003).
	const isUpstreamFault =
		statusCode === 401 || statusCode === 403 || (statusCode !== undefined && statusCode >= 500);
	const type = isUpstreamFault
		? "server_error"
		: isUnsendableRequest(err)
			? "invalid_request_error"
			: classifyErrorType(message);
	// A 413 that calls the prompt too long stays a 400, like the same error with any other status.
	if (statusCode === 413 && type !== "invalid_request_error") {
		return {
			status: 413,
			type: "invalid_request_error",
			message: "The request is too large for the model.",
			code: null,
		};
	}
	if (type === "invalid_request_error") return { status: 400, type, message, code: null };
	const explainsRequest =
		statusCode === 400 || statusCode === 422 || err instanceof LLMRefusalError;
	return {
		status: 502,
		type,
		message: explainsRequest ? message : "The model provider could not complete the request.",
		code: null,
	};
}

function errorObject(
	message: string,
	type: string,
	code: string | null = null,
): Record<string, unknown> {
	return { error: { message, type, param: null, code } };
}

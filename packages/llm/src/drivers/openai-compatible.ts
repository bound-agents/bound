/**
 * OpenAI-compatible driver — thin shim onto `@ai-sdk/openai-compatible`.
 *
 * Replaced the hand-rolled /v1/chat/completions client (openai-driver.ts,
 * ~500 lines). The AI SDK handles:
 *   - SSE streaming + `[DONE]` sentinel
 *   - Tool call assembly from delta fragments (no more `tooluse_` / `call_`
 *     prefix parse mismatches — tool IDs are opaque at the V2 boundary)
 *   - Developer-role passthrough where upstream supports it
 *   - Error shape normalization
 *
 * Used for: qwen-3.6 (primary post-rip-and-replace), cerebras, z.ai, any
 * other OpenAI-compatible endpoint. The provider name is included in the
 * `createOpenAICompatible` call so headers and telemetry carry the right tag.
 */

import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { Logger } from "@bound/shared";
import { streamText } from "ai";
import { PERMISSIVE_ENVELOPE, toModelMessages, toToolSet } from "../bridge";
import { withUsageLimitResets } from "../bridge/usage-limit-frames";
import type { DiscoveredModel, SupportsModelDiscovery } from "../catalog/discovery";
import { parseOpenAIModelsList } from "../catalog/discovery-fetch";
import type { DriverFallbackSupport } from "../fallback-policy";
import type {
	BackendCapabilities,
	BackendReadiness,
	ChatParams,
	LLMBackend,
	StreamChunk,
} from "../types";
import { LLMError } from "../types";
import {
	lineupFromDiscovered,
	NamespaceLineupReadiness,
	type NamespaceModelOverride,
} from "./namespace-readiness";
import { resolveProviderFetch, runProviderStream } from "./shared";

export interface OpenAICompatibleDriverConfig {
	baseUrl: string;
	apiKey: string;
	/**
	 * Concrete provider model id. Omitted => self-configuring namespace: the
	 * driver owns `readiness`, fetches `/models`, and expands into one concrete
	 * backend per listed model (catalog §2.1).
	 */
	model?: string;
	contextWindow?: number;
	/** Optional provider tag used in error messages and telemetry. */
	providerName?: string;
	/**
	 * Optional logger for debug-level interception of outgoing AI SDK
	 * request bodies. When provided, raw request payloads are routed
	 * through pino at `LOG_LEVEL=debug`; otherwise the SDK's default
	 * fetch is used with zero overhead.
	 */
	logger?: Logger;
	/**
	 * Custom fetch for wire-body interception (harness/test only). When
	 * set, takes precedence over the logger-backed fetch. Production
	 * callers leave this unset and use `logger` instead. Mirrors the same
	 * field on `BedrockDriver` so `createBackendFromConfig` can thread a
	 * single fetch override through whichever provider the config picks.
	 */
	fetch?: typeof fetch;
	/**
	 * Per-backend connect / time-to-first-byte deadline (ms), forwarded to
	 * the logging fetch. When set, response headers must arrive within this
	 * window or the request is aborted with a self-identifying error. Only
	 * applies to the logger-backed fetch; an explicit `fetch` override
	 * (harness/test) is used verbatim. See `createLoggingFetch`.
	 */
	connectTimeoutMs?: number;
	/**
	 * Arbitrary custom HTTP headers added to every request. Threaded into
	 * the AI SDK's `headers` option, which the SDK layers on top of the
	 * apiKey-derived `Authorization` (applied first), so a header set here
	 * cannot silently clobber auth unless it names `Authorization` itself.
	 * Absent → no extra headers.
	 */
	additionalHeaders?: Record<string, string>;
	/** Namespace config id; expanded ids are `${namespaceId}-${providerModelId}`. */
	namespaceId?: string;
	/** Per-model overrides keyed by provider model id (namespace only). */
	modelOverrides?: Record<string, NamespaceModelOverride>;
	/** Lineup retry backoff base/cap (test seam). */
	lineupRetryBaseMs?: number;
	lineupRetryMaxMs?: number;
}

export class OpenAICompatibleDriver implements LLMBackend, SupportsModelDiscovery {
	readonly readiness?: BackendReadiness;
	private readonly isNamespace: boolean;
	private provider: ReturnType<typeof createOpenAICompatible>;
	private model: string;
	private contextWindow: number;
	private providerName: string;
	// Discovery (R-MC3): raw endpoint + key for on-demand `/v1/models`.
	private readonly discoveryBaseUrl: string;
	private readonly discoveryApiKey: string;
	private readonly discoveryHeaders?: Record<string, string>;
	private readonly discoveryFetch: typeof fetch;

	constructor(config: OpenAICompatibleDriverConfig) {
		this.isNamespace = !config.model;
		this.model = config.model ?? "";
		this.contextWindow = config.contextWindow ?? 0;
		this.providerName = config.providerName ?? "openai-compatible";
		const customFetch = resolveProviderFetch(this.providerName, config);
		this.provider = createOpenAICompatible({
			name: this.providerName,
			baseURL: config.baseUrl,
			apiKey: config.apiKey,
			...(config.additionalHeaders && { headers: config.additionalHeaders }),
			fetch: withUsageLimitResets(customFetch),
		});
		this.discoveryBaseUrl = config.baseUrl;
		this.discoveryApiKey = config.apiKey;
		this.discoveryHeaders = config.additionalHeaders;
		this.discoveryFetch = customFetch ?? globalThis.fetch;

		if (this.isNamespace) {
			// The fetch is NOT started here — the wiring layer calls
			// `readiness.start(registrar)` once the registrar is bound.
			this.readiness = new NamespaceLineupReadiness({
				providerName: this.providerName,
				namespaceId: config.namespaceId ?? this.providerName,
				loadLineup: async (signal) => lineupFromDiscovered(await this.discoverModels(signal)),
				buildPerModelBackend: (entry, contextWindow) =>
					new OpenAICompatibleDriver({
						baseUrl: config.baseUrl,
						apiKey: config.apiKey,
						model: entry.id,
						contextWindow,
						providerName: this.providerName,
						...(config.logger !== undefined && { logger: config.logger }),
						...(config.fetch !== undefined && { fetch: config.fetch }),
						...(config.connectTimeoutMs !== undefined && {
							connectTimeoutMs: config.connectTimeoutMs,
						}),
						...(config.additionalHeaders !== undefined && {
							additionalHeaders: config.additionalHeaders,
						}),
					}),
				...(config.modelOverrides !== undefined && { modelOverrides: config.modelOverrides }),
				...(config.logger !== undefined && { logger: config.logger }),
				...(config.lineupRetryBaseMs !== undefined && { retryBaseMs: config.lineupRetryBaseMs }),
				...(config.lineupRetryMaxMs !== undefined && { retryMaxMs: config.lineupRetryMaxMs }),
			});
		}
	}

	/**
	 * Live provider discovery (R-MC3, catalog §4.1): query the OpenAI-
	 * compatible `/v1/models` endpoint with this host's own key. These endpoints
	 * expose only model ids; capability/pricing metadata fills from `models.dev`
	 * + local config via the layered resolver. Throws on a non-OK response or
	 * transport failure so the caller falls back without blocking startup; a
	 * reachable-but-empty lineup returns `[]`.
	 */
	async discoverModels(signal?: AbortSignal): Promise<DiscoveredModel[]> {
		const url = `${this.discoveryBaseUrl.replace(/\/$/, "")}/models`;
		const res = await this.discoveryFetch(url, {
			headers: {
				accept: "application/json",
				authorization: `Bearer ${this.discoveryApiKey}`,
				...this.discoveryHeaders,
			},
			...(signal && { signal }),
		});
		if (!res.ok) {
			throw new LLMError(
				`${this.providerName} model discovery failed: HTTP ${res.status}`,
				this.providerName,
				res.status,
			);
		}
		return parseOpenAIModelsList(await res.json());
	}

	async *chat(params: ChatParams): AsyncIterable<StreamChunk> {
		// Namespace guard: the placeholder owns no concrete model and must never
		// serve inference, even if a caller bypasses the readiness gate.
		if (this.isNamespace) {
			throw new LLMError(
				`${this.providerName} namespace backend is not directly invokable — lineup not yet resolved / backend not ready`,
				this.providerName,
			);
		}
		// Use `||` not `??` — callers sometimes pass `model: ""` as a "use default"
		// sentinel (the old hand-rolled driver treated empty string as missing).
		// Without this, empty string flows through and the upstream server rejects
		// with 400 "Unknown model:".
		const modelId = params.model || this.model;
		// OpenAI-compatible endpoints don't have a cache-breakpoint marker —
		// drop cache-role messages silently via null cacheProvider. They also
		// don't advertise a tool_call.id charset constraint, so use the
		// permissive envelope: ids/names round-trip raw, only the length cap
		// fires as a backstop against runaway upstream leaks (Kimi/Moonshot
		// template-token leakage in particular).
		const messages = toModelMessages(params.messages, {
			cacheProvider: null,
			resolveFileRef: params.resolveFileRef,
			targetEnvelope: PERMISSIVE_ENVELOPE,
			// This driver speaks /chat/completions (`.chatModel()` below), which
			// does not accept replayed assistant reasoning as input. Without a
			// providerKey, buildReasoningPart replays every prior thinking block as
			// bare text, so a long session — especially one that ran a reasoning
			// model like Kimi K2.7, or inherited thinking blocks from a prior
			// Anthropic/Bedrock turn — accumulates hundreds of thousands of tokens
			// of stale chain-of-thought. "openai" drops reasoning that lacks
			// encrypted continuation state, matching the mantle and opencode-go
			// openai-compatible legs.
			reasoningProviderOptions: "openai",
			// @ai-sdk/openai-compatible JSON-stringifies a {type:"content"} tool
			// output into the tool message string, so a tool-result image would
			// reach the model as base64 text, re-sent every turn. Send a text
			// placeholder instead.
			toolResultMedia: "text-only",
			midConversationSystem: true,
		});
		const tools = toToolSet(params.tools);

		yield* runProviderStream({
			modelId,
			providerName: this.providerName,
			signal: params.signal,
			stream: () =>
				streamText({
					model: this.provider.chatModel(modelId),
					messages,
					allowSystemInMessages: true,
					...(params.system && { system: params.system }),
					...(tools && { tools }),
					...(params.max_tokens && { maxOutputTokens: params.max_tokens }),
					...(params.temperature !== undefined && { temperature: params.temperature }),
					...(params.top_p !== undefined && { topP: params.top_p }),
					...(tools && params.tool_choice && { toolChoice: params.tool_choice }),
					abortSignal: params.signal,
					// Let route health and failover handle transport errors, including 429s.
					maxRetries: 0,
					// Reasoning effort: @ai-sdk/openai-compatible maps `reasoningEffort`
					// → `reasoning_effort` on the wire body (index.js:551) and routes it
					// via `providerOptions[this.providerOptionsName]`, where
					// `providerOptionsName` is derived from the `name` passed to
					// createOpenAICompatible — which this driver sets to `this.providerName`
					// (e.g. "zai" for z.AI). The SDK schema is free-form (z.string), so
					// the full bound effort enum ("low".."max") passes through verbatim.
					// Unlike the mantle OpenAI Responses path, z.AI accepts "max" natively,
					// so no folding is needed. Unset → omitted, leaving the provider's
					// server-side default (z.AI: thinking on, effort "max").
					...openAICompatibleProviderOptions(this.providerName, params.effort, tools !== undefined),
				}).fullStream,
			map: { estimateInputFromMessages: params.messages, vendor: "openai" },
		});
	}

	capabilities(): BackendCapabilities {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			// Most OpenAI-compatible providers don't expose prompt caching via
			// standard API surface. Override at the ModelRouter config layer if
			// a specific backend does (e.g. DeepSeek context-hash caching).
			prompt_caching: false,
			vision: true,
			extended_thinking: false,
			max_context: this.contextWindow,
		};
	}

	fallbackSupport(): DriverFallbackSupport {
		// Generic OpenAI-compatible endpoints expose no refusal-fallback protocol
		// (catalog §4.2). A refusal here walks the cluster's loop-host router.
		return {
			server_side_auto: false,
			publishes_allowed_targets: false,
			supports_fallback_credit: false,
		};
	}
}

/**
 * Provider options for the OpenAI-compatible request body. Keys the SDK does
 * not model (e.g. `tool_stream`) are spread verbatim into the wire body.
 *
 * z.AI only streams tool-call arguments incrementally when the request sets
 * `tool_stream: true`; without it a GLM tool call arrives as one finished
 * delta, so the live tool-input preview (`tool_use_args` stream chunks) has
 * nothing to show until the call is complete.
 */
function openAICompatibleProviderOptions(
	providerName: string,
	effort: ChatParams["effort"],
	hasTools: boolean,
): { providerOptions?: Record<string, Record<string, string | boolean>> } {
	const options: Record<string, string | boolean> = {};
	if (effort) options.reasoningEffort = effort;
	if (providerName === "zai" && hasTools) options.tool_stream = true;
	return Object.keys(options).length > 0 ? { providerOptions: { [providerName]: options } } : {};
}

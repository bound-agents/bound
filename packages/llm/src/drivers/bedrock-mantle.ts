/**
 * Bedrock Mantle driver.
 *
 * AWS serves multiple protocol surfaces behind `bedrock-mantle.{region}.api.aws`:
 *   - OpenAI GPT-5.x on an OpenAI-compatible Responses API at `/openai/v1`
 *   - Anthropic Claude on an Anthropic Messages API at `/anthropic/v1`
 *
 * Both surfaces authenticate with AWS SigV4 rather than a bearer token / API
 * key. The OpenAI Responses combination rules out the `openai-compatible`
 * driver two ways:
 *   1. `@ai-sdk/openai-compatible` speaks only `/chat/completions`; mantle
 *      GPT-5.x is Responses-only.
 *   2. its auth is a static API key, not request signing.
 *
 * So this driver pairs the *native* `@ai-sdk/openai` provider — the only
 * AI-SDK surface with a `.responses()` model — with a SigV4-signing `fetch`
 * (see `createSigV4Fetch`). The OpenAI provider still wants an `apiKey`; we
 * hand it a sentinel because the SigV4 `Authorization` header produced by
 * the signing fetch overwrites the SDK's `Bearer` header on the wire.
 *
 * Credentials come from the same place as the Bedrock driver: an explicit
 * profile via `fromIni` (honors SSO / sts:AssumeRole) when configured, else
 * the ambient node provider chain. Signing happens per-request inside the
 * fetch, so a short-term/SSO credential's rotation is honored without the
 * driver holding a long-lived token — the constraint on hosts that forbid
 * long-lived credentials.
 *
 * Caching: two regimes by model generation.
 *   - GPT-5.4/5.5: automatic prefix caching only, no marker mechanism. The
 *     driver places no breakpoints (`cacheProvider: null`) yet reports
 *     `prompt_caching: true`. Mantle's automatic cache is exact-match (see
 *     buildMantleOpenAIOptions docstring), so agent traffic gets ~0 reads.
 *   - GPT-5.6 family: accepts up to FOUR explicit `prompt_cache_breakpoint`s
 *     per request (see `supportsPromptCacheBreakpoints`). The driver spends
 *     one on the system/instructions message (stable-prefix anchor) and
 *     passes `cacheProvider: "openai"` so the agent loop's `{role:"cache"}`
 *     markers become message/part-level breakpoints via the bridge (capped
 *     at MAX_OPENAI_MESSAGE_BREAKPOINTS = 3).
 * Both regimes MUST request `promptCacheRetention: "24h"` — GPT-5.x doesn't
 * support the `in_memory` default and caches nothing without it (see
 * `buildMantleOpenAIOptions`). Cached-token accounting rides the existing
 * bridge path — `extractUsage` reads `cachedInputTokens` into
 * `cache_read_tokens`, which the agent-loop folds into contextDebug.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import type { Logger } from "@bound/shared";
import { context } from "@opentelemetry/api";
import { streamText } from "ai";
import {
	ANTHROPIC_ENVELOPE,
	isResponsesInputRejection,
	OPENAI_RESPONSES_ENVELOPE,
	summarizeRequestShape,
	toModelMessages,
	toToolSet,
} from "../bridge";
import { withUsageLimitResets } from "../bridge/usage-limit-frames";
import type { DiscoveredModel, SupportsModelDiscovery } from "../catalog/discovery";
import {
	isMantleModelAvailable,
	parseMantleModelsList,
	warnMantleRetentionConflict,
} from "../catalog/discovery-fetch";
import type { CreditStep } from "../fallback-credit";
import type { DriverFallbackSupport } from "../fallback-policy";
import type {
	BackendCapabilities,
	ChatParams,
	CountTokensOptions,
	LLMBackend,
	StreamChunk,
} from "../types";
import { resolveAwsCredentials } from "./aws-credential-cache";
import { floorAlwaysReasoningMaxTokens, isAlwaysReasoningModel } from "./bedrock-reasoning-guards";
import {
	CacheFieldRecoveryState,
	classifyCacheFieldRejection,
	isDurationTtl,
	walkErrorChain,
} from "./cache-field-recovery";
import { redeemFallbackCredit } from "./credit-redemption";
import {
	creditTokenOf,
	resolveFallbackTargetFromParams,
	serverToolsRanInChunks,
} from "./credit-redemption-config";
import {
	bindAsyncIterable,
	buildReasoningOrigin,
	EMPTY_COMPLETION_MAX_RETRIES,
	mapProviderStream,
	quantizeCacheTtl,
	resolveProviderFetch,
	withEmptyRetry,
	withEncryptedReasoningRetry,
} from "./shared";
import { createSigV4Fetch, type SigV4Credentials } from "./sigv4-fetch";
import {
	type ThinkingBindingAttempt,
	ThinkingBindingState,
	withThinkingBindingRecovery,
} from "./thinking-binding-recovery";
import { anthropicCountTokensSupported, countAnthropicMessagesTokens } from "./token-count";

/** SigV4 service name for the Bedrock mantle endpoint. */
export const MANTLE_SIGV4_SERVICE = "bedrock";

const PROVIDER_NAME = "bedrock-mantle";

export type BedrockMantleProviderMode = "anthropic" | "openai_responses";

/**
 * Derives the region-scoped mantle Responses base URL. The native OpenAI
 * provider appends `/responses` to this, so it stops at the `/openai/v1`
 * prefix. An explicit override wins verbatim — the one knob for adjusting
 * the path without a code change if AWS's routing differs by region.
 */
export function deriveMantleBaseUrl(region: string, override?: string): string {
	return override ?? `https://bedrock-mantle.${region}.api.aws/openai/v1`;
}

/**
 * Derives the region-scoped Mantle base URL for the selected protocol. The AI
 * SDK provider appends the terminal route (`/responses` or `/messages`), so
 * both defaults stop at the version prefix.
 */
export function deriveMantleBaseUrlForMode(
	region: string,
	mode: BedrockMantleProviderMode,
	override?: string,
): string {
	if (override) return override;
	switch (mode) {
		case "anthropic":
			return `https://bedrock-mantle.${region}.api.aws/anthropic/v1`;
		case "openai_responses":
			return deriveMantleBaseUrl(region);
	}
}

/**
 * The Anthropic SDK requires an apiKey and adds an `x-api-key` header. Mantle's
 * Anthropic Messages endpoint also accepts pure SigV4; strip the placeholder
 * key before signing so the wire request carries only AWS auth.
 */
function stripPlaceholderAnthropicApiKeyFetch(baseFetch: typeof fetch): typeof fetch {
	return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const request = new Request(input as RequestInfo | URL, init);
		request.headers.delete("x-api-key");
		return baseFetch(request);
	}) as typeof fetch;
}

/**
 * Classify a Mantle "model <id> isn't supported on this route" rejection.
 * The mantle host serves most models under `/v1` and some under
 * `/openai/v1`; a request on the wrong prefix is rejected with this documented
 * message. Duck-types the AI SDK error shape the way the cache-field classifier
 * does — walking `message` / `responseBody` / wrapped `lastError`/`cause` — and
 * matches the phrase, never a model-ID string (R-MC1). Any other error is not a
 * route-prefix rejection.
 */
function isRoutePrefixRejection(err: unknown): boolean {
	for (const node of walkErrorChain(err)) {
		const e = node as { message?: unknown; responseBody?: unknown };
		for (const text of [e.message, e.responseBody]) {
			if (typeof text === "string" && /isn't supported on this route/i.test(text)) return true;
		}
	}
	return false;
}

/** Maps bound's `"max"` effort to OpenAI's strongest supported level; unsupported values omit the option. */
function toReasoningEffort(
	effort: ChatParams["effort"],
): "low" | "medium" | "high" | "xhigh" | undefined {
	switch (effort) {
		case "low":
		case "medium":
		case "high":
		case "xhigh":
			return effort;
		case "max":
			return "xhigh";
		default:
			return undefined;
	}
}

/**
 * The OpenAI Responses `prompt_cache_options.ttl` wire vocabulary, as accepted by
 * @ai-sdk/openai LOCALLY: the provider-options schema validates this field with
 * `z.literal("30m")` (see node_modules .../@ai-sdk/openai/dist/index.js, the two
 * `ttl: z.literal("30m").optional()` sites on both the model-settings and the
 * Responses provider-options objects). It is the protocol's single cache lifetime;
 * any other value — including the Anthropic vocabulary's "5m"/"1h" or the OpenAI
 * docs' future "12h" that this pinned SDK does not yet admit — throws
 * InvalidArgumentError before a request is sent. Maintained in one place as the
 * local source of truth for the mapper below (R-MC14, catalog §2.1).
 */
const RESPONSES_CACHE_TTL_VALUES = ["30m"] as const;
type ResponsesCacheTtl = (typeof RESPONSES_CACHE_TTL_VALUES)[number];

/**
 * Map a configured `cache_ttl` into the OpenAI Responses protocol's own cache
 * lifetime before it is sent, the way {@link quantizeCacheTtl} maps to the
 * Anthropic/Converse "5m"/"1h" set. The configured value is expressed in the
 * Anthropic vocabulary ("5m"/"1h") or may already be a Responses value; either
 * way the Responses endpoint exposes exactly one lifetime, so any caching-intent
 * value collapses to it. Returns undefined when no caching is requested, so the
 * field is omitted. Never returns a value outside {@link RESPONSES_CACHE_TTL_VALUES},
 * which is the whole point: the SDK rejects anything else locally (#293).
 */
function quantizeResponsesCacheTtl(cacheTtl: string | undefined): ResponsesCacheTtl | undefined {
	if (cacheTtl === undefined) return undefined;
	// A value the SDK already accepts passes through; everything else (the
	// Anthropic "5m"/"1h", or a future "12h") collapses to the one supported
	// lifetime. The protocol admits a single value, so there is no nearest-neighbor
	// choice to make — caching intent maps to the only lifetime the field accepts.
	return (RESPONSES_CACHE_TTL_VALUES as readonly string[]).includes(cacheTtl)
		? (cacheTtl as ResponsesCacheTtl)
		: RESPONSES_CACHE_TTL_VALUES[0];
}

/**
 * Mantle's `openai.` model IDs bypass the SDK's reasoning-model detection, so `forceReasoning` preserves
 * `reasoningEffort`. `store: false` satisfies zero retention; GPT-5.x requires `promptCacheRetention: "24h"`.
 * See the Mantle cache gotcha for 5.4/5.5 exact-match behavior and 5.6 breakpoints.
 *
 * `reasoningSummary: null` is load-bearing, not decoration. @ai-sdk/openai defaults `reasoning.summary`
 * to `"detailed"` whenever a request is treated as a reasoning model AND carries a non-`none` effort
 * (openai-responses-language-model resolvedReasoningSummary). Because `forceReasoning: true` forces the
 * former and our effort mapping supplies the latter, the SDK would emit `reasoning.summary` on every
 * effort-bearing Mantle turn — which the Bedrock-Mantle Responses endpoint rejects with
 * `400 Unsupported parameter: 'reasoning.summary'` (it uses encrypted reasoning, not summaries). Pinning
 * `null` (the SDK checks `!== undefined`, schema is `.nullish()`) takes the explicit branch and drops the
 * field from the wire body. `undefined` would fall back into the `"detailed"` default and NOT fix it.
 *
 * `reasoningSummary` is the one exception: a route that publishes summarized
 * reasoning (bedrock-runtime Responses, e.g. `amazon.ergo-1.0`) passes
 * `"auto"` when the turn asks for `thinking.display: "summarized"`. The Mantle
 * host never sets it, so Mantle turns keep the pinned `null`.
 *
 * `alwaysReasoning` marks a model that cannot switch reasoning off. A
 * disabled-thinking turn then maps to `"low"` instead of `"none"`, which such a
 * model rejects or ignores (see `bedrock-reasoning-guards.ts`).
 */
export function buildMantleOpenAIOptions(
	effort: ChatParams["effort"],
	reasoningDisabled = false,
	/**
	 * Prompt-cache lifetime to request via `prompt_cache_options.ttl` (R-MC14).
	 * The configured `cache_ttl` arrives in the Anthropic vocabulary ("5m"/"1h");
	 * {@link quantizeResponsesCacheTtl} maps it into the OpenAI Responses protocol's
	 * own single lifetime ("30m") before it is sent, because the @ai-sdk/openai
	 * schema validates this field LOCALLY against `z.literal("30m")` and throws
	 * InvalidArgumentError on any other value before a request leaves the process
	 * (#293). Omitted when unset or when a prior rejection dropped the field for
	 * this route. `promptCacheRetention` "24h" is independent and always sent
	 * (GPT-5.x caches nothing without it).
	 */
	cacheTtl?: string,
	opts: { reasoningSummary?: "auto" | null; alwaysReasoning?: boolean } = {},
): Record<string, string | boolean | null | Record<string, string>> {
	const reasoningEffort = opts.alwaysReasoning
		? ((reasoningDisabled ? undefined : toReasoningEffort(effort)) ?? "low")
		: reasoningDisabled
			? "none"
			: toReasoningEffort(effort);
	const responsesTtl = quantizeResponsesCacheTtl(cacheTtl);
	return {
		store: false,
		promptCacheRetention: "24h",
		forceReasoning: true,
		reasoningSummary: opts.reasoningSummary ?? null,
		...(responsesTtl !== undefined && { promptCacheOptions: { ttl: responsesTtl } }),
		...(reasoningEffort && { reasoningEffort }),
	};
}

/**
 * Classify a Responses `400 Unsupported parameter: 'reasoning.summary'`. Walks
 * the same error chain as the cache-field classifier and matches the parameter
 * name only, so any other 400 is left alone.
 */
function isReasoningSummaryRejection(err: unknown): boolean {
	for (const node of walkErrorChain(err)) {
		const e = node as { message?: unknown; responseBody?: unknown };
		for (const text of [e.message, e.responseBody]) {
			if (
				typeof text === "string" &&
				/unsupported parameter:?\s*'?reasoning\.summary/i.test(text)
			) {
				return true;
			}
		}
	}
	return false;
}

export class BedrockMantleDriver implements LLMBackend, SupportsModelDiscovery {
	private openaiProvider?: ReturnType<typeof createOpenAI>;
	private anthropicProvider?: ReturnType<typeof createAnthropic>;
	private model: string;
	private contextWindow: number;
	private providerMode: BedrockMantleProviderMode;
	private logger?: Logger;
	/**
	 * Identity of THIS Mantle deployment, `${siteId}:${region}:${providerMode}`,
	 * or undefined when no siteId was supplied (tests). Used only on the
	 * openai_responses path: stamped onto minted encrypted reasoning and compared
	 * against each replayed block's `reasoning_origin` so a foreign blob is
	 * dropped before it 400s the turn. siteId is the load-bearing discriminator —
	 * two hosts can serve the same model in the same region with distinct
	 * deployments whose encrypted blobs don't cross-decrypt.
	 */
	private readonly reasoningOrigin?: string;
	// Discovery (R-MC3): region + the SigV4-signing fetch, so
	// `discoverModels()` can enumerate this host's entitled Mantle lineup via the
	// region-root `/v1/models` endpoint without reaching into the AI SDK provider.
	private readonly discoveryRegion: string;
	private readonly discoveryFetch: typeof fetch;
	private readonly discoveryBackendId: string;
	// Anthropic Messages base on the mantle host for `countTokens()`. In anthropic
	// mode it honors a `baseUrl` override; in openai_responses mode the override
	// names the Responses surface, so the default mantle Anthropic base is used.
	private readonly anthropicCountBaseUrl: string;
	// Local, in-memory prompt-cache request-recovery state (R-MC14). Keyed per
	// route (the model id this driver serves) and protocol field; never synced,
	// never keyed across models. Remembers which cache fields this provider
	// rejected so later turns skip the doomed field instead of re-failing.
	private readonly cacheRecovery = new CacheFieldRecoveryState();
	// Per-route thinking-binding recovery for the anthropic provider mode (#650).
	private readonly thinkingBinding = new ThinkingBindingState();
	// Mantle route-prefix recovery . The correct
	// path prefix (`/v1` vs `/openai/v1`) for a model is only on its model card; a
	// request on the wrong prefix is rejected with "model <id> isn't supported on
	// this route". The openai_responses provider is built on the documented default
	// prefix and, on that rejection, rebuilt ONCE on the other prefix and remembered
	// here per route (the served model id). Never a route failure; a fresh process
	// re-learns. Undefined = not yet learned (use the constructor default).
	private readonly routePrefixByModel = new Map<string, "/v1" | "/openai/v1">();
	// Retained so the openai provider can be rebuilt with the alternate prefix.
	private readonly rebuildOpenAIProvider?: (prefix: "/v1" | "/openai/v1") => void;
	// True when this route publishes summarized reasoning (bedrock-runtime
	// Responses). The Mantle host rejects `reasoning.summary`, so it stays false.
	private readonly reasoningSummaries: boolean;
	// Models whose route rejected `reasoning.summary` once. Remembered per served
	// model id so later turns send `null` and the one-shot retry never repeats.
	private readonly reasoningSummaryRejected = new Set<string>();

	constructor(config: {
		region: string;
		model: string;
		contextWindow: number;
		providerMode: BedrockMantleProviderMode;
		/** Explicit AWS profile (honors SSO/AssumeRole). Falls back to the node chain. */
		profile?: string;
		/** Override the derived mantle base URL (path differs by region, etc.). */
		baseUrl?: string;
		logger?: Logger;
		/**
		 * Custom fetch for wire-body interception (harness/test only). When set,
		 * it is the transport the SigV4 fetch delegates to, so a test can observe
		 * the signed request. Production leaves this unset and uses `logger`.
		 */
		fetch?: typeof fetch;
		/** Test seam for deterministic signing without touching the AWS chain. */
		credentials?: () => Promise<SigV4Credentials>;
		/** Per-backend connect / time-to-first-byte deadline (ms). */
		connectTimeoutMs?: number;
		/**
		 * This host's site id. Combined with region + providerMode to form the
		 * deployment identity stamped onto / compared against encrypted reasoning.
		 * Omitted in tests that don't exercise the cross-host path.
		 */
		siteId?: string;
		/**
		 * Account discriminator appended to the deployment identity (the backend or
		 * namespace id). Two AWS accounts on one host and region serve distinct
		 * deployments whose encrypted reasoning does not cross-decrypt.
		 */
		originDetail?: string;
		/**
		 * Route publishes summarized reasoning on Responses (bedrock-runtime). When
		 * true, a turn asking for `thinking.display: "summarized"` sends
		 * `reasoning.summary: "auto"`. Absent/false keeps Mantle's pinned `null`.
		 */
		reasoningSummaries?: boolean;
	}) {
		this.model = config.model;
		this.contextWindow = config.contextWindow;
		this.providerMode = config.providerMode;
		this.logger = config.logger;
		this.reasoningSummaries = config.reasoningSummaries === true;
		this.discoveryRegion = config.region;
		this.discoveryBackendId = config.originDetail ?? config.model;
		this.reasoningOrigin = buildReasoningOrigin({
			siteId: config.siteId,
			provider: PROVIDER_NAME,
			detail: config.originDetail
				? `${config.region}:${config.providerMode}:${config.originDetail}`
				: `${config.region}:${config.providerMode}`,
		});

		// Lazy credential provider — resolved per request inside the SigV4 fetch,
		// never at construction. fromIni honors SSO/AssumeRole for an explicit
		// profile; the node chain covers env / SSO cache / instance roles. The
		// shared resolver also honors a pending one-shot config-cache bust (SIGHUP),
		// re-reading ~/.aws/config once after a reload instead of per request.
		const credentials = config.credentials ?? (() => resolveAwsCredentials(config.profile));

		// Transport the signed request is handed to: explicit override (tests) →
		// logger-backed fetch → global fetch (inside createSigV4Fetch's default).
		const baseFetch = resolveProviderFetch(PROVIDER_NAME, config);

		const signedFetch = createSigV4Fetch({
			credentials,
			service: MANTLE_SIGV4_SERVICE,
			region: config.region,
			baseFetch,
		});
		// The signing fetch is also the discovery transport: `discoverModels()`
		// hits the region-root `/v1/models` endpoint with the same SigV4 credentials.
		this.discoveryFetch = signedFetch;
		this.anthropicCountBaseUrl =
			config.providerMode === "anthropic"
				? deriveMantleBaseUrlForMode(config.region, "anthropic", config.baseUrl)
				: deriveMantleBaseUrlForMode(config.region, "anthropic");

		if (config.providerMode === "anthropic") {
			this.anthropicProvider = createAnthropic({
				name: PROVIDER_NAME,
				baseURL: deriveMantleBaseUrlForMode(config.region, config.providerMode, config.baseUrl),
				// Placeholder only; stripPlaceholderAnthropicApiKeyFetch removes it
				// before SigV4 signing.
				apiKey: "sigv4",
				fetch: withUsageLimitResets(stripPlaceholderAnthropicApiKeyFetch(signedFetch)),
			});
		} else {
			// Build the openai Responses provider on the documented default prefix. A
			// rebuild closure (retained below) lets route-prefix recovery swap the
			// prefix on an "isn't supported on this route" rejection
			// WITHOUT re-signing credentials or rebuilding the fetch chain.
			const defaultBaseUrl = deriveMantleBaseUrlForMode(
				config.region,
				config.providerMode,
				config.baseUrl,
			);
			const makeOpenAI = (baseURL: string) =>
				createOpenAI({
					baseURL,
					// SigV4 supplies the real Authorization header; this sentinel only keeps
					// the SDK from throwing on a missing key. It is overwritten on the wire.
					apiKey: "sigv4",
					fetch: withUsageLimitResets(signedFetch),
				});
			this.openaiProvider = makeOpenAI(defaultBaseUrl);
			// Recovery rebuilds the provider pointed at the ALTERNATE path prefix. An
			// explicit `baseUrl` override pins the host+prefix verbatim, so a
			// config-overridden base URL is left out of recovery (the override is the
			// operator's deliberate choice). Otherwise swap `/openai/v1` <-> `/v1`.
			if (config.baseUrl === undefined) {
				this.rebuildOpenAIProvider = (prefix) => {
					this.openaiProvider = makeOpenAI(
						`https://bedrock-mantle.${config.region}.api.aws${prefix}`,
					);
				};
			}
		}
	}

	chat(params: ChatParams): AsyncIterable<StreamChunk> {
		return bindAsyncIterable(context.active(), this.chatStream(params));
	}

	/**
	 * Exact input-token count via Mantle's Anthropic
	 * `POST /anthropic/v1/messages/count_tokens` (#408), SigV4-signed like the
	 * data plane. Claude models only: Mantle answers 400/405 for other vendors, so
	 * a non-Claude id resolves `null` without a network call. The Messages body is
	 * built with the same bridge conversion the anthropic-mode `chat()` uses. Any
	 * failure resolves `null`.
	 */
	async countTokens(params: ChatParams, options?: CountTokensOptions): Promise<number | null> {
		const modelId = params.model || this.model;
		if (!anthropicCountTokensSupported(modelId)) return null;
		const signal = options?.signal ?? params.signal;
		try {
			const messages = toModelMessages(params.messages, {
				cacheProvider: "anthropic",
				cacheTtl: quantizeCacheTtl(params.cache_ttl),
				resolveFileRef: params.resolveFileRef,
				targetEnvelope: ANTHROPIC_ENVELOPE,
				reasoningProviderOptions: "anthropic",
				midConversationSystem: true,
			});
			const tools = toToolSet(params.tools);
			return await countAnthropicMessagesTokens({
				modelId,
				messages,
				...(params.system && { system: params.system }),
				...(tools && { tools }),
				...(params.tool_choice && { toolChoice: params.tool_choice }),
				...(params.max_tokens && { maxOutputTokens: params.max_tokens }),
				...(params.thinking?.type === "disabled" && {
					anthropicOptions: { thinking: { type: "disabled" } },
				}),
				baseUrl: this.anthropicCountBaseUrl,
				fetch: this.discoveryFetch,
				...(signal && { signal }),
			});
		} catch {
			return null;
		}
	}

	private async *chatStream(params: ChatParams): AsyncIterable<StreamChunk> {
		// `||` not `??`: callers pass `model: ""` as a "use default" sentinel.
		const modelId = params.model || this.model;
		const tools = toToolSet(params.tools);

		yield { type: "heartbeat" };

		if (this.providerMode === "anthropic") {
			const provider = this.anthropicProvider;
			if (!provider) throw new Error("Bedrock Mantle Anthropic provider was not initialized");
			const buildMessages = (stripThinking: boolean) =>
				toModelMessages(params.messages, {
					cacheProvider: "anthropic",
					cacheTtl: quantizeCacheTtl(params.cache_ttl),
					resolveFileRef: params.resolveFileRef,
					targetEnvelope: ANTHROPIC_ENVELOPE,
					reasoningProviderOptions: "anthropic",
					midConversationSystem: true,
					...(stripThinking && { stripThinking: true }),
				});
			// Build one Mantle Anthropic-mode attempt for `effectiveModel`. `credit`,
			// when set, carries the fallback-credit redemption state for an inline
			// credited retry (R-RT18, §7.3): the `fallback-credit-2026-07-01` beta rides
			// in the `anthropic-beta` header, the `fallback_credit_token` is added, and
			// earlier thinking blocks are NOT stripped. withEmptyRetry still guards the
			// empty-completion case per attempt. `binding` (#650) sends
			// `thinking.block_binding: drop_block` (the SDK adds its beta) unless thinking
			// is disabled, and strips replayed thinking on the signature-rejection retry.
			const buildStream = (
				effectiveModel: string,
				binding: ThinkingBindingAttempt,
				credit?: { step: CreditStep; token: string },
			): AsyncIterable<StreamChunk> => {
				const messages = buildMessages(binding.stripThinking);
				const thinkingDisabled = params.thinking?.type === "disabled";
				const runAttempt = (): AsyncIterable<StreamChunk> =>
					mapProviderStream({
						providerName: PROVIDER_NAME,
						stream: () =>
							streamText({
								model: provider.messages(effectiveModel),
								messages,
								allowSystemInMessages: true,
								...(params.system && { system: params.system }),
								...(tools && { tools }),
								...(params.max_tokens && { maxOutputTokens: params.max_tokens }),
								...(params.temperature !== undefined && { temperature: params.temperature }),
								...(params.top_p !== undefined && { topP: params.top_p }),
								...(tools && params.tool_choice && { toolChoice: params.tool_choice }),
								maxRetries: 0,
								abortSignal: params.signal,
								providerOptions: {
									anthropic: {
										...(thinkingDisabled && {
											thinking: { type: "disabled" },
										}),
										...(!thinkingDisabled &&
											binding.controls && {
												thinking: { blockBinding: { prefixMismatchBehavior: "drop_block" } },
											}),
										// Credited retry: the beta rides in the anthropic-beta header
										// and the token is sent when the step carries it (drop-token
										// forfeits the credit by omitting both).
										...(credit && { anthropicBeta: ["fallback-credit-2026-07-01"] }),
										...(credit?.step.includeToken && {
											fallbackCreditToken: credit.token,
										}),
									},
								} as Record<string, unknown> as never,
							}).fullStream,
						map: { estimateInputFromMessages: params.messages, usageProvider: "anthropic" },
					});

				return withEmptyRetry(runAttempt, {
					maxRetries: EMPTY_COMPLETION_MAX_RETRIES,
					isAborted: () => params.signal?.aborted ?? false,
					providerName: PROVIDER_NAME,
					modelId: effectiveModel,
					logger: this.logger,
				});
			};

			// Wrap the primary attempt with the inline credit-redemption executor
			// (R-RT18, §7.3). A co-located credit-bearing refusal replays the step-down
			// against the fallback target; a non-co-located / token-less refusal flows
			// through for the loop-host router. `reasoningOrigin` is this deployment's
			// identity, which the bridge stamps onto the refusal's credit endpoint.
			const endpoint = this.reasoningOrigin ?? "";
			yield* withThinkingBindingRecovery({
				routeId: modelId,
				state: this.thinkingBinding,
				controlsApplicable: true,
				isNonContent: (chunk) => chunk.type === "heartbeat",
				run: (binding) =>
					redeemFallbackCredit(buildStream(modelId, binding), {
						driver: this.fallbackSupport(),
						executingEndpoint: endpoint,
						resolveTarget: () => resolveFallbackTargetFromParams(params, endpoint),
						serverToolsRan: serverToolsRanInChunks,
						runStep: (step, target, refusedChunks) => {
							const token = creditTokenOf(refusedChunks);
							return buildStream(
								target.targetModel,
								binding,
								step.includeToken ? { step, token } : { step, token: "" },
							);
						},
					}),
			});
			return;
		}

		// Apply the remembered route-prefix decision for this model before building the
		// provider reference: a route that learned the alternate prefix
		// on an earlier turn starts there, so a second turn never re-triggers the
		// "isn't supported on this route" rejection. A fresh route uses the ctor default.
		const rememberedPrefix = this.routePrefixByModel.get(modelId);
		if (rememberedPrefix && this.rebuildOpenAIProvider) {
			this.rebuildOpenAIProvider(rememberedPrefix);
		}
		const provider = this.openaiProvider;
		if (!provider) throw new Error("Bedrock Mantle OpenAI Responses provider was not initialized");
		// Prompt-cache request recovery (R-MC14): the route's cache fields are
		// attempted by default and only dropped once this provider has rejected
		// them — no model-ID branch. The decision is remembered per route (keyed by
		// the served model id) and protocol field. `prompt_cache_breakpoint` governs
		// the explicit `{role:"cache"}` markers (GPT-5.6 family accepts up to four;
		// GPT-5.4/5.5 reject the field and ride the automatic exact-match cache after
		// one recovery). Replaces the old supportsPromptCacheBreakpoints(modelId)
		// model-string gate (#292).
		const breakpointDecision = this.cacheRecovery.decisionFor(modelId, "prompt_cache_breakpoint");
		const breakpointsSupported = breakpointDecision?.kind !== "drop";
		// Build the Responses `input` from history. `stripEncryptedReasoning` lets
		// the layer-2 recovery re-build with all encrypted reasoning removed on a
		// deployment-mismatch rejection (see the catch below).
		const buildMessages = (stripEncryptedReasoning: boolean) =>
			toModelMessages(params.messages, {
				cacheProvider: breakpointsSupported ? "openai" : null,
				resolveFileRef: params.resolveFileRef,
				targetEnvelope: OPENAI_RESPONSES_ENVELOPE,
				// Replay native OpenAI reasoning state (store:false encrypted content)
				// so GPT-5.x reconstructs its prior chain-of-thought across turns —
				// tool-call-justification continuity. buildReasoningPart keeps thinking
				// blocks that carry reasoning_encrypted_content and drops those that
				// don't (prior opus/Anthropic blocks, signature-only): @ai-sdk/openai
				// would skip the latter under store:false with a per-block warning, so
				// dropping at the boundary is equivalent and silences the flood.
				reasoningProviderOptions: "openai",
				// Layer 1: this deployment's identity. buildReasoningPart drops any
				// replayed encrypted reasoning whose reasoning_origin was minted on a
				// DIFFERENT deployment — the cross-host blob that would 400 the turn.
				...(this.reasoningOrigin && { reasoningOrigin: this.reasoningOrigin }),
				// Layer 2 recovery: on a deployment-mismatch rejection, re-build with
				// ALL encrypted reasoning dropped (stamped foreign, unstamped legacy, or
				// matching-but-still-rejected), so legacy and unforeseen cases self-heal.
				...(stripEncryptedReasoning && { stripEncryptedReasoning: true }),
				midConversationSystem: true,
			});

		// System-anchor breakpoint (GPT-5.6 family): spend one of the four
		// breakpoints on the system/instructions message so the big stable
		// prefix (persona + orientation + schema + volatile-stable) caches at
		// its boundary even when no message-level marker lands. Passing a
		// SystemModelMessage (not a bare string) lets providerOptions ride
		// through standardizePrompt → convertToLanguageModelPrompt → the
		// Responses converter's system/developer branch, which reads
		// MESSAGE-level promptCacheBreakpoint. Mirrors the Bedrock driver's
		// system cachePoint anchor (see bedrock.ts "Cache-anchor gating").
		const systemParam = params.system
			? breakpointsSupported
				? {
						role: "system" as const,
						content: params.system,
						providerOptions: {
							openai: { promptCacheBreakpoint: { mode: "explicit" as const } },
						},
					}
				: params.system
			: undefined;

		// Prompt-cache ttl request + recovery (R-MC14): send the configured cache_ttl
		// verbatim via `prompt_cache_options.ttl` unless a prior rejection on this route
		// recorded a replacement value or a drop. The remembered decision wins; a fresh
		// route sends the configured value and lets the catch below correct it.
		const ttlDecision =
			this.cacheRecovery.decisionFor(modelId, "prompt_cache_options.ttl") ??
			this.cacheRecovery.decisionFor(modelId, "prompt_cache_options");
		const requestedCacheTtl =
			ttlDecision?.kind === "drop"
				? undefined
				: ttlDecision?.kind === "use-value"
					? ttlDecision.value
					: params.cache_ttl;

		// new request (new SigV4 signature, new stream), not a replayed one.
		// Always-reasoning guards (bedrock-reasoning-guards.ts): no `none` effort and
		// a cap floor so a small internal-call budget still leaves room for text.
		const alwaysReasoning = isAlwaysReasoningModel(modelId);
		const maxOutputTokens = floorAlwaysReasoningMaxTokens(params.max_tokens || undefined, modelId);
		// Summarized reasoning: only on a route that publishes it (bedrock-runtime),
		// only when the turn asks for it, and never again after this route rejected it.
		const sendReasoningSummary =
			this.reasoningSummaries &&
			params.thinking?.type === "adaptive" &&
			params.thinking.display === "summarized" &&
			!this.reasoningSummaryRejected.has(modelId);
		const runAttempt = (
			attemptMessages: ReturnType<typeof buildMessages>,
		): AsyncIterable<StreamChunk> =>
			mapProviderStream({
				providerName: PROVIDER_NAME,
				stream: () =>
					streamText({
						model: provider.responses(modelId),
						messages: attemptMessages,
						allowSystemInMessages: true,
						...(systemParam && { system: systemParam }),
						...(tools && { tools }),
						...(maxOutputTokens !== undefined && { maxOutputTokens }),
						...(params.temperature !== undefined && { temperature: params.temperature }),
						...(params.top_p !== undefined && { topP: params.top_p }),
						...(tools && params.tool_choice && { toolChoice: params.tool_choice }),
						maxRetries: 0,
						abortSignal: params.signal,
						providerOptions: {
							openai: buildMantleOpenAIOptions(
								params.effort,
								params.thinking?.type === "disabled",
								requestedCacheTtl,
								{
									reasoningSummary: sendReasoningSummary ? "auto" : null,
									alwaysReasoning,
								},
							),
						},
					}).fullStream,
				map: {
					vendor: "openai",
					estimateInputFromMessages: params.messages,
					// Mantle GPT-5.x streams the answer as a sequence of progressively
					// re-stated `message` items (each a prefix-extension of the prior,
					// interleaved with reasoning rounds). Without coalescing, the
					// default `outputText += text` concatenates every draft and a
					// single reply lands N-fold duplicated — verified live
					// against gpt-5.5 (sixfold). Emit only forward progress so the
					// stream converges to exactly the final item.
					coalescePrefixItems: true,
					// Mantle routes GPT-5.x over the OpenAI Responses protocol, whose
					// default cache lifetime is 30m. Stamp it so the cost layer prices a
					// reported 30m write split as a lifetime-matched rate, not an estimate.
					cacheWriteDefaultLifetime: "30m",
				},
			});

		// withEmptyRetry handles the empty-completion retry; withEncryptedReasoningRetry
		// (shared) adds the ONE encrypted-reasoning strip-and-retry (layer 2). A
		// deployment-mismatch rejection means the replayed encrypted reasoning was
		// minted elsewhere (or a legacy/unforeseen case layer-1 origin matching didn't
		// catch); it rebuilds the input with ALL encrypted reasoning stripped and
		// reissues exactly once. Any other error — and a second encrypted-reasoning
		// rejection — propagates, but an invalid-`input` 400 is annotated first.
		// Prompt-cache request recovery (R-MC14) wraps the encrypted-reasoning retry:
		// if the provider rejects a cache field (prompt_cache_options.ttl or
		// prompt_cache_breakpoint), record the decision per route and reissue ONCE
		// with the field corrected/dropped. This rejection is NOT a route failure and
		// NOT a refusal — it is handled here, inside the driver, before the stream
		// reaches route-health, so the route stays healthy and the turn still lands.
		const runWithReasoningRetry = (): AsyncIterable<StreamChunk> =>
			withEncryptedReasoningRetry({
				build: buildMessages,
				run: (attemptMessages) =>
					withEmptyRetry(() => runAttempt(attemptMessages), {
						maxRetries: EMPTY_COMPLETION_MAX_RETRIES,
						isAborted: () => params.signal?.aborted ?? false,
						providerName: PROVIDER_NAME,
						modelId,
						logger: this.logger,
					}),
				onStrip: () =>
					this.logger?.warn?.(
						`[${PROVIDER_NAME}] encrypted-reasoning rejected (cross-deployment replay); retrying once with encrypted reasoning stripped`,
						{ model: modelId },
					),
			});

		try {
			yield* runWithReasoningRetry();
		} catch (err) {
			// Unsupported reasoning summary: this route advertised summaries but rejected
			// `reasoning.summary`. Only reachable when this attempt SENT a summary (a
			// bedrock-runtime route + a summarized turn), so a Mantle-host route never
			// retries here. Record the rejection for this model and reissue ONCE; the
			// retry sends `null` (the recorded rejection gates `sendReasoningSummary`),
			// so a second summary rejection is impossible and any other error propagates.
			if (sendReasoningSummary && isReasoningSummaryRejection(err)) {
				this.reasoningSummaryRejected.add(modelId);
				this.logger?.warn?.(
					`[${PROVIDER_NAME}] reasoning.summary rejected; retrying once without it and remembering for this route`,
					{ model: modelId },
				);
				yield* this.chatStream(params);
				return;
			}
			// A cache-field rejection: record the per-route decision and reissue once.
			// The ttl field accepts duration strings; a provider-listed value is reused
			// only when it is one (a Responses endpoint listing implicit/explicit modes
			// for ttl is not a usable duration → drop). Breakpoints never carry a reusable
			// value, so a rejection always drops them.
			const cacheRejection = classifyCacheFieldRejection(err);
			if (
				cacheRejection &&
				!this.cacheRecovery.decisionFor(modelId, cacheRejection.field) &&
				(cacheRejection.field === "prompt_cache_options.ttl" ||
					cacheRejection.field === "prompt_cache_options" ||
					cacheRejection.field === "prompt_cache_breakpoint")
			) {
				const decision = this.cacheRecovery.record(modelId, cacheRejection, {
					validValues:
						cacheRejection.field === "prompt_cache_options.ttl" &&
						cacheRejection.supportedValue !== undefined &&
						isDurationTtl(cacheRejection.supportedValue)
							? [cacheRejection.supportedValue]
							: [],
				});
				this.logger?.warn?.(
					`[${PROVIDER_NAME}] prompt-cache field '${cacheRejection.field}' rejected; retrying once (${decision.kind === "use-value" ? `value=${decision.value}` : "dropped"}) and remembering for this route`,
					{ model: modelId },
				);
				// The remembered decision reshapes the request via the decisionFor reads
				// above (breakpointsSupported / requestedCacheTtl), so a fresh dispatch
				// applies it. Rebuild those from the recorded decision for this one retry.
				yield* this.chatStream(params);
				return;
			}
			// Route-prefix rejection: the mantle host rejects a request
			// on the wrong path prefix with "model <id> isn't supported on this route".
			// Flip `/openai/v1` <-> `/v1`, remember the working prefix for this route, and
			// reissue ONCE. Never a route failure. Skipped when an explicit baseUrl pins
			// the prefix (no rebuild closure) or the prefix was already learned.
			if (
				this.rebuildOpenAIProvider &&
				!this.routePrefixByModel.has(modelId) &&
				isRoutePrefixRejection(err)
			) {
				const current = deriveMantleBaseUrlForMode(this.discoveryRegion, "openai_responses");
				const alternate = current.endsWith("/openai/v1") ? "/v1" : "/openai/v1";
				this.routePrefixByModel.set(modelId, alternate);
				this.logger?.warn?.(
					`[${PROVIDER_NAME}] route-prefix rejection; retrying once on '${alternate}' and remembering for this route`,
					{ model: modelId },
				);
				yield* this.chatStream(params);
				return;
			}
			// Responses request-body rejection (`Invalid 'input': value did not
			// match any expected variant` and the broader invalid-`input` 400
			// family) fires at the OpenAI wire AFTER the SDK's local validatePrompt
			// passes — the serialized `input` item that failed is not recoverable
			// from any persisted record. Emit a privacy-safe structural summary of
			// the messages that produced the request so the next occurrence is
			// diagnosable (kinds/roles/counts/output-forms only; never text, data,
			// args, or results). Re-throw unchanged — this is a pure observation.
			if (isResponsesInputRejection(err)) {
				this.logger?.warn?.(`[${PROVIDER_NAME}] Responses request rejected: invalid input shape`, {
					model: modelId,
					requestShape: summarizeRequestShape(params.messages),
				});
			}
			throw err;
		}
	}

	capabilities(): BackendCapabilities {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			// OpenAI Responses mode caches automatically; Anthropic mode uses
			// explicit Anthropic cache_control breakpoints.
			prompt_caching: true,
			vision: true,
			extended_thinking: this.providerMode === "anthropic",
			max_context: this.contextWindow,
		};
	}

	/**
	 * Live provider discovery (R-MC3, catalog §4.1): enumerate this
	 * host's entitled Mantle lineup via the region-root `/v1/models` endpoint
	 * (`https://bedrock-mantle.<region>.api.aws/v1/models`), signed with the same
	 * SigV4 credentials as the data plane. The `/openai/v1` and `/anthropic/v1`
	 * prefixes serve protocol surfaces, not the catalog; only the root path lists
	 * models. The listing carries bare entitlement rows (`{id, object, owned_by,
	 * status, data_retention}`) with no limits, pricing, or display name, so
	 * discovery reports a proven retention conflict for the configured route,
	 * then excludes unavailable rows (#680). Lower metadata layers fill limits
	 * and pricing. Per-region entitlement means a model the region does not
	 * serve is never advertised by this host. Rejects on a non-OK response or
	 * transport failure so the caller degrades to config + `models.dev` (R-MC6);
	 * a reachable-but-empty account returns `[]`.
	 */
	async discoverModels(signal?: AbortSignal): Promise<DiscoveredModel[]> {
		const url = `https://bedrock-mantle.${this.discoveryRegion}.api.aws/v1/models`;
		const res = await this.discoveryFetch(url, {
			headers: { accept: "application/json" },
			...(signal && { signal }),
		});
		if (!res.ok) {
			throw new Error(`${PROVIDER_NAME} model discovery failed: HTTP ${res.status}`);
		}
		const models = parseMantleModelsList(await res.json());
		const configuredModel = models.find((model) => model.providerModelId === this.model);
		if (configuredModel && !signal?.aborted) {
			warnMantleRetentionConflict(
				this.logger,
				this.discoveryBackendId,
				this.discoveryRegion,
				configuredModel,
			);
		}
		return models.filter(isMantleModelAvailable);
	}

	fallbackSupport(): DriverFallbackSupport {
		// Bedrock Mantle: same protocol surface as Bedrock Runtime for fallback —
		// no server-side auto, no published targets, mints/redeems credit (catalog §4.2).
		return {
			server_side_auto: false,
			publishes_allowed_targets: false,
			supports_fallback_credit: true,
		};
	}
}

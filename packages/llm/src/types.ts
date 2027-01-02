import type { inferenceRequestPayloadSchema } from "@bound/shared";
import type { z } from "zod";
import type { DiscoveredModel } from "./catalog/discovery";
import type { DriverFallbackSupport } from "./fallback-policy";
import type { ModelDeclinedOutcome } from "./model-declined";
export interface LLMBackend {
	chat(params: ChatParams): AsyncIterable<StreamChunk>;
	capabilities(): BackendCapabilities;
	/**
	 * Static refusal-fallback protocol capabilities (R-MC7, catalog
	 * §4.2). Routing and refusal-fallback logic branch on this descriptor rather
	 * than provider-name conditionals. Every driver declares it; the three flags
	 * (`server_side_auto`, `publishes_allowed_targets`, `supports_fallback_credit`)
	 * decide whether an `auto`-mode refusal delegates server-side, walks published
	 * allowed targets, or redeems an endpoint-bound credit inline.
	 */
	fallbackSupport(): DriverFallbackSupport;
	/**
	 * Optional, provider-neutral self-configuration contract. Present only on
	 * drivers that resolve their model lineup asynchronously (e.g. fetch model
	 * metadata + pricing + limits from the provider at runtime). Absent → the
	 * backend is fully ready at construction (today's synchronous behavior for
	 * all built-in drivers).
	 *
	 * A backend exposing `readiness` registers a not-ready placeholder under
	 * its config `id` at construction; the router excludes it from selection
	 * (`notReady` set) and `resolveModel` defers requests to it as
	 * `transient-unavailable` until the driver calls `registrar.register(...)`.
	 * The wiring layer calls `readiness.start(registrar)` after construction;
	 * the driver fetches its lineup (with retry) and, on success, describes its
	 * models via the registrar — which materializes one router backend per
	 * model id. No umans-specific symbol leaks into the router or CLI.
	 */
	readiness?: BackendReadiness;
	/**
	 * Optional, provider-neutral auth-refresh hook (#285, spec §6.1, R-RT13). The
	 * agent loop calls this when a route fails with an auth-expiry classification
	 * (`401`/`403`) BEFORE tripping backoff: a token-bearing driver attempts a
	 * silent credential refresh and resolves `true` on success. Only a failed (or
	 * absent) refresh places the route in backoff and raises a re-login advisory,
	 * because re-login needs a human. Absent on drivers with no refreshable
	 * credential (static apiKey, Bedrock SigV4) — the loop then treats the auth
	 * failure as unrecoverable and advises immediately.
	 */
	refreshAuth?(): Promise<boolean>;
	/**
	 * Optional exact input-token count from a free provider endpoint (#383):
	 * Anthropic `POST /v1/messages/count_tokens`, Bedrock Runtime `CountTokens`.
	 * Counts the request `chat(params)` would send (system, messages, tools,
	 * thinking). Resolves `null` on any failure or when the model is unsupported;
	 * it never throws for a provider-side error, so callers fall back to the local
	 * estimator. Absent on drivers with no counting endpoint.
	 */
	countTokens?(params: ChatParams, options?: CountTokensOptions): Promise<number | null>;
	/**
	 * Optional decision-model call (System One `noul` / `choice` / `score`
	 * questions over one shared `state`). Present on drivers that can reach a
	 * decision endpoint. A decision-only backend (`capabilities().modality ===
	 * "decision"`) rejects `chat()` with an `LLMError`; a chat backend that
	 * implements this method rejects `decide()` the same way.
	 */
	decide?(params: DecisionParams): Promise<DecisionResult>;
}

/**
 * Output modality of a model route. `chat` is the generative streaming surface
 * every driver speaks; `decision` is a fixed-format evaluator that answers typed
 * questions with calibrated probabilities in one forward pass (System One).
 * Absent on a capability record means `chat`.
 */
export type ModelModality = "chat" | "decision";

/** `true` when the capability record describes a decision-only route. */
export function isDecisionModality(caps: { modality?: ModelModality } | null | undefined): boolean {
	return caps?.modality === "decision";
}

/**
 * Shared context or question text for a decision call. System One accepts a
 * string, a JSON object, or an array of parts (text and image parts for
 * multimodal state); `null`, numbers, and booleans are rejected upstream.
 */
export type DecisionContent = string | Record<string, unknown> | unknown[];

export type DecisionQuestion =
	| {
			/** Probability that the condition holds (0–1). */
			type: "noul";
			instructions: DecisionContent;
			criteria?: { true?: DecisionContent; false?: DecisionContent };
	  }
	| {
			/** One option key from `criteria`, with a probability per option. */
			type: "choice";
			instructions: DecisionContent;
			criteria: Record<string, DecisionContent | null>;
	  }
	| {
			/** A value on the ordered `criteria` rubric (2–10 levels). */
			type: "score";
			instructions: DecisionContent;
			criteria: DecisionContent[];
	  }
	| {
			/** Region/box question on image state; fields forwarded verbatim. */
			type: "box";
			instructions: DecisionContent;
			[key: string]: unknown;
	  };

export interface DecisionParams {
	/** Provider model id; omitted → the backend's configured model. Never a logical alias. */
	model?: string;
	/** Stable Bound thread id for provider-side session affinity. */
	threadId?: string;
	state: DecisionContent;
	/** Questions keyed by caller-chosen ids; answers come back under the same ids. */
	questions: Record<string, DecisionQuestion>;
	signal?: AbortSignal;
}

export type DecisionAnswer =
	| { type: "noul"; noul: number }
	| {
			type: "choice";
			choice: string;
			probabilities: Record<string, number>;
			confidence?: number;
	  }
	| {
			type: "score";
			score: number;
			/** Level index (`"0"`, `"1"`, …) → rubric entry. */
			legend?: Record<string, unknown>;
			probabilities?: Record<string, number>;
			confidence?: number;
	  }
	| { type: "box"; [key: string]: unknown };

export interface DecisionUsage {
	input_tokens: number;
	/** Reported output tokens; decision models bill input only. */
	output_tokens: number;
	cache_read_tokens: number | null;
	cache_write_tokens: number | null;
}

export interface DecisionResult {
	/** Model that served the call, as the provider reported it. */
	model: string;
	/**
	 * Answers keyed by question id. A question the model refused comes back
	 * absent; callers check each id they asked.
	 */
	answers: Record<string, DecisionAnswer>;
	usage: DecisionUsage;
	/** Provider request id, when returned. */
	id?: string;
	/** Authoritative USD cost stamped by the executing host (relay). */
	cost_usd?: number;
	cost_breakdown?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	pricing_source?: string;
}

export interface CountTokensOptions {
	/** Aborts the count request (e.g. the caller's bounded timeout). */
	signal?: AbortSignal;
}

/**
 * Async self-configuration handle for a dynamic, multi-model provider. See
 * `LLMBackend.readiness`.
 */
export interface BackendReadiness {
	/** True once `register(...)` has run (models materialized). */
	isReady(): boolean;
	/**
	 * True once discovery has settled even if it has not succeeded: the first
	 * lineup fetch attempt finished (registered, failed, or came back empty) or
	 * the startup grace window elapsed. Until then the local inventory is still
	 * loading, so a missing model cannot be declared removed (#667). A provider
	 * whose fetch keeps failing settles anyway, so its later retries never hide
	 * a real unknown-model diagnostic.
	 */
	isSettled(): boolean;
	/**
	 * Kick off the background lineup fetch. The wiring layer calls this after
	 * construction, passing a registrar bound to the live config + router. The
	 * driver must not start fetching in its constructor (the registrar isn't
	 * available there) and must gate any `register` call behind the disposed
	 * flag so a fetch that resolves after `dispose()` is a no-op.
	 */
	start(registrar: ModelRegistrar): void;
	/**
	 * Mark this readiness handle superseded. Cancels any in-flight fetch and
	 * prevents future `register` calls. Called by the router on `reload()` for
	 * backends being replaced, so a stale fetch can't register into the live
	 * router.
	 */
	dispose(): void;
}

/**
 * Provider-neutral per-model metadata a dynamic driver supplies to the
 * registrar. Carries no provider-specific fields — the same shape would
 * describe any future async/multi-model provider.
 */
export interface ModelDescriptor {
	id: string;
	/**
	 * Raw provider model id this descriptor expands from (e.g. `claude-opus-5.5`),
	 * when `id` is a namespace-prefixed expanded id (`copilot-claude-opus-5.5`).
	 * The expansion wiring keys per-model config overrides off this, since `id`
	 * carries the namespace prefix. Absent on statically-configured descriptors.
	 */
	providerModelId?: string;
	/**
	 * Provider-layer discovery metadata captured when a self-configuring namespace
	 * fetched its lineup (e.g. Copilot's `/models` `adaptive_thinking` / effort
	 * ladder / vision). Passed directly into catalog resolution for expanded
	 * backends so provider-only facts aren't lost when per-model discovery is
	 * skipped.
	 */
	discovered?: DiscoveredModel;
	/**
	 * The provider-callable id the per-model driver sends (e.g. a Bedrock
	 * inference-profile id `global.amazon.ergo-1.0` for a bare
	 * `amazon.ergo-1.0`). Runtime-only catalog metadata: it picks the exact
	 * `models.dev` row to fill gaps from, and never changes `id`,
	 * `providerModelId`, logical-model grouping, or override keys.
	 */
	callableId?: string;
	capabilities: BackendCapabilities;
	/**
	 * Operator-set per-M prices. Every component is optional and PRESENCE is the
	 * override signal: an explicit `0` (a free model) is a price, an absent field
	 * is a gap that falls through to catalog pricing. Never default a missing
	 * component to `0` when mapping this into a shared-config row.
	 */
	pricing?: {
		inputPerM?: number;
		outputPerM?: number;
		cacheReadPerM?: number;
		cacheWritePerM?: number;
		cacheWrite1hPerM?: number;
	};
	maxOutputTokens?: number;
}

/**
 * Callback handed to a dynamic driver via `readiness.start(registrar)`. The
 * driver only *describes* its models (`ModelDescriptor`) and supplies each
 * model's per-model `LLMBackend`. The registrar implementation (constructed in
 * the CLI layer, where the shared config + router are in scope) owns the
 * shared-config pricing-row writes, the router-primitive calls, advertisement,
 * and not-ready clearing — keeping `@bound/llm` free of any `@bound/core`
 * dependency.
 *
 * `register` is idempotent per `providerId`: a second call (e.g. after a
 * config reload + re-expansion) replaces the prior set registered under that
 * id rather than accumulating duplicates.
 */
export interface ModelRegistrar {
	register(
		providerId: string,
		models: Array<{ descriptor: ModelDescriptor; backend: LLMBackend }>,
	): void;
}

export interface ChatParams {
	/**
	 * Backend-specific model identifier. If omitted, the driver uses the model
	 * from its constructor config.
	 *
	 * WARNING: This must match the provider's model ID format (e.g., Bedrock ARN).
	 * Do NOT pass logical aliases like "opus" — the ModelRouter handles alias resolution.
	 */
	model?: string;
	/** Stable Bound thread id for provider-side session affinity/telemetry. */
	threadId?: string;
	messages: LLMMessage[];
	tools?: ToolDefinition[];
	max_tokens?: number;
	temperature?: number;
	/**
	 * Nucleus-sampling cutoff (0–1). Forwarded verbatim to the AI SDK's top-level
	 * `topP` on every driver that passes sampling params (same treatment as
	 * `temperature`). OpenAI's own guidance is to alter this OR temperature, not
	 * both; we don't enforce that — a caller sending both gets both on the wire
	 * and the provider resolves it. Unset → omitted (provider default).
	 */
	top_p?: number;
	/**
	 * Tool-selection strategy, in the AI SDK's provider-neutral shape:
	 *  - "auto"     — model decides (SDK/provider default when tools present)
	 *  - "none"     — never call a tool this turn
	 *  - "required" — must call some tool
	 *  - { type: "tool", toolName } — must call exactly that tool
	 * Forwarded to `streamText`'s `toolChoice`, which each provider adapter maps
	 * to its own wire form. Only meaningful alongside `tools`; drivers omit it
	 * when no tools are present (a bare `toolChoice` with no tools is rejected by
	 * some providers). Unset → omitted (provider default, i.e. "auto").
	 */
	tool_choice?: "auto" | "none" | "required" | { type: "tool"; toolName: string };
	system?: string;
	/**
	 * Extended thinking configuration. When set, the model produces
	 * reasoning content blocks before the final response.
	 *
	 * Two discriminants:
	 *  - `{type: "enabled", budget_tokens: N}` — legacy shape. Claude
	 *    thinks for up to N tokens. 400s on Opus 4.7.
	 *  - `{type: "adaptive", display?}` — model-controlled depth; works
	 *    on Opus 4.6+ and required on Opus 4.7. Pair with `effort` below
	 *    to control how much thinking the model does. `display` defaults
	 *    to "omitted" on Opus 4.7 — set "summarized" to get visible
	 *    reasoning text in stream chunks.
	 *
	 * Only supported by Anthropic (direct) and Bedrock (Converse API)
	 * backends. Other backends silently ignore this field.
	 */
	thinking?:
		| { type: "enabled"; budget_tokens: number }
		| { type: "adaptive"; display?: "omitted" | "summarized" }
		| { type: "disabled" };
	/**
	 * Reasoning-depth / token-spend lever. A FREE-FORM string: the accepted
	 * vocabulary is provider-specific and validated per-driver, not by this
	 * type. The canonical Anthropic/Bedrock-Converse values are:
	 *  - `low` / `medium` — scoped work, lower cost
	 *  - `high` — recommended minimum for intelligence-sensitive tasks
	 *  - `xhigh` — sweet spot for coding/agentic workloads (Opus 4.7)
	 *  - `max` — Opus-tier ceiling
	 * Other providers advertise their own levels (e.g. umans reports
	 * `reasoning.levels` per model and forwards this as a top-level
	 * `reasoning_effort`). Each driver validates/maps the value against what
	 * its provider accepts; unknown values are dropped, not sent blindly.
	 */
	effort?: string;
	/**
	 * Resolved refusal-fallback chain for the turn (R-RT18). When the
	 * loop host resolves a fallback policy + ordered candidate list, it threads
	 * them here so a relay carrier forwards them on the inference request. Local
	 * drivers ignore them; the fallback walk happens in the loop/driver layer.
	 */
	fallback_policy?: { mode: "auto" | "never" | "custom" };
	fallback_models?: string[];
	signal?: AbortSignal;
	/**
	 * Resolves a `file_ref` source (image or document) to inline base64
	 * data. Acts as a defense-in-depth fallback so file_ref-backed media
	 * always reaches the model: when context-assembly hasn't pre-resolved
	 * (test paths, callers that bypass assembly, future code paths), the
	 * bridge calls this to fetch bytes from the underlying store.
	 *
	 * Return value:
	 *   - base64 string → bytes are inlined as a `media`/`file` part with
	 *     the source's media_type hint (or a sensible default).
	 *   - null → file is genuinely missing or deleted; the bridge emits a
	 *     clear `[Image unavailable: file_id=…]` text placeholder so the
	 *     model is informed an image was attempted. Never silently drops.
	 *
	 * The LLM package stays storage-agnostic — callers (agent-loop) bind
	 * this to their database; tests can pass a synchronous map lookup.
	 */
	resolveFileRef?: (fileId: string) => string | null;
	/**
	 * Prompt cache TTL hint forwarded to the provider's cache breakpoint.
	 * - "5m" (default): standard 5-minute Bedrock cache, supported by all
	 *   cache-capable Claude models on Bedrock.
	 * - "1h": extended 1-hour cache. Bedrock only supports this on certain
	 *   newer Claude models (Opus 4.5+, Sonnet 4.5+, Haiku 4.5+). Setting
	 *   this on a model that doesn't support extended TTL may be silently
	 *   ignored or rejected — verify per model.
	 *
	 * Forwarded to providerOptions.bedrock.cachePoint.ttl (Bedrock) or
	 * cache_control.ttl (Anthropic). Drivers that don't support cache TTL
	 * configuration ignore this field.
	 */
	cache_ttl?: string;
	/**
	 * JSON schema the answer must conform to (R-ET12). A route whose harness
	 * takes a schema is given it; every other driver ignores it, since the
	 * caller also states the schema in the prompt, checks the answer, and
	 * retries as it does on any route. Crosses the relay as `output_schema`.
	 */
	outputSchema?: Record<string, unknown>;
}

export type LLMMessage = {
	role: "user" | "assistant" | "system" | "tool_call" | "tool_result" | "developer" | "cache";
	content: string | ContentBlock[];
	tool_use_id?: string;
	model_id?: string;
	host_origin?: string;
};

export type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

/**
 * Source for an image block. `base64` carries inline data; `file_ref` is a
 * pointer into the `files` table that context-assembly.ts resolves to base64
 * before the driver layer sees it. `media_type` on file_ref is a hint: if
 * known at upload time (e.g. Discord contentType), it avoids guessing during
 * resolution. Images constrain media_type to the four AI-SDK-supported image
 * IANA types.
 */
type ImageSource =
	| { type: "base64"; media_type: ImageMediaType; data: string }
	| { type: "file_ref"; file_id: string; media_type?: ImageMediaType };

/**
 * Source for a document block. Unlike ImageSource, media_type is an open
 * IANA string (application/pdf, text/csv, application/json, text/markdown,
 * text/plain, etc.) because AI SDK FilePart accepts any media type the
 * provider supports and Bedrock specifically accepts a wide document set.
 */
type DocumentSource =
	| { type: "base64"; media_type: string; data: string }
	| { type: "file_ref"; file_id: string; media_type?: string };

export type ContentBlock =
	| { type: "text"; text: string }
	| { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
	| {
			type: "thinking";
			thinking: string;
			/**
			 * Bedrock/Anthropic cryptographic signature over the reasoning text.
			 * Required on the next turn to prove we didn't tamper with thinking
			 * content. Stored verbatim and passed through via
			 * providerOptions.{bedrock|anthropic}.signature on replay.
			 */
			signature?: string;
			/**
			 * Opaque redacted-reasoning blob. Bedrock emits this on
			 * reasoning-delta with empty text when safety filters redact the
			 * model's thinking. Must be echoed back on the next turn via
			 * providerOptions.bedrock.redactedData. Cannot coexist meaningfully
			 * with `thinking` text on the same block, but both fields are
			 * optional so replay shapes stay flexible.
			 */
			redacted_data?: string;
			/**
			 * OpenAI Responses encrypted reasoning state. Returned (876+ char
			 * opaque blob) on reasoning items when a GPT-5.x turn runs under
			 * `store: false` with `include: ["reasoning.encrypted_content"]` —
			 * which @ai-sdk/openai sets automatically for reasoning models under
			 * store:false. Must be echoed back on the next same-provider turn via
			 * providerOptions.openai.reasoningEncryptedContent so the model can
			 * reconstruct its prior chain-of-thought; without it, @ai-sdk/openai
			 * drops the reasoning part with "Non-OpenAI reasoning parts are not
			 * supported" and the model loses tool-call-justification continuity.
			 * Distinct from `signature`/`redacted_data` (Anthropic/Bedrock); a
			 * given block carries at most one provider's replay metadata.
			 */
			reasoning_encrypted_content?: string;
			/**
			 * Provenance stamp identifying the deployment that minted this block's
			 * `reasoning_encrypted_content`. Opaque encrypted reasoning only decrypts
			 * on the exact deployment that produced it — a Bedrock Mantle blob minted
			 * on host A's regional deployment is rejected ("invalid encrypted
			 * reasoning" / "could not be verified" / "missing recognized prefix") when
			 * replayed to host B's deployment of the same model. The executing host
			 * stamps its own deployment identity here (see bedrock-mantle.ts
			 * `reasoningOrigin`), so a later request-build on a DIFFERENT deployment
			 * can drop the un-replayable encrypted content instead of failing the
			 * whole turn. Unstamped (legacy) blocks are treated as origin-agnostic —
			 * kept, with the provider-rejection retry (strip-and-reissue) as the
			 * safety net. Only meaningful alongside `reasoning_encrypted_content`.
			 */
			reasoning_origin?: string;
	  }
	| { type: "image"; source: ImageSource; description?: string }
	| {
			type: "document";
			source: DocumentSource;
			/**
			 * Pre-extracted plain-text form of the document. Used as the wire
			 * representation when the target provider doesn't support native
			 * document parts (openai-compatible, most third-party backends) and
			 * when context-assembly downgrades documents for capability reasons.
			 * Optional because some callers may create a document block with
			 * only raw source data and let the bridge route it as a FilePart.
			 */
			text_representation?: string;
			title?: string;
			filename?: string;
	  };

export interface CapabilityRequirements {
	vision?: boolean;
	/**
	 * The caller sends tool definitions and runs the tool calls itself. An
	 * `external` route never serves such a request (R-ET20).
	 */
	tool_use?: boolean;
	/**
	 * The caller runs the tool calls itself, without asking that the route claims
	 * tool support. It rules out `external` routes only (R-ET20), for a caller such
	 * as the Responses API that leaves tool support to the native route.
	 */
	caller_runs_tools?: boolean;
	system_prompt?: boolean;
	prompt_caching?: boolean;
	/**
	 * Requested output modality. `"decision"` admits only decision routes;
	 * absent or `"chat"` admits only chat routes. An `external` route never
	 * serves a decision request (R-ET20).
	 */
	modality?: ModelModality;
	/**
	 * Lifts only the `tool_use` exclusion of `turnModeExcludes`, so an
	 * `external` route may serve a loop turn as one whole turn (D9-1, R-ET70).
	 * Caller-run tools and decision calls stay excluded (R-ET20). Not a
	 * capability: no route is filtered on it. The agent's `resolveModel` honours
	 * it only on a run's first resolution (`firstResolution`).
	 */
	whole_turn?: boolean;
	/**
	 * The request is an agent loop's turn, with or without tools. It excludes an
	 * `external` route unless `whole_turn` is set (R-ET20, R-ET34), so a loop
	 * without tools never receives an ordinary chat request on one. Not a
	 * capability: only `turnModeExcludes` reads it, and it never leaves this host.
	 */
	agent_loop?: boolean;
}

/**
 * How a route serves a turn (R-ET1). `native`: Bound runs the agent loop and
 * sends one model request per step. `external`: a separate agent harness runs
 * the whole turn. A missing value means `native`, including on an
 * advertisement from a host that predates the field.
 */
export type TurnMode = "native" | "external";

/** The turn mode a missing or unrecognised value stands for. */
export function effectiveTurnMode(mode: string | null | undefined): TurnMode {
	return mode === "external" ? "external" : "native";
}

/**
 * Whether a route of this turn mode cannot serve a request with these
 * requirements (R-ET20): an `external` route serves neither a request whose
 * caller runs the tool calls itself nor a decision call. A loop's tools
 * (`tool_use`) exclude it too, unless the request asks for a whole turn.
 */
export function turnModeExcludes(
	mode: string | null | undefined,
	requirements: CapabilityRequirements | undefined,
): boolean {
	if (effectiveTurnMode(mode) !== "external") return false;
	if (requirements?.caller_runs_tools === true || requirements?.modality === "decision") {
		return true;
	}
	const loopTurn = requirements?.tool_use === true || requirements?.agent_loop === true;
	return loopTurn && requirements?.whole_turn !== true;
}

/**
 * Terminal finish reason for a completed stream, mapped from the provider's
 * stopReason by the AI SDK (`LanguageModelV2FinishReason`). `"content-filter"`
 * is the safety-stop case the agent loop treats specially (persist-and-alert);
 * the others are clean completions. `"error"` never reaches a `done` chunk —
 * the bridge throws on it so the 5xx failover path runs instead.
 */
export type LLMFinishReason =
	"stop" | "length" | "content-filter" | "tool-calls" | "error" | "other" | "unknown";

export type StreamChunk =
	| { type: "text"; content: string }
	| {
			type: "thinking";
			content: string;
			/** See ContentBlock "thinking".signature. */
			signature?: string;
			/**
			 * See ContentBlock "thinking".redacted_data. Emitted on a separate
			 * chunk with content:"" when the provider sends redacted reasoning
			 * data on an empty-text reasoning-delta event. Downstream stitches
			 * this onto the assembled thinking ContentBlock.
			 */
			redacted_data?: string;
			/**
			 * See ContentBlock "thinking".reasoning_encrypted_content. Emitted on
			 * a separate chunk with content:"" from the reasoning-end stream event
			 * (where @ai-sdk/openai surfaces it under
			 * providerMetadata.openai.reasoningEncryptedContent). Downstream
			 * stitches this onto the assembled thinking ContentBlock.
			 */
			reasoning_encrypted_content?: string;
			/**
			 * See ContentBlock "thinking".reasoning_origin. Emitted alongside
			 * `reasoning_encrypted_content` on the reasoning-end chunk by the
			 * executing deployment's driver, so the assembled block records which
			 * deployment minted the encrypted state. Survives the relay/stream path.
			 */
			reasoning_origin?: string;
	  }
	| { type: "tool_use_start"; id: string; name: string }
	| { type: "tool_use_args"; id: string; partial_json: string }
	| { type: "tool_use_end"; id: string }
	| {
			type: "done";
			usage: {
				input_tokens: number;
				output_tokens: number;
				cache_write_tokens: number | null;
				/**
				 * The 1h-TTL subset of `cache_write_tokens` (the remainder is 5m).
				 * `null` when the driver can't see the split — never a guess. The
				 * total stays on `cache_write_tokens`, so consumers that ignore this
				 * field are unaffected. Optional on the wire: an older peer that
				 * never sets it, and an older peer that receives it, both stay valid.
				 */
				cache_write_1h_tokens?: number | null;
				/**
				 * Per-lifetime cache-write split, keyed by the provider's own TTL
				 * vocabulary (`[{ ttl: "5m", tokens }, { ttl: "1h", tokens }, …]`).
				 * Absent when no provider reported one — never a guess. Optional on the
				 * wire: an older peer that never sets it, and an older peer that receives
				 * it, both stay valid.
				 */
				cache_write_split?: Array<{ ttl: string; tokens: number }>;
				/**
				 * The TTL the route's wire protocol treats as its DEFAULT cache lifetime,
				 * stamped by the executing driver from the protocol it speaks (5m for
				 * Anthropic Messages/Converse, 30m for OpenAI Responses). Lets the cost
				 * layer price a split entry at this lifetime as a MATCHED rate, not an
				 * estimate. Absent when the driver didn't stamp it — never a guess; it names
				 * the protocol, not a measured value. Optional on the wire: older peers in
				 * both directions stay valid.
				 */
				cache_write_default_lifetime?: string;
				cache_read_tokens: number | null;
				estimated: boolean;
			};
			/**
			 * Authoritative USD cost for this turn, computed on the executing
			 * host from its local backend pricing. Populated by the relay hub
			 * for delegated inference; absent for direct/local inference where
			 * the caller has its own pricing config. Consumers seeing
			 * `undefined` should fall back to a local pricing lookup.
			 */
			cost_usd?: number;
			/**
			 * The four per-component cost parts for this turn, in USD
			 * (`{ input, output, cacheRead, cacheWrite }`), stamped alongside
			 * `cost_usd` by a driver that prices from a catalog (e.g. Copilot) or
			 * by the relay hub. The parts sum to `cost_usd` (the last part absorbs
			 * any float-rounding residue). Absent when no component split is known.
			 * Optional on the wire: an older peer that never sets it, and an older
			 * peer that receives it, both stay valid.
			 */
			cost_breakdown?: {
				input: number;
				output: number;
				cacheRead: number;
				cacheWrite: number;
			};
			/**
			 * Which pricing layer priced this turn (the `PricingSource` union,
			 * serialized as a string), stamped by the relay hub so the requester
			 * records it into `turns.cost_breakdown.source` for provenance
			 * (catalog §3). Independent of `cost_breakdown` so the
			 * source survives even when the cost has no component split (a
			 * plain-number `price(turn)` callback). Optional on the wire — an older
			 * peer that never sets it, and one that receives it, both stay valid.
			 */
			pricing_source?: string;
			/**
			 * The model that served this attempt when an inline driver fallback (e.g.
			 * credited-retry redemption) ran it on a different model than the request
			 * named. Absent when the attempt ran on the requested model. Optional on
			 * the wire: older peers in both directions stay valid.
			 */
			served_model?: string;
			/**
			 * Decision answers for a relayed `decide()` call (the relay carries a
			 * decision as a single `done` chunk whose `usage` holds input tokens and
			 * `output_tokens: 0`). Absent on every chat stream.
			 */
			decision?: Pick<DecisionResult, "model" | "answers" | "id">;
			/**
			 * `true` when an endpoint-bound fallback credit token was redeemed on this
			 * attempt. Absent (or `false`) for an uncredited attempt. Optional on the
			 * wire: older peers in both directions stay valid.
			 */
			credit_redeemed?: boolean;
			/**
			 * Terminal finish reason mapped from the provider stopReason by the
			 * AI SDK. `"content-filter"` means the model's safety system stopped
			 * generation (Bedrock `content_filtered`, Anthropic refusal): the
			 * turn completed cleanly at the protocol level but the content is a
			 * refusal or a partial cut short by the filter — distinct from a
			 * server fault (`finishReason: "error"`, which the bridge throws
			 * before reaching `done`). Absent on backends / paths that don't
			 * surface it. The agent loop persists the partial and emits an
			 * operator alert on `"content-filter"` rather than retrying.
			 */
			finish_reason?: LLMFinishReason;
			/**
			 * A normalized model refusal classified from a 200-shaped stream finish
			 * (R-RT15). The AI SDK collapses every provider's 200-shaped refusal
			 * (OpenAI `content_filter`, Anthropic `refusal`, Gemini `SAFETY`,
			 * Copilot) to `finish_reason: "content-filter"`, so the bridge runs the
			 * classifier on that collapsed signal and carries the structured outcome
			 * here. A 200 finish never trips route failover, so the route stays
			 * healthy; the agent loop drops the refused partial rather than persisting
			 * it. Absent on a clean finish. Error-shaped refusals (Gemini Interactions
			 * 400) travel as a thrown `LLMRefusalError` instead, never on this chunk.
			 */
			declined?: ModelDeclinedOutcome;
	  }
	| { type: "error"; error: string }
	| { type: "heartbeat" };

/**
 * True when a chunk carries model output: text or reasoning content (or its
 * signature / encrypted state), a tool-call part, or the terminal `done`. A
 * contentless text/thinking chunk (a stream-start or metadata part) and a
 * heartbeat are not output, so a route that fails after one still fails over
 * as a pre-output failure (#768).
 */
export function isModelOutputChunk(chunk: StreamChunk): boolean {
	switch (chunk.type) {
		case "text":
			return chunk.content.length > 0;
		case "thinking":
			return (
				chunk.content.length > 0 ||
				Boolean(chunk.signature) ||
				Boolean(chunk.redacted_data) ||
				Boolean(chunk.reasoning_encrypted_content)
			);
		case "heartbeat":
		case "error":
			return false;
		default:
			return true;
	}
}

export interface BackendCapabilities {
	streaming: boolean;
	tool_use: boolean;
	system_prompt: boolean;
	prompt_caching: boolean;
	vision: boolean;
	extended_thinking: boolean;
	max_context?: number;
	/** Output modality; absent means `chat`. */
	modality?: ModelModality;
}

export interface ToolDefinition {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}

export interface BackendConfig {
	id: string;
	provider: string;
	providerMode?: "anthropic" | "openai_responses";
	/**
	 * Turn mode of this backend (R-ET1); absent means `native`. Set by the
	 * provider that builds the backend, never read from user configuration.
	 */
	turnMode?: TurnMode;
	/**
	 * Preferred cross-region inference-profile scope for a self-configuring
	 * `bedrock` / `bedrock-mantle` namespace entry (`global` | `us` | `eu` | …).
	 * Default `global`. Ignored on a concrete (model-bearing) entry.
	 */
	crossRegion?: string;
	model?: string;
	baseUrl?: string;
	/**
	 * OAuth token store file for `chatgpt-oauth` / `github-copilot`. The CLI
	 * resolves it against configDir via `resolveTokenStorePath` before it reaches
	 * the router; backends sharing one path share one token manager.
	 */
	tokenStorePath?: string;
	contextWindow?: number;
	/**
	 * Per-backend cap on `maxOutputTokens` forwarded to the provider. When
	 * set, the agent-loop clamps the default via
	 * `min(maxOutputTokens, configuredMax)` so lower caps (e.g.
	 * Nova Pro = 10_000) don't trigger "max_tokens exceeds model limit of N".
	 */
	maxOutputTokens?: number;
	/** Text appended to the stable system prompt for turns served by this backend. */
	systemPromptSuffix?: string;
	/**
	 * Operator-pinned logical model (`logical_model`, or a namespace
	 * `model_overrides` pin on an expanded backend). Local hint resolution
	 * matches it in place of the structural key of `(provider, model)`.
	 */
	logicalModel?: string;
	/**
	 * Prompt cache TTL hint forwarded to the provider's cache breakpoint.
	 * Bedrock supports "5m" (default) and "1h" (extended, only for newer
	 * Claude models). Anthropic native API supports both via cache_control.
	 * Setting "1h" on a model that doesn't support extended TTL is silently
	 * ignored by the provider and falls back to default 5m behavior.
	 */
	cacheTtl?: string;
	/**
	 * Per-backend cache-warming config (issue #10), consumed only by the
	 * cache-warming driver — never at inference time. Absent → this backend is
	 * never warmed. `enabled` gates whether the driver pokes this backend's
	 * threads at all; `maxPokes` caps warm pokes per thread per active period
	 * (0 → never warm, a clean opt-out even with `enabled: true`).
	 */
	cacheWarming?: { enabled: boolean; maxPokes: number };
	/**
	 * Per-backend connect / time-to-first-byte deadline (ms). When set, the
	 * logging fetch owns an `AbortController` that aborts the request if
	 * response headers do not arrive within this window, carrying a
	 * self-identifying error instead of the opaque transport `TimeoutError`
	 * ("The operation timed out."). Headers-scoped only: cleared the moment
	 * `fetch()` resolves, so a slow-but-progressing stream is governed by the
	 * agent-loop silence timeout, not this deadline. A local concern applied on
	 * whichever host runs the fetch — not forwarded over the relay. Absent /
	 * `<= 0` → no deadline (pure passthrough). See `createLoggingFetch`.
	 */
	connectTimeoutMs?: number;
	/**
	 * Arbitrary custom HTTP headers added to every request this backend sends
	 * to its upstream endpoint. A flat key-value map, layered on top of the
	 * provider's own headers (the apiKey-derived `Authorization` is applied
	 * first). Currently consumed by the OpenAI-compatible-shim providers
	 * (`openai-compatible`, `cerebras`, `zai`), which thread these into the AI
	 * SDK's `headers` option. A host-local
	 * concern applied on whichever host runs the fetch — not forwarded over the
	 * relay. Absent → no extra headers.
	 */
	additionalHeaders?: Record<string, string>;
	/**
	 * Per-model request-control + operator-fact overrides for a self-configuring
	 * NAMESPACE backend (no `model`), provider-agnostic across every namespace
	 * provider (`github-copilot`, `bedrock`, `bedrock-mantle`, `umans`). Keyed by
	 * provider model id (the bare foundation-model id OR the resolved
	 * inference-profile id); each value pins just that expanded backend's request
	 * controls + operator facts WITHOUT listing every model. Absent
	 * / non-namespace → no per-model overrides.
	 */
	modelOverrides?: Record<
		string,
		{
			thinking?: unknown;
			effort?: string;
			cacheTtl?: string;
			logicalModel?: string;
			maxOutputTokens?: number;
			contextWindow?: number;
			systemPromptSuffix?: string;
			pricePerMInput?: number;
			pricePerMOutput?: number;
			pricePerMCacheWrite?: number;
			pricePerMCacheWrite1h?: number;
			pricePerMCacheRead?: number;
			promptCaching?: boolean;
			/** Operator vision override; absent → discovery / models.dev decide. */
			vision?: boolean;
		}
	>;
	[key: string]: unknown;
}

export interface ModelBackendsConfig {
	backends: BackendConfig[];
	default: string;
}

export class LLMError extends Error {
	constructor(
		message: string,
		public provider: string,
		public statusCode?: number,
		public originalError?: Error,
		public retryAfterMs?: number,
		/**
		 * Absolute epoch-ms when a provider-reported usage limit resets (#265),
		 * parsed from reset headers, a structured `resets_at`/`resets_in_seconds`
		 * body, or a "reset at <time>" quota message. Undefined when not sent.
		 */
		public resetsAt?: number,
		/**
		 * The message only repeats someone else's text (#984), so limit or
		 * context-length wording in it says nothing about this error's class.
		 */
		public wordingIgnored?: boolean,
	) {
		super(message, originalError !== undefined ? { cause: originalError } : undefined);
		this.name = "LLMError";
	}
}
// `tools` narrows the schema's `unknown[]` to the driver shape; `timeout_ms` is
// producer-side only (the schema strips it on parse).
export type InferenceRequestPayload = Omit<
	z.infer<typeof inferenceRequestPayloadSchema>,
	"tools"
> & {
	tools?: ToolDefinition[];
	timeout_ms: number;
};

export interface StreamChunkPayload {
	chunks: StreamChunk[];
	seq: number;
}

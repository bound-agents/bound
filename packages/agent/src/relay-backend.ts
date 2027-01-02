import {
	type BackendCapabilities,
	type ChatParams,
	DEFAULT_BACKEND_CAPABILITIES,
	type DecisionParams,
	type DecisionResult,
	type DriverFallbackSupport,
	type InferenceRequestPayload,
	type LLMBackend,
	type StreamChunk,
} from "@bound/llm";
import type { EligibleHost } from "./relay-router";
import { createRelayStream$, type RelayStreamDeps } from "./relay-stream$";
import { observableToAsyncIterable } from "./rx-async-iterable";
import { fromAbortSignal } from "./rx-utils";

export type RelayBackendDeps = RelayStreamDeps;

/**
 * An {@link LLMBackend} that satisfies a single `chat()` call by delegating
 * inference over the relay to an eligible remote host, instead of holding a
 * local model handle. Used by callers that need inference on a host with no
 * local backend (e.g. summary extraction on a hub-only spoke): acquisition is
 * the only thing that changes — the caller still consumes a `StreamChunk`
 * AsyncIterable exactly as it would from a direct backend.
 *
 * `modelId` is the logical alias (e.g. `"opus"`) carried in the relay
 * `InferenceRequestPayload.model`; the receiving host resolves it against its
 * own configured backends. This is the SEND side of the relay, so stamping the
 * alias here is correct and does not conflict with invariant #11 (which forbids
 * the RECEIVING relay-processor from passing `payload.model` to its local
 * `.chat()`).
 */
export function createRelayBackend(
	deps: RelayBackendDeps,
	hosts: EligibleHost[],
	modelId: string,
	timeoutMs: number,
	options?: {
		firstTokenTimeoutMs?: number;
		/** Receives the serving host's name on its first chunk (route-health settlement). */
		relayMetadataRef?: { hostName?: string; firstChunkLatencyMs?: number };
	},
): LLMBackend {
	return {
		chat(params: ChatParams): AsyncIterable<StreamChunk> {
			if (!params.threadId) {
				throw new Error("Relayed inference requires a Bound threadId");
			}
			// This relay path carries ad-hoc messages (e.g. loop-end summary
			// extraction), NOT a thread's assembled history — they don't correspond
			// to synced message rows, so there is no range to point at. Ship every
			// message as an inline segment (the all-inline degenerate of the single
			// segment wire format, R-UD3). nowMs is the send instant; with no range
			// segment to resolve, the consumer never uses it for re-annotation.
			const payload: InferenceRequestPayload = {
				threadId: params.threadId,
				model: modelId,
				segments: params.messages.map((message) => ({ kind: "inline" as const, message })),
				nowMs: Date.now(),
				timeout_ms: timeoutMs,
			};
			if (params.tools !== undefined) payload.tools = params.tools;
			if (params.system !== undefined) payload.system = params.system;
			if (params.max_tokens !== undefined) payload.max_tokens = params.max_tokens;
			if (params.temperature !== undefined) payload.temperature = params.temperature;
			if (params.thinking !== undefined) payload.thinking = params.thinking;
			// The ORIGINAL requested effort. createRelayStream$ gates it against each
			// destination host's own advertisement right before serializing that
			// attempt: a think-tool or non-reasoning route gets no effort field, a
			// narrower ladder gets the clamped value, and failover re-gates.
			if (params.effort !== undefined) payload.effort = params.effort;
			if (params.cache_ttl !== undefined) payload.cache_ttl = params.cache_ttl;
			if (params.fallback_policy !== undefined) payload.fallback_policy = params.fallback_policy;
			if (params.fallback_models !== undefined) payload.fallback_models = params.fallback_models;
			if (params.outputSchema !== undefined) payload.output_schema = params.outputSchema;

			const stream$ = createRelayStream$(
				deps,
				payload,
				hosts,
				fromAbortSignal(params.signal),
				options?.relayMetadataRef,
				{
					perHostTimeoutMs: timeoutMs,
					...(options?.firstTokenTimeoutMs !== undefined && {
						firstTokenTimeoutMs: options.firstTokenTimeoutMs,
					}),
				},
			);
			return observableToAsyncIterable(stream$);
		},
		async decide(params: DecisionParams): Promise<DecisionResult> {
			if (!params.threadId) {
				throw new Error("Relayed decision requires a Bound threadId");
			}
			// A decision carries no message history: `segments` is empty and the
			// executing host calls its decision backend's decide() with `decision`.
			const payload: InferenceRequestPayload = {
				threadId: params.threadId,
				model: modelId,
				segments: [],
				nowMs: Date.now(),
				timeout_ms: timeoutMs,
				decision: { state: params.state, questions: params.questions },
			};
			const stream$ = createRelayStream$(
				deps,
				payload,
				hosts,
				fromAbortSignal(params.signal),
				options?.relayMetadataRef,
				{
					perHostTimeoutMs: timeoutMs,
					...(options?.firstTokenTimeoutMs !== undefined && {
						firstTokenTimeoutMs: options.firstTokenTimeoutMs,
					}),
				},
			);
			for await (const chunk of observableToAsyncIterable(stream$)) {
				if (chunk.type === "error") throw new Error(chunk.error);
				if (chunk.type !== "done") continue;
				return decisionResultFromDoneChunk(chunk, modelId);
			}
			throw new Error(`Relayed decision for "${modelId}" ended without a result`);
		},
		capabilities(): BackendCapabilities {
			// The real capability surface belongs to whichever remote backend
			// services the request; the carrier only asserts that it streams.
			return { ...DEFAULT_BACKEND_CAPABILITIES, streaming: true, system_prompt: true };
		},
		fallbackSupport(): DriverFallbackSupport {
			// Permissive stub: the relay carrier itself does no server-side fallback
			// or credit redemption — that happens on whichever remote backend actually
			// services the request. Advertise no fallback protocol here so the loop
			// host treats a relayed refusal as a plain loop-host-router fallback.
			return {
				server_side_auto: false,
				publishes_allowed_targets: false,
				supports_fallback_credit: false,
			};
		},
	};
}

/**
 * Rebuild a {@link DecisionResult} from the `done` chunk a peer emitted for a
 * relayed decision. Throws when the chunk carries no decision payload (a
 * peer that does not support decisions answered with a chat stream).
 */
export function decisionResultFromDoneChunk(
	chunk: Extract<StreamChunk, { type: "done" }>,
	modelId: string,
): DecisionResult {
	if (!chunk.decision) {
		throw new Error(
			`Relayed decision for "${modelId}" returned no answers (peer does not support decide())`,
		);
	}
	return {
		model: chunk.decision.model,
		answers: chunk.decision.answers,
		...(chunk.decision.id !== undefined && { id: chunk.decision.id }),
		usage: {
			input_tokens: chunk.usage.input_tokens,
			output_tokens: chunk.usage.output_tokens,
			cache_read_tokens: chunk.usage.cache_read_tokens,
			cache_write_tokens: chunk.usage.cache_write_tokens,
		},
		...(chunk.cost_usd !== undefined && { cost_usd: chunk.cost_usd }),
		...(chunk.cost_breakdown !== undefined && { cost_breakdown: chunk.cost_breakdown }),
		...(chunk.pricing_source !== undefined && { pricing_source: chunk.pricing_source }),
	};
}

import type { LLMFinishReason, ModelDeclinedOutcome, StreamChunk } from "@bound/llm";
export interface ParsedToolCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
	argsJson: string;
	/**
	 * True only when the args JSON failed to parse AND the response ended on an
	 * output-length stop (`finishReason === "length"`). A parse failure on any
	 * other finish reason is malformed JSON, reported through `argsError`.
	 */
	truncated?: boolean;
	/**
	 * Set when the args JSON failed to parse. The call is non-executable either
	 * way; `kind` separates a length-stop truncation from malformed JSON on an
	 * otherwise normal finish. Carries no argument content.
	 */
	argsError?: ToolArgsError;
}

/** Bounded, content-free description of a tool-call argument parse failure. */
export interface ToolArgsError {
	kind: "truncated" | "invalid_json";
	/** The response's finish reason when the stream ended. */
	finishReason: LLMFinishReason | null;
	/** Length of the raw argument text, in characters. */
	argsLength: number;
	/** The JSON parser's message, capped and with quoted spans elided. */
	parseError: string;
}

const MAX_PARSE_ERROR_CHARS = 120;

/**
 * Reduce a JSON.parse exception to a bounded message that cannot echo the
 * argument text. Engines quote fragments of the input in some messages, so
 * any quoted span longer than a single token is elided.
 */
export function boundedJsonParseError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	const elided = raw.replace(/(["'`])[^"'`]{2,}\1/g, "$1…$1");
	return elided.length > MAX_PARSE_ERROR_CHARS
		? `${elided.slice(0, MAX_PARSE_ERROR_CHARS)}…`
		: elided;
}

/** A tool call whose arguments could not be parsed must never execute. */
export function hasUnparseableArgs(call: Pick<ParsedToolCall, "truncated" | "argsError">): boolean {
	return call.truncated === true || call.argsError !== undefined;
}

/**
 * One inference attempt's terminal outcome, captured from a single `done` chunk
 * (slice 5, R-RT21). A turn that executed a refusal followed by a credited
 * retry yields two of these, in stream order.
 */
export interface ParsedAttempt {
	finishReason: LLMFinishReason | null;
	declined: ModelDeclinedOutcome | null;
	usage: {
		inputTokens: number;
		outputTokens: number;
		cacheWriteTokens: number | null;
		cacheWrite1hTokens: number | null;
		/** Per-lifetime write split keyed by the provider's own TTL vocabulary; absent when unreported. */
		cacheWriteSplit?: Array<{ ttl: string; tokens: number }>;
		/** The route protocol's default cache lifetime (5m Messages/Converse, 30m Responses); absent when the driver didn't stamp it. */
		cacheWriteDefaultLifetime?: string;
		cacheReadTokens: number | null;
		usageEstimated: boolean;
	};
	costUsdFromHub: number | null;
	costBreakdownFromHub: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	} | null;
	/**
	 * The model an inline driver fallback (credited-retry redemption) served
	 * this attempt on, when it differs from the requested model; null otherwise.
	 */
	servedModel: string | null;
	/** True when an endpoint-bound fallback credit token was redeemed on this attempt. */
	creditRedeemed: boolean;
}

export interface ParsedResponse {
	textContent: string;
	thinking: string | null;
	thinkingSignature: string | null;
	thinkingRedactedData: string | null;
	thinkingEncryptedContent: string | null;
	/**
	 * Provenance stamp (from the thinking chunk's `reasoning_origin`) naming the
	 * deployment that minted `thinkingEncryptedContent`. Stitched onto the
	 * assembled thinking block so a later request-build on a different deployment
	 * can drop the un-replayable encrypted content. Null when no stamp was seen.
	 */
	thinkingReasoningOrigin: string | null;
	toolCalls: ParsedToolCall[];
	finishReason: LLMFinishReason | null;
	/**
	 * The structured model-refusal outcome from the done chunk (slice 5,
	 * R-RT15/R-RT17). Present only on a 200-shaped refusal the bridge classified
	 * (`finishReason==='content-filter'`); null on a clean stop. Carries the
	 * refusal category, `substitutable` flag, and any `fallback_credit_token` so
	 * the loop host can drive the refusal-fallback walk.
	 */
	declined: ModelDeclinedOutcome | null;
	/**
	 * Every inference attempt observed on the stream, in order (slice 5, R-RT21).
	 * A single clean turn produces one entry; a driver-level inline credit
	 * redemption (R-RT18) yields the refused primary attempt's `done` chunk AND
	 * the served retry's `done` chunk on ONE stream, so this captures each as a
	 * distinct attempt for per-attempt cost accounting. The top-level
	 * `finishReason` / `declined` / `usage` reflect the LAST (served) attempt.
	 */
	attempts: ParsedAttempt[];
	usage: {
		inputTokens: number;
		outputTokens: number;
		cacheWriteTokens: number | null;
		/** 1h-TTL subset of cacheWriteTokens; null when the split is unknown. */
		cacheWrite1hTokens: number | null;
		/** Per-lifetime write split keyed by the provider's own TTL vocabulary; absent when unreported. */
		cacheWriteSplit?: Array<{ ttl: string; tokens: number }>;
		/** The route protocol's default cache lifetime (5m Messages/Converse, 30m Responses); absent when the driver didn't stamp it. */
		cacheWriteDefaultLifetime?: string;
		cacheReadTokens: number | null;
		usageEstimated: boolean;
	};
	costUsdFromHub: number | null;
	/**
	 * Per-component cost breakdown stamped on the done chunk (Copilot catalog
	 * pricing, or relayed from a hub). `{ input, output, cacheRead, cacheWrite }`
	 * in USD; null when the chunk carried no breakdown.
	 */
	costBreakdownFromHub: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	} | null;
	/** Which pricing layer priced this turn, stamped by the hub (requirement 3). */
	pricingSourceFromHub: string | null;
}

export interface StreamParserLogger {
	warn(message: string, metadata?: Record<string, unknown>): void;
}

export interface ParseResponseChunksOptions {
	logger?: StreamParserLogger;
	duplicateIdFactory?: (originalId: string) => string;
}

function defaultDuplicateIdFactory(originalId: string): string {
	return `${originalId}-dedup-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function parseResponseChunks(
	chunks: StreamChunk[],
	options: ParseResponseChunksOptions = {},
): ParsedResponse {
	const logger = options.logger;
	const duplicateIdFactory = options.duplicateIdFactory ?? defaultDuplicateIdFactory;
	const seenIds = new Set<string>();
	// Reserve original IDs up front: a synthetic ID must not rename or capture
	// a later provider block. The factory supplies a candidate, not a guarantee.
	const reservedIds = new Set<string>();
	for (const chunk of chunks) {
		if (chunk.type === "tool_use_start") reservedIds.add(chunk.id);
	}
	const idRemap = new Map<string, string>();
	let suffix = 0;
	const remappedChunks = chunks.map((chunk) => {
		if (chunk.type === "tool_use_start") {
			if (seenIds.has(chunk.id)) {
				const candidate = duplicateIdFactory(chunk.id);
				let newId = candidate;
				while (reservedIds.has(newId)) newId = `${candidate}-${++suffix}`;
				reservedIds.add(newId);
				logger?.warn("[agent-loop] Duplicate tool-use ID detected in turn, reassigning", {
					originalId: chunk.id,
					newId,
				});
				idRemap.set(chunk.id, newId);
				return { ...chunk, id: newId };
			}
			seenIds.add(chunk.id);
		} else if (chunk.type === "tool_use_args" || chunk.type === "tool_use_end") {
			const remappedId = idRemap.get(chunk.id);
			if (remappedId !== undefined) {
				return { ...chunk, id: remappedId };
			}
		}
		return chunk;
	});

	let textContent = "";
	let thinkingContent = "";
	let thinkingSignature: string | null = null;
	let thinkingRedactedData: string | null = null;
	let thinkingEncryptedContent: string | null = null;
	let thinkingReasoningOrigin: string | null = null;
	const toolCalls: ParsedToolCall[] = [];
	const argsAccumulator = new Map<string, string>();
	const nameMap = new Map<string, string>();
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheWriteTokens: number | null = null;
	let cacheWrite1hTokens: number | null = null;
	let cacheWriteSplit: Array<{ ttl: string; tokens: number }> | undefined;
	let cacheWriteDefaultLifetime: string | undefined;
	let cacheReadTokens: number | null = null;
	let usageEstimated = false;
	let costUsdFromHub: number | null = null;
	let costBreakdownFromHub: ParsedResponse["costBreakdownFromHub"] = null;
	let pricingSourceFromHub: string | null = null;
	let finishReason: LLMFinishReason | null = null;
	let declined: ModelDeclinedOutcome | null = null;
	const attempts: ParsedAttempt[] = [];

	for (const chunk of remappedChunks) {
		switch (chunk.type) {
			case "text":
				textContent += chunk.content;
				break;
			case "thinking":
				thinkingContent += chunk.content;
				if (chunk.signature) thinkingSignature = chunk.signature;
				if (chunk.redacted_data) thinkingRedactedData = chunk.redacted_data;
				if (chunk.reasoning_encrypted_content) {
					thinkingEncryptedContent = chunk.reasoning_encrypted_content;
				}
				if (chunk.reasoning_origin) thinkingReasoningOrigin = chunk.reasoning_origin;
				break;
			case "tool_use_start":
				argsAccumulator.set(chunk.id, "");
				nameMap.set(chunk.id, chunk.name);
				break;
			case "tool_use_args": {
				const existing = argsAccumulator.get(chunk.id) ?? "";
				argsAccumulator.set(chunk.id, existing + chunk.partial_json);
				break;
			}
			case "tool_use_end": {
				const rawArgs = argsAccumulator.get(chunk.id);
				const fullArgsJson = rawArgs && rawArgs.length > 0 ? rawArgs : "{}";
				const name = nameMap.get(chunk.id) ?? chunk.id;
				let input: Record<string, unknown> = {};
				const call: ParsedToolCall = {
					id: chunk.id,
					name,
					input,
					argsJson: fullArgsJson,
					truncated: false,
				};
				try {
					input = JSON.parse(fullArgsJson);
					call.input = input;
				} catch (parseError) {
					// Classified once the stream's finish reason is known (below).
					call.argsError = {
						kind: "invalid_json",
						finishReason: null,
						argsLength: fullArgsJson.length,
						parseError: boundedJsonParseError(parseError),
					};
				}
				toolCalls.push(call);
				break;
			}
			case "done":
				inputTokens = chunk.usage.input_tokens;
				outputTokens = chunk.usage.output_tokens;
				cacheWriteTokens = chunk.usage.cache_write_tokens;
				cacheWrite1hTokens = chunk.usage.cache_write_1h_tokens ?? null;
				cacheWriteSplit = chunk.usage.cache_write_split;
				cacheWriteDefaultLifetime = chunk.usage.cache_write_default_lifetime;
				cacheReadTokens = chunk.usage.cache_read_tokens;
				usageEstimated = chunk.usage.estimated;
				costUsdFromHub = chunk.cost_usd ?? null;
				costBreakdownFromHub = chunk.cost_breakdown ?? null;
				pricingSourceFromHub = chunk.pricing_source ?? null;
				finishReason = chunk.finish_reason ?? null;
				declined = chunk.declined ?? null;
				attempts.push({
					finishReason: chunk.finish_reason ?? null,
					declined: chunk.declined ?? null,
					usage: {
						inputTokens: chunk.usage.input_tokens,
						outputTokens: chunk.usage.output_tokens,
						cacheWriteTokens: chunk.usage.cache_write_tokens,
						cacheWrite1hTokens: chunk.usage.cache_write_1h_tokens ?? null,
						...(chunk.usage.cache_write_split !== undefined && {
							cacheWriteSplit: chunk.usage.cache_write_split,
						}),
						...(chunk.usage.cache_write_default_lifetime !== undefined && {
							cacheWriteDefaultLifetime: chunk.usage.cache_write_default_lifetime,
						}),
						cacheReadTokens: chunk.usage.cache_read_tokens,
						usageEstimated: chunk.usage.estimated,
					},
					costUsdFromHub: chunk.cost_usd ?? null,
					costBreakdownFromHub: chunk.cost_breakdown ?? null,
					servedModel: chunk.served_model ?? null,
					creditRedeemed: Boolean(chunk.credit_redeemed),
				});
				break;
			case "error":
				logger?.warn("[agent-loop] Stream error chunk in response", {
					error: chunk.error,
				});
				break;
			case "heartbeat":
				break;
			default: {
				const _exhaustive: never = chunk;
				void _exhaustive;
			}
		}
	}

	for (const call of toolCalls) {
		if (!call.argsError) continue;
		const truncated = finishReason === "length";
		call.truncated = truncated;
		call.argsError.kind = truncated ? "truncated" : "invalid_json";
		call.argsError.finishReason = finishReason;
		logger?.warn(
			truncated
				? `[agent-loop] Tool_use args for "${call.name}" (id=${call.id}) were cut off at the output-token limit`
				: `[agent-loop] Tool_use args for "${call.name}" (id=${call.id}) are not valid JSON`,
			{
				finishReason,
				argsLength: call.argsError.argsLength,
				parseError: call.argsError.parseError,
			},
		);
	}

	return {
		textContent,
		thinking: thinkingContent || null,
		thinkingSignature,
		thinkingRedactedData,
		thinkingEncryptedContent,
		thinkingReasoningOrigin,
		toolCalls: dropSupersededToolCallDrafts(toolCalls),
		finishReason,
		declined,
		attempts,
		usage: {
			inputTokens,
			outputTokens,
			cacheWriteTokens,
			cacheWrite1hTokens,
			...(cacheWriteSplit !== undefined && { cacheWriteSplit }),
			...(cacheWriteDefaultLifetime !== undefined && { cacheWriteDefaultLifetime }),
			cacheReadTokens,
			usageEstimated,
		},
		costUsdFromHub,
		costBreakdownFromHub,
		pricingSourceFromHub,
	};
}

export function dropSupersededToolCallDrafts<T extends ParsedToolCall>(calls: T[]): T[] {
	if (calls.length < 2) return calls;

	// Drafts can only supersede calls with the same tool name. Grouping avoids
	// comparing unrelated calls: tool-heavy turns with distinct names used to
	// pay O(n²) here after every streamed response.
	const callsByTool = new Map<string, Array<{ call: T; index: number }>>();
	const emptyCountsByTool = new Map<string, number>();
	for (let index = 0; index < calls.length; index++) {
		const call = calls[index];
		const group = callsByTool.get(call.name);
		if (group) group.push({ call, index });
		else callsByTool.set(call.name, [{ call, index }]);
		if (isEmptyObjectCall(call)) {
			emptyCountsByTool.set(call.name, (emptyCountsByTool.get(call.name) ?? 0) + 1);
		}
	}

	const keep = calls.map(() => true);
	for (const [name, group] of callsByTool) {
		const emptySameToolCount = emptyCountsByTool.get(name) ?? 0;
		for (let i = 0; i < group.length; i++) {
			for (let j = i + 1; j < group.length; j++) {
				if (isSupersededToolCallDraft(group[i].call, group[j].call, emptySameToolCount)) {
					keep[group[i].index] = false;
					break;
				}
			}
		}
	}
	return calls.filter((_, index) => keep[index]);
}

function isSupersededToolCallDraft(
	earlier: ParsedToolCall,
	later: ParsedToolCall,
	emptySameToolCount: number,
): boolean {
	if (earlier.name !== later.name) return false;
	if (hasUnparseableArgs(later)) return false;

	const earlierArgs = earlier.argsJson.trim();
	const laterArgs = later.argsJson.trim();
	if (hasUnparseableArgs(earlier) && (earlierArgs === "" || laterArgs.startsWith(earlierArgs))) {
		return true;
	}

	return emptySameToolCount > 1 && isEmptyObjectCall(earlier) && !isEmptyObjectCall(later);
}

function isEmptyObjectCall(call: ParsedToolCall): boolean {
	return (
		!hasUnparseableArgs(call) &&
		call.argsJson.trim() === "{}" &&
		Object.keys(call.input).length === 0
	);
}

/**
 * Model-refusal classification (`2026-11-21-model-routing.md` §7.2, R-RT15).
 *
 * A model refusal means the request reached the model and a safety/policy
 * classifier declined it — distinct from a route failure (transport fault,
 * rate limit, server error, malformed request). Each provider signals a
 * refusal differently and over a different HTTP status: Anthropic/Bedrock and
 * OpenAI/Gemini `generateContent` refusals arrive as HTTP 200 with a terminal
 * stop reason, while the Gemini Interactions API surfaces a block as HTTP 400.
 *
 * These helpers normalize each vendor's native signal into one structured
 * `ModelDeclinedOutcome` **before** router error handling runs, so a refusal
 * never trips same-model route failover and never marks a route unhealthy. A
 * 400 that is NOT a recognized safety block falls through to route failure.
 */

import { LLMError, type LLMFinishReason } from "./types";

/**
 * A normalized model refusal. `category` is display/telemetry metadata, never
 * parsed for control flow beyond the `substitutable` flag the driver already
 * resolved. `credit`, when present, carries the provider's fallback-credit
 * token for the §7.3 driver-level redemption path.
 */
export type ModelDeclinedOutcome = {
	kind: "model-declined";
	vendor: "anthropic" | "openai" | "google" | "other";
	/**
	 * Provider refusal category when available (e.g. "cyber", "bio",
	 * "reasoning_extraction", "SAFETY", "PROHIBITED_CONTENT"), else `null`.
	 */
	category: string | null;
	/** Provider-native finish_reason / stop_reason / error code. */
	raw_reason: string;
	/** Display-only text; never parsed for control flow. */
	explanation?: string;
	/** `false` for prompt-fixable categories such as `reasoning_extraction`. */
	substitutable: boolean;
	credit?: {
		token: string;
		/** `undefined` when omitted by Bedrock; triggers the step-down shape. */
		has_prefill_claim?: boolean;
		/** Endpoint identity that minted the token. */
		endpoint: string;
	};
};

/**
 * A classified refusal raised through the error path. Drivers that discover a
 * refusal in an HTTP error (notably the Gemini Interactions API 400) throw
 * this so the router and route-failure path can see a refusal is NOT a route
 * failure — it propagates immediately rather than backing off the route and
 * retrying the same model on another route.
 */
export class LLMRefusalError extends LLMError {
	constructor(
		message: string,
		provider: string,
		public outcome: ModelDeclinedOutcome,
		statusCode?: number,
		originalError?: Error,
	) {
		super(message, provider, statusCode, originalError);
		this.name = "LLMRefusalError";
	}
}

/** Anthropic `stop_details`, as surfaced on an HTTP 200 refusal stop. */
export interface AnthropicStopDetails {
	category?: string | null;
	explanation?: string;
	fallback_credit_token?: string;
	fallback_has_prefill_claim?: boolean;
}

/**
 * Anthropic / Bedrock: `stop_reason: "refusal"` plus `stop_details`. A
 * `reasoning_extraction` category is non-substitutable (prompt-fixable);
 * everything else is substitutable. `endpoint` identifies the deployment that
 * minted any `fallback_credit_token`, so a later co-location check can decide
 * whether an endpoint-bound credit is redeemable inline.
 */
export function classifyAnthropicRefusal(
	stopReason: string | null | undefined,
	stopDetails: AnthropicStopDetails | undefined,
	endpoint?: string,
): ModelDeclinedOutcome | null {
	if (stopReason !== "refusal") return null;
	const category = stopDetails?.category ?? null;
	const outcome: ModelDeclinedOutcome = {
		kind: "model-declined",
		vendor: "anthropic",
		category,
		raw_reason: "refusal",
		substitutable: category !== "reasoning_extraction",
	};
	if (stopDetails?.explanation !== undefined) outcome.explanation = stopDetails.explanation;
	if (stopDetails?.fallback_credit_token !== undefined) {
		outcome.credit = {
			token: stopDetails.fallback_credit_token,
			endpoint: endpoint ?? "",
		};
		if (stopDetails.fallback_has_prefill_claim !== undefined) {
			outcome.credit.has_prefill_claim = stopDetails.fallback_has_prefill_claim;
		}
	}
	return outcome;
}

/** Gemini Interactions API HTTP 400 `code` values that denote a safety block. */
const GEMINI_INTERACTIONS_SAFETY_CODES = new Set([
	"safety",
	"jailbreak",
	"prohibited_content",
	"blocklist",
]);

/**
 * Gemini Interactions API: an HTTP 400 whose error `code` is a recognized
 * safety block ({safety, jailbreak, prohibited_content, blocklist}) is a
 * refusal, not a route failure. Any other 400 code returns `null`, so the
 * caller leaves it on the route-failure path (R-RT15).
 */
export function classifyGeminiInteractions400(
	code: string | null | undefined,
): ModelDeclinedOutcome | null {
	if (!code || !GEMINI_INTERACTIONS_SAFETY_CODES.has(code)) return null;
	return {
		kind: "model-declined",
		vendor: "google",
		category: code,
		raw_reason: code,
		substitutable: true,
	};
}

/** OpenAI HTTP 400 error `code` values that denote a policy refusal. */
const OPENAI_REFUSAL_CODES = new Set(["content_policy_violation", "content_filter"]);

/**
 * OpenAI's wording when a safety classifier flags the request, e.g. "This content
 * was flagged for possible cybersecurity risk." or "... flagged as potentially
 * violating our usage policy".
 */
const OPENAI_FLAGGED_TEXT =
	/\bflagged (?:for possible ([a-z]+) risk|as potentially violating our usage polic)/i;

/**
 * OpenAI (Responses, Chat, and the ChatGPT Codex backend): an HTTP 400 whose
 * error `code` names a policy violation, or, when no such code is sent, whose
 * message says the content was flagged, is a substitutable refusal (#1067). The
 * code decides when present; the message is the fallback. Any other 400 returns
 * `null` and stays on the route-failure path.
 */
export function classifyOpenAI400(
	code: string | null | undefined,
	message: string | null | undefined,
): ModelDeclinedOutcome | null {
	const explanation = message ? { explanation: message } : {};
	if (code && OPENAI_REFUSAL_CODES.has(code)) {
		return {
			kind: "model-declined",
			vendor: "openai",
			category: code,
			raw_reason: code,
			...explanation,
			substitutable: true,
		};
	}
	const flagged = message ? OPENAI_FLAGGED_TEXT.exec(message) : null;
	if (!flagged) return null;
	const risk = flagged[1]?.toLowerCase();
	return {
		kind: "model-declined",
		vendor: "openai",
		category: risk === undefined ? "usage_policy" : risk === "cybersecurity" ? "cyber" : risk,
		raw_reason: "flagged",
		...explanation,
		substitutable: true,
	};
}

/**
 * GitHub Copilot surfaces only the AI SDK's collapsed
 * `finishReason: "content-filter"`, with no provider-native category. Map that
 * to a substitutable refusal with `category: null`.
 */
export function classifyCopilotFinishReason(
	finishReason: LLMFinishReason | string | null | undefined,
): ModelDeclinedOutcome | null {
	if (finishReason !== "content-filter") return null;
	return {
		kind: "model-declined",
		vendor: "other",
		category: null,
		raw_reason: "content-filter",
		substitutable: true,
	};
}

/**
 * OpenAI Responses / Chat: the AI SDK collapses an OpenAI `content_filter` stop —
 * and a `response.refusal` the model streams as a refusal message — to
 * `finishReason: "content-filter"` before the bridge sees it, discarding any
 * provider-native category. Map that collapsed signal to a substitutable refusal
 * tagged `vendor: "openai"`. The optional `rawFinishReason` is the provider's own
 * terminal reason when the adapter surfaces it (`content_filter` on an incomplete
 * filter; absent on a completed-with-refusal turn); it is used verbatim as
 * `raw_reason` when present, otherwise the collapsed `content-filter`.
 */
export function classifyOpenAIRefusal(
	finishReason: LLMFinishReason | string | null | undefined,
	rawFinishReason?: string | null,
): ModelDeclinedOutcome | null {
	if (finishReason !== "content-filter") return null;
	return {
		kind: "model-declined",
		vendor: "openai",
		category: null,
		raw_reason: rawFinishReason ?? "content-filter",
		substitutable: true,
	};
}

/**
 * Gemini `generateContent` candidate finish reasons / prompt block reasons that
 * denote a safety or policy block (distinct from a clean `STOP` / `MAX_TOKENS`).
 */
const GEMINI_GENERATE_CONTENT_BLOCK_REASONS = new Set([
	"SAFETY",
	"PROHIBITED_CONTENT",
	"BLOCKLIST",
	"SPII",
	"IMAGE_SAFETY",
]);

/** Gemini `generateContent` safety metadata surfaced on the AI SDK finish-step. */
export interface GeminiGenerateContentFinish {
	/** Prompt-level block: the request itself was refused before generation. */
	promptFeedback?: { blockReason?: string | null } | null;
	/** Candidate-level terminal reason (`STOP`, `SAFETY`, `PROHIBITED_CONTENT`, …). */
	finishReason?: string | null;
	/** Per-category safety ratings; a `blocked` rating denotes a refusal. */
	safetyRatings?: Array<{ category?: string | null; blocked?: boolean | null }> | null;
}

/**
 * Gemini `generateContent` (Google AI / Vertex): a 200-shaped response whose
 * `promptFeedback.blockReason`, candidate `finishReason`, or a `blocked` safety
 * rating signals a safety/policy block is a refusal, not a route failure
 * (R-RT15). A clean `STOP` / `MAX_TOKENS` (and absent metadata) returns `null`,
 * leaving the turn on its normal path. The AI SDK collapses the finish reason to
 * `content-filter` at the `finish` layer, so the structured block rides the
 * preceding finish-step `providerMetadata.google` (or `.vertex`), which is where
 * this metadata is read from.
 */
export function classifyGeminiGenerateContent(
	finish: GeminiGenerateContentFinish | undefined | null,
): ModelDeclinedOutcome | null {
	if (!finish) return null;
	const promptBlock = finish.promptFeedback?.blockReason ?? null;
	if (promptBlock) {
		return {
			kind: "model-declined",
			vendor: "google",
			category: promptBlock,
			raw_reason: promptBlock,
			substitutable: true,
		};
	}
	const reason = finish.finishReason ?? null;
	if (reason && GEMINI_GENERATE_CONTENT_BLOCK_REASONS.has(reason)) {
		return {
			kind: "model-declined",
			vendor: "google",
			category: reason,
			raw_reason: reason,
			substitutable: true,
		};
	}
	const blocked = finish.safetyRatings?.find((r) => r?.blocked === true);
	if (blocked) {
		return {
			kind: "model-declined",
			vendor: "google",
			category: blocked.category ?? null,
			raw_reason: "SAFETY",
			substitutable: true,
		};
	}
	return null;
}

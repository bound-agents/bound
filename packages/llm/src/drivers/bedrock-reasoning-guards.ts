/**
 * Request guards for Bedrock models that ALWAYS reason (reasoning cannot be
 * switched off). Two failure modes are guarded:
 *
 *   1. A disabled-thinking turn (or an operator `effort: "none"`) would ask the
 *      model to skip reasoning. An always-reasoning model either rejects that
 *      or reasons anyway at an unpredictable depth, so the guard maps it to the
 *      cheapest level the model accepts (`low`) instead.
 *   2. Reasoning tokens count against `max_output_tokens`. A small internal-call
 *      budget (title generation asks for 100, fact extraction 200, summary 800)
 *      is spent entirely on reasoning and the call returns no final text. The
 *      guard raises a requested cap below {@link ALWAYS_REASONING_MIN_OUTPUT_TOKENS}
 *      to that floor.
 *
 * Scope is an explicit list of model ids, matched against the bare id or a
 * region-prefixed inference-profile / ARN form. Every other model and route is
 * untouched: no effort rewrite, no cap floor.
 */

/**
 * Models confirmed to reason on every request. Each entry is a bare Bedrock
 * foundation-model id; profile prefixes (`us.`, `global.`) and ARN forms match.
 * Add a model here only with evidence that it cannot disable reasoning.
 */
const ALWAYS_REASONING_MODEL_IDS: readonly string[] = ["amazon.ergo-1.0"];

/**
 * Output-token floor for always-reasoning models. A cap is a ceiling, not a
 * spend: billing follows tokens actually generated, so raising a 100-token cap
 * to 4096 costs nothing unless the model uses the room. 4096 covers observed
 * Ergo short-call outputs (reasoning + text, ~90-1,200 tokens at `low` effort)
 * with more than 3x headroom, while staying at 1/8 of Ergo's 32,768-token
 * output limit so it can never exceed a configured model ceiling.
 */
export const ALWAYS_REASONING_MIN_OUTPUT_TOKENS = 4096;

/** True when `modelId` (bare, profile-prefixed, or ARN) names an always-reasoning model. */
export function isAlwaysReasoningModel(modelId: string | undefined): boolean {
	if (!modelId) return false;
	// Strip an ARN path (`.../us.amazon.ergo-1.0`) to its last segment.
	const tail = modelId.slice(modelId.lastIndexOf("/") + 1);
	return ALWAYS_REASONING_MODEL_IDS.some((id) => tail === id || tail.endsWith(`.${id}`));
}

/**
 * The `max_output_tokens` to send. Raises a positive cap below the floor for an
 * always-reasoning model; returns the request unchanged otherwise (including
 * an unset cap, which stays unset so the provider default applies).
 */
export function floorAlwaysReasoningMaxTokens(
	maxTokens: number | undefined,
	modelId: string | undefined,
): number | undefined {
	if (maxTokens === undefined || maxTokens <= 0) return maxTokens;
	if (!isAlwaysReasoningModel(modelId)) return maxTokens;
	return Math.max(maxTokens, ALWAYS_REASONING_MIN_OUTPUT_TOKENS);
}

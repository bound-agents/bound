/**
 * Usage- and rate-limit vocabulary shared by error mapping and `@bound/loop`'s
 * route classification (#979). A provider's structured error code decides before
 * any wording does.
 */

/** An account cap: only waiting for its reset, or paying, lifts it. */
const CAP_CODE = /^(?:usage_limit_(?:reached|exceeded)|insufficient_quota)$/i;
/** A request-rate throttle. */
const THROTTLE_CODE = /^(?:rate_?limit|too_?many_?requests|throttl)/i;

const CAP_TEXT =
	/\b(?:quota|insufficient_quota|usage[ _-]limits?(?:_reached|_exceeded)?|(?:hour|hourly|daily|weekly|monthly) (?:\w+ )?limit|payment|billing|credits?)\b/i;
const THROTTLE_TEXT =
	/\b(?:rate[ _-]?limit|limit will reset|too[ _]many[ _]requests|throttl(?:ed|ing)(?:[ _]?(?:exception|error))?\b)/i;
/**
 * Wording that is a usage limit only beside a reset time. Providers also say
 * "limit reached" of one oversized request.
 */
const RESETTING_LIMIT_TEXT =
	/\b(?:quota|usage[ _-]?limit|limits? reached|payment|billing|credits?)/i;
const RESET_TEXT = /\bresets? (?:in|at|on) \d/i;

export interface UsageLimitCode {
	kind: "cap" | "throttle";
	code: string;
	/** The provider's own text beside the code. */
	message?: string;
}

/** Whether text reads as an account cap rather than a brief throttle. */
export function isUsageCapText(text: string): boolean {
	return CAP_TEXT.test(text);
}

/**
 * Whether text reads as any usage or rate limit. `hasReset` says the error
 * carries a reset time that the text may not mention.
 */
export function isUsageLimitText(text: string, hasReset = false): boolean {
	return (
		CAP_TEXT.test(text) ||
		THROTTLE_TEXT.test(text) ||
		(RESETTING_LIMIT_TEXT.test(text) && (hasReset || RESET_TEXT.test(text)))
	);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * The object that holds an error's `code` / `type` / `message`: OpenAI's
 * `response.failed` nests it in `response.error`, most bodies in `error`, and a
 * flat stream error is the frame itself.
 */
export function errorObjectOf(frame: unknown): Record<string, unknown> | undefined {
	const root = asRecord(frame);
	return asRecord(asRecord(root?.response)?.error) ?? asRecord(root?.error) ?? root;
}

/** The limit a structured error reports through its `code` or `type`. */
export function findUsageLimitCode(frame: unknown): UsageLimitCode | undefined {
	const error = errorObjectOf(frame);
	if (!error) return undefined;
	const codes = [error.code, error.type].filter((v): v is string => typeof v === "string");
	const cap = codes.find((code) => CAP_CODE.test(code));
	const code = cap ?? codes.find((candidate) => THROTTLE_CODE.test(candidate));
	if (code === undefined) return undefined;
	return {
		kind: cap !== undefined ? "cap" : "throttle",
		code,
		...(typeof error.message === "string" && { message: error.message }),
	};
}

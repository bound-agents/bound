import {
	isContextLengthText,
	isModelRouteUnavailableError,
	isSignatureAgeError,
	isUsageCapText,
	isUsageLimitText,
	LLMError,
	LLMRefusalError,
} from "@bound/llm";

/** A relay executor rejected an inference request before either driver ran. */
export class InferenceModalityMismatchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InferenceModalityMismatchError";
	}
}

/**
 * errno codes for a request that never reached the provider or lost its socket:
 * DNS lookup failure (ENOTFOUND, EAI_AGAIN), refused/reset/aborted connection,
 * and unreachable network. None carries an HTTP status.
 */
const CONNECTION_ERROR_CODES = [
	"ENOTFOUND",
	"EAI_AGAIN",
	"ECONNREFUSED",
	"ECONNRESET",
	"ECONNABORTED",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"EPIPE",
] as const;

const CONNECTION_ERROR_CODE_SET: ReadonlySet<string> = new Set(CONNECTION_ERROR_CODES);

/**
 * Codes that mark a request which reached the socket but stalled or lost it
 * mid-flight (timeouts, undici socket teardown). Transient like a connection
 * failure, but resent immediately: the wait was already spent on the wire.
 */
const TRANSIENT_STALL_CODES: ReadonlySet<string> = new Set([
	"ETIMEDOUT",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
]);

/**
 * System and undici error codes are upper-case identifiers (`ENOTFOUND`,
 * `CERT_HAS_EXPIRED`, `UND_ERR_INVALID_ARG`). Provider error codes in API
 * bodies (`server_error`, `rate_limit_exceeded`) are not transport codes and
 * are ignored here.
 */
const TRANSPORT_CODE_PATTERN = /^[A-Z][A-Z0-9_]+$/;

/**
 * AI SDK errors whose message embeds the offending response payload
 * (`Value: …` / `Text: …`). The payload is model output, so its text says
 * nothing about the transport; such a link means the body arrived and failed
 * to parse or validate.
 */
const PAYLOAD_ERROR_NAMES: ReadonlySet<string> = new Set([
	"AI_TypeValidationError",
	"AI_JSONParseError",
]);
const PAYLOAD_ERROR_PREFIX = /^(?:Type validation failed:|JSON parsing failed:)/;
const EMBEDDED_PAYLOAD = /\b(?:Value|Text): [\s\S]*/;

/** Cause links walked when collecting transport signals. */
const MAX_SIGNAL_DEPTH = 6;

/**
 * Walk `error` and its `cause ?? originalError` chain (bounded) collecting
 * messages and transport codes. An embedded `Value:`/`Text:` payload is cut
 * from each message, and the walk stops at a payload link (a parse or schema
 * failure on a delivered body): model output quoted there must not read as a
 * connection error.
 */
function collectErrorSignals(error: unknown): { messages: string[]; codes: string[] } {
	const messages: string[] = [];
	const codes: string[] = [];
	let current: unknown = error;
	for (
		let depth = 0;
		depth < MAX_SIGNAL_DEPTH && current !== undefined && current !== null;
		depth++
	) {
		if (typeof current === "object") {
			const { name, message, code, cause, originalError } = current as {
				name?: unknown;
				message?: unknown;
				code?: unknown;
				cause?: unknown;
				originalError?: unknown;
			};
			if (typeof name === "string" && PAYLOAD_ERROR_NAMES.has(name)) break;
			if (typeof message === "string" && PAYLOAD_ERROR_PREFIX.test(message)) break;
			if (typeof message === "string") messages.push(message.replace(EMBEDDED_PAYLOAD, ""));
			if (typeof code === "string" && TRANSPORT_CODE_PATTERN.test(code)) codes.push(code);
			current = cause ?? originalError;
		} else {
			const text = String(current);
			if (!PAYLOAD_ERROR_PREFIX.test(text)) messages.push(text.replace(EMBEDDED_PAYLOAD, ""));
			break;
		}
	}
	return { messages, codes };
}

/**
 * Whether an error is a DNS or connection-level failure: the request never got
 * an HTTP response. When the error or its `cause` chain carries a transport
 * code, the code alone decides: undici wraps deterministic failures (expired
 * or untrusted TLS certificates, invalid headers, body errors) in the same
 * "fetch failed" message as a DNS miss. Message tokens (an errno in the text,
 * `getaddrinfo`, a bare "fetch failed") decide only when no code is present.
 * Such an error is transient and backs off before retrying, since an
 * immediate resend hits the same unresolvable host or refused port.
 */
export function isConnectionLevelError(error: unknown): boolean {
	const { messages, codes } = collectErrorSignals(error);
	if (codes.length > 0) return codes.some((code) => CONNECTION_ERROR_CODE_SET.has(code));
	return messages.some(
		(message) =>
			message.includes("fetch failed") ||
			message.includes("getaddrinfo") ||
			CONNECTION_ERROR_CODES.some((code) => message.includes(code)),
	);
}

/**
 * Determines whether an LLM error is a transient transport issue worth retrying.
 * Returns false for client errors (4xx except 429) — these indicate a malformed
 * request that will fail identically on retry.
 */
export function isTransientLLMError(error: unknown): boolean {
	if (error instanceof InferenceModalityMismatchError) return false;
	const errMsg = error instanceof Error ? error.message : String(error);

	// If we have a status code, use it as the primary signal.
	// 4xx errors (except 429 rate-limit) are client errors — not transient.
	// A signature the provider judged too old or too new (#1079) is cured by
	// re-signing: each attempt signs afresh, so resend at once.
	if (isSignatureAgeError(error)) return true;
	if (error instanceof LLMError && error.statusCode !== undefined) {
		if (error.statusCode === 429) return false; // handled separately by rate-limit logic
		if (error.statusCode >= 400 && error.statusCode < 500) return false;
		// 5xx is a server fault, not a client error — the textbook transient case.
		// bedrock-mantle intermittently 500s mid-stream (server_error); the bridge
		// throws it as a 5xx LLMError (commit eda6ce6b). Retry (with backoff at the
		// call site) clears the intermittent blip — verified via probe (4/6 cold
		// attempts succeeded). withEmptyRetry already proved instant no-backoff
		// retry of this same fault does NOT clear it, so the retry path must wait.
		if (error.statusCode >= 500) return true;
	}

	// A transport code on the error or its cause chain is authoritative: a
	// coded TLS or request-construction failure fails identically on retry
	// however its wrapper message reads.
	const { codes } = collectErrorSignals(error);
	if (codes.length > 0) {
		return codes.some(
			(code) => CONNECTION_ERROR_CODE_SET.has(code) || TRANSIENT_STALL_CODES.has(code),
		);
	}

	// Pattern-match on known transient transport error messages.
	// "timed out" (two words) catches the runtime fetch transport's own
	// ~300s ceiling, which fires below the AI SDK and wraps as a TimeoutError
	// ("The operation timed out") with no HTTP status — a connection that
	// times out with no response is transient. Deliberately NOT "timeout"
	// (one word): message-handler's 35-min inactivity abort uses "LLM
	// response timeout" and must surface as a genuine stall, not retry.
	return (
		isConnectionLevelError(error) ||
		errMsg.includes("http2") ||
		errMsg.includes("ECONNRESET") ||
		errMsg.includes("socket hang up") ||
		// undici's message when the TCP socket drops mid-request without a
		// response — fires on z.ai and other streaming endpoints that hold
		// connections open for long completions. Distinct from "socket hang
		// up" (node http) and ECONNRESET (raw TCP reset).
		errMsg.includes("socket connection was closed") ||
		errMsg.includes("timed out") ||
		errMsg.includes("ETIMEDOUT")
	);
}

export function getLlmStatusCode(error: unknown): number | undefined {
	return typeof error === "object" && error !== null && "statusCode" in error
		? (error as { statusCode?: number }).statusCode
		: undefined;
}

export function getLlmRetryAfterMs(error: unknown): number | undefined {
	return typeof error === "object" && error !== null && "retryAfterMs" in error
		? (error as { retryAfterMs?: number }).retryAfterMs
		: undefined;
}

/** Whether a message reads as an account cap, which a short retry cannot clear. */
export function isQuotaCapMessage(message: string): boolean {
	return isUsageCapText(message);
}

/**
 * Whether an error denotes a rate-limit / quota / payment condition that should
 * trigger a backend-fallback path rather than a plain transport retry. Mirrors
 * the inline check the Bound adapter previously carried: explicit 429/529/402
 * status codes, or — when no status is present — a message that reads as a usage
 * cap or a throttle. `hasReset` says the error carries a reset time, which makes
 * a bare "limit reached" a usage limit.
 */
export function isRateLimitStatus(
	statusCode: number | undefined,
	message: string,
	hasReset = false,
): boolean {
	return (
		statusCode === 429 ||
		statusCode === 529 ||
		statusCode === 402 ||
		(statusCode === undefined && isUsageLimitText(message, hasReset))
	);
}

/**
 * The classification of a route failure, aligned with `RouteErrorKind` in
 * `@bound/llm` route-health. This is the single live classifier the agent loop
 * feeds into `recordRouteFailure` so route health reacts to EVERY terminal model
 * error — not only the 429/529 rate-limit path (#285, spec §6.1, R-RT11/R-RT13).
 *
 * Partition (by HTTP status first, message second):
 * - `rate_limit` — 429 / 529 / 402, or (no status) a usage-cap or throttle message.
 *   `mapError` gives a structured usage-cap code a 429 whatever the SDK guessed.
 *   402 is a payment/credit cap, which backs off like a rate limit rather than a
 *   generic server fault.
 * - `auth`       — 401 / 403. The loop attempts a token refresh before backing
 *   off and only advises the operator when refresh fails (R-RT13). A 401/403
 *   whose message reports the request signature expired or not yet current
 *   (#1079) is `transport` instead: the credential is valid, the signing time
 *   was off, and a freshly signed resend is the cure.
 * - `payload_too_large` — 413 (or, with no status, a "request entity too large" /
 *   "payload too large" message), or a prompt past the model's context window
 *   ("prompt is too long", "context_length_exceeded"; #748). REQUEST-scoped, like
 *   a refusal: the route is healthy and every other route for the model receives
 *   the same oversized request, so it never backs a route off, never advises,
 *   and never fails over.
 * - `model_unavailable` — this route's account cannot serve the model (Bedrock's
 *   "data retention mode '<x>' is not available for this model", #651). Checked
 *   before the status partition: the same model on another route may work, so
 *   the request fails over and the route cools down at the backoff ceiling
 *   without a driver-bug advisory.
 * - `driver_bug` — any other 400. A refusal 400 is classified upstream as a model
 *   refusal (R-RT15) and never reaches route health, so a 400 arriving here is a
 *   malformed-request/driver bug: back off and raise a single advisory while
 *   half-open recovery keeps running (R-RT13).
 * - `transport`  — no HTTP status but a known transient transport signature
 *   (socket reset, TLS/DNS, relay timeout).
 * - `capacity`   — the route's own host had no room for the call before any
 *   prompt was sent (an Antigravity start that found no guest memory, R-ET56).
 *   The attempt fails on this route and may fail over, but the route never
 *   backs off: route health ignores this kind.
 * - `server`     — any 5xx, or any other non-transport fault.
 *
 * `unknown` is reserved for a genuinely unclassifiable shape; in practice every
 * terminal error lands in one of the concrete kinds above.
 */
export type RouteErrorClassification =
	| "rate_limit"
	| "auth"
	| "payload_too_large"
	| "model_unavailable"
	| "driver_bug"
	| "server"
	| "transport"
	| "capacity"
	| "unknown";

/** Gateway/provider wording for an oversized request body (no status attached). */
const PAYLOAD_TOO_LARGE_PATTERN =
	/\b(?:request entity too large|payload too large|request body too large|body too large)\b/i;

/**
 * Whether an error is an HTTP 413 / oversized-request-body rejection. A status
 * code decides when present; the message decides only when no status is
 * attached (a gateway that surfaces 413 as plain text) and `mapError` has not
 * marked it as repeated text (#990).
 */
export function isPayloadTooLargeError(error: unknown): boolean {
	const statusCode = getLlmStatusCode(error);
	if (statusCode === 413) return true;
	if (statusCode !== undefined) return false;
	if (error instanceof LLMError && error.wordingIgnored) return false;
	const { messages } = collectErrorSignals(error);
	return messages.some((message) => PAYLOAD_TOO_LARGE_PATTERN.test(message));
}

/**
 * Whether an error rejects the prompt as longer than the model's context
 * window. Request-scoped like a 413: every route for the model shares the
 * window, so another route rejects the same prompt. Only a client-error status
 * (or none) qualifies; a rate limit, auth failure, or 5xx quoting the phrase
 * keeps its own class. `mapError` gives a structured `context_length_exceeded`
 * code a client-error status first, and `isContextLengthText` holds the wording.
 * It also marks an error whose message only repeats such wording (#984).
 */
export function isContextLengthExceededError(error: unknown): boolean {
	if (error instanceof LLMError && error.wordingIgnored) return false;
	const statusCode = getLlmStatusCode(error);
	if (statusCode !== undefined) {
		if (statusCode < 400 || statusCode >= 500) return false;
		if (statusCode === 401 || statusCode === 402 || statusCode === 403 || statusCode === 429)
			return false;
	}
	const { messages } = collectErrorSignals(error);
	return messages.some(isContextLengthText);
}

/**
 * A start that found no guest memory (R-ET56): it names the reason and opts
 * out of backoff. Matched by shape, since the error class lives in the agent.
 */
function isNoBackoffCapacityError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { reason, backoff } = error as { reason?: unknown; backoff?: unknown };
	return reason === "guest_memory" && backoff === false;
}

export function classifyRouteError(error: unknown): RouteErrorClassification {
	if (isNoBackoffCapacityError(error)) return "capacity";
	// Model output quoted by a parse failure can contain any limit wording.
	// `mapError` marks a message that only repeats limit wording (#984).
	const message =
		error instanceof LLMError && error.wordingIgnored
			? ""
			: (error instanceof Error ? error.message : String(error)).replace(EMBEDDED_PAYLOAD, "");
	const statusCode = getLlmStatusCode(error);

	// With no status, wording decides: an oversized request is checked first, since
	// its message may name a limit too.
	if (
		statusCode === undefined &&
		(isPayloadTooLargeError(error) || isContextLengthExceededError(error))
	) {
		return "payload_too_large";
	}
	const hasReset = error instanceof LLMError && Number.isFinite(error.resetsAt);
	if (isRateLimitStatus(statusCode, message, hasReset)) return "rate_limit";
	if (isModelRouteUnavailableError(error)) return "model_unavailable";
	if (isSignatureAgeError(error)) return "transport";
	if (statusCode === 401 || statusCode === 403) return "auth";
	if (isPayloadTooLargeError(error) || isContextLengthExceededError(error)) {
		return "payload_too_large";
	}
	if (statusCode === 400) return "driver_bug";
	if (statusCode !== undefined && statusCode >= 500) return "server";
	// No HTTP status: a known transport signature is a transport fault; anything
	// else that reached terminal handling is treated as a server-class failure so
	// the route still backs off rather than silently never recording.
	if (statusCode === undefined) {
		return isTransientLLMError(error) ? "transport" : "server";
	}
	// A 2xx status means the provider accepted the request and the failure came
	// while reading or parsing its body (`APICallError("Failed to process
	// successful response", statusCode: 200, cause)`). A dropped socket or a
	// terminated stream mid-body is a transport fault, not a malformed request;
	// a schema or parse failure on the body stays driver_bug so it advises.
	if (statusCode >= 200 && statusCode < 300) {
		return isTransientLLMError(error) || isStreamTerminationError(error)
			? "transport"
			: "driver_bug";
	}
	// A 4xx other than 400/401/403/402/429 (e.g. 404/422) is a hard client error;
	// classify as driver_bug so it backs off and advises rather than looping.
	return "driver_bug";
}

/**
 * Message fragments for a response body that stopped arriving: undici's
 * `TypeError: terminated` / `other side closed`, Node stream `Premature close`,
 * a `fetch failed` wrapper, and an `AbortError` on the body read.
 */
const STREAM_TERMINATION_PATTERN =
	/\bterminated\b|premature close|other side closed|fetch failed|socket hang up|aborted/i;

/** Whether `error` or its cause chain reports a body stream cut off mid-read. */
function isStreamTerminationError(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
		const { name, message, cause, originalError } = current as {
			name?: unknown;
			message?: unknown;
			cause?: unknown;
			originalError?: unknown;
		};
		// A schema or parse failure on a delivered body is not a termination; its
		// message and causes (e.g. a SyntaxError quoting the text) carry payload.
		if (typeof name === "string" && PAYLOAD_ERROR_NAMES.has(name)) return false;
		if (typeof message === "string" && PAYLOAD_ERROR_PREFIX.test(message)) return false;
		if (name === "AbortError") return true;
		if (
			typeof message === "string" &&
			STREAM_TERMINATION_PATTERN.test(message.replace(EMBEDDED_PAYLOAD, ""))
		) {
			return true;
		}
		current = cause ?? originalError;
	}
	return false;
}

/**
 * Whether an error is a route failure that warrants same-model failover
 * (spec §7.1): rate limit, 402/quota, auth, 5xx, driver-bug 400, transport.
 * Request-scoped outcomes are NOT route failures: a model refusal (R-RT15),
 * a 413 payload-too-large, a prompt past the context window (#748), and a
 * relay executor's modality rejection. None should back off the route or
 * dispatch the same request to another route.
 */
export function isRouteFailure(error: unknown): boolean {
	if (error instanceof LLMRefusalError || error instanceof InferenceModalityMismatchError) {
		return false;
	}
	return !isPayloadTooLargeError(error) && !isContextLengthExceededError(error);
}

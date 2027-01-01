/**
 * Error mapping: unknown AI SDK error → LLMError with best-effort HTTP status.
 */

import { formatError } from "@bound/shared";
import {
	classifyGeminiInteractions400,
	classifyOpenAI400,
	LLMRefusalError,
} from "../model-declined";
import { modelRouteUnavailableGuidance } from "../model-route-unavailable";
import { isSignatureAgeText, SIGNATURE_AGE_GUIDANCE } from "../signature-age";
import { LLMError } from "../types";
import {
	asRecord,
	errorObjectOf,
	findUsageLimitCode,
	hasContextLengthCode,
	isContextLengthText,
	isLimitStatus,
	isUsageCapText,
	isUsageLimitText,
	opensWithContextLength,
	opensWithPayloadTooLarge,
	readAcceptedError,
	readErrorEnvelope,
	readLimitOpening,
	stripErrorPrefix,
	stripQuotations,
	type UsageLimitCode,
} from "../usage-limit";

/**
 * Set by `withUsageLimitResets` on a successful streaming response. An SDK error
 * with this header came from a stream frame, not from an HTTP error body (#990).
 */
export const STREAM_MARKER_HEADER = "x-bound-stream";
/** The header's value. A provider cannot know it, so it cannot send the marker itself. */
export const STREAM_MARKER = crypto.randomUUID();

/**
 * Wrap an unknown error from the AI SDK into an LLMError with a best-effort
 * HTTP status code. The ModelRouter relies on statusCode to drive pool
 * backoff (402 / 429 / 5xx). AI SDK errors are tagged classes (APICallError,
 * etc.) — duck-type on .statusCode / .status since we don't want to import
 * every error class.
 *
 * It never throws because of the error's shape (#1022, #1025): a caller would then lose
 * the original error. One that cannot be read keeps its status, if that can be read, and
 * has no reset or detail.
 */
export function mapError(err: unknown, provider: string): LLMError {
	try {
		// A proxy can throw here too, when it is revoked or traps `getPrototypeOf`.
		if (err instanceof LLMError) return err;
		return mapReadableError(err, provider);
	} catch {
		return new LLMError(
			`${provider} request failed: ${describeThrown(err)}`,
			provider,
			readStatus(err),
			toError(err),
		);
	}
}

function readStatus(err: unknown): number | undefined {
	try {
		const source = asRecord(asRecord(err)?.lastError ?? err);
		const status =
			source?.statusCode ?? source?.status ?? asRecord(source?.$metadata)?.httpStatusCode;
		return typeof status === "number" ? status : undefined;
	} catch {
		return undefined;
	}
}

/** `formatError`, also for a value nested too deeply for it or with a message that is no text. */
function describeThrown(err: unknown): string {
	try {
		const text: unknown = formatError(err);
		const inner: unknown = typeof text === "string" ? text : formatError(text);
		return typeof inner === "string" ? inner : "Unknown error";
	} catch {
		return "Unknown error";
	}
}

/**
 * The error itself, or one that stands for a thrown value of another kind or for an error
 * whose own fields cannot be read. The stand-in keeps what was thrown as `thrown`. That
 * field is not enumerable, so logs do not print its content (#1025). A value that can be
 * read but not printed is the `cause` too. One that cannot be read is not, because code
 * that follows causes would throw on it.
 */
function toError(err: unknown): Error {
	const readable = isReadable(err);
	let standIn: Error;
	try {
		if (readable && err instanceof Error) return err;
		standIn = new Error(String(err));
	} catch {
		standIn = new Error("Unknown error", readable ? { cause: err } : undefined);
	}
	return Object.defineProperty(standIn, "thrown", { value: err });
}

/** Whether the fields that classify an error can be read without throwing. */
function isReadable(err: unknown): boolean {
	try {
		void (err instanceof Error);
		const fields = asRecord(err);
		for (const key of [
			"name",
			"message",
			"code",
			"cause",
			"originalError",
			"lastError",
			"responseBody",
			"statusCode",
			"status",
			"$metadata",
		]) {
			void fields?.[key];
		}
		return true;
	} catch {
		return false;
	}
}

function mapReadableError(err: unknown, provider: string): LLMError {
	// The AI SDK wraps the final error in a RetryError after exhausting its
	// internal retry budget (default 2 attempts). The RetryError itself carries
	// no statusCode — the HTTP status lives on its .lastError (an APICallError).
	// Unwrap before extracting so 529 Overloaded / 403 AccessDenied etc. survive
	// onto the LLMError and downstream retry logic (isTransientLLMError,
	// isRateLimitStatus) can classify them correctly.
	const source = (err as { lastError?: unknown } | null)?.lastError ?? err;
	const e = source as
		| {
				statusCode?: number;
				status?: number;
				name?: string;
				message?: string;
				$metadata?: { httpStatusCode?: number };
				responseHeaders?: Record<string, string>;
				responseBody?: unknown;
				code?: unknown;
				type?: unknown;
				data?: unknown;
				value?: unknown;
				cause?: unknown;
		  }
		| null
		| undefined;
	// A frame the SDK's schema rejects arrives whole on the validation error.
	const envelope = readErrorEnvelope(e?.value);
	const rejectedFrame = envelope ? e?.value : undefined;
	const sdkStatus = e?.statusCode ?? e?.status ?? e?.$metadata?.httpStatusCode;
	// The Anthropic SDK passes the error of a first frame on only as the body.
	const acceptedData = e?.data ?? parseJson(e?.responseBody);
	// The OpenAI SDK replaces the message of an untyped first frame with its own.
	const acceptedMessage = asRecord(acceptedData)?.message ?? e?.message;
	const accepted =
		!envelope && isAcceptedStreamError(e)
			? readAcceptedError(acceptedData, acceptedMessage)
			: undefined;
	const frame = envelope ?? accepted;
	// A frame's message may repeat model or user text, so without a limit code or
	// status only its opening counts, for the class and for the reset (#980, #984).
	const ownTexts = frame ? [frame.message ?? "", frame.detail ?? ""] : [];
	const limitOpening = ownTexts.map(readLimitOpening).find((found) => found !== undefined);
	const opensOversized = ownTexts.some(opensWithContextLength);
	const opensTooLarge = limitOpening === undefined && ownTexts.some(opensWithPayloadTooLarge);
	// The SDK gives a stream error it knows nothing about a 500. The provider's
	// own opening says more than that guess.
	const isGuess =
		accepted !== undefined &&
		sdkStatus === 500 &&
		accepted.statusCode === undefined &&
		(opensOversized || opensTooLarge || (limitOpening !== undefined && !accepted.rejectsRequest));
	const reportedStatus = isGuess ? undefined : (sdkStatus ?? envelope?.statusCode);
	// A stream frame the SDK refused that is not an error is model output, and
	// so is the copy of it in `responseBody` (#980).
	const isOutputFrame =
		sdkStatus === undefined &&
		asRecord(e?.data)?.choices !== undefined &&
		!asRecord(e?.data)?.error;
	const responseBody = isOutputFrame ? undefined : e?.responseBody;
	const structured = [parseJson(responseBody), e?.data, rejectedFrame, e];
	// A rejected credential is not about the prompt, whatever code came with it.
	const isOversized =
		reportedStatus !== 401 && reportedStatus !== 403 && structured.some(hasContextLengthCode);
	const foundLimit = isOversized
		? undefined
		: structured
				.map((value) => findUsageLimitCode(value, frame !== undefined))
				.find((found) => found !== undefined);
	// Where only the marker shows that this is a frame, the SDK's status for a named
	// error type decides over a throttle code. A 500 names nothing. A numbered frame
	// comes from the Responses SDK, and there the code decides (#990).
	const typeDecides =
		foundLimit?.kind === "throttle" &&
		isMarkedStream(e) &&
		asRecord(acceptedData)?.sequence_number === undefined &&
		sdkStatus !== undefined &&
		sdkStatus !== 500 &&
		!isLimitStatus(sdkStatus);
	const limit = typeDecides ? undefined : foundLimit;
	const now = Date.now();
	const hasLimitStatus = reportedStatus !== undefined && isLimitStatus(reportedStatus);
	const frameData = envelope ? rejectedFrame : acceptedData;
	const frameReset =
		findResetField(frameData, now, 0, false) ??
		(limit || hasLimitStatus
			? (parseAddedReset(accepted?.message) ?? findResetField(frameData, now, 0))
			: parseResetFromText(limitOpening ?? "", now));
	const statesOversized = isOversized || opensOversized;
	const statesLimit =
		!statesOversized &&
		(limit !== undefined ||
			(!frame?.rejectsRequest &&
				(reportedStatus === undefined ? limitOpening !== undefined : hasLimitStatus)) ||
			(accepted !== undefined && hasLimitStatus));
	// A request body over the provider's size limit, by its opening (#990).
	const statesTooLarge =
		opensTooLarge && !statesOversized && !statesLimit && reportedStatus === undefined;
	const isStated = statesOversized || statesLimit || statesTooLarge;
	const envelopeMessage = isStated ? envelope?.message : undefined;
	// The message of an accepted frame that is none of these only repeats such wording.
	const wordingIgnored = accepted !== undefined && !isStated;
	// A limit code in the frame decides over a status the frame states, so only the
	// SDK's own status is weighed against it (#980).
	const statusCode = isOversized
		? oversizedStatus(reportedStatus)
		: statesTooLarge
			? 413
			: frame && statesLimit && reportedStatus === undefined
				? 429
				: accepted && limit && ![401, 403, 413].includes(sdkStatus ?? 0)
					? limitStatus(hasLimitStatus ? reportedStatus : undefined, limit)
					: limitStatus(limit ? sdkStatus : reportedStatus, limit);
	const retryAfterHeader =
		e?.responseHeaders?.["retry-after"] ?? e?.responseHeaders?.["Retry-After"];
	const explicitRetryAfterMs = retryAfterHeader ? parseRetryAfter(retryAfterHeader) : undefined;
	// Usage-limit reset time (#265): providers report when a cap lifts through
	// reset headers or the error body. It backs the route off until the cap
	// lifts when no Retry-After was sent, and a usage limit's message names it.
	// The textual fallbacks cover providers that only phrase the reset in the
	// error message (OpenCode Go: "... (5-hour, resets in 4h 21m)"): the last
	// APICallError's message first, then the outer wrapper's (a RetryError
	// "Failed after 3 attempts. Last error: ..." with no lastError attached).
	// A rejected frame's error message holds the whole frame, quoted text too, so
	// its reset was read from the frame above. With no status or limit code, a listed
	// opening makes the error a limit, so only that opening gives its reset (#1014).
	// Without one the agent loop goes by the wording, so all but quotations count (#1015).
	const isUnmarked = !frame && !limit && reportedStatus === undefined;
	const messages = [e?.message, (err as Error | null)?.message];
	const openings = isUnmarked ? readLimitOpenings([...messages, responseBody]) : [];
	const ownReset = frame
		? frameReset
		: isUnmarked
			? (findResetField(parseJson(responseBody), now, 0, false) ??
				(openings.length > 0
					? openings.map((text) => parseResetFromText(text, now))
					: [responseBody, ...messages].map((text) =>
							findUnquotedReset(parseJson(text) ?? text, now),
						)
				).find((at) => at !== undefined))
			: (parseResetFromBody(responseBody, now) ??
				(typeof e?.message === "string" ? parseResetFromText(e.message, now) : undefined) ??
				(source !== err && err instanceof Error
					? parseResetFromText(err.message, now)
					: undefined));
	const headerReset = parseResetHeaders(e?.responseHeaders, now);
	// The headers describe short request and token windows. A usage cap's own
	// reset is the one that lifts it (#979).
	const reportedReset =
		limit?.kind === "cap" ? (ownReset ?? headerReset) : (headerReset ?? ownReset);
	// A value outside the range of a date is not a reset time.
	const resetsAt =
		reportedReset !== undefined && Number.isFinite(new Date(reportedReset).getTime())
			? reportedReset
			: undefined;
	const retryAfterMs =
		explicitRetryAfterMs ?? (resetsAt !== undefined ? Math.max(0, resetsAt - now) : undefined);
	// The AI SDK's APICallError sets `.message` to the bare HTTP status text
	// ("Bad Request") and stashes the provider's actual explanation in
	// `.responseBody` — e.g. the Codex backend's `{"detail":"Store must be set
	// to false"}`. `formatError` returns `err.message` for an Error instance, so
	// without this the useful detail never reaches the caller (and, over the
	// relay, never crosses the wire — only the opaque status text does). Surface
	// the response body when present so a remote inference failure is diagnosable
	// from the requesting host, not just the executing one's logs.
	// Gemini Interactions API safety block: an HTTP 400 whose JSON body carries
	// a recognized safety `code` is a model refusal, not a route failure (R-RT15).
	// This is the only place the raw 400 body is still visible before router error
	// handling runs, so classify it here and raise an LLMRefusalError so the
	// route-failure path propagates it immediately instead of backing off the route
	// and retrying the same model. OpenAI sends its policy refusals as a 400 too
	// (#1067). Any other 400 falls through to a plain LLMError.
	if (reportedStatus === 400) {
		const refusal =
			classifyGeminiInteractionsFromBody(responseBody, provider) ??
			classifyOpenAIFromBody(responseBody, provider);
		if (refusal) return refusal;
	}
	const responseDetail = formatResponseBody(responseBody);
	const baseMessage = envelopeMessage ?? describeThrown(err);
	// A failed 2xx read (`APICallError("Failed to process successful response",
	// statusCode: 200, cause)`) has no response body: the explanation lives on
	// `.cause` (a dropped socket, a stream termination, a schema mismatch). Surface
	// a bounded summary of it so the route-health advisory and the operator see
	// why the request failed, not just that it did.
	const causeDetail =
		responseDetail || envelopeMessage !== undefined ? undefined : formatCauseDetail(e?.cause);
	const detail = responseDetail ?? causeDetail;
	const detailedMessage =
		detail && !baseMessage.includes(detail)
			? `${provider} request failed: ${baseMessage} — ${detail}`
			: `${provider} request failed: ${baseMessage}`;
	// Account-scoped model rejection (#681): name the cause and where to look.
	const guidance =
		modelRouteUnavailableGuidance(detailedMessage) ??
		// A signature-age rejection (#1079) is about the clock, not the credential.
		((reportedStatus === undefined || reportedStatus === 401 || reportedStatus === 403) &&
		!wordingIgnored &&
		isSignatureAgeText(detailedMessage)
			? SIGNATURE_AGE_GUIDANCE
			: undefined);
	const guidedMessage = guidance ? `${detailedMessage} (${guidance})` : detailedMessage;
	// Name a cap or an oversized prompt the provider reported only through its
	// code, so readers of the message do not take it for something else.
	const namedMessage =
		limit?.kind === "cap" && !isUsageCapText(guidedMessage)
			? `${guidedMessage} (${limit.code})`
			: isOversized && !isContextLengthText(guidedMessage)
				? `${guidedMessage} (context_length_exceeded)`
				: guidedMessage;
	// Providers send rate-limit headers on other failures too, where the reset
	// says nothing about when the route works again (#976).
	const resetIso = resetsAt !== undefined ? new Date(resetsAt).toISOString() : undefined;
	const message =
		resetIso &&
		!wordingIgnored &&
		isResettingLimit(statusCode, namedMessage) &&
		!namedMessage.includes(resetIso)
			? `${namedMessage} (usage limit resets at ${resetIso})`
			: namedMessage;
	return new LLMError(
		message,
		provider,
		statusCode,
		toError(err),
		retryAfterMs,
		resetsAt,
		wordingIgnored || undefined,
	);
}

/**
 * Whether an error came in a stream frame the SDK accepted (#984). The AI SDK
 * wraps most of them in a `StreamProviderError`. An SDK raises one that arrives
 * before any output as an API error. It then has the numbered frame as `data`, or
 * the header of a marked stream and the error object as its body (#990). An HTTP
 * error body has none of these.
 */
function isAcceptedStreamError(
	e:
		| {
				name?: string;
				data?: unknown;
				responseBody?: unknown;
				responseHeaders?: Record<string, string>;
		  }
		| null
		| undefined,
): boolean {
	if (e?.name === "AI_StreamProviderError") return true;
	if (typeof asRecord(e?.data)?.sequence_number === "number") return true;
	return isMarkedStream(e) && typeof asRecord(parseJson(e?.responseBody))?.message === "string";
}

function isMarkedStream(
	e: { responseHeaders?: Record<string, string> } | null | undefined,
): boolean {
	return e?.responseHeaders?.[STREAM_MARKER_HEADER] === STREAM_MARKER;
}

/**
 * A `context_length_exceeded` code decides over the status (#980): it is about
 * one request, whatever the SDK or a gateway made of it.
 */
function oversizedStatus(statusCode: number | undefined): number {
	return statusCode === 413 || statusCode === 422 ? statusCode : 400;
}

/**
 * The status an error is classed by. Inside a stream the SDK guesses it from the
 * error code and gives `usage_limit_reached` a 500 (#979), so a usage-cap code
 * decides over any status except 413, which is about one request. A throttle
 * code only fills in a missing status. With a limit code, `statusCode` is the
 * SDK's own, never one stated in a rejected frame.
 */
function limitStatus(
	statusCode: number | undefined,
	limit: UsageLimitCode | undefined,
): number | undefined {
	if (!limit) return statusCode;
	if (statusCode === undefined) return 429;
	if (limit.kind === "throttle" || statusCode === 413) return statusCode;
	return isLimitStatus(statusCode) ? statusCode : 429;
}

/**
 * Whether an error that carries a reset time is a usage or rate limit: by
 * status, else by wording.
 */
function isResettingLimit(statusCode: number | undefined, message: string): boolean {
	return statusCode === undefined
		? isUsageLimitText(stripEmbeddedPayload(message), true)
		: isLimitStatus(statusCode);
}

/** The texts that open with limit wording, each up to where that opening ends. */
function readLimitOpenings(texts: unknown[]): string[] {
	return texts.flatMap((text) => {
		const own = errorObjectOf(parseJson(text))?.message ?? text;
		if (typeof own !== "string") return [];
		return readLimitOpening(stripErrorPrefix(own).replace(/^AI_\w+Error: /, "")) ?? [];
	});
}

/**
 * The first reset that the strings of a value state outside quotations. It walks
 * without recursion, because a body can be nested deeper than the call stack allows.
 */
function findUnquotedReset(value: unknown, now: number): number | undefined {
	const pending = [value];
	const seen = new Set<unknown>();
	while (pending.length > 0) {
		const next = pending.pop();
		if (typeof next === "string") {
			// Most text states no reset at all, so look for one before taking it apart.
			if (parseResetFromText(next, now) === undefined) continue;
			const found = parseResetFromText(stripQuotations(next), now);
			if (found !== undefined) return found;
		} else if (asRecord(next) && !seen.has(next)) {
			seen.add(next);
			// The last one added is read first, so this keeps the order of the fields.
			for (const nested of Object.values(asRecord(next) ?? {}).reverse()) pending.push(nested);
		}
	}
	return undefined;
}

function parseJson(text: unknown): unknown {
	if (typeof text !== "string") return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Extract a human-readable detail from an AI SDK `APICallError.responseBody`,
 * which is a raw response string (often a JSON envelope like
 * `{"detail":"…"}` or `{"error":{"message":"…"}}`). Returns undefined when
 * there is nothing useful to add.
 */
function formatResponseBody(body: unknown): string | undefined {
	if (typeof body !== "string" || body.length === 0) return undefined;
	try {
		const parsed: unknown = JSON.parse(body);
		const detail = formatError(parsed, "");
		if (detail) return detail;
	} catch {
		// Not JSON — fall back to the raw body, trimmed to keep the message bounded.
	}
	const trimmed = body.trim();
	return trimmed.length > 0 ? trimmed.slice(0, 500) : undefined;
}

const MAX_CAUSE_DEPTH = 3;
const MAX_CAUSE_PART_CHARS = 200;
const MAX_CAUSE_DETAIL_CHARS = 400;

/**
 * Summarize an error's `cause` chain (up to `MAX_CAUSE_DEPTH` links) as
 * `code-or-name: message` parts, e.g. `ECONNRESET: socket hang up` or
 * `TypeError: terminated ← UND_ERR_SOCKET: other side closed`. The AI SDK's
 * `TypeValidationError` / `JSONParseError` messages embed the offending payload
 * (`Value: …` / `Text: …`); that segment is cut so a raw response chunk never
 * reaches the message. Each part and the whole summary are length-bounded.
 */
function formatCauseDetail(cause: unknown): string | undefined {
	const parts: string[] = [];
	let current: unknown = cause;
	for (
		let depth = 0;
		depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null;
		depth++
	) {
		if (typeof current !== "object") {
			const text = boundCausePart(String(current));
			if (text) parts.push(text);
			break;
		}
		const {
			name,
			code,
			message,
			cause: next,
		} = current as {
			name?: unknown;
			code?: unknown;
			message?: unknown;
			cause?: unknown;
		};
		const label =
			typeof code === "string" && code.length > 0
				? code
				: typeof name === "string" && name.length > 0 && name !== "Error"
					? name
					: undefined;
		const text = typeof message === "string" ? boundCausePart(message) : "";
		const part =
			label && text ? (text.includes(label) ? text : `${label}: ${text}`) : (label ?? text);
		if (part && !parts.some((existing) => existing.includes(part))) parts.push(part);
		current = next === current ? undefined : next;
	}
	if (parts.length === 0) return undefined;
	const joined = parts.join(" ← ");
	return joined.length > MAX_CAUSE_DETAIL_CHARS
		? `${joined.slice(0, MAX_CAUSE_DETAIL_CHARS)}…`
		: joined;
}

const PAYLOAD_MARKER = /\b(?:Value|Text): /;
const PAYLOAD_SEPARATOR = ".\nError message:";

/**
 * Cut the payload the AI SDK embeds in `TypeValidationError` /
 * `JSONParseError` messages. The SDK writes `Value: <payload>.\nError message:
 * <reason>`; the payload can itself contain `.\n`, so the cut runs from the
 * marker to the LAST `.\nError message:` separator and keeps the reason. With no
 * separator after the marker, everything from the marker on is dropped.
 */
function stripEmbeddedPayload(text: string): string {
	const marker = PAYLOAD_MARKER.exec(text);
	if (!marker) return text;
	const separator = text.lastIndexOf(PAYLOAD_SEPARATOR);
	const head = text.slice(0, marker.index);
	// Keep the reason from `Error message:` on; drop the payload and its `.\n`.
	return separator >= marker.index ? `${head}${text.slice(separator + 2)}` : head;
}

function boundCausePart(text: string): string {
	const cleaned = stripEmbeddedPayload(text).replace(/\s+/g, " ").trim();
	return cleaned.length > MAX_CAUSE_PART_CHARS
		? `${cleaned.slice(0, MAX_CAUSE_PART_CHARS)}…`
		: cleaned;
}

/**
 * Reset headers that report when a rate or usage window lifts. OpenAI-style
 * `x-ratelimit-reset-*` carry a duration ("6m0s", "20ms", "1.5s") or epoch
 * seconds; Anthropic's `anthropic-ratelimit-*-reset` carry an RFC 3339 instant.
 * The LATEST reset across the reported windows wins, since the route stays
 * capped until every exhausted window lifts.
 */
function parseResetHeaders(
	headers: Record<string, string> | undefined,
	now: number,
): number | undefined {
	if (!headers) return undefined;
	let latest: number | undefined;
	for (const [rawName, value] of Object.entries(headers)) {
		const name = rawName.toLowerCase();
		const isReset =
			name.startsWith("x-ratelimit-reset") ||
			(name.startsWith("anthropic-ratelimit-") && name.endsWith("-reset"));
		if (!isReset || typeof value !== "string") continue;
		const at = parseResetValue(value.trim(), now);
		if (at !== undefined && (latest === undefined || at > latest)) latest = at;
	}
	return latest;
}

function parseResetValue(value: string, now: number): number | undefined {
	if (value.length === 0) return undefined;
	const durationMs = parseGoDuration(value);
	if (durationMs !== undefined) return now + durationMs;
	const n = Number(value);
	if (!Number.isNaN(n)) return epochToMs(n, now);
	const ts = Date.parse(value);
	return Number.isNaN(ts) ? undefined : ts;
}

/** "6m0s" / "1h2m3.5s" / "20ms" → ms; undefined when not a duration string. */
function parseGoDuration(value: string): number | undefined {
	if (!/^(\d+(\.\d+)?(h|ms|m|s))+$/.test(value)) return undefined;
	const units: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };
	let total = 0;
	for (const match of value.matchAll(/(\d+(?:\.\d+)?)(h|ms|m|s)/g)) {
		total += Number(match[1]) * (units[match[2] ?? ""] ?? 0);
	}
	return total;
}

/**
 * A bare number is epoch seconds when it lands in a plausible absolute range,
 * else a relative seconds count (OpenAI sends relative values, some proxies
 * send absolute epochs).
 */
function epochToMs(n: number, now: number): number {
	if (n > 1e12) return n; // already epoch-ms
	if (n > 1e9) return n * 1000; // epoch seconds
	return now + n * 1000;
}

/**
 * Structured or textual reset in an error body: Codex `usage_limit_reached`
 * sends `resets_at` (epoch s) / `resets_in_seconds`; z.AI phrases it as
 * "... will reset at 2026-11-25 14:30:00"; OpenCode Go as "resets in 4h 21m".
 */
function parseResetFromBody(body: unknown, now: number): number | undefined {
	if (typeof body !== "string" || body.length === 0) return undefined;
	try {
		const parsed: unknown = JSON.parse(body);
		const found = findResetField(parsed, now, 0);
		if (found !== undefined) return found;
	} catch {
		// Not JSON — fall through to the textual pattern.
	}
	return parseResetFromText(body, now);
}

/** The reset in a structured field or, with `readText`, in the wording of any string. */
export function findResetField(
	value: unknown,
	now: number,
	depth: number,
	readText = true,
): number | undefined {
	if (depth > 3 || typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	for (const key of ["resets_at", "reset_at", "resetsAt", "resetAt"]) {
		const v = record[key];
		if (typeof v === "number" && Number.isFinite(v)) return epochToMs(v, now);
		if (typeof v === "string") {
			const at = parseResetValue(v, now);
			if (at !== undefined) return at;
		}
	}
	for (const key of ["resets_in_seconds", "reset_in_seconds", "resetsInSeconds"]) {
		const v = record[key];
		if (typeof v === "number" && Number.isFinite(v)) return now + v * 1000;
	}
	for (const nested of Object.values(record)) {
		if (typeof nested === "object" && nested !== null) {
			const found = findResetField(nested, now, depth + 1, readText);
			if (found !== undefined) return found;
		}
		if (readText && typeof nested === "string") {
			const found = parseResetFromText(nested, now);
			if (found !== undefined) return found;
		}
	}
	return undefined;
}

function parseResetFromText(text: string, now: number): number | undefined {
	const match =
		/\breset(?:s)?\s+(?:at|on)\s+(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(
			text,
		);
	if (match?.[1]) {
		const ts = Date.parse(match[1].replace(" ", "T"));
		if (!Number.isNaN(ts)) return ts;
	}
	const relativeMs = parseRelativeReset(text);
	return relativeMs !== undefined ? now + relativeMs : undefined;
}

/**
 * The reset `withUsageLimitResets` added at the end of a message. It comes from a
 * structured field, so it decides over a reset the message repeats.
 */
function parseAddedReset(message: string | undefined): number | undefined {
	const added = /\(resets at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)\)$/.exec(message ?? "")?.[1];
	const at = added === undefined ? Number.NaN : Date.parse(added);
	return Number.isNaN(at) ? undefined : at;
}

const RELATIVE_UNIT = "(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])";
const RELATIVE_RESET = new RegExp(
	`\\breset(?:s)?\\s+in\\s+((?:\\d+(?:\\.\\d+)?\\s*${RELATIVE_UNIT}[\\s,]*(?:and\\s+)?)+)`,
	"i",
);
const RELATIVE_PART = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${RELATIVE_UNIT})`, "gi");

/**
 * Relative reset phrasing: "resets in 4h 21m", "resets in 21m", "resets in
 * 2d 3h", OpenCode Go's weekly "resets in 1d 1h", "will reset in 2 hours 5
 * minutes" → ms; undefined without a duration.
 */
function parseRelativeReset(text: string): number | undefined {
	const phrase = RELATIVE_RESET.exec(text)?.[1];
	if (!phrase) return undefined;
	let total = 0;
	for (const part of phrase.matchAll(RELATIVE_PART)) {
		const unit = (part[2] ?? "").toLowerCase()[0];
		const scale =
			unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1000;
		total += Number(part[1]) * scale;
	}
	return total > 0 ? total : undefined;
}

function parseRetryAfter(header: string): number | undefined {
	const n = Number(header);
	if (!Number.isNaN(n)) return n * 1000;
	const ts = Date.parse(header);
	if (!Number.isNaN(ts)) return Math.max(0, ts - Date.now());
	return undefined;
}

/**
 * Classify a Gemini Interactions API HTTP 400 body as a safety block. The
 * provider returns the block code as a JSON `code` either at the top level or
 * nested under `error.code`. Returns an LLMRefusalError when the code is a
 * recognized safety block (so the router treats it as a refusal, not a route
 * failure), else undefined so the caller falls through to a plain LLMError.
 */
function classifyGeminiInteractionsFromBody(
	body: unknown,
	provider: string,
): LLMRefusalError | undefined {
	if (typeof body !== "string" || body.length === 0) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const root = parsed as { code?: unknown; error?: { code?: unknown } };
	const rawCode = root.error?.code ?? root.code;
	const code = typeof rawCode === "string" ? rawCode : undefined;
	const outcome = classifyGeminiInteractions400(code);
	if (!outcome) return undefined;
	return new LLMRefusalError(
		`${provider} refused the request (Gemini Interactions safety block: ${outcome.raw_reason})`,
		provider,
		outcome,
		400,
	);
}

/**
 * Classify an OpenAI HTTP 400 body as a policy refusal (#1067). The body is
 * `{"error":{"code","message"}}`, or `{"detail": "..."}` from the ChatGPT Codex
 * backend. Returns undefined for every other 400.
 */
function classifyOpenAIFromBody(body: unknown, provider: string): LLMRefusalError | undefined {
	const root = asRecord(parseJson(body));
	if (!root) return undefined;
	const error = asRecord(root.error);
	const code = typeof error?.code === "string" ? error.code : undefined;
	const text =
		error?.message ??
		(typeof root.error === "string" ? root.error : undefined) ??
		root.detail ??
		root.message;
	const message = typeof text === "string" ? text : undefined;
	const outcome = classifyOpenAI400(code, message);
	if (!outcome) return undefined;
	return new LLMRefusalError(
		`${provider} refused the request (${outcome.raw_reason})${message ? `: ${message}` : ""}`,
		provider,
		outcome,
		400,
	);
}

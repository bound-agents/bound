/**
 * Usage- and rate-limit vocabulary shared by error mapping and `@bound/loop`'s
 * route classification (#979). A provider's structured error code decides before
 * any wording does.
 */

/** An account cap: only waiting for its reset, or paying, lifts it. */
const CAP_CODE = /^(?:usage_limit_(?:reached|exceeded)|insufficient_quota|\w*UsageLimitError)$/i;
/** A request-rate throttle. */
const THROTTLE_CODE = /^(?:rate_?limit|too_?many_?requests|throttl)/i;

const CAP_TEXT =
	/\b(?:quota|insufficient_quota|usage[ _-]limits?(?:_reached|_exceeded)?|\w*UsageLimitError|(?:hour|hourly|daily|weekly|monthly) (?:\w+ )?limits?|payment|billing|credits?)\b/i;
const THROTTLE_TEXT =
	/\b(?:rate[ _-]?limit|limit will reset|too[ _]many[ _]requests|toomanyrequests(?:[ _]?(?:exception|error))?\b|throttl(?:ed|ing)(?:[ _]?(?:exception|error))?\b)/i;
/**
 * A prompt past the model's context window, by code and by wording (#748, #980).
 * Only a determiner may stand between "exceeds" and "context window": a rate
 * limit can be "exceeded for the 1M context window".
 */
const CONTEXT_LENGTH_CODE = "context_length_exceeded";
const CONTEXT_LENGTH_TEXT =
	/\bprompt is too long\b|\bmaximum context length\b|\bcontext_length_exceeded\b|\binput is too long\b|\bexceed(?:s|ed|ing)?\s+(?:(?:the|this|that|your|its|our|a)\s+(?:model['\u2019]s\s+)?)?context window\b/i;
/** What `namesWindowThenExceed` looks for: the two phrases, and the end of a line. */
const WINDOW_EXCEED_OR_LINE_END = /\b(context window)\b|\b(exceed)|[\n\r\u2028\u2029]/gi;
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

/** Whether text says the prompt is longer than the model's context window. */
export function isContextLengthText(text: string): boolean {
	return CONTEXT_LENGTH_TEXT.test(text) || namesWindowThenExceed(text);
}

/**
 * Whether a line says "context window" and later "exceed". It reads the text once. As one
 * pattern, `context window\b.*\bexceed` read the rest of the line again after every
 * "context window" (#1025).
 */
export function namesWindowThenExceed(text: string, work: ScanWork = { steps: 0 }): boolean {
	let namesWindow = false;
	let read = 0;
	for (const match of text.matchAll(WINDOW_EXCEED_OR_LINE_END)) {
		const end = match.index + match[0].length;
		work.steps += end - read;
		read = end;
		if (match[2] === undefined) namesWindow = match[1] !== undefined;
		else if (namesWindow) return true;
	}
	work.steps += text.length - read;
	return false;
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

/**
 * The limit a structured error reports through its `code` or `type`. A stream
 * frame may also hold it at the top level, beside the error object (#984); the
 * SDKs keep that one only in a frame they reject. An HTTP error body is not read
 * that way, so its status keeps deciding.
 */
export function findUsageLimitCode(
	frame: unknown,
	isStreamFrame = false,
): UsageLimitCode | undefined {
	const error = errorObjectOf(frame);
	if (!error) return undefined;
	const root = isStreamFrame ? asRecord(frame) : undefined;
	const codes = [error.code, error.type, error.name, root?.code, root?.type].filter(
		(v): v is string => typeof v === "string",
	);
	const cap = codes.find((code) => CAP_CODE.test(code));
	const code = cap ?? codes.find((candidate) => THROTTLE_CODE.test(candidate));
	if (code === undefined) return undefined;
	return {
		kind: cap !== undefined ? "cap" : "throttle",
		code,
		...(typeof error.message === "string" && { message: error.message }),
	};
}

/** Whether a structured error's `code` or `type` says the prompt is too long. */
export function hasContextLengthCode(frame: unknown): boolean {
	const error = errorObjectOf(frame);
	return error?.code === CONTEXT_LENGTH_CODE || error?.type === CONTEXT_LENGTH_CODE;
}

/** The only fields an error frame without a `type` may have beside each other. */
const UNTYPED_ERROR_FIELDS: ReadonlySet<string> = new Set([
	"error",
	"message",
	"code",
	"status",
	"status_code",
	"statusCode",
	"param",
	"id",
	"request_id",
	"resets_at",
	"reset_at",
	"resets_in_seconds",
	"reset_in_seconds",
]);

export interface ErrorEnvelope {
	/** The provider's own text: an `error` title, if any, and the message. */
	message?: string;
	/** The message alone, when a title precedes it. */
	detail?: string;
	/** An HTTP status the frame states itself. */
	statusCode?: number;
	/** The provider rejected the request itself, so its text may repeat the input. */
	rejectsRequest?: true;
}

/**
 * Read a stream frame as an error envelope (#980), or undefined when it is
 * anything else. A frame typed as another event, or with a field an error does
 * not have, may carry model output, so none of its text is read.
 */
export function readErrorEnvelope(frame: unknown): ErrorEnvelope | undefined {
	const root = asRecord(frame);
	if (!root) return undefined;
	if (root.type === undefined) {
		if (!Object.keys(root).every((key) => UNTYPED_ERROR_FIELDS.has(key))) return undefined;
	} else if (root.type !== "error" && root.type !== "response.failed") {
		return undefined;
	}
	return describeError(root);
}

/**
 * Read the error of a stream frame the SDK accepted (#984). The SDK already
 * knows it is an error, and some SDKs pass on only the inner error object.
 */
export function readAcceptedError(data: unknown, message: unknown): ErrorEnvelope {
	const { statusCode, rejectsRequest } = describeError(asRecord(data) ?? {});
	return {
		...(typeof message === "string" && { message }),
		...(statusCode !== undefined && { statusCode }),
		...(rejectsRequest && { rejectsRequest }),
	};
}

function describeError(root: Record<string, unknown>): ErrorEnvelope {
	const error = errorObjectOf(root);
	const texts = [typeof root.error === "string" ? root.error : undefined, error?.message].filter(
		(v): v is string => typeof v === "string",
	);
	const statusCode = readErrorStatus(root);
	return {
		...(texts.length > 0 && { message: texts.join(": ") }),
		...(texts.length > 1 && { detail: texts[1] }),
		...(statusCode !== undefined && { statusCode }),
		// The type also counts when it is wrapped in an array (#1025).
		...([error?.type, error?.code, root.type, root.code]
			.flat()
			.some((v) => typeof v === "string" && /^(?:invalid|bad)_?request/i.test(v)) && {
			rejectsRequest: true as const,
		}),
	};
}

/** The HTTP status a frame states itself, in its error object or beside it. */
export function readErrorStatus(root: Record<string, unknown>): number | undefined {
	return [errorObjectOf(root), root]
		.flatMap((r) => [r?.status, r?.status_code, r?.statusCode, r?.code])
		.map((v) => (typeof v === "string" || typeof v === "number" ? Number(v) : Number.NaN))
		.find((n) => Number.isInteger(n) && n >= 400 && n <= 599);
}

/** The statuses `@bound/loop` classes as `rate_limit`. */
export function isLimitStatus(statusCode: number): boolean {
	return statusCode === 402 || statusCode === 429 || statusCode === 529;
}

/**
 * How a provider opens its own limit message. Only the opening tells it from an
 * error that repeats someone else's text (#980), so keep the list short.
 */
const LIMIT_OPENING = new RegExp(
	`^\\s*(?:${[
		// "Usage limit reached", "Your weekly limit has been reached", "Quota exceeded"
		"(?:(?:the|your) )?(?:(?:(?:\\d+[ -]?hour|hourly|daily|weekly|monthly) )?(?:usage limits?|quota)|(?:\\d+[ -]?hour|hourly|daily|weekly|monthly) (?:token )?limits?) (?:(?:is|has been|have been) )?(?:reached|exceeded|exhausted|hit)",
		"OpenCode Go usage limit reached",
		// "You've hit your weekly limits", "You exceeded your current quota"
		"you(?:['\u2019]ve| have)? (?:reached|hit|exceeded) your (?:[\\w.-]+ ){0,4}(?:limits?|quota)",
		"your limit will reset",
		"insufficient[ _](?:quota|credits?)",
		"your credit balance is too low",
		"this request requires more credits",
		"payment required",
		"billing hard limit has been reached",
		"\\w*UsageLimitError",
		"(?:(?:http )?429:? )?(?:(?:api|request) )?rate[ _-]?limit(?:ed|s|_exceeded|_?error)?",
		"(?:(?:http )?429:? )?too[ _]many[ _]requests(?:_\\w+)?",
		"TooManyRequests(?:Exception|Error)?",
		"(?:request (?:was )?)?throttled",
		"throttling(?:Exception|Error)?",
	].join("|")})\\b`,
	"i",
);
/** Openings that are a limit only beside a reset time, as in `RESETTING_LIMIT_TEXT`. */
const RESETTING_LIMIT_OPENING =
	/^\s*(?:(?:session )?limit reached|quota_exceeded|credits_exhausted|UsageLimitReached)\b/i;
/**
 * How a provider opens its own message about an oversized prompt. A "context
 * window quota" is a limit.
 */
const CONTEXT_LENGTH_OPENING =
	/^\s*(?:ValidationException: )?(?:The model returned the following errors: )?(?:(?:(?:(?:the|your|this) )?(?:request|input|prompt) exceed(?:s|ed)|you(?:['\u2019]ve| have)? exceeded) (?:(?:the|this|your|a) (?:model['\u2019]s )?)?context window(?! quota)|(?:this|the) (?:model|endpoint)['\u2019]s maximum context length|(?:this model has a|the) maximum context length|(?:(?:the|your) )?(?:prompt|input) is too long|requested token count exceeds the model['\u2019]s maximum context length|context window exceeded|context_length_exceeded)\b/i;
/** How a gateway or provider opens its own message about an oversized request body (#990). */
const PAYLOAD_TOO_LARGE_OPENING =
	/^\s*(?:(?:(?:http )?413|PayloadTooLargeError):? )?(?:(?:the|your) )?(?:request entity|payload|(?:request )?body) (?:is )?too large\b/i;
/**
 * Words and plain punctuation: nothing here can open a quotation. Modifier
 * letters are left out because some look like quotation marks.
 */
const PLAIN_TEXT = /^[\p{Lu}\p{Ll}\p{Lo}\p{N}\s.,:;!()/_\u2013\u2014-]*/u;

/**
 * The start of a message that opens with limit wording, or undefined for any
 * other message. It ends at the first character that is not plain text, so a
 * reset inside a quotation is never part of it.
 */
export function readLimitOpening(text: string): string | undefined {
	const opening = LIMIT_OPENING.exec(text)?.[0];
	if (opening === undefined) {
		const start = RESETTING_LIMIT_OPENING.test(text) ? PLAIN_TEXT.exec(text)?.[0] : undefined;
		return start !== undefined && RESET_TEXT.test(start) ? start : undefined;
	}
	return opening + (PLAIN_TEXT.exec(text.slice(opening.length))?.[0] ?? "");
}

/** How far a single quote may be from its closing mark, in characters. */
const MAX_SINGLE_QUOTED = 2_000;
/** How many printed fields inside each other are read. A deeper one counts as a quotation. */
const MAX_FIELD_DEPTH = 8;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** What stands between the key and the value of a field in JSON, or in a printed Python dict. */
const FIELD_SEPARATOR = /["']\s{0,4}:\s{0,4}$/;

/** Counts the characters a scan looks at, so that a test can compare two inputs. */
export interface ScanWork {
	steps: number;
}

/**
 * Text without what it quotes (#1015). The value of a printed field is not a quotation,
 * so it stays, without the quotations inside it.
 *
 * A quotation ends at its closing mark. An unclosed one runs to the end, except after a
 * single quote, which then quotes nothing. The work grows in proportion to the length of
 * the text, whatever it holds (#1022).
 */
export function stripQuotations(text: string, work: ScanWork = { steps: 0 }, depth = 0): string {
	const findQuotation = quotationFinder(text, work);
	let stripped = "";
	let copied = 0;
	let at = 0;
	while (at < text.length) {
		work.steps++;
		const found = findQuotation(at);
		if (!found) {
			at++;
			continue;
		}
		stripped += `${text.slice(copied, at)}"`;
		if (depth < MAX_FIELD_DEPTH && FIELD_SEPARATOR.test(text.slice(Math.max(0, at - 9), at))) {
			const value = text.slice(at + 1, found.valueEnd).replace(/\\(["'\\])/g, "$1");
			stripped += `${stripQuotations(value, work, depth + 1)}"`;
		}
		at = found.end;
		copied = at;
	}
	return stripped + text.slice(copied);
}

/** Finds the quotation that opens at an index, if one does. The indexes must increase. */
function quotationFinder(text: string, work: ScanWork) {
	const closeSingle = singleQuoteCloser(text, "'", true, work);
	const closeCurly = singleQuoteCloser(text, "\u2019", false, work);
	const upTo = (valueEnd: number) => ({ valueEnd, end: Math.min(valueEnd + 1, text.length) });
	const upToMark = (start: number, marks: string) => {
		let end = start;
		while (end < text.length && !marks.includes(text.charAt(end))) end++;
		work.steps += end - start;
		return upTo(end);
	};
	return (open: number): { valueEnd: number; end: number } | undefined => {
		const start = open + 1;
		let close: number | undefined;
		switch (text.charAt(open)) {
			case '"': {
				let end = start;
				while (end < text.length && text[end] !== '"') {
					// A backslash at the very end escapes nothing.
					if (text[end] === "\\" && end + 1 === text.length) break;
					end += text[end] === "\\" ? 2 : 1;
				}
				work.steps += end - start;
				return upTo(end);
			}
			case "`":
				return upToMark(start, "`");
			case "\u201c":
			case "\u201e":
				return upToMark(start, "\u201c\u201d");
			case "\u00ab":
				return upToMark(start, "\u00bb");
			case "'":
				// Inside a word it is an apostrophe.
				close = isLetterOrDigit(text, characterBefore(text, open)) ? undefined : closeSingle(start);
				break;
			case "\u2018":
				close = closeCurly(start);
				break;
		}
		return close === undefined ? undefined : upTo(close);
	};
}

/**
 * Finds the mark that closes a single-quoted text starting at an index: the next one with
 * no letter or digit after it. The indexes must increase. The mark found last is kept until
 * the text passes it, so every character is read at most twice, however many quotes open.
 */
function singleQuoteCloser(text: string, mark: string, hasEscapes: boolean, work: ScanWork) {
	// Each position comes with the number of characters before it. An escaped one counts once.
	const from = { at: 0, count: 0 };
	const close = { at: 0, count: 0 };
	const advance = (position: typeof from) => {
		if (hasEscapes && text[position.at] === "\\") position.at++;
		position.at += (text.codePointAt(position.at) ?? 0) > 0xffff ? 2 : 1;
		position.count++;
		work.steps++;
	};
	return (start: number): number | undefined => {
		while (from.at < start) advance(from);
		if (close.at < start) Object.assign(close, from);
		while (
			close.at < text.length &&
			(text[close.at] !== mark || isLetterOrDigit(text, close.at + 1))
		) {
			advance(close);
		}
		const isNear = close.count - from.count <= MAX_SINGLE_QUOTED;
		return close.at < text.length && isNear ? close.at : undefined;
	};
}

/** The index of the character that ends just before `at`. */
function characterBefore(text: string, at: number): number {
	return (text.codePointAt(at - 2) ?? 0) > 0xffff ? at - 2 : at - 1;
}

function isLetterOrDigit(text: string, at: number): boolean {
	const code = text.codePointAt(at);
	return code !== undefined && LETTER_OR_DIGIT.test(String.fromCodePoint(code));
}

/** What the drivers, the SDK's retries and a relay put before the original text. */
const ERROR_PREFIX =
	/^(?:(?:LLM|Type|Timeout)?Error: )*(?:[\w-]+ request failed: )?(?:Failed after \d+ attempts?\. Last error: )?/;

export function stripErrorPrefix(text: string): string {
	return text.replace(ERROR_PREFIX, "");
}

/** Whether a message opens with a provider's own words for an oversized request body. */
export function opensWithPayloadTooLarge(text: string): boolean {
	return PAYLOAD_TOO_LARGE_OPENING.test(text);
}

/** Whether a message opens with a provider's own context-length wording. */
export function opensWithContextLength(text: string): boolean {
	return CONTEXT_LENGTH_OPENING.test(text);
}

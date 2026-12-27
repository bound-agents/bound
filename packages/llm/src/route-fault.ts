import { LLMError } from "./types";
import { readLimitOpening } from "./usage-limit";

/** SDK errors about the request's own values, raised before anything is sent. */
const UNSENDABLE_ERROR_NAMES: ReadonlySet<unknown> = new Set([
	"AI_UnsupportedFunctionalityError",
	"AI_InvalidPromptError",
	"AI_InvalidArgumentError",
	"AI_InvalidDataContentError",
	"AI_InvalidMessageRoleError",
	"AI_MessageConversionError",
	"AI_MissingToolResultsError",
	"AI_NoSuchProviderReferenceError",
]);
/** `AI_InvalidArgumentError` is also raised for these backend settings. */
const BACKEND_ARGUMENTS: ReadonlySet<unknown> = new Set(["region", "baseURL", "apiKey/authToken"]);

/** What the drivers, the SDK's retries and a relay put before the original text. */
const ERROR_PREFIX =
	/^(?:(?:LLM|Type|Timeout)?Error: )*(?:[\w-]+ request failed: )?(?:Failed after \d+ attempts?\. Last error: )?/;
/** The same errors by wording, for a relayed error, which keeps only its text. */
const UNSENDABLE_TEXT = new RegExp(
	[
		"^Invalid (?:argument for parameter |prompt: |data content|message role: )",
		"^invalid [\\w-]+ provider options",
		"^'[^]*' functionality not supported",
		"^Unsupported (?:image|file|video) mime type: ",
		"^Tool results? (?:is|are) missing for tool calls? ",
		"^(?:Audio|Video) understanding is only supported by ",
		"^OpenAI (?:Responses API audio|video) understanding ",
		"^Raw PCM audio requires ",
	].join("|"),
);
/** Error codes of a connection that failed: sockets, DNS, TLS, and Bun's own names. */
const CONNECTION_CODE =
	"(?:E(?:NOTFOUND|AI_AGAIN|CONNREFUSED|CONNRESET|CONNABORTED|NETUNREACH|HOSTUNREACH|PIPE|TIMEDOUT|PROTO)|UND_ERR_(?:SOCKET|(?:CONNECT|HEADERS|BODY)_TIMEOUT)|(?:CERT|ERR_TLS|ERR_SSL|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED)_[A-Z_]+|ConnectionRefused|ConnectionClosed|FailedToOpenSocket)";
const IS_CONNECTION_CODE = new RegExp(`^${CONNECTION_CODE}$`);
/** The same codes where the runtime and `mapError` put them, since a relay keeps only text. */
const CONNECTION_TEXT = new RegExp(
	`^(?:Cannot connect to API: |(?:(?:Failed to process successful response|fetch failed|terminated) — )?(?:getaddrinfo )?${CONNECTION_CODE}\\b)`,
);
/** Bound's and the runtime's own deadlines. */
const DEADLINE_TEXT =
	/^(?:Remote inference timed out |bound: no inference response headers |The operation timed out\.?$)/;
/** Credential and certificate errors that no request can cause. */
const CREDENTIAL_TEXT = new RegExp(
	[
		"^AWS (?:credential|SigV4)",
		"^(?:token (?:refresh|exchange|response) |id_token |invalid JWT)",
		"^Copilot (?:login expired|account lookup|chat is not enabled)",
		"^(?:[\\w-]+ ){1,3}API key is missing",
		"^(?:unknown |self[- ]signed )?certificate\\b",
		"^unable to (?:verify|get) [\\w ]*certificate",
	].join("|"),
	"i",
);

function originalText(err: unknown): string {
	return (err instanceof Error ? err.message : String(err)).replace(ERROR_PREFIX, "");
}

/** The AI SDK refused the request's own values, so no provider saw it (#1000). */
export function isUnsendableRequest(err: unknown): boolean {
	if (err instanceof LLMError && err.statusCode !== undefined) return false;
	let current = err;
	for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
		if (UNSENDABLE_ERROR_NAMES.has(current.name)) {
			return !BACKEND_ARGUMENTS.has((current as { argument?: unknown }).argument);
		}
		current = current.cause;
	}
	return UNSENDABLE_TEXT.test(originalText(err));
}

function hasConnectionCode(err: unknown): boolean {
	let current = err;
	for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
		if (IS_CONNECTION_CODE.test(String((current as { code?: unknown }).code))) return true;
		current = current.cause;
	}
	return false;
}

/**
 * Whether a failure may pause the route when the request is a caller's own (#1000,
 * #1003): by its status, a connection error code, a deadline, a listed credential
 * error, or a limit that states its reset and opens with a provider's own limit wording.
 * `mapError` gives a structured limit a 429. Anything else pauses nothing: a
 * wrong pause blocks the model for everyone, while a missing one costs each request
 * its own failed attempt. `/v1/responses` and the relay executor share this rule.
 */
export function isRouteFault(err: unknown, errorKind: string): boolean {
	if (errorKind === "model_unavailable") return true;
	const { statusCode, wordingIgnored } =
		err instanceof LLMError ? err : { statusCode: undefined, wordingIgnored: undefined };
	if (statusCode !== undefined && statusCode >= 300) {
		// In a stream the SDK gives any error code it does not know a 500, including
		// codes for a bad request, so there a 500 says nothing.
		if (statusCode === 500) return !wordingIgnored;
		return [401, 402, 403, 429].includes(statusCode) || statusCode > 500;
	}
	// The provider wrote this message, and it may be quoting the caller.
	if (wordingIgnored) return false;
	if (hasConnectionCode(err)) return true;
	const text = originalText(err);
	if (
		errorKind === "rate_limit" &&
		err instanceof LLMError &&
		Number.isFinite(err.resetsAt) &&
		readLimitOpening(text) !== undefined
	) {
		return true;
	}
	return CONNECTION_TEXT.test(text) || DEADLINE_TEXT.test(text) || CREDENTIAL_TEXT.test(text);
}

/**
 * Whether a request contains the wording `model_unavailable` rests on. The provider
 * may then only be quoting it, so that class says nothing about the route.
 */
export function namesRetentionMode(request: unknown): boolean {
	return /data retention mode/i.test(JSON.stringify(request));
}

/**
 * Request-signature age rejections (#1079).
 *
 * AWS SigV4 rejects a request whose signing time is more than five minutes off
 * its own clock: "Signature expired: <t> is now earlier than <t> (<t> - 5 min.)"
 * when the signature is too old (the host slept or stalled between signing and
 * sending, or its clock runs behind), and "Signature not yet current: <t> is
 * still later than <t> (<t> + 5 min.)" when the host clock runs ahead. Both
 * arrive as a 403, yet the credential is valid: a freshly signed request is the
 * fix, never a token refresh or a re-login.
 */

// The timestamp is part of the match, so text that only mentions the phrase does not count.
const SIGNATURE_AGE_PATTERN = /\bSignature (?:expired|not yet current): \d{8}T\d{6}Z\b/i;

/** Cause links walked when looking for the provider message. */
const MAX_DEPTH = 6;

/** Operator guidance appended to a signature-age error message. */
export const SIGNATURE_AGE_GUIDANCE =
	"the request signature's time was more than 5 minutes off the provider's clock; the credential is valid, so check this host's clock and time sync, or whether it slept mid-request";

function statusOf(value: unknown): number | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { statusCode, status } = value as { statusCode?: unknown; status?: unknown };
	const found = statusCode ?? status;
	return typeof found === "number" ? found : undefined;
}

/** Whether `text` carries AWS's signature-age wording. */
export function isSignatureAgeText(text: string): boolean {
	return SIGNATURE_AGE_PATTERN.test(text);
}

/**
 * Whether `error` (or its cause chain) is a request-signature age rejection: a
 * 401/403 (or no status) whose provider message reports the signature expired or
 * not yet current. A message marked as only repeating other text does not count.
 */
export function isSignatureAgeError(error: unknown): boolean {
	const status = statusOf(error);
	if (status !== undefined && status !== 401 && status !== 403) return false;
	if (
		typeof error === "object" &&
		error !== null &&
		(error as { wordingIgnored?: unknown }).wordingIgnored === true
	) {
		return false;
	}
	let current: unknown = error;
	for (let depth = 0; depth < MAX_DEPTH && current !== undefined && current !== null; depth++) {
		if (typeof current !== "object") return isSignatureAgeText(String(current));
		const { message, responseBody, cause, originalError, lastError } = current as {
			message?: unknown;
			responseBody?: unknown;
			cause?: unknown;
			originalError?: unknown;
			lastError?: unknown;
		};
		if (typeof message === "string" && isSignatureAgeText(message)) return true;
		if (typeof responseBody === "string" && isSignatureAgeText(responseBody)) return true;
		const next = cause ?? originalError ?? lastError;
		current = next === current ? undefined : next;
	}
	return false;
}

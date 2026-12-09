import { createHmac, timingSafeEqual } from "node:crypto";
import type { SignatureFormat } from "@bound/shared";

export interface HmacValidationResult {
	valid: boolean;
}

const REPLAY_TOLERANCE_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Validates webhook signatures in five formats:
 * - GitHub: X-Hub-Signature-256: sha256=<hex>
 * - Stripe: Stripe-Signature: t=<ts>,v1=<hex>
 * - Slack: X-Slack-Signature: v0=<hex> + X-Slack-Request-Timestamp: <unix>
 * - Raw: X-Webhook-Signature: <hex> + X-Webhook-Timestamp: <unix>
 * - None: no signature at all (unauthenticated). Callers MUST gate creation
 *   and delivery of "none"-format webhooks behind the
 *   `webhooks_allow_unauthenticated` cluster_config switch (#195) themselves —
 *   this function only encodes the signature *shape*, not the authorization
 *   policy, and always reports "none" as valid so the shape-check stays
 *   uniform across formats.
 */
export function validateWebhookSignature(
	format: SignatureFormat,
	secret: string,
	headers: Headers,
	rawBody: Buffer,
): HmacValidationResult {
	try {
		switch (format) {
			case "github":
				return validateGitHub(secret, headers, rawBody);
			case "stripe":
				return validateStripe(secret, headers, rawBody);
			case "slack":
				return validateSlack(secret, headers, rawBody);
			case "raw":
				return validateRaw(secret, headers, rawBody);
			case "none":
				// Unauthenticated: no signature to verify. Authorization is enforced
				// by the caller's `webhooks_allow_unauthenticated` gate (#195); the
				// shape-check itself always passes.
				return { valid: true };
		}
	} catch {
		return { valid: false };
	}
}

function validateGitHub(secret: string, headers: Headers, rawBody: Buffer): HmacValidationResult {
	const headerValue = headers.get("X-Hub-Signature-256");
	if (!headerValue) {
		return { valid: false };
	}

	// Extract hex from "sha256=<hex>"
	const match = headerValue.match(/^sha256=([a-f0-9]{64})$/);
	if (!match) {
		return { valid: false };
	}

	const providedHex = match[1];
	const expectedHex = createHmac("sha256", secret).update(rawBody).digest("hex");

	return {
		valid: constantTimeEqual(providedHex, expectedHex),
	};
}

function validateStripe(secret: string, headers: Headers, rawBody: Buffer): HmacValidationResult {
	const headerValue = headers.get("Stripe-Signature");
	if (!headerValue) {
		return { valid: false };
	}

	const fields = headerValue.split(",").map((field) => field.trim());
	const timestamps = fields.filter((field) => field.startsWith("t="));
	if (timestamps.length !== 1) return { valid: false };
	const timestamp = timestamps[0].slice(2);
	if (!isFreshUnixTimestamp(timestamp)) return { valid: false };

	const expectedHex = createHmac("sha256", secret)
		.update(`${timestamp}.`)
		.update(rawBody)
		.digest("hex");
	// Stripe emits a v1 signature for each live signing key during rotation.
	return {
		valid: fields.some(
			(field) => /^v1=[a-f0-9]{64}$/.test(field) && constantTimeEqual(field.slice(3), expectedHex),
		),
	};
}

function validateSlack(secret: string, headers: Headers, rawBody: Buffer): HmacValidationResult {
	const signatureHeader = headers.get("X-Slack-Signature");
	const timestampHeader = headers.get("X-Slack-Request-Timestamp");

	if (!signatureHeader || !timestampHeader) {
		return { valid: false };
	}

	// Extract hex from "v0=<hex>"
	const match = signatureHeader.match(/^v0=([a-f0-9]{64})$/);
	if (!match) {
		return { valid: false };
	}

	const providedHex = match[1];

	if (!isFreshUnixTimestamp(timestampHeader)) return { valid: false };

	const expectedHex = createHmac("sha256", secret)
		.update(`v0:${timestampHeader}:`)
		.update(rawBody)
		.digest("hex");

	return {
		valid: constantTimeEqual(providedHex, expectedHex),
	};
}

function validateRaw(secret: string, headers: Headers, rawBody: Buffer): HmacValidationResult {
	const headerValue = headers.get("X-Webhook-Signature");
	if (!headerValue) {
		return { valid: false };
	}

	const timestamp = headers.get("X-Webhook-Timestamp");
	if (!timestamp || !isFreshUnixTimestamp(timestamp)) {
		return { valid: false };
	}

	// Extract hex (must be exactly 64 chars for SHA256)
	if (!/^[a-f0-9]{64}$/.test(headerValue)) {
		return { valid: false };
	}

	const providedHex = headerValue;
	const expectedHex = createHmac("sha256", secret)
		.update(`${timestamp}.`)
		.update(rawBody)
		.digest("hex");

	return {
		valid: constantTimeEqual(providedHex, expectedHex),
	};
}

function isFreshUnixTimestamp(timestamp: string): boolean {
	if (!/^\d+$/.test(timestamp)) {
		return false;
	}
	const now = Math.floor(Date.now() / 1000);
	const ts = Number.parseInt(timestamp, 10);
	return Number.isFinite(ts) && Math.abs(now - ts) <= REPLAY_TOLERANCE_MS / 1000;
}

/**
 * Constant-time string comparison to prevent timing attacks.
 * Both strings must be exactly 64 hex characters (SHA256 digest length).
 */
function constantTimeEqual(a: string, b: string): boolean {
	// Both must be exactly 64 hex chars for SHA256
	if (a.length !== 64 || b.length !== 64) {
		return false;
	}

	const bufA = Buffer.from(a, "hex");
	const bufB = Buffer.from(b, "hex");

	// timingSafeEqual requires buffers of equal length
	if (bufA.length !== bufB.length) {
		return false;
	}

	return timingSafeEqual(bufA, bufB);
}

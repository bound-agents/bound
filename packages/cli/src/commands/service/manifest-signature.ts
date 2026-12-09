// Detached ML-DSA-87 signature over a release's SHA256SUMS (#344). The same
// NIST Category 5 primitive the PQ sync suite uses (#388), through Bun's
// native WebCrypto, so the upgrade path adds no ECC or RSA trust anchor.

import { err, ok, type Result } from "@bound/shared";

// Bun's WebCrypto implements ML-DSA; the DOM lib typings predate it.
const ML_DSA_87 = { name: "ML-DSA-87" } as unknown as AlgorithmIdentifier;

function toBuffer(bytes: Uint8Array): ArrayBuffer {
	// Buffer.slice() returns a view, not a copy; copy only the supplied bytes.
	return Uint8Array.from(bytes).buffer;
}

function decodeBase64(text: string): Uint8Array | null {
	const trimmed = text.trim();
	if (trimmed === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return null;
	try {
		return new Uint8Array(Buffer.from(trimmed, "base64"));
	} catch {
		return null;
	}
}

/**
 * A detached signature file holds the raw ML-DSA-87 signature bytes, or the
 * same bytes base64-encoded (as `openssl ... | base64` would write them).
 */
function signatureBytes(raw: Uint8Array): Uint8Array {
	const asText = new TextDecoder("utf-8", { fatal: false }).decode(raw);
	// Base64 encoders may wrap the detached signature across physical lines.
	const decoded = decodeBase64(asText.replace(/[\r\n]/g, ""));
	return decoded ?? raw;
}

/** Verifies `signature` over the exact `manifest` bytes with a base64 SPKI ML-DSA-87 key. */
export async function verifyManifestSignature(
	manifest: Uint8Array,
	signature: Uint8Array,
	publicKeyBase64: string,
): Promise<Result<void, string>> {
	const spki = decodeBase64(publicKeyBase64);
	if (spki === null) return err("signing_public_key is not valid base64");
	let key: CryptoKey;
	try {
		key = await crypto.subtle.importKey("spki", toBuffer(spki), ML_DSA_87, false, ["verify"]);
	} catch (error) {
		return err(
			`signing_public_key is not an ML-DSA-87 SPKI key: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	let valid: boolean;
	try {
		valid = await crypto.subtle.verify(
			ML_DSA_87,
			key,
			toBuffer(signatureBytes(signature)),
			toBuffer(manifest),
		);
	} catch (error) {
		return err(
			`verifying the SHA256SUMS signature failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return valid
		? ok(undefined)
		: err("SHA256SUMS signature does not verify against signing_public_key");
}

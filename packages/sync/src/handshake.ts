// In-band mutual handshake for handshake crypto suites (suites with a KEM).
//
// HANDSHAKE_INIT     = 0x08 || fields(suiteId, siteId, timestamp, clientNonce, kemPublicKey, signature)
// HANDSHAKE_RESPONSE = 0x09 || fields(hubSiteId, serverNonce, kemCiphertext, signature)
//
// Each field is a 4-byte big-endian length followed by its bytes. The spoke
// signs INIT_LABEL || fields(first five INIT fields). The hub signs
// RESPONSE_LABEL || transcript, where transcript = full INIT frame || 0x09 ||
// fields(first three RESPONSE fields). Both sides derive the session key as
// HKDF-SHA512(sharedSecret, salt = "bound", info = "sync-v2" || suiteId || SHA-512(transcript)).

import type { Result } from "@bound/shared";
import { err, ok } from "@bound/shared";
import type { KeyManager } from "./key-manager.js";
import type { CryptoSuite } from "./suites/index.js";
import { WsMessageType } from "./ws-frames.js";

const INIT_LABEL = new TextEncoder().encode("bound-sync-v2 handshake-init");
const RESPONSE_LABEL = new TextEncoder().encode("bound-sync-v2 handshake-response");
const NONCE_LENGTH = 32;
const MAX_FIELD_LENGTH = 64 * 1024;
const HANDSHAKE_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;

/** WebSocket close codes for handshake rejection (application range 4000-4999). */
export const HandshakeCloseCode = {
	SUITE_MISMATCH: 4001,
	UNAUTHORIZED: 4003,
	TIMEOUT: 4008,
} as const;

type HandshakeErrorCode =
	| "malformed"
	| "suite_mismatch"
	| "stale_timestamp"
	| "replay"
	| "unknown_site"
	| "invalid_signature"
	| "invalid_kem_key"
	| "wrong_peer";

export interface HandshakeError {
	code: HandshakeErrorCode;
	message: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const total = parts.reduce((n, p) => n + p.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

function encodeFields(fields: Uint8Array[]): Uint8Array {
	const parts: Uint8Array[] = [];
	for (const field of fields) {
		const len = new Uint8Array(4);
		new DataView(len.buffer).setUint32(0, field.length);
		parts.push(len, field);
	}
	return concat(...parts);
}

/** Decode exactly `count` length-prefixed fields covering all of `buf`, or null. */
function decodeFields(buf: Uint8Array, count: number): Uint8Array[] | null {
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	const fields: Uint8Array[] = [];
	let offset = 0;
	for (let i = 0; i < count; i++) {
		if (offset + 4 > buf.length) return null;
		const len = view.getUint32(offset);
		offset += 4;
		if (len > MAX_FIELD_LENGTH || offset + len > buf.length) return null;
		fields.push(buf.slice(offset, offset + len));
		offset += len;
	}
	return offset === buf.length ? fields : null;
}

function text(bytes: Uint8Array): string | null {
	try {
		return decoder.decode(bytes);
	} catch {
		return null;
	}
}

function fail(code: HandshakeErrorCode, message: string): Result<never, HandshakeError> {
	return err({ code, message });
}

/** Close code for a rejected handshake. */
export function closeCodeFor(error: HandshakeError): number {
	return error.code === "suite_mismatch"
		? HandshakeCloseCode.SUITE_MISMATCH
		: HandshakeCloseCode.UNAUTHORIZED;
}

export interface PendingClientHandshake {
	/** The full HANDSHAKE_INIT frame to send. */
	frame: Uint8Array<ArrayBuffer>;
	kemPrivateKey: CryptoKey;
}

/** Spoke side: build and sign HANDSHAKE_INIT with a fresh ephemeral KEM key. */
export async function createHandshakeInit(
	suite: CryptoSuite,
	siteId: string,
	signingKey: CryptoKey,
	now: Date = new Date(),
): Promise<PendingClientHandshake> {
	if (!suite.kem) throw new Error(`Crypto suite ${suite.id} has no in-band handshake`);
	const kem = await suite.kem.generateKeypair();
	const clientNonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
	const unsigned = [
		encoder.encode(suite.id),
		encoder.encode(siteId),
		encoder.encode(now.toISOString()),
		clientNonce,
		kem.publicKey,
	];
	const signature = await suite.signature.sign(
		signingKey,
		concat(INIT_LABEL, encodeFields(unsigned)),
	);
	const frame = concat(
		new Uint8Array([WsMessageType.HANDSHAKE_INIT]),
		encodeFields([...unsigned, signature]),
	);
	return { frame, kemPrivateKey: kem.privateKey };
}

/**
 * Remembers accepted client nonces for the timestamp tolerance window so a
 * captured HANDSHAKE_INIT cannot be replayed to open a second session (and
 * evict the live one) under the spoke's identity.
 */
export class HandshakeReplayCache {
	private readonly seen = new Map<string, number>();

	constructor(private readonly windowMs: number = 2 * HANDSHAKE_TIMESTAMP_TOLERANCE_MS) {}

	has(key: string, now: number = Date.now()): boolean {
		this.prune(now);
		return this.seen.has(key);
	}

	add(key: string, now: number = Date.now()): void {
		this.seen.set(key, now + this.windowMs);
	}

	private prune(now: number): void {
		for (const [key, expiresAt] of this.seen) {
			if (expiresAt <= now) this.seen.delete(key);
		}
	}
}

export interface AcceptedHandshake {
	peerSiteId: string;
	fingerprint: string;
	sessionKey: Uint8Array;
	/** The HANDSHAKE_RESPONSE frame to send back. */
	responseFrame: Uint8Array;
}

/**
 * Hub side: verify HANDSHAKE_INIT and answer it. Checks run cheapest first:
 * framing, suite id, timestamp freshness, replay, keyring membership, then the
 * ML-DSA signature. Only a fully verified INIT enters the replay cache.
 */
export async function acceptHandshakeInit(
	frame: Uint8Array,
	deps: {
		keyManager: KeyManager;
		hubSiteId: string;
		replayCache: HandshakeReplayCache;
		now?: number;
	},
): Promise<Result<AcceptedHandshake, HandshakeError>> {
	const suite = deps.keyManager.suite;
	const kemScheme = suite.kem;
	if (!kemScheme) return fail("suite_mismatch", `booted suite ${suite.id} has no handshake`);
	if (frame[0] !== WsMessageType.HANDSHAKE_INIT) {
		return fail("malformed", "expected HANDSHAKE_INIT");
	}
	const fields = decodeFields(frame.subarray(1), 6);
	if (!fields) return fail("malformed", "HANDSHAKE_INIT framing is invalid");
	const [suiteBytes, siteIdBytes, timestampBytes, clientNonce, kemPublicKey, signature] = fields;

	const suiteId = text(suiteBytes);
	if (suiteId !== suite.id) {
		return fail("suite_mismatch", `peer offered suite '${suiteId}', hub runs '${suite.id}'`);
	}
	const siteId = text(siteIdBytes);
	const timestamp = text(timestampBytes);
	if (!siteId || !timestamp || clientNonce.length !== NONCE_LENGTH) {
		return fail("malformed", "HANDSHAKE_INIT fields are invalid");
	}

	const now = deps.now ?? Date.now();
	const remoteTime = new Date(timestamp).getTime();
	if (
		!Number.isFinite(remoteTime) ||
		Math.abs(now - remoteTime) > HANDSHAKE_TIMESTAMP_TOLERANCE_MS
	) {
		return fail("stale_timestamp", "HANDSHAKE_INIT timestamp is outside the tolerance window");
	}

	const replayKey = Buffer.from(clientNonce).toString("hex");
	if (deps.replayCache.has(replayKey, now)) {
		return fail("replay", "HANDSHAKE_INIT nonce was already used");
	}

	const peerSpki = deps.keyManager.getPeerSigningKey(siteId);
	const fingerprint = deps.keyManager.getFingerprint(siteId);
	if (!peerSpki || !fingerprint) {
		return fail("unknown_site", `site '${siteId}' has no ${suite.signature.algorithm} key`);
	}

	const signedBytes = concat(INIT_LABEL, encodeFields(fields.slice(0, 5)));
	let valid = false;
	try {
		const peerKey = await suite.signature.importPublicKey(peerSpki);
		valid = await suite.signature.verify(peerKey, signature, signedBytes);
	} catch {
		valid = false;
	}
	if (!valid) return fail("invalid_signature", "HANDSHAKE_INIT signature does not verify");
	deps.replayCache.add(replayKey, now);

	if (kemPublicKey.length !== kemScheme.publicKeyLength) {
		return fail("invalid_kem_key", "ephemeral KEM public key has the wrong length");
	}
	let encapsulated: { sharedSecret: Uint8Array; ciphertext: Uint8Array };
	try {
		encapsulated = await kemScheme.encapsulate(kemPublicKey);
	} catch {
		return fail("invalid_kem_key", "ephemeral KEM public key is invalid");
	}

	const serverNonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
	const responseBody = encodeFields([
		encoder.encode(deps.hubSiteId),
		serverNonce,
		encapsulated.ciphertext,
	]);
	const transcript = concat(
		frame,
		new Uint8Array([WsMessageType.HANDSHAKE_RESPONSE]),
		responseBody,
	);
	const hubSignature = await suite.signature.sign(
		deps.keyManager.getLocalPrivateKey(),
		concat(RESPONSE_LABEL, transcript),
	);
	const sessionKey = await suite.deriveSessionKey(encapsulated.sharedSecret, transcript);

	// Re-frame with the signature appended as the fourth field.
	const responseFrame = concat(
		new Uint8Array([WsMessageType.HANDSHAKE_RESPONSE]),
		encodeFields([
			encoder.encode(deps.hubSiteId),
			serverNonce,
			encapsulated.ciphertext,
			hubSignature,
		]),
	);
	return ok({ peerSiteId: siteId, fingerprint, sessionKey, responseFrame });
}

/**
 * Spoke side: verify HANDSHAKE_RESPONSE against the hub's keyring key over the
 * full transcript, decapsulate, and derive the session key.
 */
export async function completeHandshake(
	responseFrame: Uint8Array,
	pending: PendingClientHandshake,
	deps: { keyManager: KeyManager; hubSiteId: string },
): Promise<Result<{ sessionKey: Uint8Array }, HandshakeError>> {
	const suite = deps.keyManager.suite;
	const kemScheme = suite.kem;
	if (!kemScheme) return fail("suite_mismatch", `booted suite ${suite.id} has no handshake`);
	if (responseFrame[0] !== WsMessageType.HANDSHAKE_RESPONSE) {
		return fail("malformed", "expected HANDSHAKE_RESPONSE");
	}
	const fields = decodeFields(responseFrame.subarray(1), 4);
	if (!fields) return fail("malformed", "HANDSHAKE_RESPONSE framing is invalid");
	const [hubSiteIdBytes, serverNonce, ciphertext, signature] = fields;

	const hubSiteId = text(hubSiteIdBytes);
	if (hubSiteId !== deps.hubSiteId) {
		return fail("wrong_peer", `expected hub '${deps.hubSiteId}', got '${hubSiteId}'`);
	}
	if (serverNonce.length !== NONCE_LENGTH || ciphertext.length !== kemScheme.ciphertextLength) {
		return fail("malformed", "HANDSHAKE_RESPONSE fields are invalid");
	}
	const hubSpki = deps.keyManager.getPeerSigningKey(hubSiteId);
	if (!hubSpki) return fail("unknown_site", `hub '${hubSiteId}' is not in the keyring`);

	const transcript = concat(
		pending.frame,
		new Uint8Array([WsMessageType.HANDSHAKE_RESPONSE]),
		encodeFields(fields.slice(0, 3)),
	);
	let valid = false;
	try {
		const hubKey = await suite.signature.importPublicKey(hubSpki);
		valid = await suite.signature.verify(hubKey, signature, concat(RESPONSE_LABEL, transcript));
	} catch {
		valid = false;
	}
	if (!valid) return fail("invalid_signature", "HANDSHAKE_RESPONSE signature does not verify");

	const sharedSecret = await kemScheme.decapsulate(pending.kemPrivateKey, ciphertext);
	const sessionKey = await suite.deriveSessionKey(sharedSecret, transcript);
	return ok({ sessionKey });
}

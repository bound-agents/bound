// In-band mutual handshake for handshake crypto suites (suites with a KEM).
//
// HANDSHAKE_INIT     = 0x08 || fields(suiteId, siteId, hubSiteId, timestamp, clientNonce,
//                                      kemPublicKey, signature)
// HANDSHAKE_RESPONSE = 0x09 || fields(hubSiteId, serverNonce, kemCiphertext,
//                                      [capability], signature, keyConfirmation)
//
// Each field is a 4-byte big-endian length followed by its bytes. The spoke
// signs INIT_LABEL || fields(first six INIT fields), binding the INIT to the
// one hub it is addressed to. The hub signs RESPONSE_LABEL || transcript, where
// transcript = full INIT frame || 0x09 || fields(RESPONSE fields before signature).
// An offered capability requires the spoke's encrypted confirmation before hub activation.
// Both sides derive the session key as
// HKDF-SHA512(sharedSecret [|| psk], salt = "bound", info = "sync-v2" || suiteId || SHA-512(transcript)),
// appending the per-peer pre-shared key when one is configured. keyConfirmation
// is HMAC-SHA-512(confirmKey, CONFIRM_LABEL || SHA-512(transcript)) truncated to
// 32 bytes, with confirmKey = HKDF-SHA512(sessionKey, salt = "bound",
// info = "sync-v2 key-confirm"). A spoke whose key disagrees (a PSK on one side
// only, or two different PSKs) rejects the response instead of opening a
// session whose every frame would fail AEAD verification.

import type { Result } from "@bound/shared";
import { err, ok } from "@bound/shared";
import type { KeyManager } from "./key-manager.js";
import {
	RECOVERY_CAPABILITY,
	RECOVERY_NOTICE_CAPABILITY,
	RECOVERY_PAGE_CAPABILITY,
	RECOVERY_PROOF_CAPABILITY,
	type RecoveryCapability,
} from "./recovery-capability.js";
import type { CryptoSuite } from "./suites/index.js";
import { WsMessageType } from "./ws-frames.js";

const INIT_LABEL = new TextEncoder().encode("bound-sync-v2 handshake-init");
const RESPONSE_LABEL = new TextEncoder().encode("bound-sync-v2 handshake-response");
const CONFIRM_LABEL = new TextEncoder().encode("bound-sync-v2 key-confirm hub");
const CONFIRM_KEY_INFO = new TextEncoder().encode("sync-v2 key-confirm");
const CONFIRM_SALT = new TextEncoder().encode("bound");
const CONFIRM_LENGTH = 32;
const NONCE_LENGTH = 32;
const MAX_FIELD_LENGTH = 64 * 1024;
const HANDSHAKE_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;

/** WebSocket close codes for handshake rejection (application range 4000-4999). */
export const HandshakeCloseCode = {
	SUITE_MISMATCH: 4001,
	UNAUTHORIZED: 4003,
	/** HANDSHAKE_INIT is addressed to a different hub site id. */
	WRONG_HUB: 4004,
	TIMEOUT: 4008,
	/** Spoke-sent: the hub's key confirmation failed (pre-shared key mismatch). */
	PSK_MISMATCH: 4009,
	/** Hub-sent: the peer's pre-shared key changed on reload; reconnect under the new key. */
	PSK_ROTATED: 4010,
	/** Too many unauthenticated sockets are pending; retry later (RFC 6455 1013). */
	TRY_AGAIN_LATER: 1013,
} as const;

type HandshakeErrorCode =
	| "malformed"
	| "suite_mismatch"
	| "stale_timestamp"
	| "replay"
	| "unknown_site"
	| "invalid_signature"
	| "invalid_kem_key"
	| "wrong_peer"
	| "wrong_hub"
	| "psk_mismatch";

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
	if (error.code === "suite_mismatch") return HandshakeCloseCode.SUITE_MISMATCH;
	if (error.code === "wrong_hub") return HandshakeCloseCode.WRONG_HUB;
	if (error.code === "psk_mismatch") return HandshakeCloseCode.PSK_MISMATCH;
	return HandshakeCloseCode.UNAUTHORIZED;
}

/** Key confirmation tag the hub sends and the spoke checks (see header). */
async function keyConfirmation(
	sessionKey: Uint8Array,
	transcript: Uint8Array,
): Promise<Uint8Array> {
	const ikm = await crypto.subtle.importKey("raw", new Uint8Array(sessionKey), "HKDF", false, [
		"deriveBits",
	]);
	const confirmKeyBits = await crypto.subtle.deriveBits(
		{ name: "HKDF", hash: "SHA-512", salt: CONFIRM_SALT, info: CONFIRM_KEY_INFO },
		ikm,
		512,
	);
	const macKey = await crypto.subtle.importKey(
		"raw",
		confirmKeyBits,
		{ name: "HMAC", hash: "SHA-512" },
		false,
		["sign"],
	);
	const transcriptHash = new Uint8Array(
		await crypto.subtle.digest("SHA-512", new Uint8Array(transcript)),
	);
	const tag = await crypto.subtle.sign("HMAC", macKey, concat(CONFIRM_LABEL, transcriptHash));
	return new Uint8Array(tag).slice(0, CONFIRM_LENGTH);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
	return diff === 0;
}

export interface PendingClientHandshake {
	/** The full HANDSHAKE_INIT frame to send. */
	frame: Uint8Array<ArrayBuffer>;
	kemPrivateKey: CryptoKey;
}

/**
 * Spoke side: build and sign HANDSHAKE_INIT with a fresh ephemeral KEM key,
 * addressed to `hubSiteId` so no other hub can accept a replay of it.
 */
export async function createHandshakeInit(
	suite: CryptoSuite,
	siteId: string,
	hubSiteId: string,
	signingKey: CryptoKey,
	now: Date = new Date(),
): Promise<PendingClientHandshake> {
	if (!suite.kem) throw new Error(`Crypto suite ${suite.id} has no in-band handshake`);
	const kem = await suite.kem.generateKeypair();
	const clientNonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
	const unsigned = [
		encoder.encode(suite.id),
		encoder.encode(siteId),
		encoder.encode(hubSiteId),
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
	/** Identity and PSK references used by this attempt, checked again before activation. */
	peerSpki: Uint8Array;
	psk: Uint8Array | null;
	/** The HANDSHAKE_RESPONSE frame to send back. */
	responseFrame: Uint8Array;
	/** The hub must wait for the encrypted capability confirmation before activation. */
	recoveryCapability: RecoveryCapability | null;
}

/**
 * Hub side: verify HANDSHAKE_INIT and answer it. Checks run cheapest first:
 * framing, suite id, addressed hub, timestamp freshness, replay, keyring
 * membership, then the ML-DSA signature. Only a fully verified INIT enters the
 * replay cache. The addressed-hub check closes the gap the per-process replay
 * cache leaves open: an INIT captured on its way to one hub cannot open a
 * session on another (e.g. the successor hub during `drain`), and the signature
 * covers the field so it cannot be rewritten.
 */
export async function acceptHandshakeInit(
	frame: Uint8Array,
	deps: {
		keyManager: KeyManager;
		hubSiteId: string;
		replayCache: HandshakeReplayCache;
		now?: number;
		offerRecovery?: boolean;
		offerRecoveryNotice?: boolean;
		offerRecoveryPages?: boolean;
		offerRecoveryProof?: boolean;
	},
): Promise<Result<AcceptedHandshake, HandshakeError>> {
	const suite = deps.keyManager.suite;
	const kemScheme = suite.kem;
	if (!kemScheme) return fail("suite_mismatch", `booted suite ${suite.id} has no handshake`);
	if (frame[0] !== WsMessageType.HANDSHAKE_INIT) {
		return fail("malformed", "expected HANDSHAKE_INIT");
	}
	const fields = decodeFields(frame.subarray(1), 7);
	if (!fields) return fail("malformed", "HANDSHAKE_INIT framing is invalid");
	const [
		suiteBytes,
		siteIdBytes,
		hubSiteIdBytes,
		timestampBytes,
		clientNonce,
		kemPublicKey,
		signature,
	] = fields;

	const suiteId = text(suiteBytes);
	if (suiteId !== suite.id) {
		return fail("suite_mismatch", `peer offered suite '${suiteId}', hub runs '${suite.id}'`);
	}
	const siteId = text(siteIdBytes);
	const addressedHub = text(hubSiteIdBytes);
	const timestamp = text(timestampBytes);
	if (!siteId || !addressedHub || !timestamp || clientNonce.length !== NONCE_LENGTH) {
		return fail("malformed", "HANDSHAKE_INIT fields are invalid");
	}
	if (addressedHub !== deps.hubSiteId) {
		return fail(
			"wrong_hub",
			`HANDSHAKE_INIT is addressed to hub '${addressedHub}', this hub is '${deps.hubSiteId}'`,
		);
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

	const psk = deps.keyManager.getPsk(siteId);
	const signedBytes = concat(INIT_LABEL, encodeFields(fields.slice(0, 6)));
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
	const responseFields = [encoder.encode(deps.hubSiteId), serverNonce, encapsulated.ciphertext];
	const recoveryCapability = deps.offerRecovery
		? deps.offerRecoveryNotice
			? deps.offerRecoveryPages
				? deps.offerRecoveryProof
					? RECOVERY_PROOF_CAPABILITY
					: RECOVERY_PAGE_CAPABILITY
				: RECOVERY_NOTICE_CAPABILITY
			: RECOVERY_CAPABILITY
		: null;
	if (recoveryCapability) responseFields.push(encoder.encode(recoveryCapability));
	const responseBody = encodeFields(responseFields);
	const transcript = concat(
		frame,
		new Uint8Array([WsMessageType.HANDSHAKE_RESPONSE]),
		responseBody,
	);
	const hubSignature = await suite.signature.sign(
		deps.keyManager.getLocalPrivateKey(),
		concat(RESPONSE_LABEL, transcript),
	);
	const sessionKey = await suite.deriveSessionKey(encapsulated.sharedSecret, transcript, psk);
	const confirmation = await keyConfirmation(sessionKey, transcript);

	// Re-frame with the signature and key confirmation appended.
	const responseFrame = concat(
		new Uint8Array([WsMessageType.HANDSHAKE_RESPONSE]),
		encodeFields([...responseFields, hubSignature, confirmation]),
	);
	return ok({
		peerSiteId: siteId,
		fingerprint,
		sessionKey,
		responseFrame,
		peerSpki,
		psk,
		recoveryCapability,
	});
}

/**
 * Spoke side: verify HANDSHAKE_RESPONSE against the hub's keyring key over the
 * full transcript, decapsulate, derive the session key (mixing in the PSK
 * configured for the hub, if any), and check the hub's key confirmation. A
 * confirmation mismatch after a valid signature means the two sides hold
 * different pre-shared keys; it fails closed as `psk_mismatch`.
 */
export async function completeHandshake(
	responseFrame: Uint8Array,
	pending: PendingClientHandshake,
	deps: { keyManager: KeyManager; hubSiteId: string },
): Promise<
	Result<
		{
			sessionKey: Uint8Array;
			hubSpki: Uint8Array;
			psk: Uint8Array | null;
			recoveryOffered: boolean;
			recoveryCapability: RecoveryCapability | null;
		},
		HandshakeError
	>
> {
	const suite = deps.keyManager.suite;
	const kemScheme = suite.kem;
	if (!kemScheme) return fail("suite_mismatch", `booted suite ${suite.id} has no handshake`);
	if (responseFrame[0] !== WsMessageType.HANDSHAKE_RESPONSE) {
		return fail("malformed", "expected HANDSHAKE_RESPONSE");
	}
	const extended = decodeFields(responseFrame.subarray(1), 6);
	const fields = extended ?? decodeFields(responseFrame.subarray(1), 5);
	if (!fields) return fail("malformed", "HANDSHAKE_RESPONSE framing is invalid");
	const [hubSiteIdBytes, serverNonce, ciphertext] = fields;
	const [signature, confirmation] = fields.slice(-2);
	const recoveryCapability = extended ? (text(extended[3]) ?? "") : null;
	if (
		recoveryCapability !== null &&
		recoveryCapability !== RECOVERY_CAPABILITY &&
		recoveryCapability !== RECOVERY_NOTICE_CAPABILITY &&
		recoveryCapability !== RECOVERY_PAGE_CAPABILITY &&
		recoveryCapability !== RECOVERY_PROOF_CAPABILITY
	) {
		return fail("malformed", "HANDSHAKE_RESPONSE capability is unknown");
	}

	const hubSiteId = text(hubSiteIdBytes);
	if (hubSiteId !== deps.hubSiteId) {
		return fail("wrong_peer", `expected hub '${deps.hubSiteId}', got '${hubSiteId}'`);
	}
	if (
		serverNonce.length !== NONCE_LENGTH ||
		ciphertext.length !== kemScheme.ciphertextLength ||
		confirmation.length !== CONFIRM_LENGTH
	) {
		return fail("malformed", "HANDSHAKE_RESPONSE fields are invalid");
	}
	const hubSpki = deps.keyManager.getPeerSigningKey(hubSiteId);
	if (!hubSpki) return fail("unknown_site", `hub '${hubSiteId}' is not in the keyring`);
	const psk = deps.keyManager.getPsk(hubSiteId);

	const transcript = concat(
		pending.frame,
		new Uint8Array([WsMessageType.HANDSHAKE_RESPONSE]),
		encodeFields(fields.slice(0, -2)),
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
	const sessionKey = await suite.deriveSessionKey(sharedSecret, transcript, psk);
	if (!constantTimeEqual(confirmation, await keyConfirmation(sessionKey, transcript))) {
		return fail(
			"psk_mismatch",
			"hub key confirmation failed: the pre-shared key differs or is configured on only one side",
		);
	}
	return ok({
		sessionKey,
		hubSpki,
		psk,
		recoveryOffered: recoveryCapability !== null,
		recoveryCapability,
	});
}

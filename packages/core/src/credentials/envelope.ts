/**
 * Credential envelope encryption (R-CS2) and `credential_mutate` transit
 * sealing (R-CS11) — XChaCha20-Poly1305 with a fresh 24-byte CSPRNG nonce and
 * Associated Data bound to the row's identity columns.
 */

import {
	type CredentialKind,
	type CredentialPayload,
	type CredentialScopeType,
	credentialPayloadSchema,
	err,
	ok,
	type Result,
} from "@bound/shared";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";

const NONCE_BYTES = 24;
const KEY_BYTES = 32;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Row identity bound into the R-CS2 Associated Data. */
export interface CredentialSealIdentity {
	id: string;
	kind: CredentialKind;
	scope_type: CredentialScopeType;
	scope_id: string;
	generation: number;
}

export interface SealingKey {
	keyId: string;
	key: Uint8Array;
}

export interface SealedEnvelope {
	/** base64 ciphertext + 16-byte tag. */
	ciphertext: string;
	/** base64 24-byte nonce. */
	nonce: string;
	key_id: string;
}

export type CredentialOpenError =
	"tombstone" | "vault_key_unavailable" | "decryption_failed" | "invalid_payload";

/** Resolves a `key_id` to active key bytes, or null when absent/pruned (R-CS23). */
export type VaultKeyResolver = (keyId: string) => Uint8Array | null;

function canonicalGeneration(generation: number): string {
	if (!Number.isSafeInteger(generation) || generation < 1) {
		throw new Error(`credential generation must be a positive integer, got ${generation}`);
	}
	return generation.toString(10);
}

/** `"bound-cred-v1\0" || id || "\0" || kind || ... || "\0" || decimal(generation)` (R-CS2). */
export function credentialAad(identity: CredentialSealIdentity, keyId: string): Uint8Array {
	return encoder.encode(
		[
			"bound-cred-v1",
			identity.id,
			identity.kind,
			identity.scope_type,
			identity.scope_id,
			keyId,
			canonicalGeneration(identity.generation),
		].join("\0"),
	);
}

/** `"bound-cred-mutate-v1\0" || id || "\0" || key_id` (R-CS11 transit AAD). */
export function mutateTransitAad(credentialId: string, keyId: string): Uint8Array {
	return encoder.encode(["bound-cred-mutate-v1", credentialId, keyId].join("\0"));
}

function assertKey(key: Uint8Array): void {
	if (key.length !== KEY_BYTES) throw new Error(`vault key must be ${KEY_BYTES} bytes`);
}

function seal(
	plaintext: Uint8Array,
	key: Uint8Array,
	aad: Uint8Array,
): { ct: Uint8Array; nonce: Uint8Array } {
	assertKey(key);
	const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
	const ct = xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
	return { ct, nonce };
}

function open(
	ciphertextB64: string,
	nonceB64: string,
	key: Uint8Array,
	aad: Uint8Array,
): Result<Uint8Array, "decryption_failed"> {
	try {
		const nonce = new Uint8Array(Buffer.from(nonceB64, "base64"));
		if (nonce.length !== NONCE_BYTES) return err("decryption_failed");
		const ct = new Uint8Array(Buffer.from(ciphertextB64, "base64"));
		return ok(xchacha20poly1305(key, nonce, aad).decrypt(ct));
	} catch {
		return err("decryption_failed");
	}
}

function toB64(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64");
}

function encodePayload(payload: CredentialPayload): Uint8Array {
	return encoder.encode(JSON.stringify(credentialPayloadSchema.parse(payload)));
}

function decodePayload(
	plaintext: Uint8Array,
	expectedKind?: CredentialKind,
): Result<CredentialPayload, "invalid_payload"> {
	try {
		const parsed = credentialPayloadSchema.safeParse(JSON.parse(decoder.decode(plaintext)));
		if (!parsed.success) return err("invalid_payload");
		if (expectedKind !== undefined && parsed.data.kind !== expectedKind)
			return err("invalid_payload");
		return ok(parsed.data);
	} catch {
		return err("invalid_payload");
	}
}

/** Seal a validated payload under R-CS2. `payload.kind` must match `identity.kind`. */
export function sealCredentialPayload(
	identity: CredentialSealIdentity,
	payload: CredentialPayload,
	sealingKey: SealingKey,
): SealedEnvelope {
	if (payload.kind !== identity.kind) {
		throw new Error(`payload kind ${payload.kind} does not match credential kind ${identity.kind}`);
	}
	const { ct, nonce } = seal(
		encodePayload(payload),
		sealingKey.key,
		credentialAad(identity, sealingKey.keyId),
	);
	return { ciphertext: toB64(ct), nonce: toB64(nonce), key_id: sealingKey.keyId };
}

/** A row shape carrying the AAD columns plus the sealed envelope. */
export interface SealedCredentialRowLike extends CredentialSealIdentity, SealedEnvelope {
	deleted: number;
}

/** Recompute the AAD from the row's columns and decrypt, failing closed (R-CS2, R-CS23). */
export function openCredentialPayload(
	row: SealedCredentialRowLike,
	resolveKey: VaultKeyResolver,
): Result<CredentialPayload, CredentialOpenError> {
	if (row.deleted !== 0 || row.ciphertext === "") return err("tombstone");
	const key = resolveKey(row.key_id);
	if (!key) return err("vault_key_unavailable");
	let aad: Uint8Array;
	try {
		aad = credentialAad(row, row.key_id);
	} catch {
		return err("decryption_failed");
	}
	const plaintext = open(row.ciphertext, row.nonce, key, aad);
	if (!plaintext.ok) return plaintext;
	return decodePayload(plaintext.value, row.kind);
}

/** Seal an `update_bundle` payload for transit to `refresh_owner` (R-CS11). */
export function sealMutateTransitPayload(
	credentialId: string,
	payload: CredentialPayload,
	sealingKey: SealingKey,
): { sealed_payload: string; nonce: string; key_id: string } {
	const { ct, nonce } = seal(
		encodePayload(payload),
		sealingKey.key,
		mutateTransitAad(credentialId, sealingKey.keyId),
	);
	return { sealed_payload: toB64(ct), nonce: toB64(nonce), key_id: sealingKey.keyId };
}

/** Open a transit-sealed `update_bundle` payload on the owner (R-CS11). */
export function openMutateTransitPayload(
	credentialId: string,
	transit: { sealed_payload: string; nonce: string; key_id: string },
	resolveKey: VaultKeyResolver,
): Result<CredentialPayload, Exclude<CredentialOpenError, "tombstone">> {
	const key = resolveKey(transit.key_id);
	if (!key) return err("vault_key_unavailable");
	const plaintext = open(
		transit.sealed_payload,
		transit.nonce,
		key,
		mutateTransitAad(credentialId, transit.key_id),
	);
	if (!plaintext.ok) return plaintext;
	return decodePayload(plaintext.value);
}

/** Canonical ISO projection of `access_token_expires_at` (R-CS7). */
export function projectExpiresAt(payload: CredentialPayload): string | null {
	if (payload.kind !== "oauth_bundle" || payload.access_token_expires_at === undefined) return null;
	return new Date(payload.access_token_expires_at).toISOString();
}

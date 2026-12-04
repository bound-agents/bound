import { sha256 } from "@noble/hashes/sha2.js";
import { computeFingerprint, ed25519ToX25519Public } from "../encryption.js";
import { bufferSource, type CryptoSuite, type SignatureScheme } from "./types.js";

const ED25519 = "Ed25519";

const ed25519Signature: SignatureScheme = {
	algorithm: "ed25519",
	spkiLength: 44,
	signatureLength: 64,
	async generateKeypair() {
		return (await crypto.subtle.generateKey({ name: ED25519 }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
	},
	importPublicKey(spki) {
		return crypto.subtle.importKey("spki", bufferSource(spki), ED25519, true, ["verify"]);
	},
	importPrivateKey(pkcs8) {
		return crypto.subtle.importKey("pkcs8", bufferSource(pkcs8), ED25519, true, ["sign"]);
	},
	async exportPublicKey(key) {
		return new Uint8Array(await crypto.subtle.exportKey("spki", key));
	},
	async exportPrivateKey(key) {
		return new Uint8Array(await crypto.subtle.exportKey("pkcs8", key));
	},
	async sign(privateKey, data) {
		return new Uint8Array(await crypto.subtle.sign(ED25519, privateKey, bufferSource(data)));
	},
	verify(publicKey, signature, data) {
		return crypto.subtle.verify(ED25519, publicKey, bufferSource(signature), bufferSource(data));
	},
};

/**
 * Static-key suite: Ed25519 identities authenticate the WS upgrade headers and
 * convert to X25519 for a per-peer ECDH + HKDF-SHA256 symmetric key.
 */
export const ed25519X25519Suite: CryptoSuite = {
	id: "ed25519-x25519",
	signature: ed25519Signature,
	kem: null,
	fingerprint(spki) {
		// The Ed25519 SPKI is a 12-byte header followed by the 32-byte point.
		return computeFingerprint(ed25519ToX25519Public(spki.slice(-32)));
	},
	deriveSiteId(spki) {
		return Buffer.from(sha256(spki).slice(0, 16)).toString("hex");
	},
	async deriveSessionKey() {
		throw new Error("ed25519-x25519 derives static per-peer keys, not handshake session keys");
	},
};

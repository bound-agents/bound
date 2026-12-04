import { sha512 } from "@noble/hashes/sha2.js";
import { bufferSource, type CryptoSuite, type KemScheme, type SignatureScheme } from "./types.js";

// Bun's WebCrypto implements ML-KEM and ML-DSA, but the DOM lib typings predate
// them. These narrow casts are the only untyped surface in the suite.
const ML_DSA_87 = { name: "ML-DSA-87" } as unknown as AlgorithmIdentifier;
const ML_KEM_1024 = { name: "ML-KEM-1024" } as unknown as AlgorithmIdentifier;

interface KemSubtle {
	encapsulateBits(
		algorithm: AlgorithmIdentifier,
		publicKey: CryptoKey,
	): Promise<{ sharedKey: ArrayBuffer; ciphertext: ArrayBuffer }>;
	decapsulateBits(
		algorithm: AlgorithmIdentifier,
		privateKey: CryptoKey,
		ciphertext: BufferSource,
	): Promise<ArrayBuffer>;
}
const kemSubtle = crypto.subtle as unknown as KemSubtle;
const RAW_PUBLIC = "raw-public" as unknown as "raw";

export const HKDF_SALT = new TextEncoder().encode("bound");
export const HKDF_INFO_PREFIX = new TextEncoder().encode("sync-v2");
const SUITE_ID = "mlkem1024-mldsa87";

const mlDsa87: SignatureScheme = {
	algorithm: "ml-dsa-87",
	spkiLength: 2614,
	signatureLength: 4627,
	async generateKeypair() {
		return (await crypto.subtle.generateKey(ML_DSA_87, true, ["sign", "verify"])) as CryptoKeyPair;
	},
	importPublicKey(spki) {
		return crypto.subtle.importKey("spki", bufferSource(spki), ML_DSA_87, true, ["verify"]);
	},
	importPrivateKey(pkcs8) {
		return crypto.subtle.importKey("pkcs8", bufferSource(pkcs8), ML_DSA_87, true, ["sign"]);
	},
	async exportPublicKey(key) {
		return new Uint8Array(await crypto.subtle.exportKey("spki", key));
	},
	async exportPrivateKey(key) {
		return new Uint8Array(await crypto.subtle.exportKey("pkcs8", key));
	},
	async sign(privateKey, data) {
		return new Uint8Array(await crypto.subtle.sign(ML_DSA_87, privateKey, bufferSource(data)));
	},
	async verify(publicKey, signature, data) {
		if (signature.length !== mlDsa87.signatureLength) return false;
		return crypto.subtle.verify(ML_DSA_87, publicKey, bufferSource(signature), bufferSource(data));
	},
};

const mlKem1024: KemScheme = {
	publicKeyLength: 1568,
	ciphertextLength: 1568,
	async generateKeypair() {
		const pair = (await crypto.subtle.generateKey(ML_KEM_1024, true, [
			"encapsulateBits",
			"decapsulateBits",
		] as unknown as KeyUsage[])) as CryptoKeyPair;
		const publicKey = new Uint8Array(await crypto.subtle.exportKey(RAW_PUBLIC, pair.publicKey));
		return { publicKey, privateKey: pair.privateKey };
	},
	async encapsulate(publicKey) {
		const key = await crypto.subtle.importKey(
			RAW_PUBLIC,
			bufferSource(publicKey),
			ML_KEM_1024,
			false,
			["encapsulateBits"] as unknown as KeyUsage[],
		);
		const { sharedKey, ciphertext } = await kemSubtle.encapsulateBits(ML_KEM_1024, key);
		return { sharedSecret: new Uint8Array(sharedKey), ciphertext: new Uint8Array(ciphertext) };
	},
	async decapsulate(privateKey, ciphertext) {
		return new Uint8Array(
			await kemSubtle.decapsulateBits(ML_KEM_1024, privateKey, bufferSource(ciphertext)),
		);
	},
};

/** First 8 bytes of SHA-512(SPKI), hex. */
function fingerprint(spki: Uint8Array): string {
	return Buffer.from(sha512(spki).slice(0, 8)).toString("hex");
}

/**
 * Post-quantum suite: ML-DSA-87 identities mutually authenticate an in-band
 * handshake whose ephemeral ML-KEM-1024 exchange yields a per-connection
 * XChaCha20-Poly1305 key via HKDF-SHA512. An optional per-peer pre-shared key
 * joins the input keying material as `mlkem_ss || psk`.
 */
export const mlkem1024Mldsa87Suite: CryptoSuite = {
	id: SUITE_ID,
	signature: mlDsa87,
	kem: mlKem1024,
	fingerprint,
	deriveSiteId(spki) {
		return Buffer.from(sha512(spki).slice(0, 16)).toString("hex");
	},
	async deriveSessionKey(sharedSecret, transcript, psk) {
		const suiteBytes = new TextEncoder().encode(SUITE_ID);
		const transcriptHash = sha512(transcript);
		const info = new Uint8Array(
			HKDF_INFO_PREFIX.length + suiteBytes.length + transcriptHash.length,
		);
		info.set(HKDF_INFO_PREFIX, 0);
		info.set(suiteBytes, HKDF_INFO_PREFIX.length);
		info.set(transcriptHash, HKDF_INFO_PREFIX.length + suiteBytes.length);
		const material = psk ? new Uint8Array([...sharedSecret, ...psk]) : sharedSecret;
		const ikm = await crypto.subtle.importKey("raw", bufferSource(material), "HKDF", false, [
			"deriveBits",
		]);
		const bits = await crypto.subtle.deriveBits(
			{ name: "HKDF", hash: "SHA-512", salt: HKDF_SALT, info },
			ikm,
			256,
		);
		return new Uint8Array(bits);
	},
};

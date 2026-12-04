import type { CryptoSuiteId, SignatureAlgorithm } from "@bound/shared";

/** Host identity signature scheme. Public keys travel as SPKI DER, private keys as PKCS#8. */
export interface SignatureScheme {
	readonly algorithm: SignatureAlgorithm;
	/** Expected SPKI length in bytes; keyring entries of any other length are rejected. */
	readonly spkiLength: number;
	/** Fixed signature length in bytes. */
	readonly signatureLength: number;
	generateKeypair(): Promise<CryptoKeyPair>;
	importPublicKey(spki: Uint8Array): Promise<CryptoKey>;
	importPrivateKey(pkcs8: Uint8Array): Promise<CryptoKey>;
	exportPublicKey(key: CryptoKey): Promise<Uint8Array>;
	exportPrivateKey(key: CryptoKey): Promise<Uint8Array>;
	sign(privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array>;
	verify(publicKey: CryptoKey, signature: Uint8Array, data: Uint8Array): Promise<boolean>;
}

/** Key-encapsulation mechanism used for per-connection ephemeral session keys. */
export interface KemScheme {
	readonly publicKeyLength: number;
	readonly ciphertextLength: number;
	generateKeypair(): Promise<{ publicKey: Uint8Array; privateKey: CryptoKey }>;
	encapsulate(publicKey: Uint8Array): Promise<{ sharedSecret: Uint8Array; ciphertext: Uint8Array }>;
	decapsulate(privateKey: CryptoKey, ciphertext: Uint8Array): Promise<Uint8Array>;
}

/**
 * One sync crypto suite. `kem === null` marks a static-key suite whose session
 * key is derived per peer from the identity keys (ed25519-x25519); a suite with
 * a KEM runs the in-band mutual handshake and mints a fresh key per connection.
 * Adding a suite means implementing this interface and adding its id to
 * `CRYPTO_SUITE_IDS`.
 */
export interface CryptoSuite {
	readonly id: CryptoSuiteId;
	readonly signature: SignatureScheme;
	readonly kem: KemScheme | null;
	/** 16-hex-char key fingerprint for a host identity SPKI. */
	fingerprint(spki: Uint8Array): string;
	/** 32-hex-char site id derived from a freshly generated identity SPKI. */
	deriveSiteId(spki: Uint8Array): string;
	/**
	 * Derive the 32-byte session key from a KEM shared secret and handshake
	 * transcript. A configured pre-shared key is appended to the shared secret
	 * as HKDF input keying material (`sharedSecret || psk`).
	 */
	deriveSessionKey(
		sharedSecret: Uint8Array,
		transcript: Uint8Array,
		psk?: Uint8Array | null,
	): Promise<Uint8Array>;
}

/** Copy into an ArrayBuffer-backed view, the shape WebCrypto's BufferSource accepts. */
export function bufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return new Uint8Array(bytes);
}

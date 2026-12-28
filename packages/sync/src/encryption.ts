import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";

/**
 * Encrypt plaintext with XChaCha20-Poly1305.
 * Generates a random 24-byte nonce. Returns ciphertext (includes 16-byte auth tag) and nonce.
 */
export function encryptBody(
	plaintext: Uint8Array,
	symmetricKey: Uint8Array,
): { ciphertext: Uint8Array; nonce: Uint8Array } {
	const nonce = crypto.getRandomValues(new Uint8Array(24));
	const cipher = xchacha20poly1305(symmetricKey, nonce);
	const ciphertext = cipher.encrypt(plaintext);
	return { ciphertext, nonce };
}

/**
 * Decrypt ciphertext with XChaCha20-Poly1305.
 * Ciphertext must include 16-byte auth tag appended by encrypt.
 * Throws on authentication failure (tampered/corrupted data).
 */
export function decryptBody(
	ciphertext: Uint8Array,
	nonce: Uint8Array,
	symmetricKey: Uint8Array,
): Uint8Array {
	const cipher = xchacha20poly1305(symmetricKey, nonce);
	// Sockets deliver Buffers. The cipher copies its input with Uint8Array.from, which walks a
	// Buffer element by element but copies a plain Uint8Array in bulk, so pass a plain view.
	return cipher.decrypt(
		new Uint8Array(ciphertext.buffer, ciphertext.byteOffset, ciphertext.byteLength),
	);
}

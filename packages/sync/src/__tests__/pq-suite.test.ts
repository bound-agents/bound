import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KeyringConfig } from "@bound/shared";
import { keyringSchema } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha512 } from "@noble/hashes/sha2.js";
import {
	encodeKeyringPublicKey,
	ensureKeypair,
	generateHostKeypair,
	loadKeypair,
	loadSuiteKeypair,
} from "../crypto.js";
import { KeyManager } from "../key-manager.js";
import { getCryptoSuite } from "../suites/index.js";
import { HKDF_INFO_PREFIX, HKDF_SALT } from "../suites/mlkem1024-mldsa87.js";
import { decodeFrame, encodeFrame, WsMessageType } from "../ws-frames.js";

const PSK_VECTOR_HEX = "0da2bdf6778555e724afd5afa205f63cfe95d6ba6424c5a62fba8f2fefbdeef4";

const pq = getCryptoSuite("mlkem1024-mldsa87");
const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "bound-pq-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) cleanupTmpDirSync(dir);
});

describe("mlkem1024-mldsa87 primitives", () => {
	it("ML-DSA-87 keys and signatures have the FIPS 204 sizes and round-trip", async () => {
		const pair = await pq.signature.generateKeypair();
		const spki = await pq.signature.exportPublicKey(pair.publicKey);
		const pkcs8 = await pq.signature.exportPrivateKey(pair.privateKey);
		expect(spki.length).toBe(2614);
		expect(pkcs8.length).toBe(54);
		const priv = await pq.signature.importPrivateKey(pkcs8);
		const pub = await pq.signature.importPublicKey(spki);
		const data = new TextEncoder().encode("transcript");
		const sig = await pq.signature.sign(priv, data);
		expect(sig.length).toBe(4627);
		expect(await pq.signature.verify(pub, sig, data)).toBe(true);
		const tampered = new Uint8Array(sig);
		tampered[100] ^= 1;
		expect(await pq.signature.verify(pub, tampered, data)).toBe(false);
		expect(await pq.signature.verify(pub, sig, new TextEncoder().encode("transcripT"))).toBe(false);
		expect(await pq.signature.verify(pub, sig.slice(0, 100), data)).toBe(false);
	});

	it("ML-KEM-1024 encapsulation round-trips with FIPS 203 sizes", async () => {
		const kem = pq.kem;
		if (!kem) throw new Error("expected a KEM");
		const { publicKey, privateKey } = await kem.generateKeypair();
		expect(publicKey.length).toBe(1568);
		const { sharedSecret, ciphertext } = await kem.encapsulate(publicKey);
		expect(sharedSecret.length).toBe(32);
		expect(ciphertext.length).toBe(1568);
		expect(Buffer.from(await kem.decapsulate(privateKey, ciphertext))).toEqual(
			Buffer.from(sharedSecret),
		);
		// A tampered ciphertext decapsulates (implicit rejection) to a different secret.
		const bad = new Uint8Array(ciphertext);
		bad[0] ^= 1;
		expect(Buffer.from(await kem.decapsulate(privateKey, bad))).not.toEqual(
			Buffer.from(sharedSecret),
		);
		await expect(kem.encapsulate(publicKey.slice(1))).rejects.toThrow();
	});

	it("session key is HKDF-SHA512(ss, 'bound', 'sync-v2' || suite || SHA-512(transcript))", async () => {
		const ss = Uint8Array.from({ length: 32 }, (_, i) => i);
		const transcript = new TextEncoder().encode("fixed transcript");
		const key = await pq.deriveSessionKey(ss, transcript);
		expect(key.length).toBe(32);
		const info = new Uint8Array([
			...HKDF_INFO_PREFIX,
			...new TextEncoder().encode("mlkem1024-mldsa87"),
			...sha512(transcript),
		]);
		// Independent implementation cross-check (@noble/hashes vs WebCrypto).
		expect(Buffer.from(key).toString("hex")).toBe(
			Buffer.from(hkdf(sha512, ss, HKDF_SALT, info, 32)).toString("hex"),
		);
		// Deterministic, and bound to the transcript.
		expect(await pq.deriveSessionKey(ss, transcript)).toEqual(key);
		expect(await pq.deriveSessionKey(ss, new TextEncoder().encode("other"))).not.toEqual(key);
	});

	it("PSK key schedule is HKDF-SHA512(ss || psk, 'bound', 'sync-v2' || suite || SHA-512(transcript))", async () => {
		const ss = Uint8Array.from({ length: 32 }, (_, i) => i);
		const psk = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
		const transcript = new TextEncoder().encode("fixed transcript");
		const key = await pq.deriveSessionKey(ss, transcript, psk);
		// Pinned vector: a change to the PSK key schedule must change this test.
		expect(Buffer.from(key).toString("hex")).toBe(PSK_VECTOR_HEX);
		const info = new Uint8Array([
			...HKDF_INFO_PREFIX,
			...new TextEncoder().encode("mlkem1024-mldsa87"),
			...sha512(transcript),
		]);
		const ikm = new Uint8Array([...ss, ...psk]);
		expect(Buffer.from(key).toString("hex")).toBe(
			Buffer.from(hkdf(sha512, ikm, HKDF_SALT, info, 32)).toString("hex"),
		);
		// A PSK changes the key for the same transcript; null and omitted are the no-PSK schedule.
		const noPsk = await pq.deriveSessionKey(ss, transcript);
		expect(noPsk).not.toEqual(key);
		expect(await pq.deriveSessionKey(ss, transcript, null)).toEqual(noPsk);
	});

	it("a frame recorded under a PSK session fails AEAD verification without the PSK, even with known ss", async () => {
		const ss = crypto.getRandomValues(new Uint8Array(32));
		const psk = crypto.getRandomValues(new Uint8Array(32));
		const transcript = crypto.getRandomValues(new Uint8Array(256));
		const sessionKey = await pq.deriveSessionKey(ss, transcript, psk);
		const recorded = encodeFrame(WsMessageType.CHANGELOG_ACK, { cursor: "secret" }, sessionKey);
		expect(decodeFrame(recorded, sessionKey).ok).toBe(true);
		// An adversary who recovers mlkem_ss (e.g. a future KEM break) but lacks the PSK:
		const withoutPsk = await pq.deriveSessionKey(ss, transcript);
		const attempt = decodeFrame(recorded, withoutPsk);
		expect(attempt.ok).toBe(false);
		const wrongPsk = await pq.deriveSessionKey(
			ss,
			transcript,
			crypto.getRandomValues(new Uint8Array(32)),
		);
		expect(decodeFrame(recorded, wrongPsk).ok).toBe(false);
	});

	it("fingerprint and site id use SHA-512 of the SPKI", async () => {
		const spki = new Uint8Array(2614).fill(7);
		const digest = Buffer.from(sha512(spki));
		expect(pq.fingerprint(spki)).toBe(digest.subarray(0, 8).toString("hex"));
		expect(pq.deriveSiteId(spki)).toBe(digest.subarray(0, 16).toString("hex"));
	});
});

describe("algorithm-tagged key files", () => {
	it("generates host.ml-dsa-87.key (0600 PKCS#8) and host.ml-dsa-87.pub (SPKI)", async () => {
		const dir = tempDir();
		const kp = await generateHostKeypair(dir, "ml-dsa-87");
		const keyPath = join(dir, "host.ml-dsa-87.key");
		const pubPath = join(dir, "host.ml-dsa-87.pub");
		expect(readFileSync(keyPath).length).toBe(54);
		expect(new Uint8Array(readFileSync(pubPath))).toEqual(kp.publicKeySpki);
		if (process.platform !== "win32") expect(statSync(keyPath).mode & 0o777).toBe(0o600);
		expect(existsSync(join(dir, "host.key"))).toBe(false);
		expect(kp.siteId).toBe(pq.deriveSiteId(kp.publicKeySpki));

		const loaded = await loadKeypair(dir, "ml-dsa-87");
		expect(loaded?.siteId).toBe(kp.siteId);
		await expect(generateHostKeypair(dir, "ml-dsa-87")).rejects.toThrow(/already exists/);
	});

	it("keeps the legacy host.key / host.pub pair for ed25519", async () => {
		const dir = tempDir();
		const kp = await ensureKeypair(dir);
		expect(kp.algorithm).toBe("ed25519");
		expect(readFileSync(join(dir, "host.pub"), "utf-8")).toBe(
			`ed25519:${encodeKeyringPublicKey(kp)}`,
		);
		expect((await ensureKeypair(dir)).siteId).toBe(kp.siteId);
	});

	it("loadSuiteKeypair fails closed without a staged ML-DSA-87 key and never reads host.key", async () => {
		const dir = tempDir();
		await ensureKeypair(dir); // only ed25519 present
		await expect(loadSuiteKeypair(dir, "mlkem1024-mldsa87")).rejects.toThrow(
			/requires a ml-dsa-87 host key/,
		);
		await generateHostKeypair(dir, "ml-dsa-87");
		const kp = await loadSuiteKeypair(dir, "mlkem1024-mldsa87");
		expect(kp.algorithm).toBe("ml-dsa-87");
	});
});

async function makeHost(dir: string) {
	const ed = await ensureKeypair(dir, "ed25519");
	const ml = await generateHostKeypair(dir, "ml-dsa-87");
	return { ed, ml, siteId: ed.siteId };
}

describe("KeyManager per suite", () => {
	it("ed25519-x25519 ignores staged ml-dsa-87 keys and keeps the static ECDH key", async () => {
		const a = await makeHost(tempDir());
		const b = await makeHost(tempDir());
		const legacy = keyringSchema.parse({
			hosts: {
				[a.siteId]: { public_key: `ed25519:${encodeKeyringPublicKey(a.ed)}`, url: "http://a" },
				[b.siteId]: { public_key: `ed25519:${encodeKeyringPublicKey(b.ed)}`, url: "http://b" },
			},
		});
		const staged = keyringSchema.parse({
			hosts: {
				[a.siteId]: {
					public_key: `ed25519:${encodeKeyringPublicKey(a.ed)}`,
					public_keys: { "ml-dsa-87": encodeKeyringPublicKey(a.ml) },
					url: "http://a",
				},
				[b.siteId]: {
					public_keys: {
						ed25519: encodeKeyringPublicKey(b.ed),
						"ml-dsa-87": encodeKeyringPublicKey(b.ml),
					},
					url: "http://b",
				},
			},
		});
		const kmLegacy = new KeyManager(a.ed, a.siteId);
		await kmLegacy.init(legacy);
		const kmStaged = new KeyManager(a.ed, a.siteId, "ed25519-x25519");
		await kmStaged.init(staged);
		expect(kmStaged.getSymmetricKey(b.siteId)).toEqual(kmLegacy.getSymmetricKey(b.siteId));
		expect(kmStaged.getFingerprint(b.siteId)).toBe(kmLegacy.getFingerprint(b.siteId));

		// Reloading a keyring that only adds staged keys keeps the same peer object.
		const before = kmLegacy.getSymmetricKey(b.siteId);
		kmLegacy.reloadKeyring(staged);
		expect(kmLegacy.getSymmetricKey(b.siteId)).toBe(before);
	});

	it("mlkem1024-mldsa87 loads ML-DSA-87 peer keys and has no static symmetric key", async () => {
		const a = await makeHost(tempDir());
		const b = await makeHost(tempDir());
		const keyring = keyringSchema.parse({
			hosts: {
				[a.siteId]: { public_keys: { "ml-dsa-87": encodeKeyringPublicKey(a.ml) }, url: "http://a" },
				[b.siteId]: { public_keys: { "ml-dsa-87": encodeKeyringPublicKey(b.ml) }, url: "http://b" },
			},
		});
		const km = new KeyManager(a.ml, a.siteId, "mlkem1024-mldsa87");
		await km.init(keyring);
		expect(km.getSymmetricKey(b.siteId)).toBeNull();
		expect(km.getPeerSigningKey(b.siteId)).toEqual(b.ml.publicKeySpki);
		expect(km.getFingerprint(b.siteId)).toBe(pq.fingerprint(b.ml.publicKeySpki));
		expect(km.getLocalFingerprint()).toBe(pq.fingerprint(a.ml.publicKeySpki));
	});

	it("mlkem1024-mldsa87 fails closed when a peer lacks an ml-dsa-87 key", async () => {
		const a = await makeHost(tempDir());
		const b = await makeHost(tempDir());
		const keyring: KeyringConfig = keyringSchema.parse({
			hosts: {
				[a.siteId]: { public_keys: { "ml-dsa-87": encodeKeyringPublicKey(a.ml) }, url: "http://a" },
				[b.siteId]: { public_key: `ed25519:${encodeKeyringPublicKey(b.ed)}`, url: "http://b" },
			},
		});
		const km = new KeyManager(a.ml, a.siteId, "mlkem1024-mldsa87");
		await expect(km.init(keyring)).rejects.toThrow(/has no ml-dsa-87 public key/);
	});

	it("mlkem1024-mldsa87 rejects an Ed25519 local key", async () => {
		const a = await makeHost(tempDir());
		const km = new KeyManager(a.ed, a.siteId, "mlkem1024-mldsa87");
		await expect(km.init({ hosts: {} })).rejects.toThrow(/requires a ml-dsa-87 host key/);
	});
});

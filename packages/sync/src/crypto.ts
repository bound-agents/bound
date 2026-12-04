import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CryptoSuiteId, SignatureAlgorithm } from "@bound/shared";
import { SUITE_SIGNATURE_ALGORITHM } from "@bound/shared";
import { CryptoHasher } from "bun";
import { getSignatureScheme, getSuiteForAlgorithm } from "./suites/index.js";

export async function generateKeypair(): Promise<{
	publicKey: CryptoKey;
	privateKey: CryptoKey;
}> {
	const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
	return {
		publicKey: keyPair.publicKey,
		privateKey: keyPair.privateKey,
	};
}

export async function exportPublicKey(key: CryptoKey): Promise<string> {
	const spkiBuffer = await crypto.subtle.exportKey("spki", key);
	const base64 = Buffer.from(spkiBuffer).toString("base64");
	return `ed25519:${base64}`;
}

export async function importPublicKey(encoded: string): Promise<CryptoKey> {
	if (!encoded.startsWith("ed25519:")) {
		throw new Error("Invalid public key format: must start with 'ed25519:'");
	}
	const base64 = encoded.slice("ed25519:".length);
	const spkiBuffer = Buffer.from(base64, "base64");
	return crypto.subtle.importKey("spki", spkiBuffer, "Ed25519", true, ["verify"]);
}

export async function importPrivateKey(bytes: Uint8Array): Promise<CryptoKey> {
	const buffer = Buffer.from(bytes);
	return crypto.subtle.importKey("pkcs8", buffer, "Ed25519", true, ["sign"]);
}

export async function deriveSiteId(publicKey: CryptoKey): Promise<string> {
	const spkiBuffer = await crypto.subtle.exportKey("spki", publicKey);
	const hasher = new CryptoHasher("sha256");
	hasher.update(spkiBuffer);
	const hashBytes = hasher.digest();
	const first16Bytes = hashBytes.slice(0, 16);
	return Buffer.from(first16Bytes).toString("hex");
}

/** A host identity keypair for one signature algorithm. */
export interface HostKeypair {
	algorithm: SignatureAlgorithm;
	publicKey: CryptoKey;
	privateKey: CryptoKey;
	/** SPKI DER of the public key, the bytes the keyring advertises in base64. */
	publicKeySpki: Uint8Array;
	/**
	 * Site id derived from this key. Only adopted when `host_meta` has no
	 * persisted site id yet; an established host keeps its site id across key
	 * and suite changes.
	 */
	siteId: string;
}

/**
 * Key file locations for `alg`. Every algorithm has tagged files
 * `host.<alg>.key` (PKCS#8, mode 0600) and `host.<alg>.pub` (SPKI DER).
 * Ed25519 additionally reads (and generates) the legacy `host.key` /
 * `host.pub` pair, whose `.pub` is the text `ed25519:<base64 SPKI>`.
 */
function keyFilePaths(
	dataDir: string,
	alg: SignatureAlgorithm,
): { tagged: { key: string; pub: string }; legacy: { key: string; pub: string } | null } {
	return {
		tagged: { key: join(dataDir, `host.${alg}.key`), pub: join(dataDir, `host.${alg}.pub`) },
		legacy:
			alg === "ed25519" ? { key: join(dataDir, "host.key"), pub: join(dataDir, "host.pub") } : null,
	};
}

async function buildHostKeypair(
	alg: SignatureAlgorithm,
	pkcs8: Uint8Array,
	spki: Uint8Array,
): Promise<HostKeypair> {
	const scheme = getSignatureScheme(alg);
	if (spki.length !== scheme.spkiLength) {
		throw new Error(
			`Invalid ${alg} public key: expected ${scheme.spkiLength}-byte SPKI, got ${spki.length}`,
		);
	}
	const [privateKey, publicKey] = await Promise.all([
		scheme.importPrivateKey(pkcs8),
		scheme.importPublicKey(spki),
	]);
	return {
		algorithm: alg,
		publicKey,
		privateKey,
		publicKeySpki: spki,
		siteId: getSuiteForAlgorithm(alg).deriveSiteId(spki),
	};
}

/** True when a keypair for `alg` exists on disk (tagged or, for Ed25519, legacy). */
function hasKeypair(dataDir: string, alg: SignatureAlgorithm): boolean {
	const { tagged, legacy } = keyFilePaths(dataDir, alg);
	if (existsSync(tagged.key) && existsSync(tagged.pub)) return true;
	return legacy !== null && existsSync(legacy.key) && existsSync(legacy.pub);
}

/** Load the keypair for `alg`, or null when none is on disk. Never generates. */
export async function loadKeypair(
	dataDir: string,
	alg: SignatureAlgorithm,
): Promise<HostKeypair | null> {
	const { tagged, legacy } = keyFilePaths(dataDir, alg);
	if (existsSync(tagged.key) && existsSync(tagged.pub)) {
		return buildHostKeypair(
			alg,
			new Uint8Array(readFileSync(tagged.key)),
			new Uint8Array(readFileSync(tagged.pub)),
		);
	}
	if (legacy && existsSync(legacy.key) && existsSync(legacy.pub)) {
		const encoded = readFileSync(legacy.pub, "utf-8").trim();
		if (!encoded.startsWith("ed25519:")) {
			throw new Error(`Invalid public key format in ${legacy.pub}: must start with 'ed25519:'`);
		}
		const spki = new Uint8Array(Buffer.from(encoded.slice("ed25519:".length), "base64"));
		return buildHostKeypair(alg, new Uint8Array(readFileSync(legacy.key)), spki);
	}
	return null;
}

/**
 * Generate and persist a fresh keypair for `alg`. Refuses to overwrite an
 * existing keypair: replacing an identity key is an operator decision that
 * also requires updating every peer's keyring.
 */
export async function generateHostKeypair(
	dataDir: string,
	alg: SignatureAlgorithm,
): Promise<HostKeypair> {
	if (hasKeypair(dataDir, alg)) {
		throw new Error(`A ${alg} keypair already exists in ${dataDir}`);
	}
	const scheme = getSignatureScheme(alg);
	const pair = await scheme.generateKeypair();
	const [pkcs8, spki] = await Promise.all([
		scheme.exportPrivateKey(pair.privateKey),
		scheme.exportPublicKey(pair.publicKey),
	]);
	mkdirSync(dataDir, { recursive: true });
	const { tagged, legacy } = keyFilePaths(dataDir, alg);
	if (legacy) {
		writeFileSync(legacy.key, pkcs8, { mode: 0o600 });
		writeFileSync(legacy.pub, `ed25519:${Buffer.from(spki).toString("base64")}`, "utf-8");
	} else {
		writeFileSync(tagged.key, pkcs8, { mode: 0o600 });
		writeFileSync(tagged.pub, spki);
	}
	return buildHostKeypair(alg, pkcs8, spki);
}

/** Load the keypair for `alg`, generating it on first use. Defaults to Ed25519. */
export async function ensureKeypair(
	dataDir: string,
	alg: SignatureAlgorithm = "ed25519",
): Promise<HostKeypair> {
	return (await loadKeypair(dataDir, alg)) ?? generateHostKeypair(dataDir, alg);
}

/** The value a peer's `keyring.json` lists under `public_keys.<alg>`: base64 SPKI. */
export function encodeKeyringPublicKey(keypair: Pick<HostKeypair, "publicKeySpki">): string {
	return Buffer.from(keypair.publicKeySpki).toString("base64");
}

/**
 * The host keypair for a boot-time crypto suite. ed25519-x25519 generates its
 * key on first boot. Handshake suites fail closed: their key must be staged
 * beforehand (`boundctl keygen --alg <alg>`), and no other key file is read.
 */
export async function loadSuiteKeypair(
	dataDir: string,
	suiteId: CryptoSuiteId,
): Promise<HostKeypair> {
	const alg = SUITE_SIGNATURE_ALGORITHM[suiteId];
	if (suiteId === "ed25519-x25519") return ensureKeypair(dataDir, alg);
	const keypair = await loadKeypair(dataDir, alg);
	if (!keypair) {
		throw new Error(
			`Crypto suite ${suiteId} requires a ${alg} host key in ${dataDir} (host.${alg}.key / host.${alg}.pub). Run \`boundctl keygen --alg ${alg}\` first.`,
		);
	}
	return keypair;
}

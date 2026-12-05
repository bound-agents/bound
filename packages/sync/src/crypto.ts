import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CryptoSuiteId, SignatureAlgorithm } from "@bound/shared";
import { DEFAULT_CRYPTO_SUITE, SUITE_SIGNATURE_ALGORITHM } from "@bound/shared";
import { getSignatureScheme, getSuiteForAlgorithm } from "./suites/index.js";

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
	 * changes.
	 */
	siteId: string;
}

/**
 * Key file locations for `alg`: `host.<alg>.key` (PKCS#8, mode 0600) and
 * `host.<alg>.pub` (SPKI DER). No other key file is ever read.
 */
function keyFilePaths(dataDir: string, alg: SignatureAlgorithm): { key: string; pub: string } {
	return { key: join(dataDir, `host.${alg}.key`), pub: join(dataDir, `host.${alg}.pub`) };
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

/** Load the keypair for `alg`, or null when none is on disk. Never generates. */
export async function loadKeypair(
	dataDir: string,
	alg: SignatureAlgorithm,
): Promise<HostKeypair | null> {
	const paths = keyFilePaths(dataDir, alg);
	if (!existsSync(paths.key) || !existsSync(paths.pub)) return null;
	return buildHostKeypair(
		alg,
		new Uint8Array(readFileSync(paths.key)),
		new Uint8Array(readFileSync(paths.pub)),
	);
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
	const paths = keyFilePaths(dataDir, alg);
	if (existsSync(paths.key) && existsSync(paths.pub)) {
		throw new Error(`A ${alg} keypair already exists in ${dataDir}`);
	}
	const scheme = getSignatureScheme(alg);
	const pair = await scheme.generateKeypair();
	const [pkcs8, spki] = await Promise.all([
		scheme.exportPrivateKey(pair.privateKey),
		scheme.exportPublicKey(pair.publicKey),
	]);
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(paths.key, pkcs8, { mode: 0o600 });
	writeFileSync(paths.pub, spki);
	return buildHostKeypair(alg, pkcs8, spki);
}

/** Load the keypair for `alg`, generating it on first use. Defaults to ML-DSA-87. */
export async function ensureKeypair(
	dataDir: string,
	alg: SignatureAlgorithm = SUITE_SIGNATURE_ALGORITHM[DEFAULT_CRYPTO_SUITE],
): Promise<HostKeypair> {
	return (await loadKeypair(dataDir, alg)) ?? generateHostKeypair(dataDir, alg);
}

/** The value a peer's `keyring.json` lists under `public_keys.<alg>`: base64 SPKI. */
export function encodeKeyringPublicKey(keypair: Pick<HostKeypair, "publicKeySpki">): string {
	return Buffer.from(keypair.publicKeySpki).toString("base64");
}

/**
 * The host keypair for the boot-time crypto suite: `host.<alg>.key` /
 * `host.<alg>.pub` for the suite's signature algorithm, generated on first
 * boot. No other key file in the data directory is read.
 */
export async function loadSuiteKeypair(
	dataDir: string,
	suiteId: CryptoSuiteId,
): Promise<HostKeypair> {
	return ensureKeypair(dataDir, SUITE_SIGNATURE_ALGORITHM[suiteId]);
}

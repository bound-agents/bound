import type { CryptoSuiteId, KeyringConfig, SignatureAlgorithm } from "@bound/shared";
import { DEFAULT_CRYPTO_SUITE, resolveKeyringPublicKey } from "@bound/shared";
import {
	deriveSharedSecret,
	ed25519ToX25519Private,
	ed25519ToX25519Public,
	extractRawEd25519Keys,
} from "./encryption.js";
import { type CryptoSuite, getCryptoSuite } from "./suites/index.js";

interface PeerCrypto {
	/** Static per-peer key (ed25519-x25519); null on handshake suites, whose keys are per connection. */
	symmetricKey: Uint8Array | null;
	fingerprint: string;
	/** The peer's identity SPKI for the booted suite's signature algorithm. */
	signingKeySpki: Uint8Array;
}

/** Local identity keypair. `algorithm`/`publicKeySpki` are filled by `ensureKeypair`/`loadKeypair`. */
interface LocalKeypair {
	publicKey: CryptoKey;
	privateKey: CryptoKey;
	algorithm?: SignatureAlgorithm;
	publicKeySpki?: Uint8Array;
}

/**
 * Per-peer key material for the booted crypto suite. Reads only the keyring
 * entries for that suite's signature algorithm, so keys for another suite can
 * be staged in keyring.json (and reloaded on SIGHUP) without touching live sync.
 */
export class KeyManager {
	private readonly cryptoSuite: CryptoSuite;
	private localX25519Priv: Uint8Array | null = null;
	private localFingerprint: string | null = null;
	private peers: Map<string, PeerCrypto> = new Map();
	/** Per-peer pre-shared keys mixed into the handshake key schedule (#403). */
	private psks: Map<string, Uint8Array> = new Map();

	constructor(
		private readonly localKeypair: LocalKeypair,
		private readonly siteId: string,
		suiteId: CryptoSuiteId = DEFAULT_CRYPTO_SUITE,
	) {
		this.cryptoSuite = getCryptoSuite(suiteId);
	}

	/** The crypto suite this process booted with. */
	get suite(): CryptoSuite {
		return this.cryptoSuite;
	}

	/**
	 * Initialize local key material, then load every keyring peer.
	 * Throws when the local key or any peer key for the booted suite is missing
	 * or malformed (caller treats this as FATAL per R-SE19). The handshake suite
	 * never touches Ed25519 or X25519 material.
	 */
	async init(keyring: KeyringConfig): Promise<void> {
		const suite = this.cryptoSuite;
		const alg = suite.signature.algorithm;
		if (this.localKeypair.algorithm && this.localKeypair.algorithm !== alg) {
			throw new Error(
				`Crypto suite ${suite.id} requires a ${alg} host key, got ${this.localKeypair.algorithm}`,
			);
		}

		const localSpki =
			this.localKeypair.publicKeySpki ??
			(await suite.signature.exportPublicKey(this.localKeypair.publicKey));
		if (suite.kem === null) {
			const { privRaw } = await extractRawEd25519Keys(this.localKeypair);
			this.localX25519Priv = ed25519ToX25519Private(privRaw);
		}
		this.localFingerprint = suite.fingerprint(localSpki);

		this.peers = this.buildPeers(keyring, new Map());
	}

	getSymmetricKey(siteId: string): Uint8Array | null {
		return this.peers.get(siteId)?.symmetricKey ?? null;
	}

	getFingerprint(siteId: string): string | null {
		return this.peers.get(siteId)?.fingerprint ?? null;
	}

	/** The peer's identity SPKI for the booted suite, or null for an unknown peer. */
	getPeerSigningKey(siteId: string): Uint8Array | null {
		return this.peers.get(siteId)?.signingKeySpki ?? null;
	}

	/** The local identity signing key (handshake suites sign their handshake with it). */
	getLocalPrivateKey(): CryptoKey {
		return this.localKeypair.privateKey;
	}

	/** This host's site id (the keyring entry skipped as self). */
	getLocalSiteId(): string {
		return this.siteId;
	}

	getLocalFingerprint(): string {
		if (!this.localFingerprint) {
			throw new Error("KeyManager not initialized");
		}
		return this.localFingerprint;
	}

	/** The pre-shared key configured for `siteId`, or null when none is. */
	getPsk(siteId: string): Uint8Array | null {
		return this.psks.get(siteId) ?? null;
	}

	/**
	 * Replace the pre-shared key set. Returns the site ids whose key was added,
	 * removed, or changed, so callers can drop sessions keyed under the old value.
	 */
	setPsks(psks: ReadonlyMap<string, Uint8Array>): string[] {
		const changed = new Set<string>();
		for (const [siteId, oldKey] of this.psks) {
			const newKey = psks.get(siteId);
			if (!newKey || !Buffer.from(newKey).equals(Buffer.from(oldKey))) changed.add(siteId);
		}
		for (const siteId of psks.keys()) {
			if (!this.psks.has(siteId)) changed.add(siteId);
		}
		this.psks = new Map(Array.from(psks, ([siteId, key]) => [siteId, new Uint8Array(key)]));
		return [...changed];
	}

	/**
	 * Reload keyring: evict removed peers, load new/changed peers, and keep
	 * unchanged peers (same fingerprint = same key, no recomputation). Entries
	 * for other suites' algorithms are ignored. Throws, leaving the current
	 * peers in place, when a peer lacks a valid key for the booted suite.
	 */
	reloadKeyring(newKeyring: KeyringConfig): void {
		if (!this.localFingerprint) {
			throw new Error("KeyManager not initialized");
		}
		const oldByFingerprint = new Map<string, PeerCrypto>();
		for (const peer of this.peers.values()) {
			oldByFingerprint.set(peer.fingerprint, peer);
		}
		this.peers = this.buildPeers(newKeyring, oldByFingerprint);
	}

	private buildPeers(
		keyring: KeyringConfig,
		reuse: Map<string, PeerCrypto>,
	): Map<string, PeerCrypto> {
		const suite = this.cryptoSuite;
		const alg = suite.signature.algorithm;
		const peers = new Map<string, PeerCrypto>();

		for (const [hostName, hostConfig] of Object.entries(keyring.hosts)) {
			if (hostName === this.siteId) continue;

			const encoded = resolveKeyringPublicKey(hostConfig, alg);
			if (!encoded) {
				throw new Error(
					`Keyring host '${hostName}' has no ${alg} public key, required by crypto suite ${suite.id}`,
				);
			}
			const spki = new Uint8Array(Buffer.from(encoded, "base64"));
			if (spki.length !== suite.signature.spkiLength) {
				throw new Error(
					`Keyring host '${hostName}' ${alg} key is ${spki.length} bytes, expected ${suite.signature.spkiLength}-byte SPKI`,
				);
			}

			const fingerprint = suite.fingerprint(spki);
			const existing = reuse.get(fingerprint);
			if (existing) {
				peers.set(hostName, existing);
				continue;
			}

			let symmetricKey: Uint8Array | null = null;
			if (suite.kem === null) {
				if (!this.localX25519Priv) throw new Error("KeyManager not initialized");
				// SPKI for Ed25519 is a 12-byte header followed by the 32-byte point.
				const peerX25519Pub = ed25519ToX25519Public(spki.slice(-32));
				symmetricKey = deriveSharedSecret(this.localX25519Priv, peerX25519Pub);
			}
			peers.set(hostName, { symmetricKey, fingerprint, signingKeySpki: spki });
		}
		return peers;
	}
}

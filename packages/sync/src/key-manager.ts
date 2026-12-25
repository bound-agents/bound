import type { CryptoSuiteId, KeyringConfig, SignatureAlgorithm } from "@bound/shared";
import { DEFAULT_CRYPTO_SUITE, resolveKeyringPublicKey } from "@bound/shared";
import { type CryptoSuite, getCryptoSuite } from "./suites/index.js";

interface PeerCrypto {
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
	private localFingerprint: string | null = null;
	private peers: Map<string, PeerCrypto> = new Map();
	/** Per-peer pre-shared keys mixed into the handshake key schedule (#403). */
	private psks: Map<string, Uint8Array> = new Map();
	private credentialListeners = new Map<string, Set<() => void>>();

	/** Recovery attempts subscribe only while they own a receipt or a worker. */
	onPeerCredentialsChanged(siteId: string, listener: () => void): () => void {
		let listeners = this.credentialListeners.get(siteId);
		if (!listeners) {
			listeners = new Set();
			this.credentialListeners.set(siteId, listeners);
		}
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) this.credentialListeners.delete(siteId);
		};
	}

	private notifyCredentialsChanged(changed: Iterable<string>): void {
		for (const id of changed) {
			for (const listener of this.credentialListeners.get(id) ?? []) listener();
		}
	}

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
	 * or malformed (caller treats this as FATAL per R-SE19).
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
		this.localFingerprint = suite.fingerprint(localSpki);

		this.peers = await this.buildPeers(keyring, new Map());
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

	/** Site ids that have a pre-shared key configured, sorted. Never exposes key material. */
	getPskPeerIds(): string[] {
		return [...this.psks.keys()].sort();
	}

	/**
	 * Replace the pre-shared key set. Returns the site ids whose key was added,
	 * removed, or changed, so callers can drop sessions keyed under the old value.
	 */
	setPsks(psks: ReadonlyMap<string, Uint8Array>): string[] {
		const changed = new Set(this.psks.keys());
		const next = new Map<string, Uint8Array>();
		for (const [siteId, key] of psks) {
			const previous = this.psks.get(siteId);
			if (previous && Buffer.from(key).equals(previous)) {
				changed.delete(siteId);
				next.set(siteId, previous);
			} else {
				changed.add(siteId);
				next.set(siteId, new Uint8Array(key));
			}
		}
		this.psks = next;
		this.notifyCredentialsChanged(changed);
		return [...changed];
	}

	/** Validate before swapping the keyring. Return peers whose installed key changed or was removed. */
	async reloadKeyring(newKeyring: KeyringConfig): Promise<string[]> {
		if (!this.localFingerprint) {
			throw new Error("KeyManager not initialized");
		}
		const previous = this.peers;
		const next = await this.buildPeers(newKeyring, previous);
		this.peers = next;
		const changed = [...previous.keys()].filter(
			(siteId) => previous.get(siteId) !== next.get(siteId),
		);
		this.notifyCredentialsChanged(changed);
		return changed;
	}

	private async buildPeers(
		keyring: KeyringConfig,
		reuse: Map<string, PeerCrypto>,
	): Promise<Map<string, PeerCrypto>> {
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

			const existing = reuse.get(hostName);
			if (existing && Buffer.from(spki).equals(existing.signingKeySpki)) {
				peers.set(hostName, existing);
				continue;
			}
			try {
				await suite.signature.importPublicKey(spki);
			} catch {
				throw new Error(`Keyring host '${hostName}' has an invalid ${alg} SPKI`);
			}
			peers.set(hostName, { fingerprint: suite.fingerprint(spki), signingKeySpki: spki });
		}
		return peers;
	}
}

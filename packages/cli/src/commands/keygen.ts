import {
	DEFAULT_CRYPTO_SUITE,
	SIGNATURE_ALGORITHMS,
	type SignatureAlgorithm,
	SUITE_SIGNATURE_ALGORITHM,
} from "@bound/shared";
import {
	encodeKeyringPublicKey,
	generateHostKeypair,
	generateLocalPsk,
	LOCAL_PSK_FILE,
	loadKeypair,
} from "@bound/sync";
import { resolveDataDir } from "../lib/db";
import { PSK_ENABLE_HINT } from "./sync-status";

export interface KeygenArgs {
	/** Signature algorithm to generate (default ml-dsa-87). */
	alg?: string;
	/** Generate the spoke's sync pre-shared key (`host.psk`) instead of a keypair. */
	psk?: boolean;
	configDir?: string;
}

function parseAlgorithm(alg: string | undefined): SignatureAlgorithm {
	const value = alg ?? SUITE_SIGNATURE_ALGORITHM[DEFAULT_CRYPTO_SUITE];
	if (!(SIGNATURE_ALGORITHMS as readonly string[]).includes(value)) {
		throw new Error(
			`Unknown --alg '${value}'. Supported algorithms: ${SIGNATURE_ALGORITHMS.join(", ")}`,
		);
	}
	return value as SignatureAlgorithm;
}

function printKeyringEntry(alg: SignatureAlgorithm, publicKey: string): void {
	console.log(`Add this under keyring.json hosts.<site_id>.public_keys on every peer:`);
	console.log(JSON.stringify({ [alg]: publicKey }, null, 2));
}

/**
 * With `psk`, generate the spoke's 32-byte sync pre-shared key
 * (`<data_dir>/host.psk`, mode 0600) and print it once for the hub's config.{js,json} psk section.
 * Otherwise stage a host identity keypair for `alg` (`host.<alg>.key` /
 * `host.<alg>.pub`) without touching the running process, then print the
 * base64 SPKI for peers' keyrings. Refuses to overwrite an existing keypair.
 */
export async function runKeygen(args: KeygenArgs): Promise<void> {
	const dataDir = resolveDataDir(args.configDir);
	if (args.psk) {
		if (args.alg !== undefined) throw new Error("--psk and --alg are mutually exclusive");
		const encoded = generateLocalPsk(dataDir);
		console.log(`Generated ${LOCAL_PSK_FILE} (mode 0600) in ${dataDir}`);
		console.log("Add this under psk.peers.<this host's site_id> in the hub's config.{js,json}:");
		console.log(encoded);
		console.log(
			"PSK policy: both ends must hold the same key. Until the hub lists it, handshakes with the hub fail (no unkeyed fallback).",
		);
		console.log(
			"Next: run `boundctl config reload psk` on both hosts, then confirm the PSK column reads `yes` in `boundctl sync-status`.",
		);
		return;
	}
	const alg = parseAlgorithm(args.alg);
	const keypair = await generateHostKeypair(dataDir, alg);
	console.log(`Generated ${alg} host keypair in ${dataDir}`);
	printKeyringEntry(alg, encodeKeyringPublicKey(keypair));
	console.log(
		`Sync crypto suite: ${DEFAULT_CRYPTO_SUITE}. Pre-shared key: optional, off unless configured. To enable: ${PSK_ENABLE_HINT}.`,
	);
}

/** Print the base64 SPKI public key of the staged `alg` keypair. */
export async function runPubkey(args: KeygenArgs): Promise<void> {
	const alg = parseAlgorithm(args.alg);
	const dataDir = resolveDataDir(args.configDir);
	const keypair = await loadKeypair(dataDir, alg);
	if (!keypair) {
		throw new Error(`No ${alg} keypair in ${dataDir}. Run \`boundctl keygen --alg ${alg}\` first.`);
	}
	console.log(encodeKeyringPublicKey(keypair));
}

import { SIGNATURE_ALGORITHMS, type SignatureAlgorithm } from "@bound/shared";
import { encodeKeyringPublicKey, generateHostKeypair, loadKeypair } from "@bound/sync";
import { resolveDataDir } from "../lib/db";

export interface KeygenArgs {
	/** Signature algorithm to generate (default ed25519). */
	alg?: string;
	configDir?: string;
}

function parseAlgorithm(alg: string | undefined): SignatureAlgorithm {
	const value = alg ?? "ed25519";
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
 * Stage a host identity keypair for `alg` (`host.<alg>.key` / `host.<alg>.pub`,
 * or the legacy `host.key` / `host.pub` for ed25519) without touching the
 * running suite, then print the base64 SPKI for peers' keyrings. Refuses to
 * overwrite an existing keypair.
 */
export async function runKeygen(args: KeygenArgs): Promise<void> {
	const alg = parseAlgorithm(args.alg);
	const dataDir = resolveDataDir(args.configDir);
	const keypair = await generateHostKeypair(dataDir, alg);
	console.log(`Generated ${alg} host keypair in ${dataDir}`);
	printKeyringEntry(alg, encodeKeyringPublicKey(keypair));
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

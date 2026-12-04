import type { CryptoSuiteId, SignatureAlgorithm } from "@bound/shared";
import { ed25519X25519Suite } from "./ed25519-x25519.js";
import { mlkem1024Mldsa87Suite } from "./mlkem1024-mldsa87.js";
import type { CryptoSuite, SignatureScheme } from "./types.js";

const SUITES: Record<CryptoSuiteId, CryptoSuite> = {
	"ed25519-x25519": ed25519X25519Suite,
	"mlkem1024-mldsa87": mlkem1024Mldsa87Suite,
};

export function getCryptoSuite(id: CryptoSuiteId): CryptoSuite {
	return SUITES[id];
}

/** The suite whose identity keys use `alg` (each algorithm belongs to exactly one suite). */
export function getSuiteForAlgorithm(alg: SignatureAlgorithm): CryptoSuite {
	const suite = Object.values(SUITES).find((s) => s.signature.algorithm === alg);
	if (!suite) throw new Error(`No crypto suite uses signature algorithm '${alg}'`);
	return suite;
}

export function getSignatureScheme(alg: SignatureAlgorithm): SignatureScheme {
	return getSuiteForAlgorithm(alg).signature;
}

export type { CryptoSuite } from "./types.js";

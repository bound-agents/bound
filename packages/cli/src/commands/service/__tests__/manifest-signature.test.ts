import { describe, expect, it } from "bun:test";
import { verifyManifestSignature } from "../manifest-signature";

const ML_DSA_87 = { name: "ML-DSA-87" } as unknown as AlgorithmIdentifier;

async function keypair(): Promise<{
	publicKey: string;
	sign: (data: Uint8Array) => Promise<Uint8Array>;
}> {
	const pair = (await crypto.subtle.generateKey(ML_DSA_87, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
	return {
		publicKey: Buffer.from(spki).toString("base64"),
		sign: async (data) =>
			new Uint8Array(await crypto.subtle.sign(ML_DSA_87, pair.privateKey, data.slice().buffer)),
	};
}

const SUMS = new TextEncoder().encode(`${"a".repeat(64)}  bound-linux-amd64\n`);

describe("verifyManifestSignature (ML-DSA-87)", () => {
	it("accepts a raw and a base64 detached signature over the exact SHA256SUMS bytes", async () => {
		const key = await keypair();
		const sig = await key.sign(SUMS);
		expect((await verifyManifestSignature(SUMS, sig, key.publicKey)).ok).toBe(true);
		const b64 = new TextEncoder().encode(`${Buffer.from(sig).toString("base64")}\n`);
		expect((await verifyManifestSignature(SUMS, b64, key.publicKey)).ok).toBe(true);
	});

	it("rejects a tampered manifest, a tampered signature, and another key", async () => {
		const key = await keypair();
		const other = await keypair();
		const sig = await key.sign(SUMS);
		const tampered = SUMS.slice();
		tampered[0] = "b".charCodeAt(0);
		const tamperedResult = await verifyManifestSignature(tampered, sig, key.publicKey);
		expect(tamperedResult).toEqual({
			ok: false,
			error: "SHA256SUMS signature does not verify against signing_public_key",
		});
		const badSig = sig.slice();
		badSig[10] = (badSig[10] ?? 0) ^ 0xff;
		expect((await verifyManifestSignature(SUMS, badSig, key.publicKey)).ok).toBe(false);
		expect((await verifyManifestSignature(SUMS, sig, other.publicKey)).ok).toBe(false);
	});

	it("rejects a malformed public key", async () => {
		const result = await verifyManifestSignature(SUMS, new Uint8Array(10), "not base64!");
		expect(result.ok).toBe(false);
		const notSpki = await verifyManifestSignature(SUMS, new Uint8Array(10), "AAAA");
		expect(notSpki.ok).toBe(false);
	});
});

it("does not include adjoining bytes in a Buffer view of the manifest", async () => {
	const key = await keypair();
	const sig = await key.sign(SUMS);
	const view = Buffer.concat([Buffer.from([0]), SUMS]).subarray(1);
	expect((await verifyManifestSignature(view, sig, key.publicKey)).ok).toBe(true);
});

it("accepts a base64 signature split by a physical line break", async () => {
	const key = await keypair();
	const sig = Buffer.from(await key.sign(SUMS)).toString("base64");
	const wrapped = new TextEncoder().encode(`${sig.slice(0, 76)}\n${sig.slice(76)}`);
	expect((await verifyManifestSignature(SUMS, wrapped, key.publicKey)).ok).toBe(true);
});

import { expect, it } from "bun:test";
import fc from "fast-check";
import { verifyManifestSignature } from "../manifest-signature";

const algorithm = { name: "ML-DSA-87" };
const rawBytes = (bytes: Uint8Array, buffer: boolean): Uint8Array => {
	const framed = Buffer.concat([Buffer.from([0xa5]), bytes, Buffer.from([0x5a])]);
	return (buffer ? framed : Uint8Array.from(framed)).subarray(1, -1);
};

it("verifies exact byte views in raw, single-line and wrapped base64 encodings", async () => {
	const { publicKey, privateKey } = (await crypto.subtle.generateKey(algorithm, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const spki = Buffer.from(await crypto.subtle.exportKey("spki", publicKey)).toString("base64");
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ maxLength: 192 }),
			fc.boolean(),
			fc.constantFrom("raw", "base64", "wrapped"),
			fc.constantFrom("\n", "\r\n"),
			fc.nat(),
			async (bytes, buffer, encoding, newline, position) => {
				const sig = new Uint8Array(
					await crypto.subtle.sign(algorithm, privateKey, Uint8Array.from(bytes)),
				);
				const encode = (s: Uint8Array) => {
					if (encoding === "raw") return rawBytes(s, buffer);
					const base64 = Buffer.from(s).toString("base64");
					return rawBytes(
						Buffer.from(
							encoding === "wrapped"
								? `${base64.match(/.{1,76}/g)?.join(newline)}${newline}`
								: base64,
						),
						buffer,
					);
				};
				const manifest = rawBytes(bytes, buffer);
				expect((await verifyManifestSignature(manifest, encode(sig), spki)).ok).toBe(true);
				expect(
					(
						await verifyManifestSignature(
							rawBytes(Uint8Array.from([...bytes, 0]), buffer),
							encode(sig),
							spki,
						)
					).ok,
				).toBe(false);
				const tampered = Uint8Array.from(sig);
				const offset = position % tampered.length;
				tampered[offset] = (tampered[offset] ?? 0) ^ 1;
				expect((await verifyManifestSignature(manifest, encode(tampered), spki)).ok).toBe(false);
			},
		),
		{ numRuns: 36 },
	);
});

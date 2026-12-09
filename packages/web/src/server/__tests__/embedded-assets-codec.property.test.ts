import { expect, it } from "bun:test";
import { deflateRawSync } from "node:zlib";
import fc from "fast-check";
import { decodeAssetContent, encodeAssetContent } from "../embedded-assets-codec";

const assets = fc.oneof(
	fc.string({ unit: "binary", maxLength: 96 }).filter((s) => s.isWellFormed()),
	fc
		.array(fc.constantFrom("", "0", "-1", "__proto__", "[]:=,/", "\u0000", "🚆", "é"), {
			maxLength: 32,
		})
		.map((parts) => parts.join("")),
);

// RFC 1952 member with raw DEFLATE, explicit CRC32/ISIZE and optional FNAME.
// Neither the production encoder nor gzipSync supplies the framing for this oracle.
function member(text: string, named: boolean): Buffer {
	const bytes = Buffer.from(text);
	const header = Buffer.from([0x1f, 0x8b, 8, named ? 8 : 0, 0, 0, 0, 0, 0, 255]);
	const trailer = Buffer.alloc(8);
	trailer.writeUInt32LE(Bun.hash.crc32(bytes), 0);
	trailer.writeUInt32LE(bytes.length, 4);
	return Buffer.concat([
		header,
		named ? Buffer.from("asset.js\0") : Buffer.alloc(0),
		deflateRawSync(bytes),
		trailer,
	]);
}

it("round-trips UTF-8 and decodes a separately framed gzip member", () => {
	fc.assert(
		fc.property(assets, fc.boolean(), (text, named) => {
			const encoded = encodeAssetContent(text);
			const bytes = Buffer.from(encoded, "base64");
			expect(encoded).toBe(bytes.toString("base64"));
			expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0x1f, 0x8b, 8]));
			expect(bytes.readUInt32LE(bytes.length - 4)).toBe(Buffer.byteLength(text));
			expect(decodeAssetContent(encoded)).toBe(text);
			expect(decodeAssetContent(member(text, named).toString("base64"))).toBe(text);
		}),
		{ numRuns: 100 },
	);
});

it("rejects partial members and damaged checksums without poisoning the next decode", () => {
	fc.assert(
		fc.property(assets, fc.boolean(), fc.nat(512), (text, named, cut) => {
			const bytes = member(text, named);
			const corrupt = Buffer.from(bytes);
			corrupt[corrupt.length - 8] ^= 1;
			for (const invalid of [
				bytes.subarray(0, cut % bytes.length),
				bytes.subarray(0, -1),
				corrupt,
			]) {
				expect(() => decodeAssetContent(invalid.toString("base64"))).toThrow();
				expect(decodeAssetContent(bytes.toString("base64"))).toBe(text);
			}
		}),
		{ numRuns: 100 },
	);
});

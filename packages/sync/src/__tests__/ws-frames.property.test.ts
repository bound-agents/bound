import { expect, it } from "bun:test";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import fc from "fast-check";
import { decodeFrame, encodeFrame, isSpoolFrameByte, WsMessageType } from "../ws-frames.js";

const token = fc.constantFrom("0", "1", "-1", "", "__proto__", "a:b|c", 'é😀\\"\n');
const list = fc.array(token, { maxLength: 5 });
const key = new Uint8Array(32).fill(42);
const text = new TextEncoder();
const nonceArb = fc.uint8Array({ minLength: 24, maxLength: 24 });

// Wire-side oracle: assemble offsets independently of encodeFrame.
function rawFrame(type: number, nonce: Uint8Array, json: string): Uint8Array {
	const body = xchacha20poly1305(key, nonce).encrypt(text.encode(json));
	return Uint8Array.of(type, ...nonce, ...body);
}

it("decodes raw JSON frame traces, including error recovery and every truncated prefix", () => {
	const step = fc.oneof(
		fc.record({ kind: fc.constant("valid" as const), ids: list }),
		fc.record({ kind: fc.constant("truncate" as const), ids: list }),
		fc.constant({ kind: "missing" as const }),
		fc.constant({ kind: "non-json" as const }),
		fc.constant({ kind: "unknown" as const }),
	);
	fc.assert(
		fc.property(nonceArb, fc.array(step, { minLength: 3, maxLength: 12 }), (nonce, trace) => {
			for (const [index, op] of trace.entries()) {
				// Unique nonce for each frame within the trace.
				const iv = nonce.slice();
				iv[0] ^= index;
				if (op.kind === "valid" || op.kind === "truncate") {
					const payload = { ids: op.ids };
					const frame = rawFrame(0x05, iv, JSON.stringify(payload));
					if (op.kind === "truncate") {
						for (let size = 0; size < frame.length; size++) {
							expect(decodeFrame(frame.subarray(0, size), key)).toEqual({
								ok: false,
								error: size < 1 + 24 + 16 ? "frame_too_short" : "decryption_failed",
							});
						}
					}
					const padded = Uint8Array.of(0xff, ...frame, 0xff);
					expect(decodeFrame(padded.subarray(1, -1), key)).toEqual({
						ok: true,
						value: { type: WsMessageType.RELAY_ACK, payload },
					});
				} else {
					const frame = rawFrame(
						op.kind === "unknown" ? 0x7e : 0x05,
						iv,
						op.kind === "non-json" ? "{" : "{}",
					);
					expect(decodeFrame(frame, key)).toEqual({
						ok: false,
						error: op.kind === "unknown" ? "unknown_type" : "invalid_payload",
					});
				}
			}
		}),
		{ numRuns: 70 },
	);
});

it("encodes byte-sized headers and a JSON body with empty arrays overriding nonempty defaults", () => {
	fc.assert(
		fc.property(fc.array(token, { minLength: 1, maxLength: 5 }), list, (defaults, override) => {
			for (const tables of [override, []]) {
				const payload = { ...{ tables: defaults }, ...{ tables } };
				const frame = encodeFrame(WsMessageType.CONSISTENCY_REQUEST, payload, key);
				const encoded = text.encode(JSON.stringify({ tables }));
				expect(frame[0]).toBe(0x20);
				expect(frame.length).toBe(1 + 24 + encoded.length + 16);
				expect(xchacha20poly1305(key, frame.subarray(1, 25)).decrypt(frame.subarray(25))).toEqual(
					encoded,
				);
			}
		}),
		{ numRuns: 70 },
	);
});

it("classifies just the two spool family header bytes", () => {
	for (let byte = 0; byte <= 255; byte++) {
		expect(isSpoolFrameByte(byte)).toBe(byte === 0x40 || byte === 0x41);
	}
	expect(isSpoolFrameByte(undefined)).toBe(false);
});

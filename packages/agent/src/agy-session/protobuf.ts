/**
 * Minimal protobuf wire encoding and decoding for agy session rows.
 *
 * agy stores each step as protobuf bytes without a published schema; the
 * field numbers used by the session writer were decoded from sessions agy
 * itself wrote. Only the wire types agy uses are supported: varint (0) and
 * length-delimited (2). Fixed-width fields are decoded but never written.
 */

export function encodeVarint(n: number | bigint): Buffer {
	let v = BigInt(n);
	if (v < 0n) throw new RangeError("negative varint");
	const out: number[] = [];
	do {
		const low = Number(v & 127n);
		v >>= 7n;
		out.push(v ? low | 128 : low);
	} while (v);
	return Buffer.from(out);
}

/** A varint field. */
export function pbInt(field: number, n: number | bigint): Buffer {
	return Buffer.concat([encodeVarint(field << 3), encodeVarint(n)]);
}

/** A length-delimited field holding a string or raw bytes. */
export function pbBytes(field: number, value: string | Uint8Array): Buffer {
	const b = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
	return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(b.length), b]);
}

/** A length-delimited field holding an embedded message made of `parts`. */
export function pbMessage(field: number, ...parts: Uint8Array[]): Buffer {
	return pbBytes(field, Buffer.concat(parts));
}

export type PbField =
	{ no: number; wire: 0; value: bigint } | { no: number; wire: 1 | 2 | 5; value: Uint8Array };

/** Parse one message level. Returns null when the bytes are not a valid message. */
export function parseFields(b: Uint8Array): PbField[] | null {
	const fields: PbField[] = [];
	let i = 0;
	const varint = (): bigint => {
		let v = 0n;
		for (let shift = 0n; shift < 70n; shift += 7n) {
			if (i >= b.length) throw new RangeError("truncated varint");
			const x = b[i++] as number;
			v |= BigInt(x & 127) << shift;
			if (x < 128) return v;
		}
		throw new RangeError("varint too long");
	};
	try {
		while (i < b.length) {
			const key = varint();
			const no = Number(key >> 3n);
			const wire = Number(key & 7n);
			if (no === 0) return null;
			if (wire === 0) fields.push({ no, wire, value: varint() });
			else if (wire === 1 || wire === 5 || wire === 2) {
				const n = wire === 1 ? 8 : wire === 5 ? 4 : Number(varint());
				if (i + n > b.length) return null;
				fields.push({ no, wire, value: b.slice(i, i + n) });
				i += n;
			} else return null;
		}
	} catch {
		return null;
	}
	return fields;
}

/** Fields of `no` that are length-delimited. */
export function bytesFields(fields: readonly PbField[], no: number): Uint8Array[] {
	const out: Uint8Array[] = [];
	for (const f of fields) if (f.no === no && f.wire === 2) out.push(f.value);
	return out;
}

/** Text of the first length-delimited field `no`, if any. */
export function textField(fields: readonly PbField[], no: number): string | undefined {
	const b = bytesFields(fields, no)[0];
	return b === undefined ? undefined : Buffer.from(b).toString("utf8");
}

/** Value of the first varint field `no`, if any. */
export function intField(fields: readonly PbField[], no: number): bigint | undefined {
	for (const f of fields) if (f.no === no && f.wire === 0) return f.value;
	return undefined;
}

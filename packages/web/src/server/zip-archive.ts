import { inflateRawSync } from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

interface ZipEntry {
	path: string;
	method: number;
	flags: number;
	madeBy: number;
	externalAttrs: number;
	compressedSize: number;
	size: number;
	localOffset: number;
}

function findEndOfCentralDirectory(view: DataView): number {
	const minOffset = Math.max(0, view.byteLength - 22 - 0xffff);
	for (let offset = view.byteLength - 22; offset >= minOffset; offset--) {
		if (
			view.getUint32(offset, true) === EOCD_SIGNATURE &&
			offset + 22 + view.getUint16(offset + 20, true) === view.byteLength
		) {
			return offset;
		}
	}
	throw new Error("Not a zip archive (no end-of-central-directory record)");
}

/** Read metadata only. The caller must check its aggregate budget before calling read. */
export function openZipArchive(bytes: Uint8Array, checkCount?: (count: number) => void) {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const eocd = findEndOfCentralDirectory(view);
	const count = view.getUint16(eocd + 10, true);
	const cdSize = view.getUint32(eocd + 12, true);
	const cdOffset = view.getUint32(eocd + 16, true);
	if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
		throw new Error("ZIP64 archives are not supported");
	}
	if (view.getUint32(eocd + 4, true) !== 0 || view.getUint16(eocd + 8, true) !== count) {
		throw new Error("Multi-disk zip archives are not supported");
	}
	checkCount?.(count);
	const cdEnd = cdOffset + cdSize;
	if (cdEnd > eocd) throw new Error("Corrupt zip central directory");

	const decoder = new TextDecoder("utf-8", { fatal: false });
	return {
		*entries(): Generator<ZipEntry> {
			let offset = cdOffset;
			for (let i = 0; i < count; i++) {
				if (offset + 46 > cdEnd || view.getUint32(offset, true) !== CENTRAL_SIGNATURE) {
					throw new Error("Corrupt zip central directory");
				}
				const nameStart = offset + 46;
				const nameEnd = nameStart + view.getUint16(offset + 28, true);
				const next =
					nameEnd + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
				if (next > cdEnd) throw new Error("Corrupt zip central directory");
				yield {
					path: decoder.decode(bytes.subarray(nameStart, nameEnd)),
					madeBy: view.getUint16(offset + 4, true),
					flags: view.getUint16(offset + 8, true),
					method: view.getUint16(offset + 10, true),
					compressedSize: view.getUint32(offset + 20, true),
					size: view.getUint32(offset + 24, true),
					externalAttrs: view.getUint32(offset + 38, true),
					localOffset: view.getUint32(offset + 42, true),
				};
				offset = next;
			}
		},
		read(entry: ZipEntry): Uint8Array {
			const { path, method, flags, localOffset: at, compressedSize, size } = entry;
			if (at + 30 > cdOffset || view.getUint32(at, true) !== LOCAL_SIGNATURE) {
				throw new Error(`Corrupt local header: ${path}`);
			}
			const localFlags = view.getUint16(at + 6, true);
			if ((flags | localFlags) & 1) throw new Error(`Encrypted entries are not supported: ${path}`);
			if (view.getUint16(at + 8, true) !== method || (localFlags & 8) !== (flags & 8)) {
				throw new Error(`Inconsistent local header: ${path}`);
			}
			// With a data descriptor, the local header need not contain either size.
			if (
				!(flags & 8) &&
				(view.getUint32(at + 18, true) !== compressedSize || view.getUint32(at + 22, true) !== size)
			) {
				throw new Error(`Inconsistent local entry size: ${path}`);
			}
			const start = at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
			const end = start + compressedSize;
			if (end > cdOffset) throw new Error(`Truncated entry: ${path}`);
			const raw = bytes.subarray(start, end);
			if (method === 0) {
				if (compressedSize !== size) throw new Error(`Corrupt stored entry size: ${path}`);
				return raw.slice();
			}
			if (method !== 8) throw new Error(`Unsupported compression method ${method}: ${path}`);
			// fflate's fixed output buffer can silently truncate. Bound the inflater
			// itself, then require an exact match (including zero-byte entries).
			// The Node types do not describe the return value for `info: true`.
			let result: unknown;
			try {
				result = inflateRawSync(raw, { info: true, maxOutputLength: Math.max(1, size) });
			} catch {
				throw new Error(`Entry inflates past its declared size or is corrupt: ${path}`);
			}
			const { buffer, engine } = result as { buffer: Buffer; engine: { bytesWritten: number } };
			if (buffer.byteLength !== size || engine.bytesWritten !== compressedSize) {
				throw new Error(`Entry size mismatch: ${path}`);
			}
			return buffer;
		},
	};
}

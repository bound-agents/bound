/**
 * Minimal streaming tar codec for guest layer replication (#817).
 *
 * The guest writes and reads archives with its own `tar` (busybox on Alpine,
 * GNU tar on Debian); the host reads them here without loading a whole
 * archive into memory, and writes the archives the guest extracts. Reading
 * understands ustar (with the `prefix` field), GNU long names (`L`/`K`) and
 * pax extended headers (`x`, `g`). Writing emits ustar, falling back to GNU
 * long-name records for paths and link targets ustar cannot hold. Owner
 * names are left empty so the guest restores numeric ids.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from "node:fs";

type TarEntryType = "file" | "hardlink" | "symlink" | "char" | "block" | "dir" | "fifo" | "other";

export interface TarHeader {
	/** Member path as stored, without a leading `./` or `/`. */
	path: string;
	type: TarEntryType;
	/** Permission bits (`mode & 0o7777`). */
	mode: number;
	uid: number;
	gid: number;
	/** Data bytes that follow the header (0 for everything but files). */
	size: number;
	/** Modification time, whole seconds since the epoch. */
	mtime: number;
	/** Symlink target, or the earlier member a hard link names. */
	linkname: string;
	devmajor: number;
	devminor: number;
}

const BLOCK = 512;
const CHUNK = 1024 * 1024;
/** Longest GNU long-name or pax record this reader accepts. */
const MAX_META_BYTES = 1024 * 1024;

const utf8 = new TextDecoder("utf-8", { fatal: false });
const encoder = new TextEncoder();

/**
 * Open `path` for reading only when it is a regular file and not a symlink.
 * The staging directory is writable by the guest, which could otherwise
 * plant a link to a host file there.
 */
export function openRegularFileNoFollow(path: string): number {
	const st = lstatSync(path);
	if (!st.isFile()) throw new Error(`${path} is not a regular file`);
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
	} catch (error) {
		closeSync(fd);
		throw error;
	}
	return fd;
}

function cString(buf: Uint8Array, off: number, len: number): string {
	let end = off;
	while (end < off + len && buf[end] !== 0) end++;
	return utf8.decode(buf.subarray(off, end));
}

function parseNumber(buf: Uint8Array, off: number, len: number): number {
	if ((buf[off] ?? 0) & 0x80) {
		// GNU base-256: the first byte's low bits are the high digits.
		let value = (buf[off] ?? 0) & 0x7f;
		for (let i = off + 1; i < off + len; i++) value = value * 256 + (buf[i] ?? 0);
		if (!Number.isSafeInteger(value)) throw new Error("tar number out of range");
		return value;
	}
	const text = cString(buf, off, len).trim();
	if (text === "") return 0;
	const value = Number.parseInt(text, 8);
	if (!Number.isSafeInteger(value) || value < 0) throw new Error(`malformed tar number "${text}"`);
	return value;
}

/** A PAX numeric record: a non-negative safe integer (mtime may carry a fraction). */
function paxNumber(text: string, fraction = false): number {
	const value = Number(text);
	const whole = fraction ? Math.floor(value) : value;
	if (!Number.isSafeInteger(whole) || whole < 0)
		throw new Error(`malformed tar pax number "${text}"`);
	return whole;
}

function checksumOk(block: Uint8Array): boolean {
	const stored = parseNumber(block, 148, 8);
	let sum = 0;
	for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : (block[i] ?? 0);
	return sum === stored;
}

function readExactly(fd: number, length: number, position: number): Uint8Array {
	const out = new Uint8Array(length);
	let got = 0;
	while (got < length) {
		const n = readSync(fd, out, got, length - got, position + got);
		if (n === 0) throw new Error("truncated tar archive");
		got += n;
	}
	return out;
}

function parsePax(bytes: Uint8Array): Record<string, string> {
	const out: Record<string, string> = {};
	let pos = 0;
	while (pos < bytes.length) {
		let space = pos;
		while (space < bytes.length && bytes[space] !== 0x20) space++;
		const length = Number.parseInt(utf8.decode(bytes.subarray(pos, space)), 10);
		if (!Number.isFinite(length) || length <= 0 || pos + length > bytes.length) break;
		const record = utf8.decode(bytes.subarray(space + 1, pos + length - 1));
		const eq = record.indexOf("=");
		if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
		pos += length;
	}
	return out;
}

const TYPEFLAGS: Record<string, TarEntryType> = {
	"0": "file",
	"7": "file",
	"1": "hardlink",
	"2": "symlink",
	"3": "char",
	"4": "block",
	"5": "dir",
	"6": "fifo",
};

/** Strip `./` and `/` prefixes and a trailing `/`. */
function normalizeMemberPath(path: string): string {
	let p = path;
	while (p.startsWith("./")) p = p.slice(2);
	while (p.startsWith("/")) p = p.slice(1);
	while (p.endsWith("/")) p = p.slice(0, -1);
	return p === "." ? "" : p;
}

/**
 * Visit each member of the archive open on `fd`. `data(sink)` streams the
 * member's bytes in chunks; a member whose data is not read is skipped.
 */
export function readTar(
	fd: number,
	visit: (header: TarHeader, data: (sink: (chunk: Uint8Array) => void) => void) => void,
): void {
	let pos = 0;
	let longName: string | null = null;
	let longLink: string | null = null;
	let pax: Record<string, string> = {};
	const block = new Uint8Array(BLOCK);
	for (;;) {
		const n = readSync(fd, block, 0, BLOCK, pos);
		if (n === 0) return;
		if (n < BLOCK) throw new Error("truncated tar header");
		pos += BLOCK;
		if (block.every((b) => b === 0)) return;
		if (!checksumOk(block))
			throw new Error(`tar header checksum mismatch at offset ${pos - BLOCK}`);
		const flag = block[156] === 0 ? "0" : String.fromCharCode(block[156] ?? 48);
		const headerSize = parseNumber(block, 124, 12);
		if (flag === "L" || flag === "K" || flag === "x" || flag === "g") {
			if (headerSize > MAX_META_BYTES) throw new Error("tar metadata record too large");
			const bytes = readExactly(fd, headerSize, pos);
			pos += Math.ceil(headerSize / BLOCK) * BLOCK;
			if (flag === "L") longName = cString(bytes, 0, bytes.length);
			else if (flag === "K") longLink = cString(bytes, 0, bytes.length);
			else if (flag === "x") pax = { ...pax, ...parsePax(bytes) };
			continue;
		}
		const type = TYPEFLAGS[flag] ?? "other";
		const size = pax.size !== undefined ? paxNumber(pax.size) : headerSize;
		let name = cString(block, 0, 100);
		if (cString(block, 257, 6) === "ustar") {
			const prefix = cString(block, 345, 155);
			if (prefix) name = `${prefix}/${name}`;
		}
		const header: TarHeader = {
			path: normalizeMemberPath(pax.path ?? longName ?? name),
			type,
			mode: parseNumber(block, 100, 8) & 0o7777,
			uid: pax.uid !== undefined ? paxNumber(pax.uid) : parseNumber(block, 108, 8),
			gid: pax.gid !== undefined ? paxNumber(pax.gid) : parseNumber(block, 116, 8),
			size: type === "file" ? size : 0,
			mtime: pax.mtime !== undefined ? paxNumber(pax.mtime, true) : parseNumber(block, 136, 12),
			linkname: pax.linkpath ?? longLink ?? cString(block, 157, 100),
			devmajor: parseNumber(block, 329, 8),
			devminor: parseNumber(block, 337, 8),
		};
		longName = null;
		longLink = null;
		pax = {};
		const dataStart = pos;
		pos += Math.ceil(size / BLOCK) * BLOCK;
		visit(header, (sink) => {
			const buf = new Uint8Array(Math.min(CHUNK, Math.max(size, 1)));
			let done = 0;
			while (done < size) {
				const want = Math.min(buf.length, size - done);
				const got = readSync(fd, buf, 0, want, dataStart + done);
				if (got === 0) throw new Error(`truncated tar member ${header.path}`);
				sink(buf.subarray(0, got));
				done += got;
			}
		});
	}
}

function writeString(buf: Uint8Array, off: number, len: number, value: string): void {
	const bytes = encoder.encode(value);
	if (bytes.length > len) throw new Error(`tar field too long: ${value}`);
	buf.set(bytes, off);
}

function writeOctal(buf: Uint8Array, off: number, len: number, value: number): void {
	const text = Math.max(0, Math.floor(value)).toString(8);
	if (text.length > len - 1) throw new Error(`tar number ${value} does not fit ${len} bytes`);
	writeString(buf, off, len, `${text.padStart(len - 1, "0")}\0`);
}

/** Split `path` into ustar `prefix` and `name`, or null when it cannot fit. */
function splitUstar(path: string): { prefix: string; name: string } | null {
	const bytes = encoder.encode(path);
	if (bytes.length <= 100) return { prefix: "", name: path };
	for (let i = path.length - 1; i > 0; i--) {
		if (path[i] !== "/") continue;
		const prefix = path.slice(0, i);
		const name = path.slice(i + 1);
		if (encoder.encode(prefix).length <= 155 && encoder.encode(name).length <= 100 && name) {
			return { prefix, name };
		}
	}
	return null;
}

export interface TarWriteEntry {
	path: string;
	type: "file" | "dir" | "symlink";
	mode: number;
	uid: number;
	gid: number;
	mtime: number;
	size?: number;
	linkname?: string;
}

/** Append-only tar writer over a file descriptor. */
export class TarWriter {
	private pos = 0;
	constructor(private readonly fd: number) {}

	private write(bytes: Uint8Array): void {
		let done = 0;
		while (done < bytes.length) {
			done += writeSync(this.fd, bytes, done, bytes.length - done, this.pos + done);
		}
		this.pos += bytes.length;
	}

	private pad(length: number): void {
		const rest = length % BLOCK;
		if (rest) this.write(new Uint8Array(BLOCK - rest));
	}

	private header(fields: {
		name: string;
		prefix: string;
		flag: string;
		mode: number;
		uid: number;
		gid: number;
		size: number;
		mtime: number;
		linkname: string;
	}): void {
		const block = new Uint8Array(BLOCK);
		writeString(block, 0, 100, fields.name);
		writeOctal(block, 100, 8, fields.mode);
		writeOctal(block, 108, 8, fields.uid);
		writeOctal(block, 116, 8, fields.gid);
		writeOctal(block, 124, 12, fields.size);
		writeOctal(block, 136, 12, fields.mtime);
		block.fill(32, 148, 156);
		writeString(block, 156, 1, fields.flag);
		writeString(block, 157, 100, fields.linkname);
		writeString(block, 257, 6, "ustar\0");
		writeString(block, 263, 2, "00");
		writeString(block, 345, 155, fields.prefix);
		let sum = 0;
		for (const b of block) sum += b;
		writeString(block, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
		this.write(block);
	}

	private longRecord(flag: "L" | "K", value: string): void {
		const bytes = encoder.encode(`${value}\0`);
		this.header({
			name: "././@LongLink",
			prefix: "",
			flag,
			mode: 0,
			uid: 0,
			gid: 0,
			size: bytes.length,
			mtime: 0,
			linkname: "",
		});
		this.write(bytes);
		this.pad(bytes.length);
	}

	/** Add one member; `content` streams a file's `size` bytes through `write`. */
	add(entry: TarWriteEntry, content?: (write: (chunk: Uint8Array) => void) => void): void {
		const size = entry.type === "file" ? (entry.size ?? 0) : 0;
		const linkname = entry.linkname ?? "";
		let split = splitUstar(entry.path);
		if (!split) {
			this.longRecord("L", entry.path);
			split = { prefix: "", name: entry.path.slice(0, 100) };
		}
		let link = linkname;
		if (encoder.encode(linkname).length > 100) {
			this.longRecord("K", linkname);
			link = "";
		}
		this.header({
			name: split.name,
			prefix: split.prefix,
			flag: entry.type === "dir" ? "5" : entry.type === "symlink" ? "2" : "0",
			mode: entry.mode & 0o7777,
			uid: entry.uid,
			gid: entry.gid,
			size,
			mtime: entry.mtime,
			linkname: link,
		});
		if (size > 0) {
			let written = 0;
			content?.((chunk) => {
				written += chunk.length;
				if (written > size) throw new Error(`tar member ${entry.path} exceeds its ${size} bytes`);
				this.write(chunk);
			});
			if (written !== size) {
				throw new Error(`tar member ${entry.path} wrote ${written} of ${size} bytes`);
			}
			this.pad(size);
		}
	}

	/** Write the end-of-archive marker. */
	finish(): void {
		this.write(new Uint8Array(BLOCK * 2));
	}
}

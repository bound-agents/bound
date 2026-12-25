/**
 * Host-local content-addressed object store for guest root layers (#817).
 *
 * `objects/<sha256>` holds one file's bytes; the manifest is stored the same
 * way. Objects enter the store only after their SHA-256 matches their name:
 * a local capture hashes while it copies, and a fetch from a peer appends to
 * `objects/<sha256>.part`, resumes from that file's size after a restart, and
 * renames it into place once the whole object hashes to its name. Nothing
 * here touches SQLite or the sync log.
 */

import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { isObjectHash } from "./manifest";

/** Reads `length` bytes of object `hash` from `offset` on its owner. */
export type GuestLayerObjectReader = (
	hash: string,
	offset: number,
	length: number,
) => Promise<Uint8Array>;

/** Largest slice one fetch request asks for (base64 fits one spool frame). */
export const GUEST_LAYER_FETCH_SLICE_BYTES = 384 * 1024;

/** Largest manifest object accepted from a peer or read back (200k entries of a few hundred bytes). */
export const GUEST_LAYER_MANIFEST_MAX_BYTES = 64 * 1024 * 1024;

export class GuestLayerIntegrityError extends Error {
	constructor(hash: string, actual: string) {
		super(`guest layer object ${hash} arrived with SHA-256 ${actual}; discarded`);
		this.name = "GuestLayerIntegrityError";
	}
}

/** The store was closed (daemon shutdown); no new capture, apply, fetch or collection starts. */
export class GuestLayerStoreClosedError extends Error {
	constructor() {
		super("guest layer store is shut down");
		this.name = "GuestLayerStoreClosedError";
	}
}

type Release = () => void;

/**
 * Shared/exclusive lock over the store. Capture, apply and fetch hold it
 * shared; collection only ever tries for it exclusively and skips when the
 * store is busy, so it never deletes an object or partial file another
 * operation is about to name, and never makes a command wait on a download.
 */
class StoreLock {
	private readers = 0;
	private writer = false;
	private closed = false;
	private readonly waiting: { grant: (release: Release) => void; fail: (error: Error) => void }[] =
		[];

	shared(): Promise<Release> {
		if (this.closed) return Promise.reject(new GuestLayerStoreClosedError());
		if (!this.writer) {
			this.readers++;
			return Promise.resolve(this.releaser(false));
		}
		return new Promise((grant, fail) => this.waiting.push({ grant, fail }));
	}

	tryExclusive(): Release | null {
		if (this.closed || this.writer || this.readers > 0) return null;
		this.writer = true;
		return this.releaser(true);
	}

	close(): void {
		this.closed = true;
		for (const w of this.waiting.splice(0)) w.fail(new GuestLayerStoreClosedError());
	}

	private releaser(write: boolean): Release {
		let done = false;
		return () => {
			if (done) return;
			done = true;
			if (write) this.writer = false;
			else this.readers--;
			if (this.writer) return;
			for (const w of this.waiting.splice(0)) {
				this.readers++;
				w.grant(this.releaser(false));
			}
		};
	}
}

export class GuestLayerStore {
	readonly objectsDir: string;
	private readonly lock = new StoreLock();
	/** One download per object: a second fetch of the same hash waits for the first. */
	private readonly fetching = new Map<string, Promise<void>>();

	constructor(readonly root: string) {
		this.objectsDir = join(root, "objects");
		// Owner-only: objects are guest root files (configs, binaries) of every host.
		mkdirSync(this.objectsDir, { recursive: true, mode: 0o700 });
		chmodSync(root, 0o700);
		chmodSync(this.objectsDir, 0o700);
	}

	/** Run `task` holding the store lock shared (capture, apply, fetch). Released on failure. */
	async shared<T>(task: () => Promise<T> | T): Promise<T> {
		const release = await this.lock.shared();
		try {
			return await task();
		} finally {
			release();
		}
	}

	/**
	 * Run `task` holding the store exclusively when nothing else holds it;
	 * returns false without running it otherwise. Collection uses this.
	 */
	tryExclusive(task: () => void): boolean {
		const release = this.lock.tryExclusive();
		if (!release) return false;
		try {
			task();
		} finally {
			release();
		}
		return true;
	}

	/** Shutdown: queued and later lock requests fail; holders finish and release normally. */
	close(): void {
		this.lock.close();
	}

	objectPath(hash: string): string {
		if (!isObjectHash(hash)) throw new Error(`invalid object hash ${JSON.stringify(hash)}`);
		return join(this.objectsDir, hash);
	}

	has(hash: string): boolean {
		return isObjectHash(hash) && existsSync(this.objectPath(hash));
	}

	/** Store `bytes`, returning their hash. */
	putBytes(bytes: Uint8Array | string): string {
		const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
		const hash = createHash("sha256").update(data).digest("hex");
		if (!this.has(hash)) {
			const tmp = join(this.objectsDir, `.tmp-${randomUUID()}`);
			writeFileSync(tmp, data, { mode: 0o600 });
			renameSync(tmp, this.objectPath(hash));
		}
		return hash;
	}

	/**
	 * Store a stream of chunks (`produce` calls `write` for each), hashing as
	 * it goes. Returns the hash and size.
	 */
	putStream(produce: (write: (chunk: Uint8Array) => void) => void): { hash: string; size: number } {
		const tmp = join(this.objectsDir, `.tmp-${randomUUID()}`);
		const fd = openSync(tmp, "w", 0o600);
		const h = createHash("sha256");
		let size = 0;
		try {
			produce((chunk) => {
				h.update(chunk);
				let done = 0;
				while (done < chunk.length) done += writeSync(fd, chunk, done, chunk.length - done);
				size += chunk.length;
			});
		} catch (error) {
			closeSync(fd);
			rmSync(tmp, { force: true });
			throw error;
		}
		closeSync(fd);
		const hash = h.digest("hex");
		if (this.has(hash)) rmSync(tmp, { force: true });
		else renameSync(tmp, this.objectPath(hash));
		return { hash, size };
	}

	readText(hash: string): string {
		return readFileSync(this.objectPath(hash), "utf8");
	}

	/** Size of a stored object. */
	size(hash: string): number {
		return statSync(this.objectPath(hash)).size;
	}

	/** Read `length` bytes from `offset` (fewer at the end of the object). */
	readSlice(hash: string, offset: number, length: number): Uint8Array {
		const fd = openSync(this.objectPath(hash), "r");
		try {
			const total = fstatSync(fd).size;
			const n = Math.max(0, Math.min(length, total - offset));
			const out = new Uint8Array(n);
			let got = 0;
			while (got < n) {
				const r = readSync(fd, out, got, n - got, offset + got);
				if (r === 0) break;
				got += r;
			}
			return out.subarray(0, got);
		} finally {
			closeSync(fd);
		}
	}

	/** Stream an object's bytes into `sink`. */
	pipe(hash: string, sink: (chunk: Uint8Array) => void): void {
		const fd = openSync(this.objectPath(hash), "r");
		const buf = new Uint8Array(1024 * 1024);
		try {
			let pos = 0;
			for (;;) {
				const n = readSync(fd, buf, 0, buf.length, pos);
				if (n === 0) return;
				sink(buf.subarray(0, n));
				pos += n;
			}
		} finally {
			closeSync(fd);
		}
	}

	/**
	 * Fetch object `hash` of `size` bytes through `read`, resuming a partial
	 * download. Verifies the hash before the object becomes visible. Holds the
	 * store lock shared and the object's own lock, so collection cannot remove
	 * the part and two fetches never append to the same part file.
	 */
	async fetch(
		hash: string,
		size: number,
		read: GuestLayerObjectReader,
		sliceBytes = GUEST_LAYER_FETCH_SLICE_BYTES,
	): Promise<void> {
		for (let r = this.fetching.get(hash); r; r = this.fetching.get(hash)) {
			await r.catch(() => {});
		}
		if (this.has(hash)) return;
		const run = this.shared(() => this.fetchUnlocked(hash, size, read, sliceBytes));
		this.fetching.set(hash, run);
		try {
			await run;
		} finally {
			if (this.fetching.get(hash) === run) this.fetching.delete(hash);
		}
	}

	private async fetchUnlocked(
		hash: string,
		size: number,
		read: GuestLayerObjectReader,
		sliceBytes: number,
	): Promise<void> {
		if (this.has(hash)) return;
		const part = `${this.objectPath(hash)}.part`;
		let offset = existsSync(part) ? statSync(part).size : 0;
		if (offset > size) {
			rmSync(part, { force: true });
			offset = 0;
		}
		const fd = openSync(part, offset > 0 ? "r+" : "w", 0o600);
		try {
			while (offset < size) {
				const chunk = await read(hash, offset, Math.min(sliceBytes, size - offset));
				if (chunk.length === 0)
					throw new Error(`guest layer object ${hash} ended at ${offset} of ${size} bytes`);
				let done = 0;
				while (done < chunk.length) {
					done += writeSync(fd, chunk, done, chunk.length - done, offset + done);
				}
				offset += chunk.length;
			}
		} finally {
			closeSync(fd);
		}
		const h = createHash("sha256");
		const rfd = openSync(part, "r");
		try {
			const buf = new Uint8Array(1024 * 1024);
			let pos = 0;
			for (;;) {
				const n = readSync(rfd, buf, 0, buf.length, pos);
				if (n === 0) break;
				h.update(buf.subarray(0, n));
				pos += n;
			}
		} finally {
			closeSync(rfd);
		}
		const actual = h.digest("hex");
		if (actual !== hash) {
			rmSync(part, { force: true });
			throw new GuestLayerIntegrityError(hash, actual);
		}
		renameSync(part, this.objectPath(hash));
	}

	/**
	 * Delete every object (and stale partial or temp file) not in `keep`. Partial
	 * downloads of `keepPartsOf` survive; `null` keeps every partial download.
	 * Returns bytes freed.
	 */
	collect(keep: ReadonlySet<string>, keepPartsOf: ReadonlySet<string> | null = new Set()): number {
		let freed = 0;
		for (const name of readdirSync(this.objectsDir)) {
			const base = name.endsWith(".part") ? name.slice(0, -5) : name;
			if (keep.has(name)) continue;
			if (name.endsWith(".part") && (keepPartsOf === null || keepPartsOf.has(base))) continue;
			const path = join(this.objectsDir, name);
			try {
				freed += statSync(path).size;
				rmSync(path, { force: true });
			} catch {
				// Raced with another remover; nothing left to free.
			}
		}
		return freed;
	}

	/** Bytes the store holds now. */
	totalBytes(): number {
		let total = 0;
		for (const name of readdirSync(this.objectsDir)) {
			try {
				total += statSync(join(this.objectsDir, name)).size;
			} catch {
				// Removed meanwhile.
			}
		}
		return total;
	}
}

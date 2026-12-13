import {
	closeSync,
	existsSync,
	fstatSync,
	openSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";

/**
 * Size-based rotation policy for the daemon's structured log.
 *
 * `maxBytes` caps each generation; `0` disables rotation. `maxFiles` is the
 * total number of generations kept on disk, counting the active file, so the
 * worst-case footprint is `maxBytes * maxFiles`.
 */
export interface LogRotationPolicy {
	maxBytes: number;
	maxFiles: number;
}

export const DEFAULT_LOG_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_LOG_MAX_FILES = 5;

const SIZE_UNITS: Record<string, number> = {
	"": 1,
	k: 1024,
	m: 1024 * 1024,
	g: 1024 * 1024 * 1024,
};

function parseSize(raw: string | undefined): number | undefined {
	if (raw === undefined || raw.trim() === "") return undefined;
	const match = /^(\d+)\s*([kmg]?)i?b?$/i.exec(raw.trim());
	if (!match) return undefined;
	return Number(match[1]) * (SIZE_UNITS[match[2].toLowerCase()] ?? 1);
}

function parseCount(raw: string | undefined): number | undefined {
	if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
	const n = Number(raw.trim());
	return n >= 1 ? n : undefined;
}

/**
 * Read the rotation policy from `BOUND_LOG_MAX_SIZE` (bytes, or a `k`/`m`/`g`
 * suffix; `0` disables rotation) and `BOUND_LOG_MAX_FILES` (generations kept,
 * including the active file). Unparseable values fall back to the defaults.
 */
export function resolveLogRotationPolicy(
	env: Record<string, string | undefined> = process.env,
): LogRotationPolicy {
	return {
		maxBytes: parseSize(env.BOUND_LOG_MAX_SIZE) ?? DEFAULT_LOG_MAX_BYTES,
		maxFiles: parseCount(env.BOUND_LOG_MAX_FILES) ?? DEFAULT_LOG_MAX_FILES,
	};
}

/**
 * Append-only log sink that rotates `path` → `path.1` → … → `path.(maxFiles-1)`
 * once the active file would exceed `maxBytes`.
 *
 * Every `write()` is a synchronous `write(2)`: nothing is buffered in-process,
 * so a crash or `process.exit()` right after a log call cannot drop the line,
 * and rotation happens between whole records so no record is split across
 * generations. Implements the subset of the stream contract `pino.multistream`
 * uses (`write`, `flushSync`, `end`).
 */
export class RotatingFileStream {
	private readonly path: string;
	private readonly maxBytes: number;
	private readonly maxFiles: number;
	private readonly rename: (from: string, to: string) => void;
	private fd: number;
	private size: number;
	/** Active-file size past which the next write rotates. */
	private rotateAt: number;

	constructor(
		opts: { path: string } & LogRotationPolicy & {
				/** Test seam for injecting rename failures; defaults to `fs.renameSync`. */
				rename?: (from: string, to: string) => void;
			},
	) {
		this.path = opts.path;
		this.maxBytes = opts.maxBytes;
		this.maxFiles = Math.max(1, opts.maxFiles);
		this.rename = opts.rename ?? renameSync;
		this.fd = openSync(this.path, "a");
		this.size = fstatSync(this.fd).size;
		this.rotateAt = this.maxBytes;
	}

	write(chunk: string | Uint8Array): boolean {
		const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		if (this.maxBytes > 0 && this.size > 0 && this.size + buf.length > this.rotateAt) {
			this.rotate();
		}
		let offset = 0;
		while (offset < buf.length) {
			offset += writeSync(this.fd, buf, offset, buf.length - offset);
		}
		this.size += buf.length;
		return true;
	}

	/** Writes are already synchronous; present so pino's flush paths find it. */
	flushSync(): void {}

	end(): void {
		if (this.fd >= 0) {
			closeSync(this.fd);
			this.fd = -1;
		}
	}

	/** True when `path` no longer names the file our descriptor points at. */
	private rotatedElsewhere(): boolean {
		try {
			const onDisk = statSync(this.path);
			const ours = fstatSync(this.fd);
			return onDisk.ino !== ours.ino || onDisk.dev !== ours.dev;
		} catch {
			return true;
		}
	}

	private rotate(): void {
		// Another process sharing this log (e.g. a CLI run from the same root)
		// already rotated it: follow the new file instead of shifting again.
		const external = this.rotatedElsewhere();
		closeSync(this.fd);
		const rotated = external || this.shiftGenerations();
		this.fd = openSync(this.path, "a");
		this.size = fstatSync(this.fd).size;
		// After a failed rename, keep appending to the current file and back off
		// a full maxBytes so the retry happens at the next crossing rather than
		// on every subsequent write.
		this.rotateAt = rotated ? this.maxBytes : this.size + this.maxBytes;
	}

	/**
	 * Shift `path` into `path.1` and age older generations. The active file is
	 * moved aside first: it is the rename most likely to fail (Windows sharing
	 * violations while another process holds it open), and no older generation
	 * is deleted or shifted until it has succeeded. Returns false, with every
	 * file left in place, when that first rename fails.
	 */
	private shiftGenerations(): boolean {
		const staged = `${this.path}.rotating`;
		try {
			this.rename(this.path, staged);
		} catch {
			return false;
		}
		if (this.maxFiles === 1) {
			try {
				unlinkSync(staged);
			} catch {
				// Best effort; the active path is already free.
			}
			return true;
		}
		try {
			const oldest = `${this.path}.${this.maxFiles - 1}`;
			if (existsSync(oldest)) unlinkSync(oldest);
			for (let gen = this.maxFiles - 2; gen >= 1; gen--) {
				const from = `${this.path}.${gen}`;
				if (existsSync(from)) this.rename(from, `${this.path}.${gen + 1}`);
			}
		} catch {
			// An older generation is held elsewhere; still land the staged file.
		}
		try {
			this.rename(staged, `${this.path}.1`);
		} catch {
			// Leave it staged; the next successful rotation overwrites or ages it.
		}
		return true;
	}
}

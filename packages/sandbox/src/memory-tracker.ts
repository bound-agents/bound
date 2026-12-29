import { type IFileSystem, MountableFs } from "./vfs";

const DEFAULT_MEMORY_THRESHOLD_BYTES = 500 * 1024 * 1024;

export interface MemoryThresholdResult {
	overThreshold: boolean;
	usageBytes: number;
	thresholdBytes: number;
}

/**
 * Tracks the net bytes added to a filesystem since tracking began.
 *
 * Wraps an IFileSystem and intercepts writeFile/appendFile/rm. Files that
 * existed before tracking began (hydrated from the `files` table) are not
 * counted, but their size is learned before their first tracked mutation, so
 * overwriting or deleting one adjusts the total by the real difference: an
 * agent freeing space by deleting older files sees the usage drop.
 */
export class MemoryTracker {
	private fileSizes = new Map<string, number>();
	private totalBytes = 0;
	private readonly thresholdBytes: number;

	constructor(thresholdBytes: number = DEFAULT_MEMORY_THRESHOLD_BYTES) {
		this.thresholdBytes = thresholdBytes;
	}

	trackWrite(path: string, content: string | Uint8Array): void {
		const newSize = typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
		const oldSize = this.fileSizes.get(path) ?? 0;
		this.totalBytes += newSize - oldSize;
		this.fileSizes.set(path, newSize);
	}

	trackRemove(path: string): void {
		const oldSize = this.fileSizes.get(path) ?? 0;
		this.totalBytes -= oldSize;
		this.fileSizes.delete(path);
	}

	/** Whether this file has a known size from a tracked mutation or {@link trackExisting}. */
	hasTrackedFile(path: string): boolean {
		return this.fileSizes.has(path);
	}

	/**
	 * Record the size of a file that existed before tracking began, without
	 * counting it. Later writes and removals then adjust the total by the
	 * difference from this size. No-op for a path whose size is already known.
	 */
	trackExisting(path: string, sizeBytes: number): void {
		if (!this.fileSizes.has(path)) this.fileSizes.set(path, sizeBytes);
	}

	/** Track bytes appended to a file with a known prior size. */
	trackAppend(path: string, content: string | Uint8Array): void {
		const appendedBytes =
			typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
		this.totalBytes += appendedBytes;
		this.fileSizes.set(path, (this.fileSizes.get(path) ?? 0) + appendedBytes);
	}

	checkMemoryThreshold(): MemoryThresholdResult {
		return {
			overThreshold: this.totalBytes > this.thresholdBytes,
			usageBytes: this.totalBytes,
			thresholdBytes: this.thresholdBytes,
		};
	}
}

/**
 * Wrap a filesystem with memory tracking.
 * Intercepts writeFile, appendFile, and rm to maintain usage tracking.
 * Returns the same filesystem reference with the interceptors attached.
 */
export function wrapWithMemoryTracking(fs: IFileSystem, tracker: MemoryTracker): IFileSystem {
	const originalWriteFile = fs.writeFile.bind(fs);
	const originalAppendFile = fs.appendFile.bind(fs);
	const originalRm = fs.rm.bind(fs);

	/** Learn the size of a file that predates tracking (0 for anything else). */
	const learnExisting = async (path: string): Promise<void> => {
		if (tracker.hasTrackedFile(path)) return;
		let size = 0;
		try {
			const st = await fs.lstat(path);
			if (st.isFile) size = st.size;
		} catch {
			// Missing path: nothing existed before, so the prior size is 0.
		}
		tracker.trackExisting(path, size);
	};

	fs.writeFile = async (
		path: string,
		content: string | Uint8Array,
		options?: unknown,
	): Promise<void> => {
		await learnExisting(path);
		await originalWriteFile(path, content, options as undefined);
		tracker.trackWrite(path, content);
	};

	fs.appendFile = async (
		path: string,
		content: string | Uint8Array,
		options?: unknown,
	): Promise<void> => {
		await learnExisting(path);
		await originalAppendFile(path, content, options as undefined);
		tracker.trackAppend(path, content);
	};

	fs.rm = async (path: string, options?: unknown): Promise<void> => {
		const rmOpts = options as { recursive?: boolean; force?: boolean } | undefined;
		let removed = [path];
		if (rmOpts?.recursive) {
			let isDirectory = false;
			try {
				isDirectory = (await fs.lstat(path)).isDirectory;
			} catch {
				// Missing path: rm itself reports (or, with force, ignores) it.
			}
			if (isDirectory) {
				try {
					removed = fs.getAllPaths().filter((p) => p === path || p.startsWith(`${path}/`));
				} catch {
					// Undercounts freed bytes for a recursive delete, but never corrupts the total.
				}
			}
		}
		for (const p of removed) await learnExisting(p);
		await originalRm(path, rmOpts);
		for (const p of removed) tracker.trackRemove(p);
	};

	if (fs instanceof MountableFs) {
		const originalWriteFileIf = fs.writeFileIf.bind(fs);
		fs.writeFileIf = async (path, content, guard) => {
			const written = await originalWriteFileIf(path, content, guard);
			if (written) tracker.trackWrite(path, content);
			return written;
		};
		const originalRemoveFileIf = fs.removeFileIf.bind(fs);
		fs.removeFileIf = async (path, matches) => {
			const removed = await originalRemoveFileIf(path, matches);
			if (removed) tracker.trackRemove(path);
			return removed;
		};
	}

	return fs;
}

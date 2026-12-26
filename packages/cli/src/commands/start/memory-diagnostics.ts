/**
 * Opt-in daemon memory diagnostics (#662). Off unless an environment variable
 * enables it, so production daemons pay nothing by default.
 *
 * - `BOUND_MEMORY_LOG_MS=<ms>`: every interval, log one `memory_sample` line
 *   with process RSS, JS heap, and JSC object counts, plus the running RSS
 *   peak and trough since the sampler started.
 * - `BOUND_HEAP_SNAPSHOT_DIR=<dir>`: enables heap snapshots written into
 *   `<dir>`. A snapshot is taken when the file `<dir>/snapshot.request` exists
 *   (the file is consumed). `BOUND_HEAP_SNAPSHOT_RSS_MB=<mb>` also captures
 *   sustained high RSS, with at least 30 minutes between automatic attempts.
 *   Keep the newest three snapshots; prune at startup and after every write.
 *   Captures require free space of twice current RSS plus a 1 GiB reserve.
 *
 * Snapshot-only mode samples every 5 s. Snapshots use the V8 format so Chrome
 * DevTools can load them; they briefly stop the JS thread and can be large.
 */
import { randomUUID } from "node:crypto";
import {
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	renameSync,
	statfsSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Logger } from "@bound/shared";

export const SNAPSHOT_REQUEST_FILE = "snapshot.request";
const DEFAULT_SNAPSHOT_POLL_MS = 5_000;
const MB = 1024 * 1024;

const SNAPSHOT_KEEP = 3;
const SNAPSHOT_COOLDOWN_MS = 30 * 60_000;
const SNAPSHOT_DISK_RESERVE_BYTES = 1024 * MB;
// Exactly the names emitted below; no glob, path components, or arbitrary reason suffixes.
const SNAPSHOT_STEM = String.raw`bound-heap-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?-(?:request|rss-threshold)\.heapsnapshot`;
const SNAPSHOT_NAME = new RegExp(`^${SNAPSHOT_STEM}$`);
const SNAPSHOT_PARTIAL_NAME = new RegExp(`^${SNAPSHOT_STEM}\\.partial-([1-9]\\d*)$`);

export interface MemorySample {
	rssBytes: number;
	heapUsedBytes: number;
	heapTotalBytes: number;
	externalBytes: number;
	arrayBuffersBytes: number;
	jscHeapSizeBytes: number;
	jscExtraMemoryBytes: number;
	objectCount: number;
}

export interface MemoryDiagnosticsConfig {
	intervalMs: number;
	logSamples: boolean;
	snapshotDir: string | null;
	snapshotRssThresholdBytes: number | null;
}

export interface MemoryDiagnosticsDeps {
	sample(): MemorySample;
	writeSnapshot(path: string): void;
	exists(path: string): boolean;
	remove(path: string): void;
	ensureDir(path: string): void;
	/** Direct, non-empty regular-file names only; never follow symlinks. Skips unreadable files. */
	listSnapshots(dir: string, onError: (error: unknown) => void): string[];
	removeSnapshot(path: string): void;
	cleanupPartials(dir: string, onError: (error: unknown) => void): void;
	availableBytes(dir: string): number;
	now(): Date;
	elapsedMs(): number;
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
}

export interface MemoryDiagnosticsHandle {
	/** One sampling pass; the interval calls this. Exposed for tests. */
	tick(): void;
	stop(): void;
}

function positiveNumber(raw: string | undefined): number | null {
	if (raw === undefined || raw.trim() === "") return null;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : null;
}

/** Parse the env switches; null means diagnostics stay off. */
export function resolveMemoryDiagnosticsConfig(
	env: Record<string, string | undefined>,
): MemoryDiagnosticsConfig | null {
	const logMs = positiveNumber(env.BOUND_MEMORY_LOG_MS);
	const snapshotDir = env.BOUND_HEAP_SNAPSHOT_DIR?.trim() || null;
	if (logMs === null && snapshotDir === null) return null;
	const thresholdMb = snapshotDir ? positiveNumber(env.BOUND_HEAP_SNAPSHOT_RSS_MB) : null;
	return {
		intervalMs: logMs ?? DEFAULT_SNAPSHOT_POLL_MS,
		logSamples: logMs !== null,
		snapshotDir,
		snapshotRssThresholdBytes: thresholdMb === null ? null : thresholdMb * MB,
	};
}

function toMb(bytes: number): number {
	return Math.round(bytes / MB);
}

export function startMemoryDiagnostics(
	config: MemoryDiagnosticsConfig,
	logger: Pick<Logger, "info" | "warn">,
	deps: MemoryDiagnosticsDeps = createMemoryDiagnosticsDeps(),
): MemoryDiagnosticsHandle {
	let peakRss = 0;
	let troughRss = Number.POSITIVE_INFINITY;
	let lastAutomaticAttempt = Number.NEGATIVE_INFINITY;
	const warn = (operation: string, error: unknown) => {
		logger.warn(`[memory] heap snapshot ${operation} failed`, {
			error: error instanceof Error ? error.message : String(error),
		});
	};
	const prune = (writtenPath?: string) => {
		if (!config.snapshotDir) return;
		try {
			deps.ensureDir(config.snapshotDir);
			try {
				deps.cleanupPartials(config.snapshotDir, (error) => warn("prune partial", error));
			} catch (error) {
				warn("prune partial", error);
			}
			const protectedName = writtenPath ? basename(writtenPath) : undefined;
			const names = deps
				.listSnapshots(config.snapshotDir, (error) => warn("prune list", error))
				.filter((name) => SNAPSHOT_NAME.test(name))
				.sort((a, b) => (a === protectedName ? -1 : b === protectedName ? 1 : b.localeCompare(a)));
			for (const name of names.slice(SNAPSHOT_KEEP)) {
				try {
					deps.removeSnapshot(join(config.snapshotDir, name));
				} catch (error) {
					warn("prune", error);
				}
			}
		} catch (error) {
			warn("prune", error);
		}
	};
	prune();

	const snapshot = (reason: "request" | "rss-threshold", sample: MemorySample) => {
		if (!config.snapshotDir) return;
		let writtenPath: string | undefined;
		try {
			deps.ensureDir(config.snapshotDir);
			const requiredBytes = SNAPSHOT_DISK_RESERVE_BYTES + 2 * sample.rssBytes;
			const freeBytes = deps.availableBytes(config.snapshotDir);
			if (!Number.isFinite(freeBytes) || freeBytes < requiredBytes) {
				logger.warn("[memory] heap snapshot skipped: insufficient free disk space", {
					free_bytes: freeBytes,
					required_bytes: requiredBytes,
					reason,
				});
				return;
			}
			const stamp = deps.now().toISOString().replace(/[:.]/g, "-");
			const path = join(
				config.snapshotDir,
				`bound-heap-${stamp}-${randomUUID()}-${reason}.heapsnapshot`,
			);
			deps.writeSnapshot(path);
			writtenPath = path;
			logger.info("[memory] heap snapshot written", {
				event: "heap_snapshot",
				reason,
				path,
				rss_mb: toMb(sample.rssBytes),
				heap_used_mb: toMb(sample.heapUsedBytes),
			});
		} catch (error) {
			warn("capture", error);
		} finally {
			prune(writtenPath);
		}
	};

	const tick = () => {
		const sample = deps.sample();
		peakRss = Math.max(peakRss, sample.rssBytes);
		troughRss = Math.min(troughRss, sample.rssBytes);
		if (config.logSamples) {
			logger.info("[memory] sample", {
				event: "memory_sample",
				rss_mb: toMb(sample.rssBytes),
				rss_peak_mb: toMb(peakRss),
				rss_trough_mb: toMb(troughRss),
				heap_used_mb: toMb(sample.heapUsedBytes),
				heap_total_mb: toMb(sample.heapTotalBytes),
				external_mb: toMb(sample.externalBytes),
				array_buffers_mb: toMb(sample.arrayBuffersBytes),
				jsc_heap_mb: toMb(sample.jscHeapSizeBytes),
				jsc_extra_mb: toMb(sample.jscExtraMemoryBytes),
				object_count: sample.objectCount,
			});
		}
		if (!config.snapshotDir) return;
		const requestPath = join(config.snapshotDir, SNAPSHOT_REQUEST_FILE);
		try {
			deps.ensureDir(config.snapshotDir);
		} catch (error) {
			warn("directory", error);
			return;
		}
		try {
			if (deps.exists(requestPath)) {
				deps.remove(requestPath);
				snapshot("request", sample);
				// A simultaneous threshold event doesn't need a second snapshot.
				lastAutomaticAttempt = deps.elapsedMs();
			}
		} catch (error) {
			warn("request", error);
		}
		const threshold = config.snapshotRssThresholdBytes;
		const now = deps.elapsedMs();
		if (
			threshold !== null &&
			sample.rssBytes >= threshold &&
			now - lastAutomaticAttempt >= SNAPSHOT_COOLDOWN_MS
		) {
			// Back off failures and low-disk skips too; threshold oscillation cannot reset this.
			lastAutomaticAttempt = now;
			snapshot("rss-threshold", sample);
		}
	};

	const handle = deps.setInterval(tick, config.intervalMs);
	logger.info("[memory] diagnostics enabled", {
		interval_ms: config.intervalMs,
		log_samples: config.logSamples,
		snapshot_dir: config.snapshotDir,
		snapshot_rss_mb:
			config.snapshotRssThresholdBytes === null ? null : toMb(config.snapshotRssThresholdBytes),
	});
	return { tick, stop: () => deps.clearInterval(handle) };
}

/** Filesystem dependencies, with capture IO injectable for deterministic failure tests. */
export function createMemoryDiagnosticsDeps(
	io: {
		generate?: () => string;
		write?: typeof writeFileSync;
		stat?: typeof lstatSync;
		isProcessAlive?: (pid: number) => boolean;
		remove?: typeof unlinkSync;
	} = {},
): MemoryDiagnosticsDeps {
	const stat = io.stat ?? lstatSync;
	const regularFile = (path: string) => {
		try {
			const entry = stat(path);
			return entry.isFile() ? entry : null;
		} catch (error) {
			// Another pruner can remove an entry between readdir and lstat.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
	};
	const isProcessAlive =
		io.isProcessAlive ??
		((pid: number) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch (error) {
				// Permission failures and unknown errors cannot prove the writer is gone.
				return (error as NodeJS.ErrnoException).code !== "ESRCH";
			}
		});
	return {
		sample: () => {
			const usage = process.memoryUsage();
			// bun:jsc is Bun-only; required lazily so importing this module stays cheap.
			const { heapStats } = require("bun:jsc") as typeof import("bun:jsc");
			const stats = heapStats();
			return {
				rssBytes: usage.rss,
				heapUsedBytes: usage.heapUsed,
				heapTotalBytes: usage.heapTotal,
				externalBytes: usage.external,
				arrayBuffersBytes: usage.arrayBuffers,
				jscHeapSizeBytes: stats.heapSize,
				jscExtraMemoryBytes: stats.extraMemorySize,
				objectCount: stats.objectCount,
			};
		},
		writeSnapshot: (path) => {
			// The exclusive partial belongs to this PID; only its owner removes it on error.
			// Other daemons retain partials owned by live (or unprobeable) processes.
			const partial = `${path}.partial-${process.pid}`;
			const fd = openSync(partial, "wx", 0o600);
			let closed = false;
			try {
				(io.write ?? writeFileSync)(fd, (io.generate ?? (() => Bun.generateHeapSnapshot("v8")))());
				closeSync(fd);
				closed = true;
				renameSync(partial, path);
			} catch (error) {
				try {
					if (!closed) closeSync(fd);
				} finally {
					unlinkSync(partial);
				}
				throw error;
			}
		},
		exists: (path) => {
			try {
				return lstatSync(path).isFile();
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
				throw error;
			}
		},
		remove: unlinkSync,
		ensureDir: (path) => {
			mkdirSync(path, { recursive: true });
			// Strip trailing separators: lstat("link/") otherwise follows directory links.
			if (!lstatSync(resolve(path)).isDirectory())
				throw new Error("Snapshot directory must be a directory, not a symlink");
		},
		listSnapshots: (dir, onError) =>
			readdirSync(dir).filter((name) => {
				if (!SNAPSHOT_NAME.test(name)) return false;
				try {
					return (regularFile(join(dir, name))?.size ?? 0) > 0;
				} catch (error) {
					// An unreadable file is neither counted toward retention nor deleted.
					onError(error);
					return false;
				}
			}),
		removeSnapshot: (path) => {
			if (regularFile(path)) {
				try {
					unlinkSync(path);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
		},
		cleanupPartials: (dir, onError) => {
			for (const name of readdirSync(dir)) {
				const match = SNAPSHOT_PARTIAL_NAME.exec(name);
				if (!match) continue;
				try {
					const pid = Number(match[1]);
					// Capture and pruning are synchronous on the daemon's JS thread:
					// startup prunes before scheduling ticks; capture prunes only in finally.
					// Our PID therefore means a leftover, including PID 1 after a container restart.
					if (pid !== process.pid && isProcessAlive(pid)) continue;
					const path = join(dir, name);
					if (regularFile(path)) (io.remove ?? unlinkSync)(path);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") onError(error);
				}
			}
		},
		availableBytes: (dir) => {
			const stats = statfsSync(dir);
			return stats.bavail * stats.bsize;
		},
		now: () => new Date(),
		elapsedMs: () => performance.now(),
		setInterval: (fn, ms) => {
			const timer = setInterval(fn, ms);
			timer.unref?.();
			return timer;
		},
		clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
	};
}

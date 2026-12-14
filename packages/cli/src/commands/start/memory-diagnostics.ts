/**
 * Opt-in daemon memory diagnostics (#662). Off unless an environment variable
 * enables it, so production daemons pay nothing by default.
 *
 * - `BOUND_MEMORY_LOG_MS=<ms>`: every interval, log one `memory_sample` line
 *   with process RSS, JS heap, and JSC object counts, plus the running RSS
 *   peak and trough since the sampler started.
 * - `BOUND_HEAP_SNAPSHOT_DIR=<dir>`: enables heap snapshots written into
 *   `<dir>`. A snapshot is taken when the file `<dir>/snapshot.request` exists
 *   (the file is consumed), and, with `BOUND_HEAP_SNAPSHOT_RSS_MB=<mb>`, once
 *   each time RSS climbs past the threshold after having been below it, so the
 *   peak side of a swing is captured without an operator watching.
 *
 * Snapshot-only mode samples every 5 s. Snapshots use the V8 format so Chrome
 * DevTools can load them; they briefly stop the JS thread and can be large.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "@bound/shared";

export const SNAPSHOT_REQUEST_FILE = "snapshot.request";
const DEFAULT_SNAPSHOT_POLL_MS = 5_000;
const MB = 1024 * 1024;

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
	now(): Date;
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
	deps: MemoryDiagnosticsDeps = defaultDeps(),
): MemoryDiagnosticsHandle {
	let peakRss = 0;
	let troughRss = Number.POSITIVE_INFINITY;
	let aboveThreshold = false;
	if (config.snapshotDir) deps.ensureDir(config.snapshotDir);

	const snapshot = (reason: string, sample: MemorySample) => {
		if (!config.snapshotDir) return;
		const stamp = deps.now().toISOString().replace(/[:.]/g, "-");
		const path = join(config.snapshotDir, `bound-heap-${stamp}-${reason}.heapsnapshot`);
		try {
			deps.writeSnapshot(path);
			logger.info("[memory] heap snapshot written", {
				event: "heap_snapshot",
				reason,
				path,
				rss_mb: toMb(sample.rssBytes),
				heap_used_mb: toMb(sample.heapUsedBytes),
			});
		} catch (error) {
			logger.warn("[memory] heap snapshot failed", {
				reason,
				error: error instanceof Error ? error.message : String(error),
			});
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
		if (deps.exists(requestPath)) {
			deps.remove(requestPath);
			snapshot("request", sample);
		}
		const threshold = config.snapshotRssThresholdBytes;
		if (threshold !== null) {
			const above = sample.rssBytes >= threshold;
			if (above && !aboveThreshold) snapshot("rss-threshold", sample);
			aboveThreshold = above;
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

function defaultDeps(): MemoryDiagnosticsDeps {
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
		writeSnapshot: (path) => writeFileSync(path, Bun.generateHeapSnapshot("v8")),
		exists: existsSync,
		remove: (path) => rmSync(path, { force: true }),
		ensureDir: (path) => mkdirSync(path, { recursive: true }),
		now: () => new Date(),
		setInterval: (fn, ms) => {
			const timer = setInterval(fn, ms);
			timer.unref?.();
			return timer;
		},
		clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
	};
}

import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	type MemoryDiagnosticsDeps,
	type MemorySample,
	resolveMemoryDiagnosticsConfig,
	SNAPSHOT_REQUEST_FILE,
	startMemoryDiagnostics,
} from "../memory-diagnostics.js";

const MB = 1024 * 1024;

function sampleOf(rssMb: number): MemorySample {
	return {
		rssBytes: rssMb * MB,
		heapUsedBytes: 10 * MB,
		heapTotalBytes: 20 * MB,
		externalBytes: MB,
		arrayBuffersBytes: MB,
		jscHeapSizeBytes: 12 * MB,
		jscExtraMemoryBytes: 2 * MB,
		objectCount: 1234,
	};
}

function harness(rssSeries: number[]) {
	const files = new Set<string>();
	const snapshots: string[] = [];
	const infos: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
	let index = 0;
	let cleared = false;
	const deps: MemoryDiagnosticsDeps = {
		sample: () => sampleOf(rssSeries[Math.min(index++, rssSeries.length - 1)] ?? 0),
		writeSnapshot: (path) => snapshots.push(path),
		exists: (path) => files.has(path),
		remove: (path) => files.delete(path),
		ensureDir: () => {},
		now: () => new Date("2026-12-14T21:00:00.000Z"),
		setInterval: () => "timer",
		clearInterval: () => {
			cleared = true;
		},
	};
	const logger = {
		info: (msg: string, fields?: Record<string, unknown>) => infos.push({ msg, fields }),
		warn: () => {},
	};
	return { deps, logger, files, snapshots, infos, isCleared: () => cleared };
}

describe("resolveMemoryDiagnosticsConfig", () => {
	it("is off with no switches", () => {
		expect(resolveMemoryDiagnosticsConfig({})).toBeNull();
		expect(resolveMemoryDiagnosticsConfig({ BOUND_MEMORY_LOG_MS: "nope" })).toBeNull();
	});

	it("enables sampling and snapshots from env", () => {
		expect(
			resolveMemoryDiagnosticsConfig({
				BOUND_MEMORY_LOG_MS: "30000",
				BOUND_HEAP_SNAPSHOT_DIR: "/snaps",
				BOUND_HEAP_SNAPSHOT_RSS_MB: "1024",
			}),
		).toEqual({
			intervalMs: 30000,
			logSamples: true,
			snapshotDir: "/snaps",
			snapshotRssThresholdBytes: 1024 * MB,
		});
	});

	it("snapshot-only mode polls without logging samples", () => {
		expect(resolveMemoryDiagnosticsConfig({ BOUND_HEAP_SNAPSHOT_DIR: "/snaps" })).toEqual({
			intervalMs: 5000,
			logSamples: false,
			snapshotDir: "/snaps",
			snapshotRssThresholdBytes: null,
		});
	});
});

describe("startMemoryDiagnostics", () => {
	it("logs samples with running RSS peak and trough", () => {
		const h = harness([400, 1100, 380]);
		const handle = startMemoryDiagnostics(
			{ intervalMs: 1000, logSamples: true, snapshotDir: null, snapshotRssThresholdBytes: null },
			h.logger,
			h.deps,
		);
		handle.tick();
		handle.tick();
		handle.tick();
		const samples = h.infos.filter((entry) => entry.fields?.event === "memory_sample");
		expect(samples.map((entry) => entry.fields?.rss_mb)).toEqual([400, 1100, 380]);
		expect(samples.at(-1)?.fields).toMatchObject({
			rss_peak_mb: 1100,
			rss_trough_mb: 380,
			heap_used_mb: 10,
			object_count: 1234,
		});
		handle.stop();
		expect(h.isCleared()).toBe(true);
	});

	it("takes a snapshot when the request file appears and consumes it", () => {
		const h = harness([400, 400, 400]);
		const handle = startMemoryDiagnostics(
			{
				intervalMs: 1000,
				logSamples: false,
				snapshotDir: "/snaps",
				snapshotRssThresholdBytes: null,
			},
			h.logger,
			h.deps,
		);
		handle.tick();
		expect(h.snapshots).toEqual([]);
		h.files.add(join("/snaps", SNAPSHOT_REQUEST_FILE));
		handle.tick();
		handle.tick();
		expect(h.snapshots).toHaveLength(1);
		expect(h.snapshots[0]).toContain("request.heapsnapshot");
		expect(h.files.size).toBe(0);
		expect(h.infos.some((entry) => entry.fields?.event === "memory_sample")).toBe(false);
	});

	it("snapshots once per upward crossing of the RSS threshold", () => {
		const h = harness([500, 1200, 1300, 600, 1500]);
		const handle = startMemoryDiagnostics(
			{
				intervalMs: 1000,
				logSamples: false,
				snapshotDir: "/snaps",
				snapshotRssThresholdBytes: 1000 * MB,
			},
			h.logger,
			h.deps,
		);
		for (let i = 0; i < 5; i++) handle.tick();
		expect(h.snapshots).toHaveLength(2);
		expect(h.snapshots.every((path) => path.endsWith("rss-threshold.heapsnapshot"))).toBe(true);
	});

	it("real default deps produce a non-zero sample", () => {
		const infos: Array<Record<string, unknown> | undefined> = [];
		const handle = startMemoryDiagnostics(
			{ intervalMs: 60_000, logSamples: true, snapshotDir: null, snapshotRssThresholdBytes: null },
			{ info: (_msg, fields) => infos.push(fields as Record<string, unknown>), warn: () => {} },
		);
		handle.tick();
		handle.stop();
		const sample = infos.find((fields) => fields?.event === "memory_sample");
		expect(Number(sample?.rss_mb)).toBeGreaterThan(0);
		expect(Number(sample?.object_count)).toBeGreaterThan(0);
	});

	it("real default deps write a requested heap snapshot and consume the request", () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-heap-"));
		try {
			const snapDir = join(dir, "snaps");
			const infos: Array<Record<string, unknown> | undefined> = [];
			const handle = startMemoryDiagnostics(
				{
					intervalMs: 60_000,
					logSamples: false,
					snapshotDir: snapDir,
					snapshotRssThresholdBytes: null,
				},
				{ info: (_msg, fields) => infos.push(fields as Record<string, unknown>), warn: () => {} },
			);
			expect(existsSync(snapDir)).toBe(true);
			writeFileSync(join(snapDir, SNAPSHOT_REQUEST_FILE), "");
			handle.tick();
			handle.stop();
			expect(existsSync(join(snapDir, SNAPSHOT_REQUEST_FILE))).toBe(false);
			const written = readdirSync(snapDir).filter((name) => name.endsWith(".heapsnapshot"));
			expect(written).toHaveLength(1);
			expect(statSync(join(snapDir, written[0] as string)).size).toBeGreaterThan(0);
			expect(infos.some((fields) => fields?.event === "heap_snapshot")).toBe(true);
		} finally {
			cleanupTmpDirSync(dir);
		}
	});
});

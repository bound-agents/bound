import { describe, expect, it } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	createMemoryDiagnosticsDeps,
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
	const warnings: string[] = [];
	let now = new Date("2026-12-14T21:00:00.000Z");
	let index = 0;
	let cleared = false;
	const deps: MemoryDiagnosticsDeps = {
		sample: () => sampleOf(rssSeries[Math.min(index++, rssSeries.length - 1)] ?? 0),
		writeSnapshot: (path) => snapshots.push(path),
		exists: (path) => files.has(path),
		remove: (path) => files.delete(path),
		ensureDir: () => {},
		listSnapshots: () => [],
		removeSnapshot: (path) => files.delete(path),
		cleanupPartials: () => {},
		availableBytes: () => Number.MAX_SAFE_INTEGER,
		now: () => now,
		elapsedMs: () => now.getTime(),
		setInterval: () => "timer",
		clearInterval: () => {
			cleared = true;
		},
	};
	const logger = {
		info: (msg: string, fields?: Record<string, unknown>) => infos.push({ msg, fields }),
		warn: (msg: string) => warnings.push(msg),
	};
	return {
		deps,
		logger,
		files,
		snapshots,
		infos,
		warnings,
		setNow: (ms: number) => {
			now = new Date(ms);
		},
		isCleared: () => cleared,
	};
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

	it("rate limits threshold oscillations", () => {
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
		expect(h.snapshots).toHaveLength(1);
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

const snapshotConfig = {
	intervalMs: 5000,
	logSamples: false,
	snapshotDir: "/snaps",
	snapshotRssThresholdBytes: 1000 * MB,
};
const snapshotName = (day: number) =>
	`bound-heap-2026-12-${String(day).padStart(2, "0")}T21-00-00-000Z-rss-threshold.heapsnapshot`;

describe("snapshot resource bounds", () => {
	it("prunes to newest three at startup and after a write", () => {
		const h = harness([1200]);
		let names = [1, 2, 3, 4, 5].map(snapshotName);
		const removed: string[] = [];
		h.deps.listSnapshots = () => names;
		h.deps.removeSnapshot = (path) => {
			removed.push(path);
			names = names.filter((name) => join("/snaps", name) !== path);
		};
		h.deps.writeSnapshot = (path) => {
			h.snapshots.push(path);
			names.push(basename(path));
		};
		const handle = startMemoryDiagnostics(snapshotConfig, h.logger, h.deps);
		expect(removed).toEqual([join("/snaps", snapshotName(2)), join("/snaps", snapshotName(1))]);
		handle.tick();
		expect(names).toHaveLength(3);
		expect(removed).toContain(join("/snaps", snapshotName(3)));
	});

	it("captures sustained high RSS only every thirty minutes", () => {
		const h = harness([1200]);
		h.setNow(0);
		const handle = startMemoryDiagnostics(snapshotConfig, h.logger, h.deps);
		handle.tick();
		h.setNow(30 * 60_000 - 1);
		handle.tick();
		expect(h.snapshots).toHaveLength(1);
		h.setNow(30 * 60_000);
		handle.tick();
		expect(h.snapshots).toHaveLength(2);
	});

	it("skips low disk captures before invoking the writer and backs off", () => {
		const h = harness([1200]);
		h.setNow(0);
		h.deps.availableBytes = () => 1024 * MB + 2 * 1200 * MB - 1;
		const handle = startMemoryDiagnostics(snapshotConfig, h.logger, h.deps);
		handle.tick();
		expect(h.snapshots).toHaveLength(0);
		expect(h.warnings).toHaveLength(1);
		h.deps.availableBytes = () => Number.MAX_SAFE_INTEGER;
		handle.tick();
		expect(h.snapshots).toHaveLength(0);
		h.setNow(30 * 60_000);
		handle.tick();
		expect(h.snapshots).toHaveLength(1);
	});

	it("logs directory, prune, disk, request, and capture failures without throwing", () => {
		const h = harness([1200]);
		h.deps.ensureDir = () => {
			throw new Error("mkdir");
		};
		expect(() => startMemoryDiagnostics(snapshotConfig, h.logger, h.deps)).not.toThrow();
		expect(h.warnings.length).toBeGreaterThan(0);
		for (const failure of ["prune", "disk", "request", "capture"]) {
			const h = harness([1200]);
			if (failure === "prune")
				h.deps.listSnapshots = () => {
					throw new Error("prune");
				};
			if (failure === "disk")
				h.deps.availableBytes = () => {
					throw new Error("disk");
				};
			if (failure === "request")
				h.deps.exists = () => {
					throw new Error("request");
				};
			if (failure === "capture")
				h.deps.writeSnapshot = () => {
					throw new Error("capture");
				};
			const handle = startMemoryDiagnostics(snapshotConfig, h.logger, h.deps);
			expect(() => handle.tick()).not.toThrow();
			expect(h.warnings.length).toBeGreaterThan(0);
		}
	});

	it("default pruning preserves links, directories, nested and near-match files", () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-retention-"));
		try {
			const snaps = join(dir, "snaps");
			mkdirSync(snaps);
			for (const day of [1, 2, 3, 4, 5]) writeFileSync(join(snaps, snapshotName(day)), "fixture");
			const outside = join(dir, "outside");
			writeFileSync(outside, "untouched");
			symlinkSync(outside, join(snaps, snapshotName(6)));
			mkdirSync(join(snaps, snapshotName(7)));
			writeFileSync(join(snaps, snapshotName(7), snapshotName(1)), "nested");
			writeFileSync(join(snaps, `copy-${snapshotName(1)}`), "foreign");
			const handle = startMemoryDiagnostics(
				{ ...snapshotConfig, snapshotDir: snaps },
				{ info: () => {}, warn: () => {} },
			);
			handle.stop();
			expect(existsSync(join(snaps, snapshotName(1)))).toBe(false);
			expect(existsSync(join(snaps, snapshotName(2)))).toBe(false);
			expect(readdirSync(snaps)).toHaveLength(6);
			expect(statSync(outside).size).toBe(9);
		} finally {
			cleanupTmpDirSync(dir);
		}
	});
	it("does not accept a trailing newline, unknown reason, or path as its own name", () => {
		const h = harness([1200]);
		const removed: string[] = [];
		h.deps.listSnapshots = () => [
			snapshotName(1),
			snapshotName(2),
			snapshotName(3),
			snapshotName(4),
			`${snapshotName(1)}\n`,
			snapshotName(1).replace("rss-threshold", "foreign"),
			`../${snapshotName(1)}`,
		];
		h.deps.removeSnapshot = (path) => {
			removed.push(path);
		};
		startMemoryDiagnostics(snapshotConfig, h.logger, h.deps);
		expect(removed).toEqual([join("/snaps", snapshotName(1))]);
	});

	it("continues pruning after an individual deletion fails", () => {
		const h = harness([1200]);
		h.deps.listSnapshots = () => [1, 2, 3, 4, 5].map(snapshotName);
		const attempts: string[] = [];
		h.deps.removeSnapshot = (path) => {
			attempts.push(path);
			throw new Error("unlink denied");
		};
		expect(() => startMemoryDiagnostics(snapshotConfig, h.logger, h.deps)).not.toThrow();
		expect(attempts).toHaveLength(2);
		expect(h.warnings).toHaveLength(2);
	});

	it("manual requests use the disk check and suppress a simultaneous automatic capture", () => {
		const h = harness([1200]);
		h.deps.availableBytes = () => 0;
		h.files.add(join("/snaps", SNAPSHOT_REQUEST_FILE));
		const handle = startMemoryDiagnostics(snapshotConfig, h.logger, h.deps);
		handle.tick();
		expect(h.snapshots).toHaveLength(0);
		expect(h.files.size).toBe(0);
		expect(h.warnings).toHaveLength(1);
		h.deps.availableBytes = () => 1024 * MB + 2 * 1200 * MB;
		h.files.add(join("/snaps", SNAPSHOT_REQUEST_FILE));
		handle.tick();
		expect(h.snapshots).toHaveLength(1);
		expect(h.snapshots[0]).toEndWith("request.heapsnapshot");
	});

	it.each(["", "/"])(
		"refuses a symlinked snapshot directory with suffix %j without touching its files or request",
		(suffix) => {
			const dir = mkdtempSync(join(tmpdir(), "bound-retention-link-"));
			try {
				const target = join(dir, "target");
				mkdirSync(target);
				for (const day of [1, 2, 3, 4, 5])
					writeFileSync(join(target, snapshotName(day)), "fixture");
				writeFileSync(join(target, SNAPSHOT_REQUEST_FILE), "");
				const link = join(dir, "link");
				symlinkSync(target, link, "junction");
				const warnings: string[] = [];
				const handle = startMemoryDiagnostics(
					{ ...snapshotConfig, snapshotDir: `${link}${suffix}` },
					{ info: () => {}, warn: (msg) => warnings.push(msg) },
				);
				try {
					expect(() => handle.tick()).not.toThrow();
				} finally {
					handle.stop();
				}
				expect(readdirSync(target)).toHaveLength(6);
				expect(warnings.length).toBeGreaterThan(0);
			} finally {
				cleanupTmpDirSync(dir);
			}
		},
	);
	it("does not prune the capture just written when wall time moves backwards", () => {
		const h = harness([1200]);
		let names = [10, 11, 12].map(snapshotName);
		h.deps.listSnapshots = () => names;
		h.deps.removeSnapshot = (path) => {
			names = names.filter((name) => name !== basename(path));
		};
		h.deps.writeSnapshot = (path) => {
			h.snapshots.push(path);
			names.push(basename(path));
		};
		const handle = startMemoryDiagnostics(snapshotConfig, h.logger, h.deps);
		h.setNow(new Date("2026-12-01T00:00:00.000Z").getTime());
		handle.tick();
		expect(h.snapshots).toHaveLength(1);
		expect(names).toContain(basename(h.snapshots[0] ?? ""));
		expect(names).toHaveLength(3);
	});

	it("uses elapsed time for cooldown when the wall clock moves backwards", () => {
		const h = harness([1200]);
		let elapsed = 0;
		h.deps.elapsedMs = () => elapsed;
		const handle = startMemoryDiagnostics(snapshotConfig, h.logger, h.deps);
		handle.tick();
		h.setNow(new Date("2026-12-01T00:00:00.000Z").getTime());
		elapsed = 30 * 60_000 - 1;
		handle.tick();
		expect(h.snapshots).toHaveLength(1);
		elapsed++;
		handle.tick();
		expect(h.snapshots).toHaveLength(2);
	});

	it("prunes after a failed capture", () => {
		const h = harness([1200]);
		let names = [3, 4, 5].map(snapshotName);
		h.deps.listSnapshots = () => names;
		h.deps.removeSnapshot = (path) => {
			names = names.filter((name) => name !== basename(path));
		};
		h.deps.writeSnapshot = () => {
			throw new Error("write failed");
		};
		const handle = startMemoryDiagnostics(snapshotConfig, h.logger, h.deps);
		names.push(snapshotName(1), snapshotName(2));
		handle.tick();
		expect(names).toEqual([3, 4, 5].map(snapshotName));
		expect(h.warnings).toHaveLength(1);
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY])(
		"refuses non-finite available bytes %j",
		(freeBytes) => {
			const h = harness([1200]);
			h.deps.availableBytes = () => freeBytes;
			const handle = startMemoryDiagnostics(snapshotConfig, h.logger, h.deps);
			handle.tick();
			expect(h.snapshots).toHaveLength(0);
			expect(h.warnings).toHaveLength(1);
		},
	);
});

function withSnapshotDir(run: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "bound-heap-io-"));
	try {
		run(dir);
	} finally {
		cleanupTmpDirSync(dir);
	}
}

function startWithFs(dir: string, deps = createMemoryDiagnosticsDeps()) {
	return startMemoryDiagnostics(
		{ ...snapshotConfig, snapshotDir: dir },
		{ info: () => {}, warn: () => {} },
		{ ...deps, setInterval: () => null, clearInterval: () => {} },
	);
}

const partialName = (name: string, pid = process.pid) => `${name}.partial-${pid}`;

describe("snapshot filesystem protections", () => {
	it("publishes the final name only after generation and writing succeed", () => {
		withSnapshotDir((dir) => {
			const path = join(dir, snapshotName(1));
			const otherPartial = partialName(snapshotName(2), process.ppid);
			expect(process.ppid).not.toBe(process.pid);
			writeFileSync(join(dir, otherPartial), "other live writer");
			startWithFs(dir).stop();
			const deps = createMemoryDiagnosticsDeps({
				generate: () => {
					expect(existsSync(path)).toBe(false);
					expect(readdirSync(dir).sort()).toEqual(
						[partialName(basename(path)), otherPartial].sort(),
					);
					return "complete snapshot";
				},
			});
			deps.writeSnapshot(path);
			expect(readdirSync(dir).sort()).toEqual([basename(path), otherPartial].sort());
			expect(readFileSync(path, "utf8")).toBe("complete snapshot");
			expect(readFileSync(join(dir, otherPartial), "utf8")).toBe("other live writer");
		});
	});

	it("opens the partial exclusively without truncating an existing file", () => {
		withSnapshotDir((dir) => {
			const path = join(dir, snapshotName(1));
			const partial = join(dir, partialName(basename(path)));
			writeFileSync(partial, "active writer");
			let generated = false;
			const deps = createMemoryDiagnosticsDeps({
				generate: () => {
					generated = true;
					return "new snapshot";
				},
			});
			expect(() => deps.writeSnapshot(path)).toThrow();
			expect(generated).toBe(false);
			expect(readFileSync(partial, "utf8")).toBe("active writer");
			expect(existsSync(path)).toBe(false);
		});
	});

	it("removes its partial after a write error", () => {
		withSnapshotDir((dir) => {
			const path = join(dir, snapshotName(1));
			let attempted = false;
			const deps = createMemoryDiagnosticsDeps({
				generate: () => "snapshot",
				write: () => {
					attempted = true;
					expect(readdirSync(dir)).toEqual([partialName(basename(path))]);
					throw new Error("disk write failed");
				},
			});
			expect(() => deps.writeSnapshot(path)).toThrow("disk write failed");
			expect(attempted).toBe(true);
			expect(readdirSync(dir)).toEqual([]);
		});
	});

	it("removes its partial after generation fails", () => {
		withSnapshotDir((dir) => {
			const deps = createMemoryDiagnosticsDeps({
				generate: () => {
					throw new Error("capture failed");
				},
			});
			expect(() => deps.writeSnapshot(join(dir, snapshotName(1)))).toThrow("capture failed");
			expect(readdirSync(dir)).toEqual([]);
		});
	});

	it("zero-byte final files cannot displace good snapshots", () => {
		withSnapshotDir((dir) => {
			for (const day of [1, 2, 3]) writeFileSync(join(dir, snapshotName(day)), "good");
			for (const day of [4, 5, 6]) writeFileSync(join(dir, snapshotName(day)), "");
			startWithFs(dir).stop();
			for (const day of [1, 2, 3]) {
				expect(existsSync(join(dir, snapshotName(day)))).toBe(true);
				expect(readFileSync(join(dir, snapshotName(day)), "utf8")).toBe("good");
			}
		});
	});

	it("cleans only exact regular stale partials and preserves active writers", () => {
		withSnapshotDir((dir) => {
			const stale = partialName(snapshotName(1), 123);
			const active = partialName(snapshotName(2), 456);
			const link = partialName(snapshotName(3), 123);
			const directory = partialName(snapshotName(4), 123);
			const foreign = `copy-${stale}`;
			const nearMatch = `${stale}.extra`;
			writeFileSync(join(dir, stale), "incomplete");
			writeFileSync(join(dir, active), "writing");
			writeFileSync(join(dir, foreign), "foreign");
			writeFileSync(join(dir, nearMatch), "foreign");
			symlinkSync(join(dir, active), join(dir, link));
			mkdirSync(join(dir, directory));
			writeFileSync(join(dir, directory, stale), "nested");
			const deps = createMemoryDiagnosticsDeps({ isProcessAlive: (pid) => pid === 456 });
			startWithFs(dir, deps).stop();
			expect(existsSync(join(dir, stale))).toBe(false);
			expect(existsSync(join(dir, active))).toBe(true);
			expect(readFileSync(join(dir, active), "utf8")).toBe("writing");
			expect(lstatSync(join(dir, link)).isSymbolicLink()).toBe(true);
			expect(readFileSync(join(dir, directory, stale), "utf8")).toBe("nested");
			expect(readFileSync(join(dir, foreign), "utf8")).toBe("foreign");
			expect(readFileSync(join(dir, nearMatch), "utf8")).toBe("foreign");
		});
	});

	it("removes a leftover own-PID partial even when that PID is alive", () => {
		withSnapshotDir((dir) => {
			const partial = join(dir, partialName(snapshotName(1)));
			writeFileSync(partial, "killed predecessor");
			startWithFs(dir, createMemoryDiagnosticsDeps({ isProcessAlive: () => true })).stop();
			expect(existsSync(partial)).toBe(false);
		});
	});

	it.each([
		["stat", "EPERM"],
		["stat", "EBUSY"],
		["unlink", "EPERM"],
		["unlink", "EBUSY"],
	] as const)(
		"isolates a partial %s failure (%s) from other partials and final retention",
		(operation, code) => {
			withSnapshotDir((dir) => {
				const partials = [1, 2].map((day) => join(dir, partialName(snapshotName(day), 123)));
				for (const partial of partials) writeFileSync(partial, "stale");
				// Fail the first enumerated entry so the other partial must be handled afterward.
				const [blocked, removable] = readdirSync(dir).map((name) => join(dir, name));
				expect(blocked).toBeDefined();
				expect(removable).toBeDefined();
				for (const day of [1, 2, 3, 4, 5]) writeFileSync(join(dir, snapshotName(day)), "good");
				const error = Object.assign(new Error("blocked partial"), { code });
				const failures: unknown[] = [];
				const deps = createMemoryDiagnosticsDeps({
					isProcessAlive: () => false,
					stat: ((path: string) => {
						if (operation === "stat" && path === blocked) throw error;
						return lstatSync(path);
					}) as typeof lstatSync,
					remove: (path) => {
						if (operation === "unlink" && path === blocked) throw error;
						unlinkSync(path);
					},
				});
				const handle = startMemoryDiagnostics(
					{ ...snapshotConfig, snapshotDir: dir },
					{ info: () => {}, warn: (_msg, fields) => failures.push(fields) },
					{ ...deps, setInterval: () => null, clearInterval: () => {} },
				);
				handle.stop();
				expect(existsSync(removable)).toBe(false);
				expect(existsSync(blocked)).toBe(true);
				expect(existsSync(join(dir, snapshotName(1)))).toBe(false);
				expect(existsSync(join(dir, snapshotName(2)))).toBe(false);
				for (const day of [3, 4, 5]) expect(existsSync(join(dir, snapshotName(day)))).toBe(true);
				expect(failures).toHaveLength(1);
			});
		},
	);

	it.each([
		["EPERM", 4],
		["EPERM", 1],
		["EBUSY", 4],
		["EBUSY", 1],
	] as const)("skips a final snapshot whose stat fails with %s (day %i)", (code, blockedDay) => {
		withSnapshotDir((dir) => {
			const days = [1, 2, 3, 4, 5];
			for (const day of days) writeFileSync(join(dir, snapshotName(day)), "good");
			const error = Object.assign(new Error("blocked snapshot"), { code });
			const failures: unknown[] = [];
			const deps = createMemoryDiagnosticsDeps({
				stat: ((path: string) => {
					if (basename(path) === snapshotName(blockedDay)) throw error;
					return lstatSync(path);
				}) as typeof lstatSync,
			});
			startMemoryDiagnostics(
				{ ...snapshotConfig, snapshotDir: dir },
				{ info: () => {}, warn: (_msg, fields) => failures.push(fields) },
				{ ...deps, setInterval: () => null, clearInterval: () => {} },
			).stop();
			const newestReadable = days.filter((day) => day !== blockedDay).slice(-3);
			expect(readdirSync(dir).sort()).toEqual(
				[blockedDay, ...newestReadable].sort().map(snapshotName),
			);
			expect(failures).toEqual([{ error: "blocked snapshot" }]);
		});
	});

	it("retains final snapshots even when listing partials fails", () => {
		const h = harness([1200]);
		h.deps.cleanupPartials = () => {
			throw Object.assign(new Error("read denied"), { code: "EPERM" });
		};
		h.deps.listSnapshots = () => [1, 2, 3, 4, 5].map(snapshotName);
		const removed: string[] = [];
		h.deps.removeSnapshot = (path) => {
			removed.push(path);
		};
		startMemoryDiagnostics(snapshotConfig, h.logger, h.deps).stop();
		expect(removed).toEqual([join("/snaps", snapshotName(2)), join("/snaps", snapshotName(1))]);
		expect(h.warnings).toHaveLength(1);
	});

	it("continues pruning when a listed file vanishes before stat", () => {
		withSnapshotDir((dir) => {
			for (const day of [1, 2, 3, 4, 5]) writeFileSync(join(dir, snapshotName(day)), "good");
			const deps = createMemoryDiagnosticsDeps({
				stat: ((path: string) => {
					if (basename(path) === snapshotName(2)) {
						throw Object.assign(new Error("vanished"), { code: "ENOENT" });
					}
					return lstatSync(path);
				}) as typeof lstatSync,
			});
			startWithFs(dir, deps).stop();
			expect(existsSync(join(dir, snapshotName(1)))).toBe(false);
			expect(existsSync(join(dir, snapshotName(2)))).toBe(true);
			for (const day of [3, 4, 5]) expect(existsSync(join(dir, snapshotName(day)))).toBe(true);
		});
	});
});

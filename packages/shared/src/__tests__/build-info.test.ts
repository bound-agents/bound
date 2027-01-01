// @scans-sources packages/web
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatVersionLine, getBuildInfo, loadBuildInfo } from "../build-info";

// The generated module (build-info-generated.ts) may or may not be present
// depending on whether a build ran in this tree. These tests pin the contract
// that holds in BOTH cases: getBuildInfo() returns well-formed string fields,
// loadBuildInfo() never throws, and after a load getBuildInfo() reflects
// whatever the module resolved to (generated values when present, the
// "dev"/"unknown" fallback when absent).

describe("build-info", () => {
	it("getBuildInfo returns well-formed string fields", () => {
		const info = getBuildInfo();
		expect(typeof info.version).toBe("string");
		expect(typeof info.commitHash).toBe("string");
		expect(typeof info.buildTime).toBe("string");
		expect(info.version.length).toBeGreaterThan(0);
		expect(info.commitHash.length).toBeGreaterThan(0);
		expect(info.buildTime.length).toBeGreaterThan(0);
	});

	it("loadBuildInfo resolves without throwing", async () => {
		await expect(loadBuildInfo()).resolves.toBeUndefined();
	});

	it("loadBuildInfo is idempotent — the cached value is stable across repeated calls", async () => {
		await loadBuildInfo();
		const first = getBuildInfo();
		await loadBuildInfo();
		await Promise.all([loadBuildInfo(), loadBuildInfo()]);
		const second = getBuildInfo();
		// Same resolved snapshot before and after redundant loads.
		expect(second).toEqual(first);
	});

	it("after a successful load, fields are not empty", async () => {
		await loadBuildInfo();
		const info = getBuildInfo();
		// When the generated file is absent these equal the fallback; when
		// present they equal the generated constants. Either way, non-empty.
		expect(info.version).not.toBe("");
		expect(info.commitHash).not.toBe("");
		expect(info.buildTime).not.toBe("");
	});

	describe("formatVersionLine", () => {
		it("renders `<binary> <version> (<commit>, built <time>)` from explicit info", () => {
			expect(
				formatVersionLine("bound", {
					version: "0.0.274",
					commitHash: "abc1234",
					buildTime: "2026-11-29T06:00:00.000Z",
				}),
			).toBe("bound 0.0.274 (abc1234, built 2026-11-29T06:00:00.000Z)");
		});

		it("keeps the `<binary> <version> ` prefix release smoke checks match", () => {
			const line = formatVersionLine("boundctl", {
				version: "1.2.3-rc.1",
				commitHash: "dev",
				buildTime: "unknown",
			});
			expect(line.startsWith("boundctl 1.2.3-rc.1 ")).toBe(true);
		});

		it("defaults to the cached build info", async () => {
			await loadBuildInfo();
			const info = getBuildInfo();
			expect(formatVersionLine("boundless")).toBe(
				`boundless ${info.version} (${info.commitHash}, built ${info.buildTime})`,
			);
		});
	});

	describe("browser bundle boundary", () => {
		// Rollup statically follows browser.ts whenever a Svelte component imports a
		// runtime value from @bound/shared. Re-exporting build-info.ts there drags in its
		// dynamic import of the gitignored build-info-generated module and fails
		// `vite build` from a source checkout.
		it("browser.ts does not re-export build-info", () => {
			const source = readFileSync(join(import.meta.dir, "..", "browser.ts"), "utf8");
			const exportLines = source.split("\n").filter((line) => line.startsWith("export"));
			expect(exportLines.length).toBeGreaterThan(0);
			expect(exportLines.some((line) => line.includes("build-info"))).toBe(false);
		});

		it("the web vite config stubs the generated build-info module", () => {
			const source = readFileSync(
				join(import.meta.dir, "..", "..", "..", "web", "vite.config.ts"),
				"utf8",
			);
			expect(source).toContain('id.endsWith("/build-info-generated.js")');
		});
	});
});

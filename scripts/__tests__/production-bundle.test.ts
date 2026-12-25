import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanupTmpDir } from "../../packages/shared/src/test-utils";
import { compileBoundless } from "../build";
import {
	assertProductionReactBundle,
	findDevelopmentReactMarkers,
	PRODUCTION_DEFINE,
} from "../production-bundle";

const LESS_ROOT = resolve(import.meta.dir, "..", "..", "packages", "less");

describe("production bundle defines (#660)", () => {
	it("pins process.env.NODE_ENV to production", () => {
		expect(PRODUCTION_DEFINE).toEqual({ "process.env.NODE_ENV": '"production"' });
	});

	it("selects the production reconciler and drops the development build", async () => {
		// ink owns the react-reconciler dependency (isolated linker: not hoisted).
		const inkDir = resolve(Bun.resolveSync("ink", LESS_ROOT), "..");
		const entry = Bun.resolveSync("react-reconciler", inkDir);
		const result = await Bun.build({
			entrypoints: [entry],
			target: "bun",
			format: "esm",
			define: PRODUCTION_DEFINE,
		});
		expect(result.success).toBe(true);
		const text = await result.outputs[0].text();
		expect(findDevelopmentReactMarkers(text)).toEqual([]);
		// Production reconciler is present; the dev-only warning text is not.
		expect(text).toContain("react-reconciler.production");
	}, 60000);

	it("compiles the real boundless entrypoint without development React", async () => {
		const dir = mkdtempSync(join(tmpdir(), "prod-boundless-"));
		try {
			const outfile = join(dir, "boundless");
			await compileBoundless(outfile);
			assertProductionReactBundle(process.platform === "win32" ? `${outfile}.exe` : outfile);
		} finally {
			await cleanupTmpDir(dir);
		}
	}, 60000);
});

describe("assertProductionReactBundle", () => {
	it("flags a binary that embeds the development reconciler", () => {
		const dir = mkdtempSync(join(tmpdir(), "prod-bundle-"));
		try {
			const bad = join(dir, "bad");
			writeFileSync(bad, "xx node_modules/react-reconciler/cjs/react-reconciler.development.js xx");
			expect(() => assertProductionReactBundle(bad)).toThrow(/react-reconciler\.development/);
			const good = join(dir, "good");
			writeFileSync(good, "xx node_modules/react-reconciler/cjs/react-reconciler.production.js xx");
			expect(() => assertProductionReactBundle(good)).not.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	it("lists every development marker it finds", () => {
		expect(
			findDevelopmentReactMarkers("react.development.js scheduler.development.js react.production"),
		).toEqual(["react.development", "scheduler.development"]);
	});
});

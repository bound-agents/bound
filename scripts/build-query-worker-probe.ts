#!/usr/bin/env bun
/**
 * Compile only `dist/query-worker-probe` (#713, #826) with the same compile
 * settings `scripts/build.ts` uses for `dist/bound`. The probe re-runs itself
 * as a query worker process, as `dist/bound` does. CI uses this to smoke-test
 * the worker path from a compiled binary on Linux, macOS, and Windows without
 * running the full build.
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

async function main(): Promise<void> {
	const outfile = resolve("dist/query-worker-probe");
	const result = await Bun.build({
		entrypoints: [resolve("scripts/query-worker-probe.ts")],
		compile: {
			target: `bun-${process.platform}-${process.arch}` as `bun-${string}-${string}`,
			outfile,
			autoloadDotenv: false,
			autoloadBunfig: false,
		},
		format: "esm",
		bytecode: true,
	});
	if (!result.success) {
		for (const log of result.logs) console.error(log);
		throw new Error("query-worker-probe build failed");
	}
	if (process.platform === "darwin") {
		execFileSync("codesign", ["--force", "--sign", "-", outfile], { stdio: "ignore" });
	}
	console.log(`built ${outfile}`);
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	});
}

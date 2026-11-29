#!/usr/bin/env bun
/**
 * Stages the just-bash Worker assets that `bun build --compile` misses inside node_modules: the CPython worker
 * and its vendor files (copied unchanged), and the sqlite3 worker (bundled with sql.js inlined). js-exec needs no
 * staged asset: just-bash 3.x runs it on the `run` package, whose QuickJS worker is spawned from inline source.
 */

import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");
const OUT_DIR = join(ROOT, "packages/sandbox/src/_runtime");

/**
 * Locate the just-bash install. Bun's flat layout puts it under
 * node_modules/.bun/just-bash@<version>/node_modules/just-bash, but we'll
 * also accept a direct node_modules/just-bash for toolchains that lay
 * things out more conventionally.
 */
function findJustBashDir(): string {
	const direct = join(ROOT, "node_modules/just-bash");
	if (existsSync(join(direct, "package.json"))) return direct;

	const bunCache = join(ROOT, "node_modules/.bun");
	if (existsSync(bunCache)) {
		const entries = readdirSync(bunCache).filter((n) => n.startsWith("just-bash@"));
		if (entries.length > 0) {
			// Pick the first (there should be only one); Bun hoists to a single version.
			const candidate = join(bunCache, entries[0], "node_modules/just-bash");
			if (existsSync(join(candidate, "package.json"))) return candidate;
		}
	}
	throw new Error("Could not locate just-bash in node_modules. Run `bun install` first.");
}

/**
 * Find one of just-bash's lazy-loaded chunks by its unhashed name prefix.
 * Chunk filenames include a Bun content-hash suffix that changes across
 * upstream versions (e.g. `python3-SG3DOKBZ.js`), so we can't hardcode.
 * The pattern also excludes literal names like `js-exec-worker.js` that
 * happen to share a prefix but lack the hash suffix.
 */
function findChunk(justBashDir: string, prefix: string): string {
	const pattern = new RegExp(`^${prefix}-[A-Z0-9]+\\.js$`);
	const chunksDir = join(justBashDir, "dist/bundle/chunks");
	const candidates = readdirSync(chunksDir).filter((n) => pattern.test(n));
	if (candidates.length === 0) {
		throw new Error(`No chunk matching ${pattern} in ${chunksDir}`);
	}
	if (candidates.length > 1) {
		throw new Error(
			`Expected exactly one chunk matching ${pattern} but found ${candidates.length}: ${candidates.join(", ")}`,
		);
	}
	return join(chunksDir, candidates[0]);
}

/**
 * Bundle the sqlite3 worker with sql.js inlined.
 *
 * The sqlite3 worker imports an external package
 * (sql.js) that won't be resolvable at runtime when the worker is materialized
 * to ~/.bound/sandbox-runtime/. We bundle it so sql.js (minus its WASM binary)
 * is fully self-contained. The WASM binary (`sql-wasm.wasm`) is materialized
 * as a sibling file — sql.js's emscripten code resolves it via `__dirname`.
 */
async function bundleSqlite3Worker(sourcePath: string, outPath: string): Promise<void> {
	const result = await Bun.build({
		entrypoints: [sourcePath],
		target: "node",
		format: "esm",
		external: ["node:*"],
	});
	if (!result.success) {
		const msg = result.logs.map((l) => String(l)).join("\n");
		throw new Error(`Failed to bundle sqlite3-worker: ${msg}`);
	}
	if (result.outputs.length !== 1) {
		throw new Error(`Expected exactly 1 bundler output, got ${result.outputs.length}`);
	}
	const bundled = await result.outputs[0].text();
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, bundled);
}

/**
 * Find the sqlite3 implementation chunk — the file that contains the
 * `findWorkerPath` function and spawns the sqlite3 worker. This is NOT
 * the entry chunk (`sqlite3-TE5AIOTF.js`) but a dependency chunk that
 * contains the string "sqlite3-worker.js".
 */
function findSqlite3ImplChunk(justBashDir: string): string {
	const chunksDir = join(justBashDir, "dist/bundle/chunks");
	const pattern = /^chunk-[A-Z0-9]+\.js$/;
	const candidates = readdirSync(chunksDir).filter((n) => pattern.test(n));
	for (const name of candidates) {
		const path = join(chunksDir, name);
		const content = readFileSync(path, "utf8");
		if (content.includes('"sqlite3-worker.js"') && content.includes("sqlite3 worker not found")) {
			return path;
		}
	}
	throw new Error(`No chunk containing sqlite3 worker spawning logic found in ${chunksDir}`);
}

async function main() {
	console.log("Preparing sandbox worker runtime...");
	const justBashDir = findJustBashDir();
	console.log(`  just-bash: ${justBashDir}`);

	// Wipe + recreate the output dir so stale copies from previous versions
	// don't leak into the embedded bundle.
	if (existsSync(OUT_DIR)) rmSync(OUT_DIR, { recursive: true, force: true });
	mkdirSync(OUT_DIR, { recursive: true });

	// ── Python worker (uses only Bun-compatible node:* APIs) ──
	// Copied unchanged: just-bash 3.x forwards piped stdin to CPython itself.
	const pyWorkerSrc = join(justBashDir, "dist/bundle/chunks/worker.js");
	const pyWorkerDst = join(OUT_DIR, "worker-python.js");
	copyFileSync(pyWorkerSrc, pyWorkerDst);
	console.log(`  python worker: ${pyWorkerDst}`);

	// ── CPython vendor assets (python.cjs, python.wasm, python313.zip) ──
	const vendorSrc = join(justBashDir, "vendor/cpython-emscripten");
	for (const name of ["python.cjs", "python.wasm", "python313.zip"]) {
		copyFileSync(join(vendorSrc, name), join(OUT_DIR, name));
	}
	console.log("  cpython vendor: python.cjs + python.wasm + python313.zip");

	// ── sqlite3 worker (bundle + inline sql.js) ──
	const sqlite3WorkerSrc = join(justBashDir, "dist/bundle/chunks/sqlite3-worker.js");
	const sqlite3WorkerDst = join(OUT_DIR, "worker-sqlite3.js");
	await bundleSqlite3Worker(sqlite3WorkerSrc, sqlite3WorkerDst);
	console.log(`  sqlite3 worker: ${sqlite3WorkerDst} (bundled + sql.js inlined)`);

	// ── sql-wasm.wasm (sibling of the bundled sqlite3 worker) ──
	const bunCache = join(ROOT, "node_modules/.bun");
	const sqlJsPkg = readdirSync(bunCache).find((n) => n.startsWith("sql.js@"));
	if (!sqlJsPkg) throw new Error("Could not locate sql.js in node_modules/.bun");
	const sqlWasmSrc = join(bunCache, sqlJsPkg, "node_modules/sql.js/dist/sql-wasm.wasm");
	copyFileSync(sqlWasmSrc, join(OUT_DIR, "sql-wasm.wasm"));
	console.log("  sql-wasm.wasm: sql-wasm.wasm");

	// ── Locate the outer command chunks so the build.ts plugin can target ──
	// them precisely. Hashes change across upstream versions so we write
	// the resolved paths to a manifest the plugin reads at build time.
	const pythonChunk = findChunk(justBashDir, "python3");
	const jsExecChunk = findChunk(justBashDir, "js-exec");
	const sqlite3ImplChunk = findSqlite3ImplChunk(justBashDir);

	// ── Write a manifest with file hashes for runtime cache-keying ──
	// The runtime materializer uses this hash to pick a stable on-disk
	// location and skip re-materialization when the embedded assets haven't
	// changed between releases.
	const files = [
		"worker-python.js",
		"python.cjs",
		"python.wasm",
		"python313.zip",
		"worker-sqlite3.js",
		"sql-wasm.wasm",
	];
	const hasher = createHash("sha256");
	for (const f of files) {
		hasher.update(f);
		hasher.update("\0");
		hasher.update(readFileSync(join(OUT_DIR, f)));
		hasher.update("\0");
	}
	const manifestHash = hasher.digest("hex").slice(0, 16);

	const manifest = {
		// Hash keys a stable materialization directory; regenerated on every
		// asset change so old runtimes aren't reused after upstream bumps.
		hash: manifestHash,
		files,
		// Chunk paths consumed by the build.ts plugin to rewrite worker spawns.
		chunks: {
			python3: pythonChunk,
			jsExec: jsExecChunk,
			sqlite3: sqlite3ImplChunk,
		},
	};
	writeFileSync(join(OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2));
	console.log(`  manifest: hash=${manifestHash}`);

	console.log("Sandbox runtime prepared.\n");
}

main().catch((err) => {
	console.error("Failed to prepare sandbox runtime:", err);
	process.exit(1);
});

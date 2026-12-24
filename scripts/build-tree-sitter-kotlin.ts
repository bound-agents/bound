#!/usr/bin/env bun
/**
 * Builds tree-sitter-kotlin's native addon AFTER dependency linking completes.
 *
 * Context (release run 45222779309, CI runs 44634982514 / 44642575960):
 * tree-sitter-kotlin@0.3.8 ships NO prebuilds, so its `install: node-gyp-build`
 * lifecycle script falls through to `node-gyp rebuild`. tree-sitter-kotlin is in
 * Bun's default-trusted list (`bun pm default-trusted`), so Bun's isolated linker
 * runs that install script DURING linking — before node-gyp's own dependencies
 * (`tar`, `env-paths`, `nopt`) are symlinked into place. The build then dies with
 * `Cannot find module 'tar'` and `bun install --frozen-lockfile` fails. Every
 * other Tree-sitter grammar ships linux/darwin/win32 prebuilds, so node-gyp-build
 * resolves a prebuild and never invokes node-gyp during linking.
 *
 * The fix removes tree-sitter-kotlin from the trusted set (an explicit
 * `trustedDependencies` in the root package.json that reproduces the rest of the
 * currently-running set) so Bun never runs its install script at link time, and
 * builds the addon here instead. Bun runs the root `postinstall` only after
 * every dependency is linked, so node-gyp's own dependencies exist by the time
 * this runs and the build cannot race the linker.
 *
 * This is deliberately a plain `node-gyp-build` invocation (the same command the
 * package's own `install` script would have run), not the release staging logic
 * in `scripts/tree-sitter-native-staging.ts`, which audits every grammar's addon
 * (ELF/PE/Mach-O architecture, no libnode on Linux) and rebuilds against pinned
 * Node headers with `NODE_GYP_NODEDIR` where needed. This script just
 * reproduces the ordinary dev/CI-test build, then copies the addon to
 * `prebuilds/<platform>-<arch>/tree-sitter-kotlin.node` — the static path the
 * patched loader requires under Bun on every platform, and the file
 * `bun build --compile` embeds. Staging later audits that same path and
 * overwrites it if needed, so this must be idempotent and must not conflict.
 *
 * Idempotent: if a `build/Release/*.node` already exists for kotlin, skip the
 * build; the prebuild copy is refreshed only when missing.
 *
 * Run: bun run scripts/build-tree-sitter-kotlin.ts
 * Wired into: root `postinstall`.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describeSkeletonPackage } from "./package-skeleton";

const workspaceRoot = resolve(import.meta.dir, "..");

/**
 * Resolve the installed tree-sitter-kotlin package directory the same way the
 * runtime loader does — through Node resolution from packages/shared, where it
 * is a declared dependency. This follows Bun's isolated-linker symlink into
 * `node_modules/.bun/...`, so the version suffix never has to be hardcoded.
 */
function resolveKotlinPackageRoot(): string | undefined {
	const requireFromShared = createRequire(join(workspaceRoot, "packages/shared/package.json"));
	try {
		return dirname(requireFromShared.resolve("tree-sitter-kotlin/package.json"));
	} catch {
		return undefined;
	}
}

function builtAddonPath(packageRoot: string): string | undefined {
	const releaseDir = join(packageRoot, "build", "Release");
	if (!existsSync(releaseDir)) return undefined;
	try {
		const name = readdirSync(releaseDir).find((entry) => entry.endsWith(".node"));
		return name ? join(releaseDir, name) : undefined;
	} catch {
		return undefined;
	}
}

function hasBuiltAddon(packageRoot: string): boolean {
	return builtAddonPath(packageRoot) !== undefined;
}

/** Static addon path the patched kotlin loader requires under Bun (and `bun build --compile` embeds). */
export function kotlinPrebuildPath(packageRoot: string, platform: string, arch: string): string {
	return join(packageRoot, "prebuilds", `${platform}-${arch}`, "tree-sitter-kotlin.node");
}

/** Copy the node-gyp build output to the Bun prebuild path unless one is already staged. */
export function stageKotlinPrebuild(
	packageRoot: string,
	platform: string = process.platform,
	arch: string = process.arch,
): string | undefined {
	const destination = kotlinPrebuildPath(packageRoot, platform, arch);
	if (existsSync(destination)) return destination;
	const built = builtAddonPath(packageRoot);
	if (!built) return undefined;
	mkdirSync(dirname(destination), { recursive: true });
	copyFileSync(built, destination);
	return destination;
}

async function main(): Promise<void> {
	const packageRoot = resolveKotlinPackageRoot();
	// CI rebuilds the dependency links on each runner; transfer only the native addon.
	const ciMode = process.platform === "win32" ? process.env.BOUND_WINDOWS_CI_RUNTIME : undefined;
	const ciAddon = join(workspaceRoot, "dist", "ci-tree-sitter-kotlin.node");
	if (!packageRoot) {
		if (ciMode)
			throw new Error("[build-tree-sitter-kotlin] Windows CI requires tree-sitter-kotlin");
		// A linked-but-empty skeleton (#447) also fails resolution; name the
		// poisoned cache entry instead of silently skipping the build.
		const skeleton = describeSkeletonPackage("tree-sitter-kotlin", [
			join(workspaceRoot, "packages/shared/node_modules/tree-sitter-kotlin"),
			join(workspaceRoot, "node_modules/tree-sitter-kotlin"),
		]);
		if (skeleton) throw new Error(`[build-tree-sitter-kotlin] ${skeleton}`);
		// Not installed (e.g. --omit=optional in some context): nothing to build.
		console.log("[build-tree-sitter-kotlin] tree-sitter-kotlin not resolvable; skipping");
		return;
	}
	if (ciMode === "restore") {
		const destination = kotlinPrebuildPath(packageRoot, process.platform, process.arch);
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(ciAddon, destination);
		return;
	}
	if (!hasBuiltAddon(packageRoot)) await buildAddon(packageRoot);
	const prebuild = stageKotlinPrebuild(packageRoot);
	if (!prebuild) throw new Error("[build-tree-sitter-kotlin] missing Kotlin prebuild");
	if (ciMode === "build") {
		mkdirSync(dirname(ciAddon), { recursive: true });
		copyFileSync(prebuild, ciAddon);
	}
	console.log(`[build-tree-sitter-kotlin] prebuild: ${prebuild}`);
}

async function buildAddon(packageRoot: string): Promise<void> {
	// node-gyp-build's bin builds from source when no prebuild/build is present.
	// Resolve it from the kotlin package so we use kotlin's own node-gyp-build.
	const requireFromKotlin = createRequire(join(packageRoot, "package.json"));
	let nodeGypBuildBin: string;
	try {
		nodeGypBuildBin = requireFromKotlin.resolve("node-gyp-build/bin.js");
	} catch {
		throw new Error(
			"[build-tree-sitter-kotlin] node-gyp-build not resolvable from tree-sitter-kotlin; linking incomplete?",
		);
	}

	console.log(`[build-tree-sitter-kotlin] building native addon in ${packageRoot}`);
	const code = await runBuildWithRetries(async () => {
		const child = Bun.spawn([process.execPath, nodeGypBuildBin], {
			cwd: packageRoot,
			stdout: "inherit",
			stderr: "inherit",
			env: process.env,
		});
		return child.exited;
	});
	if (code !== 0) throw new Error(`[build-tree-sitter-kotlin] node-gyp-build exited ${code}`);
	if (!hasBuiltAddon(packageRoot))
		throw new Error("[build-tree-sitter-kotlin] build produced no build/Release/*.node");
}

interface RetryOptions {
	attempts: number;
	delayMs: number;
	sleep: (ms: number) => Promise<void>;
}

const DEFAULT_RETRY: RetryOptions = {
	attempts: 3,
	delayMs: 5_000,
	sleep: (ms) => Bun.sleep(ms),
};

/**
 * Run the native build, retrying non-zero exits with linear backoff.
 *
 * node-gyp downloads the Node headers tarball from nodejs.org on a cold
 * runner and makes one attempt; a transient ECONNREFUSED there (CI job
 * 140211925352, macos-latest) failed the whole `bun install`. node-gyp rolls
 * back the partial header install on failure, so a plain re-run is safe.
 * Returns 0 on the first success, otherwise the last attempt's exit code.
 */
export async function runBuildWithRetries(
	build: () => Promise<number>,
	options: RetryOptions = DEFAULT_RETRY,
): Promise<number> {
	let code = 1;
	for (let attempt = 1; attempt <= options.attempts; attempt++) {
		code = await build();
		if (code === 0) return 0;
		if (attempt < options.attempts) {
			const wait = options.delayMs * attempt;
			console.warn(
				`[build-tree-sitter-kotlin] node-gyp-build exited ${code} (attempt ${attempt}/${options.attempts}); retrying in ${wait}ms`,
			);
			await options.sleep(wait);
		}
	}
	return code;
}

if (import.meta.main) await main();

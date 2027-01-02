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
 * On Windows, node-gyp finds Visual Studio only through PowerShell (the VSSetup
 * module, or `Add-Type` compiling a COM query of the Setup Configuration API)
 * unless `VCINSTALLDIR` says it runs in a VS Command Prompt. Inside the
 * boundless AppContainer lowbox both PowerShell paths fail and the build dies
 * with "Could not find any Visual Studio installation to use". When
 * `VCINSTALLDIR` is unset this script scans the install directories itself, as
 * `scripts/build-lowbox-helper.ts` does, and hands node-gyp the same variables a
 * Developer Command Prompt sets (`VCINSTALLDIR`, `VSCMD_VER`,
 * `WindowsSDKVersion`), so node-gyp takes its command-prompt path. It also sets
 * `TrackFileAccess=false` when unset: MSBuild's `FileTracker` cannot resolve its
 * common application data paths inside the lowbox, and the `CL` task dies with
 * `MSB4018` ("The path is not of a legal form").
 *
 * Bun's isolated linker can link `node_modules/.bun/<pkg>/node_modules/tree-sitter-kotlin`
 * onward into its install cache (on Windows, `%TEMP%\bound-bun-install-cache\...`).
 * Node resolution follows that link to the cache directory, which has no
 * `node_modules` of its own, so `binding.gyp`'s `require('node-addon-api')`
 * fails even though `node-addon-api` is linked beside the un-followed path. The
 * build therefore walks the link chain, collects every `node_modules`
 * directory it passes through, and puts them on `NODE_PATH`.
 *
 * Idempotent: if a `build/Release/*.node` already exists for kotlin, skip the
 * build; the prebuild copy is refreshed only when missing.
 *
 * Run: bun run scripts/build-tree-sitter-kotlin.ts
 * Wired into: root `postinstall`.
 */
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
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

const MAX_LINK_HOPS = 16;

/**
 * `node_modules` directories that hold tree-sitter-kotlin's linked siblings
 * (`node-addon-api`, `node-gyp-build`). Walks each candidate path's symlink
 * chain one hop at a time without taking the realpath, because the final
 * target can be a Bun install-cache directory with no siblings at all.
 */
export function kotlinDependencyDirs(linkPaths: string[]): string[] {
	const dirs: string[] = [];
	for (const linkPath of linkPaths) {
		let current = linkPath;
		for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
			const parent = dirname(current);
			if (
				basename(parent) === "node_modules" &&
				existsSync(join(parent, "node-addon-api", "package.json")) &&
				!dirs.includes(parent)
			)
				dirs.push(parent);
			let isLink: boolean;
			try {
				isLink = lstatSync(current).isSymbolicLink();
			} catch {
				break;
			}
			if (!isLink) break;
			current = resolve(parent, readlinkSync(current));
		}
	}
	return dirs;
}

/** `NODE_PATH` with the kotlin dependency directories ahead of any inherited entries. */
export function nodePathWithDependencies(
	dependencyDirs: string[],
	inherited: string | undefined,
): string | undefined {
	const entries = [...dependencyDirs, ...(inherited ? inherited.split(delimiter) : [])].filter(
		(entry, index, all) => entry && all.indexOf(entry) === index,
	);
	return entries.length > 0 ? entries.join(delimiter) : undefined;
}

function kotlinLinkCandidates(): string[] {
	return [
		join(workspaceRoot, "packages/shared/node_modules/tree-sitter-kotlin"),
		join(workspaceRoot, "node_modules/tree-sitter-kotlin"),
	];
}

export interface VisualStudioEnvOptions {
	env: Record<string, string | undefined>;
	/** Installation roots such as `...\\Microsoft Visual Studio\\2022\\Community`. */
	visualStudioRoots?: string[];
	windowsKitsRoot?: string;
}

// Install directory names Visual Studio uses, mapped to the major version
// node-gyp reads from VSCMD_VER (VS 2026 installs under `18`).
const VS_DIRECTORY_MAJOR: Record<string, number> = { "2019": 16, "2022": 17, "2026": 18, "18": 18 };

function listDirectories(path: string): string[] {
	try {
		return readdirSync(path, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch {
		return [];
	}
}

function installedVisualStudioRoots(env: Record<string, string | undefined>): string[] {
	const programFiles = [
		env.ProgramFiles ?? "C:\\Program Files",
		env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
	];
	const roots: string[] = [];
	for (const base of new Set(programFiles)) {
		const vsBase = join(base, "Microsoft Visual Studio");
		for (const year of listDirectories(vsBase)) {
			for (const edition of listDirectories(join(vsBase, year)))
				roots.push(join(vsBase, year, edition));
		}
	}
	return roots;
}

function compareVersions(a: string, b: string): number {
	const left = a.split(".").map(Number);
	const right = b.split(".").map(Number);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** Newest Windows SDK with both headers and libraries, e.g. `10.0.26100.0`. */
function newestWindowsSdk(kitsRoot: string): string | undefined {
	return listDirectories(join(kitsRoot, "Include"))
		.filter((version) => /^\d+\.\d+\.\d+\.\d+$/.test(version))
		.filter((version) => existsSync(join(kitsRoot, "Include", version, "um")))
		.filter((version) => existsSync(join(kitsRoot, "Lib", version, "um")))
		.sort(compareVersions)
		.at(-1);
}

/** Full installation version from the IDE's isolation file, else `<major>.0` from the directory. */
function visualStudioVersion(root: string): string | undefined {
	try {
		const ini = readFileSync(join(root, "Common7", "IDE", "devenv.isolation.ini"), "utf8");
		const match = /^InstallationVersion=(\d+\.\d+[\d.]*)\s*$/m.exec(ini);
		if (match?.[1]) return match[1];
	} catch {
		// Build Tools installs have no IDE; fall back to the directory name.
	}
	const major = VS_DIRECTORY_MAJOR[root.split(/[\\/]/).at(-2) ?? ""];
	return major ? `${major}.0` : undefined;
}

function hasMsvcToolset(root: string): boolean {
	const toolsets = join(root, "VC", "Tools", "MSVC");
	return listDirectories(toolsets).some(
		(version) => listDirectories(join(toolsets, version, "bin")).length > 0,
	);
}

/**
 * Environment that makes node-gyp accept a Visual Studio install without
 * PowerShell: the variables a Developer Command Prompt sets. node-gyp treats a
 * set `VCINSTALLDIR` as that prompt, parses `VSCMD_VER` for the version, and
 * reads `WindowsSDKVersion` for the SDK. Returns undefined when `VCINSTALLDIR`
 * is already set (a real prompt) or no install has MSBuild, an MSVC toolset,
 * and a Windows SDK.
 */
export function visualStudioEnvForNodeGyp(
	options: VisualStudioEnvOptions,
): Record<string, string> | undefined {
	if (options.env.VCINSTALLDIR) return undefined;
	const kitsRoot =
		options.windowsKitsRoot ??
		join(options.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10");
	const sdk = options.env.WindowsSDKVersion ? undefined : newestWindowsSdk(kitsRoot);
	if (!options.env.WindowsSDKVersion && !sdk) return undefined;

	const installs = (options.visualStudioRoots ?? installedVisualStudioRoots(options.env))
		.map((root) => ({ root, version: visualStudioVersion(root) }))
		.filter(
			(install): install is { root: string; version: string } =>
				install.version !== undefined &&
				Number(install.version.split(".")[0]) >= 16 &&
				existsSync(join(install.root, "MSBuild", "Current", "Bin", "MSBuild.exe")) &&
				hasMsvcToolset(install.root),
		)
		.sort((a, b) => compareVersions(b.version, a.version));
	const install = installs[0];
	if (!install) return undefined;

	const env: Record<string, string> = {
		VCINSTALLDIR: join(install.root, "VC") + sep,
		VSCMD_VER: install.version,
	};
	if (sdk) env.WindowsSDKVersion = `${sdk}${sep}`;
	return env;
}

/**
 * MSBuild variables for the Windows build. `FileTracker` throws in its type
 * initializer inside an AppContainer, so file tracking is off unless the
 * caller already chose a value (#1113).
 */
export function msbuildEnvForNodeGyp(
	env: Record<string, string | undefined>,
	platform: string = process.platform,
): Record<string, string> {
	if (platform !== "win32" || env.TrackFileAccess !== undefined) return {};
	return { TrackFileAccess: "false" };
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
		const skeleton = describeSkeletonPackage("tree-sitter-kotlin", kotlinLinkCandidates());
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
	if (!hasBuiltAddon(packageRoot))
		await buildAddon(packageRoot, kotlinDependencyDirs(kotlinLinkCandidates()));
	const prebuild = stageKotlinPrebuild(packageRoot);
	if (!prebuild) throw new Error("[build-tree-sitter-kotlin] missing Kotlin prebuild");
	if (ciMode === "build") {
		mkdirSync(dirname(ciAddon), { recursive: true });
		copyFileSync(prebuild, ciAddon);
	}
	console.log(`[build-tree-sitter-kotlin] prebuild: ${prebuild}`);
}

async function buildAddon(packageRoot: string, dependencyDirs: string[]): Promise<void> {
	// node-gyp-build's bin builds from source when no prebuild/build is present.
	// Resolve it from the kotlin package so we use kotlin's own node-gyp-build;
	// the linked dependency directories cover a package root in the install cache.
	const requireFromKotlin = createRequire(join(packageRoot, "package.json"));
	let nodeGypBuildBin: string;
	try {
		nodeGypBuildBin = requireFromKotlin.resolve("node-gyp-build/bin.js", {
			paths: [packageRoot, ...dependencyDirs],
		});
	} catch {
		throw new Error(
			"[build-tree-sitter-kotlin] node-gyp-build not resolvable from tree-sitter-kotlin; linking incomplete?",
		);
	}

	console.log(`[build-tree-sitter-kotlin] building native addon in ${packageRoot}`);
	const visualStudioEnv =
		process.platform === "win32" ? visualStudioEnvForNodeGyp({ env: process.env }) : undefined;
	if (visualStudioEnv)
		console.log(
			`[build-tree-sitter-kotlin] using Visual Studio ${visualStudioEnv.VSCMD_VER} at ${visualStudioEnv.VCINSTALLDIR}`,
		);
	const nodePath = nodePathWithDependencies(dependencyDirs, process.env.NODE_PATH);
	const env = {
		...process.env,
		...msbuildEnvForNodeGyp(process.env),
		...visualStudioEnv,
		...(nodePath ? { NODE_PATH: nodePath } : {}),
	};
	const code = await runBuildWithRetries(async () => {
		const child = Bun.spawn([process.execPath, nodeGypBuildBin], {
			cwd: packageRoot,
			stdout: "inherit",
			stderr: "inherit",
			env,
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

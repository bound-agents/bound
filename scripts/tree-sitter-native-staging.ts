/**
 * Audits and stages the native `.node` addon of every Tree-sitter package that
 * `packages/shared/src/tree-sitter-grammars.ts` loads, so `bun build --compile`
 * embeds a host-correct addon for each one.
 *
 * Under Bun, each package's loader requires the static path
 * `prebuilds/${process.platform}-${process.arch}/<pkg>.node` (upstream for most
 * grammars; patched in for kotlin and swift). `bun build --compile` resolves
 * that template at build time and embeds the file, so the file must exist
 * before the build runs. `tree-sitter-kotlin@0.3.8` publishes no prebuilds at
 * all, so on every platform its prebuild path is filled from a node-gyp build.
 *
 * Per platform:
 * - linux: the prebuild must be an ELF of the release architecture with no
 *   `DT_NEEDED libnode.so`; a failing addon is rebuilt with node-gyp against the
 *   pinned headers in `NODE_GYP_NODEDIR`.
 * - win32: the prebuild must be a PE image of the host machine type.
 * - darwin: the prebuild must be a Mach-O (thin or fat) containing the host CPU.
 *
 * On win32 and darwin a missing or wrong prebuild is filled from an existing
 * `build/Release/<target>.node` when that passes the same audit (the root
 * postinstall builds kotlin there), otherwise from a fresh node-gyp rebuild.
 *
 * Run: bun run scripts/tree-sitter-native-staging.ts (release and CI, before `bun run build`).
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export const ELF_MACHINE = { amd64: 62, arm64: 183 } as const;
export type ReleaseArchitecture = keyof typeof ELF_MACHINE;

/** IMAGE_FILE_MACHINE_* values from the PE COFF header. */
export const PE_MACHINE = { x64: 0x8664, arm64: 0xaa64 } as const;

/** Mach-O `cputype` values (CPU_TYPE_X86_64, CPU_TYPE_ARM64). */
export const MACHO_CPU_TYPE = { x64: 0x01000007, arm64: 0x0100000c } as const;

export type NativePlatform = "linux" | "darwin" | "win32";
export type NativeArch = "x64" | "arm64";

/** The platform/arch pair a compiled binary is built for, in `process.platform`/`process.arch` terms. */
export interface NativeTarget {
	platform: NativePlatform;
	arch: NativeArch;
}

export function normalizeReleaseArchitecture(arch: string): ReleaseArchitecture {
	if (arch === "x64" || arch === "amd64") return "amd64";
	if (arch === "arm64" || arch === "aarch64") return "arm64";
	throw new Error(`unsupported Linux release architecture: ${arch}`);
}

/** Validate a `process.platform`/`process.arch` pair as a staging target. */
export function resolveNativeTarget(platform: string, arch: string): NativeTarget {
	if (platform !== "linux" && platform !== "darwin" && platform !== "win32")
		throw new Error(`unsupported Tree-sitter staging platform: ${platform}`);
	const loaderArch = normalizeReleaseArchitecture(arch) === "amd64" ? "x64" : "arm64";
	return { platform, arch: loaderArch };
}

function releaseArchitecture(arch: NativeArch): ReleaseArchitecture {
	return arch === "x64" ? "amd64" : "arm64";
}

export function readElfMachine(bytes: Uint8Array): number {
	if (
		bytes.length < 20 ||
		bytes[0] !== 0x7f ||
		bytes[1] !== 0x45 ||
		bytes[2] !== 0x4c ||
		bytes[3] !== 0x46
	)
		throw new Error("not an ELF file");
	const little = bytes[5] === 1;
	if (!little && bytes[5] !== 2) throw new Error(`unsupported ELF byte order: ${bytes[5]}`);
	return little ? bytes[18] | (bytes[19] << 8) : (bytes[18] << 8) | bytes[19];
}

export function elfMachineName(machine: number): string {
	if (machine === ELF_MACHINE.amd64) return "x86-64";
	if (machine === ELF_MACHINE.arm64) return "AArch64";
	return `ELF machine ${machine}`;
}

/** COFF `Machine` field of a PE image (DOS `MZ` stub → `e_lfanew` → `PE\0\0`). */
export function readPeMachine(bytes: Uint8Array): number {
	if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a)
		throw new Error("not a PE file");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const peOffset = view.getUint32(0x3c, true);
	if (
		peOffset + 6 > bytes.length ||
		bytes[peOffset] !== 0x50 ||
		bytes[peOffset + 1] !== 0x45 ||
		bytes[peOffset + 2] !== 0 ||
		bytes[peOffset + 3] !== 0
	)
		throw new Error("PE signature missing");
	return view.getUint16(peOffset + 4, true);
}

export function peMachineName(machine: number): string {
	if (machine === PE_MACHINE.x64) return "x86-64 (PE)";
	if (machine === PE_MACHINE.arm64) return "ARM64 (PE)";
	return `PE machine 0x${machine.toString(16)}`;
}

/** Every `cputype` in a Mach-O image: one for a thin 64-bit image, each slice for a fat one. */
export function readMachOCpuTypes(bytes: Uint8Array): number[] {
	if (bytes.length < 8) throw new Error("not a Mach-O file");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const magicBE = view.getUint32(0, false);
	// MH_MAGIC_64 stored little-endian (every arm64/x86-64 host) reads back as MH_CIGAM_64.
	if (magicBE === 0xcffaedfe) return [view.getUint32(4, true)];
	if (magicBE === 0xfeedfacf) return [view.getUint32(4, false)];
	if (magicBE === 0xcafebabe) {
		const count = view.getUint32(4, false);
		if (8 + count * 20 > bytes.length) throw new Error("truncated fat Mach-O header");
		return Array.from({ length: count }, (_, index) => view.getUint32(8 + index * 20, false));
	}
	throw new Error("not a Mach-O file");
}

export function machOCpuName(cpuType: number): string {
	if (cpuType === MACHO_CPU_TYPE.x64) return "x86-64 (Mach-O)";
	if (cpuType === MACHO_CPU_TYPE.arm64) return "arm64 (Mach-O)";
	return `Mach-O cputype 0x${cpuType.toString(16)}`;
}

/** Human-readable name of the binary format/architecture a target requires. */
export function expectedBinaryName(target: NativeTarget): string {
	if (target.platform === "linux")
		return elfMachineName(ELF_MACHINE[releaseArchitecture(target.arch)]);
	if (target.platform === "win32") return peMachineName(PE_MACHINE[target.arch]);
	return machOCpuName(MACHO_CPU_TYPE[target.arch]);
}

/**
 * Check an addon's header bytes against the target. Returns a problem string,
 * or undefined when the format and architecture match. Linux's extra
 * `libnode.so` check needs readelf and lives in {@link audit}.
 */
export function checkBinaryFormat(bytes: Uint8Array, target: NativeTarget): string | undefined {
	try {
		if (target.platform === "linux") {
			const expected = ELF_MACHINE[releaseArchitecture(target.arch)];
			const machine = readElfMachine(bytes);
			return machine === expected
				? undefined
				: `expected ${elfMachineName(expected)}, found ${elfMachineName(machine)}`;
		}
		if (target.platform === "win32") {
			const expected = PE_MACHINE[target.arch];
			const machine = readPeMachine(bytes);
			return machine === expected
				? undefined
				: `expected ${peMachineName(expected)}, found ${peMachineName(machine)}`;
		}
		const expected = MACHO_CPU_TYPE[target.arch];
		const cpuTypes = readMachOCpuTypes(bytes);
		return cpuTypes.includes(expected)
			? undefined
			: `expected ${machOCpuName(expected)}, found ${cpuTypes.map(machOCpuName).join(", ")}`;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** All native modules loaded lazily by tree-sitter-grammars: its runtime plus each grammar. */
export function treeSitterImports(source: string): string[] {
	return [
		...source.matchAll(
			/(?:^import\s+(?:.+?\s+from\s+)?|\brequire\()["'](tree-sitter(?:-[^"']+)?)["']/gm,
		),
	]
		.map((match) => match[1])
		.filter((name, index, all) => all.indexOf(name) === index)
		.sort();
}

export interface NativePackageManifestEntry {
	packageName: string;
	packageRoot: string;
	loaderRelativePath: string;
	prebuildPath: string;
	buildTargetName: string;
	buildOutputPath: string;
}

function loaderFile(packageRoot: string): string {
	const coreLoader = join(packageRoot, "index.js");
	return existsSync(coreLoader) ? coreLoader : join(packageRoot, "bindings/node/index.js");
}

const BUN_PREBUILD_BRANCH = /prebuilds\/\$\{process\.platform\}-\$\{process\.arch\}\/([^`"')\s]+)/;

/** Extract the compile-time Bun branch's package-specific addon filename from the real loader. */
export function loaderPrebuildPath(
	packageRoot: string,
	target: NativeTarget,
	loaderSource: string,
): string {
	const match = loaderSource.match(BUN_PREBUILD_BRANCH);
	if (!match) throw new Error("loader does not select a package-specific prebuild");
	return join(packageRoot, "prebuilds", `${target.platform}-${target.arch}`, match[1]);
}

/**
 * True when the loader's Bun branch is gated on a specific platform (for
 * example `process.platform === "linux"`). Such a gate makes every other
 * platform fall through to `node-gyp-build`, whose dynamic lookup
 * `bun build --compile` cannot embed.
 */
export function loaderGatesBunBranchOnPlatform(loaderSource: string): boolean {
	return /process\.platform\s*===?\s*["'][a-z0-9]+["']/.test(loaderSource);
}

function loaderRelativePath(loaderSource: string): string {
	const match = loaderSource.match(BUN_PREBUILD_BRANCH);
	if (!match) throw new Error("loader has no static Bun prebuild branch");
	return `prebuilds/${"${process.platform}"}-${"${process.arch}"}/${match[1]}`;
}

function bindingTargetName(bindingGyp: string, packageName: string): string {
	const match = bindingGyp.match(/["']target_name["']\s*:\s*["']([^"']+)["']/);
	if (!match) throw new Error(`${packageName}: binding.gyp has no target_name`);
	return match[1];
}

export function buildNativePackageManifest(
	packageNames: readonly string[],
	workspaceRoot: string,
	target: NativeTarget,
): NativePackageManifestEntry[] {
	return packageNames.map((packageName) => {
		const packageRoot = resolve(workspaceRoot, "packages/shared/node_modules", packageName);
		const loaderSource = readFileSync(loaderFile(packageRoot), "utf8");
		if (loaderGatesBunBranchOnPlatform(loaderSource))
			throw new Error(
				`${packageName}: loader gates its Bun prebuild branch on one platform; compiled binaries elsewhere cannot embed it`,
			);
		const bindingGyp = readFileSync(join(packageRoot, "binding.gyp"), "utf8");
		const buildTargetName = bindingTargetName(bindingGyp, packageName);
		return {
			packageName,
			packageRoot,
			loaderRelativePath: loaderRelativePath(loaderSource),
			prebuildPath: loaderPrebuildPath(packageRoot, target, loaderSource),
			buildTargetName,
			buildOutputPath: join(packageRoot, "build", "Release", `${buildTargetName}.node`),
		};
	});
}

export function hasLibnodeDependency(readelfDynamicOutput: string): boolean {
	return /Shared library: \[libnode\.so(?:\.[^\]]+)?\]/.test(readelfDynamicOutput);
}

async function audit(path: string, target: NativeTarget): Promise<string | undefined> {
	let bytes: Uint8Array;
	try {
		bytes = new Uint8Array(await readFile(path));
	} catch (error) {
		return `${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
	const formatProblem = checkBinaryFormat(bytes, target);
	if (formatProblem) return `${path}: ${formatProblem}`;
	if (target.platform !== "linux") return undefined;
	const child = Bun.spawn(["readelf", "-d", path], { stdout: "pipe", stderr: "pipe" });
	const output = await new Response(child.stdout).text();
	if ((await child.exited) !== 0) return `${path}: readelf -d failed`;
	return hasLibnodeDependency(output) ? `${path}: DT_NEEDED libnode.so is forbidden` : undefined;
}

/**
 * node-gyp invocation used for every rebuild: always the repository-pinned
 * node-gyp, static (`--node_shared=false`), and pinned headers when given.
 */
export function nodeGypRebuildCommand(workspaceRoot: string, nodeDir?: string): string[] {
	return [
		process.execPath,
		join(workspaceRoot, "node_modules", "node-gyp", "bin", "node-gyp.js"),
		"rebuild",
		...(nodeDir ? [`--nodedir=${nodeDir}`] : []),
		"--node_shared=false",
	];
}

async function rebuild(
	entry: NativePackageManifestEntry,
	workspaceRoot: string,
	target: NativeTarget,
): Promise<void> {
	const nodeDir = process.env.NODE_GYP_NODEDIR;
	if (!nodeDir && target.platform === "linux")
		throw new Error("NODE_GYP_NODEDIR must name pinned official Node headers");
	await rm(join(entry.packageRoot, "build"), { recursive: true, force: true });
	const env: Record<string, string | undefined> = {
		...process.env,
		npm_config_node_shared: "false",
	};
	if (nodeDir) env.npm_config_nodedir = nodeDir;
	const child = Bun.spawn(nodeGypRebuildCommand(workspaceRoot, nodeDir), {
		cwd: entry.packageRoot,
		env,
		stdout: "inherit",
		stderr: "inherit",
	});
	const code = await child.exited;
	if (code !== 0) throw new Error(`${entry.packageName}: node-gyp rebuild exited ${code}`);
	await stat(entry.buildOutputPath).catch(() => {
		throw new Error(`${entry.packageName}: rebuild did not produce ${entry.buildOutputPath}`);
	});
}

async function copyBuildOutput(entry: NativePackageManifestEntry): Promise<void> {
	if (entry.prebuildPath === entry.buildOutputPath) return;
	await mkdir(dirname(entry.prebuildPath), { recursive: true });
	await Bun.write(entry.prebuildPath, Bun.file(entry.buildOutputPath));
}

export async function stageTreeSitterNativeAddons(options: {
	workspaceRoot: string;
	target: NativeTarget;
}): Promise<void> {
	const { target, workspaceRoot } = options;
	const sourcePath = join(workspaceRoot, "packages/shared/src/tree-sitter-grammars.ts");
	const packageNames = treeSitterImports(await readFile(sourcePath, "utf8"));
	if (packageNames.length === 0) throw new Error(`${sourcePath}: no Tree-sitter imports found`);
	const entries = buildNativePackageManifest(packageNames, workspaceRoot, target);
	console.log(
		`Auditing ${entries.length} Tree-sitter native packages for ${target.platform}-${target.arch}`,
	);
	for (const entry of entries) {
		let problem = await audit(entry.prebuildPath, target);
		if (problem && target.platform !== "linux" && !(await audit(entry.buildOutputPath, target))) {
			console.log(`${entry.packageName}: ${problem}; staging existing ${entry.buildOutputPath}`);
			await copyBuildOutput(entry);
			problem = await audit(entry.prebuildPath, target);
		}
		if (problem) {
			console.log(`${entry.packageName}: ${problem}; rebuilding ${entry.buildTargetName}`);
			await rebuild(entry, workspaceRoot, target);
			await copyBuildOutput(entry);
			problem = await audit(entry.prebuildPath, target);
		}
		if (problem)
			throw new Error(
				`${entry.packageName}: native binding audit failed after rebuild: ${problem}`,
			);
		console.log(`${entry.packageName}: ${entry.prebuildPath} (${expectedBinaryName(target)})`);
	}
}

if (import.meta.main) {
	await stageTreeSitterNativeAddons({
		workspaceRoot: resolve(import.meta.dir, ".."),
		target: resolveNativeTarget(process.platform, process.arch),
	});
}

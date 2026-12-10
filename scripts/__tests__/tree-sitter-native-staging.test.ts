import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "../../packages/shared/src/test-utils";
import { kotlinPrebuildPath, stageKotlinPrebuild } from "../build-tree-sitter-kotlin";
import {
	buildNativePackageManifest,
	checkBinaryFormat,
	ELF_MACHINE,
	hasLibnodeDependency,
	loaderGatesBunBranchOnPlatform,
	loaderPrebuildPath,
	MACHO_CPU_TYPE,
	nodeGypRebuildCommand,
	normalizeReleaseArchitecture,
	PE_MACHINE,
	readElfMachine,
	readMachOCpuTypes,
	readPeMachine,
	resolveNativeTarget,
	treeSitterImports,
} from "../tree-sitter-native-staging";

const root = join(import.meta.dir, "../..");
const expectedNativePaths = {
	"tree-sitter": ["tree-sitter.node", "tree_sitter_runtime_binding"],
	"tree-sitter-bash": ["tree-sitter-bash.node", "tree_sitter_bash_binding"],
	"tree-sitter-c": ["tree-sitter-c.node", "tree_sitter_c_binding"],
	"tree-sitter-cpp": ["tree-sitter-cpp.node", "tree_sitter_cpp_binding"],
	"tree-sitter-go": ["tree-sitter-go.node", "tree_sitter_go_binding"],
	"tree-sitter-java": ["tree-sitter-java.node", "tree_sitter_java_binding"],
	"tree-sitter-kotlin": ["tree-sitter-kotlin.node", "tree_sitter_kotlin_binding"],
	"tree-sitter-powershell": ["tree-sitter-powershell.node", "tree_sitter_powershell_binding"],
	"tree-sitter-python": ["tree-sitter-python.node", "tree_sitter_python_binding"],
	"tree-sitter-ruby": ["tree-sitter-ruby.node", "tree_sitter_ruby_binding"],
	"tree-sitter-rust": ["tree-sitter-rust.node", "tree_sitter_rust_binding"],
	"tree-sitter-swift": ["tree-sitter-swift.node", "tree_sitter_swift_binding"],
	"tree-sitter-typescript": ["tree-sitter-typescript.node", "tree_sitter_typescript_binding"],
} as const;

function elf(machine: number, littleEndian = true): Uint8Array {
	const bytes = new Uint8Array(20);
	bytes.set([0x7f, 0x45, 0x4c, 0x46]);
	bytes[5] = littleEndian ? 1 : 2;
	bytes[18] = littleEndian ? machine & 0xff : machine >> 8;
	bytes[19] = littleEndian ? machine >> 8 : machine & 0xff;
	return bytes;
}

function pe(machine: number): Uint8Array {
	const bytes = new Uint8Array(0x100);
	const view = new DataView(bytes.buffer);
	bytes.set([0x4d, 0x5a]);
	view.setUint32(0x3c, 0x80, true);
	bytes.set([0x50, 0x45, 0, 0], 0x80);
	view.setUint16(0x84, machine, true);
	return bytes;
}

function machO(cpuType: number): Uint8Array {
	const bytes = new Uint8Array(32);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, 0xfeedfacf, true);
	view.setUint32(4, cpuType, true);
	return bytes;
}

function fatMachO(cpuTypes: number[]): Uint8Array {
	const bytes = new Uint8Array(8 + cpuTypes.length * 20);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, 0xcafebabe, false);
	view.setUint32(4, cpuTypes.length, false);
	for (const [index, cpu] of cpuTypes.entries()) view.setUint32(8 + index * 20, cpu, false);
	return bytes;
}

const linuxX64 = { platform: "linux", arch: "x64" } as const;
const win32X64 = { platform: "win32", arch: "x64" } as const;
const darwinArm64 = { platform: "darwin", arch: "arm64" } as const;

describe("Tree-sitter native release staging", () => {
	it("reads isolated x86-64 and AArch64 ELF machine fixtures", () => {
		expect(readElfMachine(elf(ELF_MACHINE.amd64))).toBe(62);
		expect(readElfMachine(elf(ELF_MACHINE.arm64, false))).toBe(183);
		expect(() => readElfMachine(new Uint8Array(20))).toThrow("not an ELF file");
	});

	it("reads PE COFF machine types through e_lfanew", () => {
		expect(readPeMachine(pe(PE_MACHINE.x64))).toBe(0x8664);
		expect(readPeMachine(pe(PE_MACHINE.arm64))).toBe(0xaa64);
		expect(() => readPeMachine(elf(ELF_MACHINE.amd64))).toThrow("not a PE file");
		const broken = pe(PE_MACHINE.x64);
		broken[0x80] = 0;
		expect(() => readPeMachine(broken)).toThrow("PE signature missing");
	});

	it("reads thin and fat Mach-O cpu types", () => {
		expect(readMachOCpuTypes(machO(MACHO_CPU_TYPE.arm64))).toEqual([MACHO_CPU_TYPE.arm64]);
		expect(readMachOCpuTypes(fatMachO([MACHO_CPU_TYPE.x64, MACHO_CPU_TYPE.arm64]))).toEqual([
			MACHO_CPU_TYPE.x64,
			MACHO_CPU_TYPE.arm64,
		]);
		expect(() => readMachOCpuTypes(pe(PE_MACHINE.x64))).toThrow("not a Mach-O file");
	});

	it("checks each platform's binary format and architecture", () => {
		expect(checkBinaryFormat(elf(ELF_MACHINE.amd64), linuxX64)).toBeUndefined();
		expect(checkBinaryFormat(elf(ELF_MACHINE.arm64), linuxX64)).toContain("expected x86-64");
		expect(checkBinaryFormat(pe(PE_MACHINE.x64), win32X64)).toBeUndefined();
		expect(checkBinaryFormat(pe(PE_MACHINE.arm64), win32X64)).toContain("expected x86-64 (PE)");
		// A Linux ELF staged under prebuilds/win32-x64 must be rejected, not embedded.
		expect(checkBinaryFormat(elf(ELF_MACHINE.amd64), win32X64)).toBe("not a PE file");
		expect(checkBinaryFormat(machO(MACHO_CPU_TYPE.arm64), darwinArm64)).toBeUndefined();
		expect(
			checkBinaryFormat(fatMachO([MACHO_CPU_TYPE.x64, MACHO_CPU_TYPE.arm64]), darwinArm64),
		).toBeUndefined();
		expect(checkBinaryFormat(machO(MACHO_CPU_TYPE.x64), darwinArm64)).toContain(
			"expected arm64 (Mach-O)",
		);
	});

	it("normalizes release runner architecture names", () => {
		expect(normalizeReleaseArchitecture("x64")).toBe("amd64");
		expect(normalizeReleaseArchitecture("aarch64")).toBe("arm64");
		expect(() => normalizeReleaseArchitecture("riscv64")).toThrow("unsupported");
	});

	it("resolves staging targets for every release platform", () => {
		expect(resolveNativeTarget("win32", "x64")).toEqual(win32X64);
		expect(resolveNativeTarget("linux", "aarch64")).toEqual({ platform: "linux", arch: "arm64" });
		expect(resolveNativeTarget("darwin", "arm64")).toEqual(darwinArm64);
		expect(() => resolveNativeTarget("freebsd", "x64")).toThrow("unsupported");
	});

	it("derives every staged filename from the installed Bun loader and binding.gyp target", () => {
		const source = readFileSync(join(root, "packages/shared/src/tree-sitter-grammars.ts"), "utf8");
		const packageNames = treeSitterImports(source);
		expect(packageNames).toEqual(Object.keys(expectedNativePaths));

		const manifest = buildNativePackageManifest(packageNames, root, linuxX64);
		for (const entry of manifest) {
			const expected = expectedNativePaths[entry.packageName as keyof typeof expectedNativePaths];
			if (!expected) throw new Error(`missing expected native path for ${entry.packageName}`);
			const [prebuildFilename, targetName] = expected;
			const loader = readFileSync(
				join(
					entry.packageRoot,
					entry.packageName === "tree-sitter" ? "index.js" : "bindings/node/index.js",
				),
				"utf8",
			);
			const bindingGyp = readFileSync(join(entry.packageRoot, "binding.gyp"), "utf8");
			expect(bindingGyp).toContain(`"target_name": "${targetName}"`);
			expect(entry.buildTargetName).toBe(targetName);
			// join() yields native separators, so compare on a normalized form —
			// a forward-slash toEndWith can never match on Windows.
			expect(entry.buildOutputPath.replaceAll("\\", "/")).toEndWith(
				`build/Release/${targetName}.node`,
			);
			if (prebuildFilename) {
				expect(loader).toContain(
					`prebuilds/${"${process.platform}"}-${"${process.arch}"}/${prebuildFilename}`,
				);
				expect(entry.loaderRelativePath).toBe(
					`prebuilds/${"${process.platform}"}-${"${process.arch}"}/${prebuildFilename}`,
				);
			} else {
				throw new Error(
					`${entry.packageName}: every embedded native package needs a Bun prebuild path`,
				);
			}
		}
	});

	it("stages Windows x64 addons under the loader's prebuilds/win32-x64 path", () => {
		const source = readFileSync(join(root, "packages/shared/src/tree-sitter-grammars.ts"), "utf8");
		const manifest = buildNativePackageManifest(treeSitterImports(source), root, win32X64);
		const kotlin = manifest.find((entry) => entry.packageName === "tree-sitter-kotlin");
		if (!kotlin) throw new Error("tree-sitter-kotlin missing from manifest");
		expect(kotlin.prebuildPath.replaceAll("\\", "/")).toEndWith(
			"tree-sitter-kotlin/prebuilds/win32-x64/tree-sitter-kotlin.node",
		);
		for (const entry of manifest)
			expect(entry.prebuildPath.replaceAll("\\", "/")).toContain("/prebuilds/win32-x64/");
	});

	it("rejects loaders whose Bun branch is gated to one platform", () => {
		// The pre-#429 kotlin/swift patches used this gate, so compiled Windows and
		// macOS binaries fell through to node-gyp-build, which compile cannot embed.
		const gated =
			'module.exports = typeof process.versions.bun === "string" && process.platform === "linux"\n' +
			"  ? require(`../../prebuilds/${process.platform}-${process.arch}/x.node`)\n" +
			'  : require("node-gyp-build")(root);';
		expect(loaderGatesBunBranchOnPlatform(gated)).toBe(true);
		for (const name of ["tree-sitter-kotlin", "tree-sitter-swift"]) {
			const loader = readFileSync(
				join(root, "packages/shared/node_modules", name, "bindings/node/index.js"),
				"utf8",
			);
			expect(loaderGatesBunBranchOnPlatform(loader)).toBe(false);
		}
	});

	it("uses only the repository-pinned node-gyp with official headers and static linking", () => {
		const command = nodeGypRebuildCommand(root, "/opt/node-headers");
		expect(command).toEqual([
			process.execPath,
			join(root, "node_modules/node-gyp/bin/node-gyp.js"),
			"rebuild",
			"--nodedir=/opt/node-headers",
			"--node_shared=false",
		]);
		expect(command.join(" ")).not.toContain("/usr/bin/node-gyp");
		expect(readFileSync(join(root, "scripts/tree-sitter-native-staging.ts"), "utf8")).not.toContain(
			'Bun.spawn(["node-gyp"',
		);
		// Windows/macOS rebuilds may let node-gyp fetch headers itself.
		expect(nodeGypRebuildCommand(root)).not.toContain("--nodedir=undefined");
		expect(nodeGypRebuildCommand(root)).toContain("--node_shared=false");
	});

	it("rejects native addons linked against libnode", () => {
		expect(
			hasLibnodeDependency(" 0x0000000000000001 (NEEDED) Shared library: [libnode.so.108] "),
		).toBe(true);
		expect(
			hasLibnodeDependency(" 0x0000000000000001 (NEEDED) Shared library: [libstdc++.so.6] "),
		).toBe(false);
	});

	it("does not synthesize a generic node.napi filename", () => {
		expect(() =>
			loaderPrebuildPath("/pkg", linuxX64, "const binding = require('node-gyp-build')(root);"),
		).toThrow("does not select a package-specific prebuild");
	});
});

describe("tree-sitter-kotlin postinstall prebuild staging", () => {
	it("copies the node-gyp build output into the Bun prebuild path once", () => {
		const pkg = mkdtempSync(join(tmpdir(), "ts-kotlin-"));
		try {
			expect(stageKotlinPrebuild(pkg, "win32", "x64")).toBeUndefined();
			const release = join(pkg, "build", "Release");
			mkdirSync(release, { recursive: true });
			writeFileSync(join(release, "tree_sitter_kotlin_binding.node"), "built");
			const staged = stageKotlinPrebuild(pkg, "win32", "x64");
			expect(staged).toBe(kotlinPrebuildPath(pkg, "win32", "x64"));
			expect(readFileSync(staged as string, "utf8")).toBe("built");
			// An already-staged prebuild (e.g. from release staging) is never clobbered.
			writeFileSync(staged as string, "staged");
			stageKotlinPrebuild(pkg, "win32", "x64");
			expect(readFileSync(staged as string, "utf8")).toBe("staged");
		} finally {
			cleanupTmpDirSync(pkg);
		}
	});
});

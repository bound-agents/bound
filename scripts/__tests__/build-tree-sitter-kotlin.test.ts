import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { cleanupTmpDirSync } from "../../packages/shared/src/test-utils";
import {
	kotlinDependencyDirs,
	msbuildEnvForNodeGyp,
	nodePathWithDependencies,
	runBuildWithRetries,
	visualStudioEnvForNodeGyp,
} from "../build-tree-sitter-kotlin";

// #1113: Bun can link `.bun/tree-sitter-kotlin@.../node_modules/tree-sitter-kotlin`
// into its install cache. Resolution follows the link to the cache directory,
// where binding.gyp's `require('node-addon-api')` finds nothing.
describe("kotlinDependencyDirs", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) cleanupTmpDirSync(dir);
	});

	function writePackage(dir: string, name: string): void {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name, main: "index.js" }));
		writeFileSync(join(dir, "index.js"), `module.exports = ${JSON.stringify(name)};`);
	}

	// workspace/packages/shared/node_modules/tree-sitter-kotlin
	//   -> workspace/node_modules/.bun/tree-sitter-kotlin@0.3.8/node_modules/tree-sitter-kotlin
	//   -> cache/tree-sitter-kotlin@0.3.8@@@1
	function cacheLinkedLayout() {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "kotlin-link-")));
		dirs.push(root);
		const cachedKotlin = join(root, "cache", "tree-sitter-kotlin@0.3.8@@@1");
		writePackage(cachedKotlin, "tree-sitter-kotlin");
		const storeModules = join(
			root,
			"workspace",
			"node_modules",
			".bun",
			"tree-sitter-kotlin@0.3.8",
			"node_modules",
		);
		writePackage(join(storeModules, "node-addon-api"), "node-addon-api");
		const storeKotlin = join(storeModules, "tree-sitter-kotlin");
		symlinkSync(cachedKotlin, storeKotlin, "junction");
		const sharedModules = join(root, "workspace", "packages", "shared", "node_modules");
		mkdirSync(sharedModules, { recursive: true });
		const sharedKotlin = join(sharedModules, "tree-sitter-kotlin");
		symlinkSync(storeKotlin, sharedKotlin, "junction");
		return { cachedKotlin, storeModules, sharedKotlin, missing: join(root, "missing") };
	}

	it("finds node-addon-api beside the link that resolution skips past", () => {
		const layout = cacheLinkedLayout();
		const fromCache = createRequire(join(realpathSync(layout.sharedKotlin), "package.json"));
		expect(() => fromCache.resolve("node-addon-api")).toThrow();

		const found = kotlinDependencyDirs([layout.sharedKotlin, layout.missing]);
		expect(found).toEqual([layout.storeModules]);
		expect(fromCache.resolve("node-addon-api", { paths: [layout.cachedKotlin, ...found] })).toBe(
			join(layout.storeModules, "node-addon-api", "index.js"),
		);
	});

	it("returns nothing for a plain directory without siblings", () => {
		const layout = cacheLinkedLayout();
		expect(kotlinDependencyDirs([layout.cachedKotlin])).toEqual([]);
	});
});

describe("nodePathWithDependencies", () => {
	it("puts dependency directories ahead of inherited entries without duplicates", () => {
		const inherited = ["/b", "", "/a"].join(delimiter);
		expect(nodePathWithDependencies(["/a"], inherited)).toBe(["/a", "/b"].join(delimiter));
	});

	it("leaves NODE_PATH unset when there is nothing to add", () => {
		expect(nodePathWithDependencies([], undefined)).toBeUndefined();
	});
});

// Inside the Windows AppContainer lowbox node-gyp's PowerShell lookups fail
// ("could not use PowerShell to find Visual Studio 2017 or newer"), so the
// script must hand node-gyp the Developer Command Prompt variables itself.
describe("visualStudioEnvForNodeGyp", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) cleanupTmpDirSync(dir);
	});

	function fixture(): string {
		const dir = mkdtempSync(join(tmpdir(), "kotlin-vs-"));
		dirs.push(dir);
		return dir;
	}

	function makeInstall(
		base: string,
		year: string,
		options: { version?: string; msbuild?: boolean; toolset?: boolean } = {},
	): string {
		const root = join(base, "Microsoft Visual Studio", year, "Community");
		if (options.msbuild ?? true) {
			mkdirSync(join(root, "MSBuild", "Current", "Bin"), { recursive: true });
			writeFileSync(join(root, "MSBuild", "Current", "Bin", "MSBuild.exe"), "");
		}
		if (options.toolset ?? true)
			mkdirSync(join(root, "VC", "Tools", "MSVC", "14.44.35207", "bin", "Hostx64"), {
				recursive: true,
			});
		if (options.version) {
			mkdirSync(join(root, "Common7", "IDE"), { recursive: true });
			writeFileSync(
				join(root, "Common7", "IDE", "devenv.isolation.ini"),
				`[Info]\r\nInstallationVersion=${options.version}\r\nSKU=Community\r\n`,
			);
		}
		return root;
	}

	function makeKits(versions: Array<{ version: string; lib?: boolean }>): string {
		const kits = fixture();
		for (const { version, lib } of versions) {
			mkdirSync(join(kits, "Include", version, "um"), { recursive: true });
			if (lib ?? true) mkdirSync(join(kits, "Lib", version, "um"), { recursive: true });
		}
		return kits;
	}

	it("describes the newest install and SDK the way a Developer Command Prompt does", () => {
		const base = fixture();
		const vs2019 = makeInstall(base, "2019", { version: "16.11.5.0" });
		const vs2022 = makeInstall(base, "2022", { version: "17.14.38010.16" });
		const kits = makeKits([
			{ version: "10.0.19041.0" },
			{ version: "10.0.26100.0" },
			{ version: "10.0.99999.0", lib: false },
		]);
		const env = visualStudioEnvForNodeGyp({
			env: {},
			visualStudioRoots: [vs2019, vs2022],
			windowsKitsRoot: kits,
		});
		expect(env).toEqual({
			VCINSTALLDIR: join(vs2022, "VC") + sep,
			VSCMD_VER: "17.14.38010.16",
			WindowsSDKVersion: `10.0.26100.0${sep}`,
		});
	});

	it("scans Program Files when no roots are given and falls back to the directory's major", () => {
		const programFiles = fixture();
		const root = makeInstall(programFiles, "2022");
		const kits = makeKits([{ version: "10.0.22621.0" }]);
		const env = visualStudioEnvForNodeGyp({
			env: { ProgramFiles: programFiles, "ProgramFiles(x86)": programFiles },
			windowsKitsRoot: kits,
		});
		expect(env?.VCINSTALLDIR).toBe(join(root, "VC") + sep);
		expect(env?.VSCMD_VER).toBe("17.0");
	});

	it("leaves a real Developer Command Prompt alone", () => {
		const base = fixture();
		const root = makeInstall(base, "2022", { version: "17.14.38010.16" });
		expect(
			visualStudioEnvForNodeGyp({
				env: { VCINSTALLDIR: "C:\\VS\\VC\\" },
				visualStudioRoots: [root],
				windowsKitsRoot: makeKits([{ version: "10.0.26100.0" }]),
			}),
		).toBeUndefined();
	});

	it("keeps an inherited WindowsSDKVersion", () => {
		const base = fixture();
		const root = makeInstall(base, "2022", { version: "17.14.38010.16" });
		const env = visualStudioEnvForNodeGyp({
			env: { WindowsSDKVersion: "10.0.22621.0\\" },
			visualStudioRoots: [root],
			windowsKitsRoot: fixture(),
		});
		expect(env).toEqual({ VCINSTALLDIR: join(root, "VC") + sep, VSCMD_VER: "17.14.38010.16" });
	});

	it("skips installs node-gyp would reject and returns undefined when none remain", () => {
		const base = fixture();
		const kits = makeKits([{ version: "10.0.26100.0" }]);
		const noMsbuild = makeInstall(base, "2022", { version: "17.14.0.0", msbuild: false });
		const noToolset = makeInstall(base, "2019", { version: "16.11.0.0", toolset: false });
		const tooOld = makeInstall(base, "2017", { version: "15.9.0.0" });
		expect(
			visualStudioEnvForNodeGyp({
				env: {},
				visualStudioRoots: [noMsbuild, noToolset, tooOld],
				windowsKitsRoot: kits,
			}),
		).toBeUndefined();
	});

	it("returns undefined without a Windows SDK", () => {
		const base = fixture();
		const root = makeInstall(base, "2022", { version: "17.14.38010.16" });
		expect(
			visualStudioEnvForNodeGyp({
				env: {},
				visualStudioRoots: [root],
				windowsKitsRoot: makeKits([{ version: "10.0.26100.0", lib: false }]),
			}),
		).toBeUndefined();
	});
});

// #1113: inside the AppContainer lowbox MSBuild's FileTracker throws in its type
// initializer and the CL task fails with MSB4018; TrackFileAccess=false avoids it.
describe("msbuildEnvForNodeGyp", () => {
	it("turns off file tracking on Windows when unset", () => {
		expect(msbuildEnvForNodeGyp({}, "win32")).toEqual({ TrackFileAccess: "false" });
	});

	it("keeps a caller's TrackFileAccess", () => {
		expect(msbuildEnvForNodeGyp({ TrackFileAccess: "true" }, "win32")).toEqual({});
	});

	it("adds nothing off Windows", () => {
		expect(msbuildEnvForNodeGyp({}, "darwin")).toEqual({});
		expect(msbuildEnvForNodeGyp({}, "linux")).toEqual({});
	});
});

// CI job 140211925352 (macos-latest) died in postinstall because node-gyp's
// one header-tarball fetch from nodejs.org hit ECONNREFUSED. A single network
// blip must not fail `bun install`; a persistent failure still must.
describe("runBuildWithRetries", () => {
	const noSleep = async () => {};

	it("returns 0 without retrying when the first build succeeds", async () => {
		let calls = 0;
		const code = await runBuildWithRetries(
			async () => {
				calls++;
				return 0;
			},
			{ attempts: 3, delayMs: 1, sleep: noSleep },
		);
		expect(code).toBe(0);
		expect(calls).toBe(1);
	});

	it("retries a failed build and succeeds on a later attempt", async () => {
		const codes = [1, 1, 0];
		const delays: number[] = [];
		const code = await runBuildWithRetries(async () => codes.shift() ?? 1, {
			attempts: 3,
			delayMs: 100,
			sleep: async (ms) => {
				delays.push(ms);
			},
		});
		expect(code).toBe(0);
		expect(codes).toEqual([]);
		expect(delays).toEqual([100, 200]);
	});

	it("returns the last non-zero exit code once attempts are exhausted", async () => {
		let calls = 0;
		const code = await runBuildWithRetries(
			async () => {
				calls++;
				return calls === 3 ? 7 : 1;
			},
			{ attempts: 3, delayMs: 1, sleep: noSleep },
		);
		expect(code).toBe(7);
		expect(calls).toBe(3);
	});
});

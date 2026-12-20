/**
 * #470: the `strict` sandbox profile hides host credential stores. Covers config
 * parsing, profile resolution, the mxc policy (seatbelt + bubblewrap), the
 * in-process file-tool read guard, the Windows lowbox grant filter, and — where
 * mxc can contain un-nested — real seatbelt/bubblewrap enforcement.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config";
import { createCopyTool } from "../tools/copy";
import {
	buildLowboxArgs,
	filterDeniedReadonlyRoots,
	lowboxDenyReadTargets,
	userToolchainReadonlyRoots,
} from "../tools/lowbox-runtime";
import { createReadTool } from "../tools/read";
import { createReadStructureTool } from "../tools/read-structure";
import { checkSandboxAvailable, spawnSandboxed } from "../tools/sandbox";
import { applySandboxOverride } from "../tools/sandbox-override";
import {
	BOUND_DATA_DIRS,
	BOUND_KEY_FILES,
	buildPolicy,
	checkReadPath,
	checkWritePath,
	computeDeniedReadPaths,
	expandDenyReadEntry,
	guardReadTarget,
	isReadDenied,
	type ResolvedSandboxConfig,
	resolveDenyRead,
	resolveSandboxConfig,
	STRICT_DENY_READ_PATHS,
} from "../tools/sandbox-policy";
import { collectPaths, createSearchTool } from "../tools/search";
import type { ToolResult } from "../tools/types";

const signal = new AbortController().signal;

function text(result: ToolResult): string {
	return result.content.map((block) => ("text" in block ? block.text : "")).join("\n");
}

let root: string;
let home: string;
let work: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "strict-sandbox-")));
	home = join(root, "home");
	work = join(root, "work");
	mkdirSync(join(home, ".ssh"), { recursive: true });
	writeFileSync(join(home, ".ssh", "id_ed25519"), "PRIVATE-KEY");
	mkdirSync(join(home, ".docker"), { recursive: true });
	writeFileSync(join(home, ".docker", "config.json"), '{"auths":{}}');
	writeFileSync(join(home, ".netrc"), "machine example.com password hunter2");
	mkdirSync(work, { recursive: true });
	writeFileSync(join(work, "readme.txt"), "hello workspace");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function strict(extra: Partial<ResolvedSandboxConfig> = {}): ResolvedSandboxConfig {
	return { ...resolveSandboxConfig({ profile: "strict" }, work, home), ...extra };
}

/** Seed Bound key files (and a non-key neighbour) in both conventional data dirs. */
function seedBoundKeys(): void {
	for (const dir of ["bound", ".bound"]) {
		const data = join(home, dir, "data");
		mkdirSync(data, { recursive: true });
		for (const file of BOUND_KEY_FILES) writeFileSync(join(data, file), `BOUND-SECRET ${file}`);
		writeFileSync(join(data, "bound.db"), "db");
	}
}

describe("config parsing", () => {
	it("defaults profile to default with no denyRead", async () => {
		const dir = join(root, "cfg-a");
		mkdirSync(dir);
		writeFileSync(join(dir, "config.json"), JSON.stringify({ sandbox: { enabled: true } }));
		const loaded = await loadConfig(dir);
		const sandbox = loaded.sandbox;
		expect(typeof sandbox).toBe("object");
		if (typeof sandbox !== "object") throw new Error("unreachable");
		expect(sandbox.profile).toBe("default");
		expect(sandbox.denyRead).toEqual([]);
	});

	it("accepts strict plus denyRead and rejects an unknown profile", async () => {
		const dir = join(root, "cfg-b");
		mkdirSync(dir);
		writeFileSync(
			join(dir, "config.json"),
			JSON.stringify({ sandbox: { profile: "strict", denyRead: ["~/.secrets"] } }),
		);
		const loaded = await loadConfig(dir);
		const sandbox = loaded.sandbox;
		if (typeof sandbox !== "object") throw new Error("expected object sandbox");
		expect(sandbox.profile).toBe("strict");
		expect(sandbox.denyRead).toEqual(["~/.secrets"]);

		const bad = join(root, "cfg-c");
		mkdirSync(bad);
		writeFileSync(join(bad, "config.json"), JSON.stringify({ sandbox: { profile: "paranoid" } }));
		await expect(loadConfig(bad)).rejects.toThrow();
	});
});

describe("profile resolution", () => {
	it("default profile denies nothing", () => {
		const cfg = resolveSandboxConfig({}, work, home);
		expect(cfg.profile).toBe("default");
		expect(cfg.denyRead).toBeUndefined();
		expect(resolveSandboxConfig(true, work, home).denyRead).toBeUndefined();
	});

	it("strict expands every credential path under home", () => {
		const cfg = strict();
		expect(cfg.profile).toBe("strict");
		expect(cfg.denyRead).toHaveLength(STRICT_DENY_READ_PATHS.length);
		for (const p of [".ssh", ".aws", ".gnupg", ".kube", ".config/gh", ".netrc", ".npmrc"]) {
			expect(cfg.denyRead).toContain(join(home, p));
		}
		expect(cfg.denyRead).toContain(join(home, ".docker/config.json"));
	});

	it("strict denies Bound's key files in both conventional data dirs (R-CS5)", () => {
		const cfg = strict();
		for (const dir of BOUND_DATA_DIRS) {
			for (const file of BOUND_KEY_FILES) {
				expect(cfg.denyRead).toContain(join(home, dir, file));
			}
		}
		expect(BOUND_KEY_FILES).toEqual(["vault.key", "host.ml-dsa-87.key", "host.psk"]);
		// Only the key files are denied, never the data dir itself.
		expect(cfg.denyRead).not.toContain(join(home, "bound/data"));
		expect(cfg.denyRead).not.toContain(join(home, ".bound/data"));
		expect(resolveSandboxConfig({}, work, home).denyRead).toBeUndefined();
	});

	it("denyRead extras apply under either profile and de-duplicate", () => {
		expect(resolveDenyRead("default", ["~/.secrets", "/opt/keys"], home)).toEqual([
			join(home, ".secrets"),
			"/opt/keys",
		]);
		const both = resolveDenyRead("strict", ["~/.ssh"], home);
		expect(both.filter((p) => p === join(home, ".ssh"))).toHaveLength(1);
		expect(expandDenyReadEntry("~", home)).toBe(home);
		expect(expandDenyReadEntry(".token", home)).toBe(join(home, ".token"));
	});

	it("a disabled sandbox stays disabled and an off override drops strict", () => {
		expect(resolveSandboxConfig(false, work, home).enabled).toBe(false);
		expect(applySandboxOverride(strict(), { mode: "off" }).denyRead).toBeUndefined();
		const loosened = applySandboxOverride(strict(), { mode: "allow", writablePaths: ["/x"] });
		expect(loosened.profile).toBe("strict");
		expect(loosened.denyRead).toEqual(strict().denyRead);
	});
});

describe("mxc policy", () => {
	it("emits only existing deny targets on seatbelt", () => {
		const policy = buildPolicy(work, strict(), "darwin");
		const denied = policy.filesystem.deniedPaths ?? [];
		expect(denied).toContain(join(home, ".ssh"));
		expect(denied).toContain(join(home, ".netrc"));
		expect(denied).toContain(join(home, ".docker/config.json"));
		expect(denied).not.toContain(join(home, ".aws"));
		// Reads elsewhere and the writable workspace are untouched.
		expect(policy.filesystem.readonlyPaths).toContain("/");
		expect(policy.filesystem.readwritePaths).toContain(work);
	});

	it("gives bubblewrap canonical targets only, and seatbelt both spellings of a symlink", () => {
		const linkHome = join(root, "home-link");
		symlinkSync(home, linkHome, process.platform === "win32" ? "junction" : "dir");
		const cfg = resolveSandboxConfig({ profile: "strict" }, work, linkHome);
		const lexical = join(linkHome, ".ssh");
		const canonical = join(home, ".ssh");
		expect(computeDeniedReadPaths(cfg, "linux")).toContain(canonical);
		expect(computeDeniedReadPaths(cfg, "linux")).not.toContain(lexical);
		expect(computeDeniedReadPaths(cfg, "darwin")).toEqual(
			expect.arrayContaining([canonical, lexical]),
		);
		expect(buildPolicy(work, cfg, "linux").filesystem.deniedPaths).not.toContain(lexical);
	});

	it("omits deniedPaths entirely under the default profile", () => {
		const policy = buildPolicy(work, resolveSandboxConfig({}, work, home), "darwin");
		expect("deniedPaths" in policy.filesystem).toBe(false);
	});

	it("denies existing Bound key files on seatbelt and bubblewrap (R-CS5)", () => {
		seedBoundKeys();
		for (const platform of ["darwin", "linux"] as const) {
			const denied = buildPolicy(work, strict(), platform).filesystem.deniedPaths ?? [];
			for (const file of BOUND_KEY_FILES) {
				expect(denied).toContain(join(home, "bound", "data", file));
			}
			expect(denied).not.toContain(join(home, "bound", "data", "bound.db"));
			expect(denied).not.toContain(join(home, "bound", "data"));
		}
		const defaults = buildPolicy(work, resolveSandboxConfig({}, work, home), "linux");
		expect("deniedPaths" in defaults.filesystem).toBe(false);
	});
});

describe("in-process read guard", () => {
	it("denies credential paths, nested files, and workspace symlinks into them", () => {
		const cfg = strict();
		expect(checkReadPath(join(home, ".ssh", "id_ed25519"), work, cfg).allowed).toBe(false);
		expect(checkReadPath(join(home, ".ssh"), work, cfg).deniedRoot).toBe(join(home, ".ssh"));
		symlinkSync(
			join(home, ".ssh"),
			join(work, "keys"),
			process.platform === "win32" ? "junction" : "dir",
		);
		expect(checkReadPath("keys/id_ed25519", work, cfg).allowed).toBe(false);
		expect(checkReadPath("readme.txt", work, cfg).allowed).toBe(true);
		// A not-yet-existing credential path is still covered lexically.
		expect(checkReadPath(join(home, ".aws", "credentials"), work, cfg).allowed).toBe(false);
	});

	it("is inert when the sandbox is disabled or nothing is denied", () => {
		const target = join(home, ".ssh", "id_ed25519");
		expect(guardReadTarget("t", target, work, { ...strict(), enabled: false })).toBeNull();
		expect(guardReadTarget("t", target, work, resolveSandboxConfig({}, work, home))).toBeNull();
		expect(isReadDenied(target, undefined)).toBe(false);
		expect(guardReadTarget("t", target, work, strict())).toContain("deny-read path");
	});

	it("refuses writes into a deny-read path even when it is listed writable", () => {
		const cfg = strict({ writablePaths: [join(home, ".ssh")] });
		const check = checkWritePath(join(home, ".ssh", "authorized_keys"), work, cfg);
		expect(check.allowed).toBe(false);
		expect(check.readDenied).toBe(true);
		expect(checkWritePath(join(work, "out.txt"), work, cfg).allowed).toBe(true);
	});

	it("denies Bound key files under both data dirs but leaves the rest readable (R-CS5)", () => {
		seedBoundKeys();
		const cfg = strict();
		for (const dir of ["bound/data", ".bound/data"]) {
			for (const file of ["vault.key", "host.ml-dsa-87.key", "host.psk"]) {
				const check = checkReadPath(join(home, dir, file), work, cfg);
				expect(check.allowed).toBe(false);
				expect(check.deniedRoot).toBe(join(home, dir, file));
			}
		}
		expect(checkReadPath(join(home, "bound", "data", "bound.db"), work, cfg).allowed).toBe(true);
		// A workspace symlink into the data dir does not launder the key file.
		symlinkSync(
			join(home, "bound", "data"),
			join(work, "bound-data"),
			process.platform === "win32" ? "junction" : "dir",
		);
		expect(checkReadPath("bound-data/vault.key", work, cfg).allowed).toBe(false);
		// Repo files that merely share a basename stay readable.
		writeFileSync(join(work, "vault.key"), "fixture");
		expect(checkReadPath("vault.key", work, cfg).allowed).toBe(true);
		// Default profile: nothing denied.
		const defaults = resolveSandboxConfig({}, work, home);
		expect(
			guardReadTarget("t", join(home, "bound", "data", "vault.key"), work, defaults),
		).toBeNull();
		expect(isReadDenied(join(home, ".bound", "data", "host.psk"), defaults)).toBe(false);
	});
});

describe("file tools honor strict", () => {
	it("boundless_read refuses a credential file but reads the workspace", async () => {
		const read = createReadTool("h");
		const denied = await read({ file_path: join(home, ".ssh", "id_ed25519") }, signal, work, {
			sandbox: strict(),
		});
		expect(denied.isError).toBe(true);
		expect(text(denied)).not.toContain("PRIVATE-KEY");
		expect(text(denied)).toContain("strict sandbox profile");

		const ok = await read({ file_path: "readme.txt" }, signal, work, { sandbox: strict() });
		expect(ok.isError).toBeFalsy();
		expect(text(ok)).toContain("hello workspace");

		const batch = await read({ paths: ["readme.txt", join(home, ".netrc")] }, signal, work, {
			sandbox: strict(),
		});
		expect(text(batch)).toContain("hello workspace");
		expect(text(batch)).not.toContain("hunter2");
	});

	it("boundless_read is unchanged without a deny list", async () => {
		const read = createReadTool("h");
		const result = await read({ file_path: join(home, ".netrc") }, signal, work, {
			sandbox: resolveSandboxConfig({}, work, home),
		});
		expect(text(result)).toContain("hunter2");
	});

	it("boundless_read refuses Bound key files under strict only (R-CS5)", async () => {
		seedBoundKeys();
		const read = createReadTool("h");
		for (const file of BOUND_KEY_FILES) {
			const target = join(home, "bound", "data", file);
			const denied = await read({ file_path: target }, signal, work, { sandbox: strict() });
			expect(denied.isError).toBe(true);
			expect(text(denied)).not.toContain("BOUND-SECRET");
			const open = await read({ file_path: target }, signal, work, {
				sandbox: resolveSandboxConfig({}, work, home),
			});
			expect(text(open)).toContain("BOUND-SECRET");
		}
		const search = createSearchTool("h");
		const found = await search(
			{ pattern: "BOUND-SECRET", paths: [join(home, "bound")] },
			signal,
			work,
			{ sandbox: strict() },
		);
		for (const file of BOUND_KEY_FILES) expect(text(found)).not.toContain(file);
	});

	it("boundless_search skips denied roots and symlinked credential dirs", async () => {
		symlinkSync(
			join(home, ".ssh"),
			join(work, "keys"),
			process.platform === "win32" ? "junction" : "dir",
		);
		writeFileSync(join(work, "note.txt"), "PRIVATE-KEY mentioned here");
		const search = createSearchTool("h");
		const result = await search(
			{ pattern: "PRIVATE-KEY", paths: [".", join(home, ".ssh")] },
			signal,
			work,
			{
				sandbox: strict(),
			},
		);
		expect(text(result)).toContain("note.txt");
		expect(text(result)).not.toContain("id_ed25519");
		expect(collectPaths(join(home, ".ssh"), work, strict())).toEqual([]);
		expect(collectPaths(join(home, ".ssh"), work)).toHaveLength(1);
	});

	it("read_structure and satellite-source copy refuse credential paths", async () => {
		symlinkSync(
			join(home, ".ssh"),
			join(work, "keys"),
			process.platform === "win32" ? "junction" : "dir",
		);
		const structure = createReadStructureTool("h");
		const rs = await structure({ path: "readme.txt" }, signal, work, {
			sandbox: strict({ denyRead: [join(work, "readme.txt")] }),
		});
		expect(rs.isError).toBe(true);
		expect(text(rs)).toContain("deny-read path");

		const copy = createCopyTool({
			hostname: "h",
			boundUrl: "http://127.0.0.1:1",
			sandbox: strict(),
		});
		const target = join(work, "stolen");
		const cp = await copy(
			{
				source: "satellite",
				source_path: join(home, ".netrc"),
				target: "satellite",
				target_path: target,
			},
			signal,
			work,
			{ sandbox: strict() },
		);
		expect(cp.isError).toBe(true);
		expect(() => readFileSync(target)).toThrow();
	});
});

describe("Windows lowbox toolchain cache roots (#474)", () => {
	it("grants cache subdirectories but never credential-bearing parents", () => {
		const profile = mkdtempSync(join(tmpdir(), "bound-toolchain-"));
		try {
			for (const dir of [
				".cargo/registry",
				".gradle/caches",
				".m2/repository",
				".nuget/packages",
				".ssh",
			]) {
				mkdirSync(join(profile, dir), { recursive: true });
			}
			const roots = userToolchainReadonlyRoots(profile, {
				LOCALAPPDATA: join(profile, "AppData", "Local"),
				APPDATA: join(profile, "AppData", "Roaming"),
			}).map((root) => root.toLowerCase().replace(/\//g, "\\"));
			const key = (dir: string) => join(profile, dir).toLowerCase().replace(/\//g, "\\");
			for (const dir of [
				".cargo/registry",
				".gradle/caches",
				".m2/repository",
				".nuget/packages",
			]) {
				expect(roots.some((root) => root.endsWith(key(dir).slice(-12)))).toBe(true);
			}
			for (const dir of [".cargo", ".gradle", ".m2", ".ssh"]) {
				expect(roots.some((root) => root.endsWith(`\\${dir}`))).toBe(false);
			}
		} finally {
			rmSync(profile, { recursive: true, force: true });
		}
	});
});

describe("Windows lowbox strict grants", () => {
	const shell = {
		command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
		execFlag: "-Command",
		toolName: "boundless_shell",
		label: "PowerShell",
		kind: "powershell",
	};
	const deny = ["C:\\Users\\alice\\.ssh", "C:\\Users\\alice\\.aws"];

	it("drops readonly roots that are, contain, or sit inside a deny-read path", () => {
		const roots = [
			"C:\\Users\\alice\\.bun\\bin",
			"c:\\users\\ALICE\\.ssh",
			"C:\\Users\\alice\\.aws\\bin",
			"C:\\Users\\alice",
		];
		expect(filterDeniedReadonlyRoots(roots, deny)).toEqual(["C:\\Users\\alice\\.bun\\bin"]);
		expect(filterDeniedReadonlyRoots(roots, [])).toEqual(roots);
	});

	it("never passes a denied root to the helper", () => {
		const cfg: ResolvedSandboxConfig = {
			enabled: true,
			writablePaths: [],
			network: "open",
			onUnavailable: "error",
			profile: "strict",
			denyRead: deny,
		};
		const args = buildLowboxArgs(
			"echo hi",
			"C:\\work",
			"C:\\work",
			shell,
			cfg,
			"C:\\temp",
			"3",
			undefined,
			["C:\\Users\\alice\\.bun\\bin", "C:\\Users\\alice\\.ssh"],
		);
		const readonly = args.flatMap((a, i) => (a === "--readonly" ? [args[i + 1]] : []));
		expect(readonly).toEqual(["C:\\Users\\alice\\.bun\\bin"]);
	});

	it("passes existing deny targets to the helper as --deny-read", () => {
		const dir = mkdtempSync(join(tmpdir(), "deny-args-"));
		const secret = join(dir, "secrets");
		mkdirSync(secret);
		try {
			const cfg: ResolvedSandboxConfig = {
				enabled: true,
				writablePaths: [],
				network: "open",
				onUnavailable: "error",
				profile: "strict",
				denyRead: [secret, secret, join(dir, "missing")],
			};
			const args = buildLowboxArgs("echo hi", dir, dir, shell, cfg, "C:\\temp", "3", undefined, []);
			const denied = args.flatMap((a, i) => (a === "--deny-read" ? [args[i + 1]] : []));
			expect(denied).toEqual([realpathSync.native(secret)]);
			expect(lowboxDenyReadTargets([])).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps Bound key files out of granted roots (R-CS5)", () => {
		const keys = [
			"C:\\Users\\alice\\bound\\data\\vault.key",
			"C:\\Users\\alice\\bound\\data\\host.ml-dsa-87.key",
			"C:\\Users\\alice\\bound\\data\\host.psk",
		];
		expect(
			filterDeniedReadonlyRoots(
				["C:\\Users\\alice\\bound\\data", "C:\\Users\\alice\\.bun\\bin"],
				keys,
			),
		).toEqual(["C:\\Users\\alice\\.bun\\bin"]);
	});
});

/**
 * Real enforcement: only where mxc can contain and this runner is not itself
 * inside a sandbox (see sandbox.test.ts for the nesting rationale). The deny
 * target lives under the real home so it is outside tmpdir's writable grant.
 */
const availability = await checkSandboxAvailable();
const nested = (() => {
	const probe = join(homedir(), `.boundless-strict-probe-${randomBytes(4).toString("hex")}`);
	try {
		writeFileSync(probe, "probe");
		rmSync(probe, { force: true });
		return false;
	} catch {
		return true;
	}
})();

describe.skipIf(!availability.supported || nested || process.platform === "win32")(
	"strict profile (real enforcement)",
	() => {
		let secretDir: string;
		beforeEach(() => {
			secretDir = join(homedir(), `.boundless-strict-secret-${randomBytes(4).toString("hex")}`);
			mkdirSync(secretDir);
			writeFileSync(join(secretDir, "key"), "TOPSECRET");
		});
		afterEach(() => rmSync(secretDir, { recursive: true, force: true }));

		async function run(command: string, cfg: ResolvedSandboxConfig) {
			const proc = await spawnSandboxed(command, process.cwd(), cfg);
			const [out, err, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { out, err, code };
		}

		it("hides a deny-read path while workspace and tmpdir I/O still work", async () => {
			const cfg = resolveSandboxConfig({ profile: "strict", denyRead: [secretDir] }, process.cwd());
			const scratch = join(tmpdir(), `strict-${randomBytes(4).toString("hex")}`);
			const denied = await run(`cat "${join(secretDir, "key")}"`, cfg);
			expect(denied.code).not.toBe(0);
			expect(denied.out).not.toContain("TOPSECRET");

			const allowed = await run(
				`cat package.json > /dev/null && echo ok > "${scratch}" && cat "${scratch}"`,
				cfg,
			);
			rmSync(scratch, { force: true });
			expect(allowed.code).toBe(0);
			expect(allowed.out).toContain("ok");

			const unrestricted = await run(
				`cat "${join(secretDir, "key")}"`,
				resolveSandboxConfig({}, process.cwd()),
			);
			expect(unrestricted.out).toContain("TOPSECRET");
		});
	},
);

describe("sandbox.readPaths and sandbox.env", () => {
	it("parses readPaths and env from config", async () => {
		const dir = join(root, "cfg-rp");
		mkdirSync(dir);
		writeFileSync(
			join(dir, "config.json"),
			JSON.stringify({ sandbox: { readPaths: ["~/sdk"], env: { DOTNET_ROOT: "C:\\dotnet" } } }),
		);
		const sandbox = (await loadConfig(dir)).sandbox;
		if (typeof sandbox !== "object") throw new Error("expected object sandbox");
		expect(sandbox.readPaths).toEqual(["~/sdk"]);
		expect(sandbox.env).toEqual({ DOTNET_ROOT: "C:\\dotnet" });
	});

	it("resolveSandboxConfig expands ~ and dedupes readPaths, and copies env", () => {
		const cfg = resolveSandboxConfig(
			{ readPaths: ["~/sdk", "~/sdk", join(home, "sdk"), "~"], env: { A: "1" } },
			work,
			home,
		);
		expect(cfg.readPaths).toEqual([join(home, "sdk"), home]);
		expect(cfg.env).toEqual({ A: "1" });
	});

	it("resolveSandboxConfig omits empty readPaths and env", () => {
		const cfg = resolveSandboxConfig({ readPaths: [], env: {} }, work, home);
		expect(cfg.readPaths).toBeUndefined();
		expect(cfg.env).toBeUndefined();
	});

	it("applySandboxOverride allow preserves readPaths/env; off drops them", () => {
		const base = resolveSandboxConfig({ readPaths: ["~/sdk"], env: { A: "1" } }, work, home);
		const allowed = applySandboxOverride(base, { mode: "allow", writablePaths: [root] });
		expect(allowed.readPaths).toEqual([join(home, "sdk")]);
		expect(allowed.env).toEqual({ A: "1" });
		expect(allowed.writablePaths).toContain(root);
		const off = applySandboxOverride(base, { mode: "off" });
		expect(off.enabled).toBe(false);
		expect(off.readPaths).toBeUndefined();
		expect(off.env).toBeUndefined();
	});
});

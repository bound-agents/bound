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
	lowboxDenyReadConflicts,
} from "../tools/lowbox-runtime";
import { createReadTool } from "../tools/read";
import { createReadStructureTool } from "../tools/read-structure";
import { checkSandboxAvailable, spawnSandboxed } from "../tools/sandbox";
import { applySandboxOverride } from "../tools/sandbox-override";
import {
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
		symlinkSync(home, linkHome);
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
});

describe("in-process read guard", () => {
	it("denies credential paths, nested files, and workspace symlinks into them", () => {
		const cfg = strict();
		expect(checkReadPath(join(home, ".ssh", "id_ed25519"), work, cfg).allowed).toBe(false);
		expect(checkReadPath(join(home, ".ssh"), work, cfg).deniedRoot).toBe(join(home, ".ssh"));
		symlinkSync(join(home, ".ssh"), join(work, "keys"));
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

	it("boundless_search skips denied roots and symlinked credential dirs", async () => {
		symlinkSync(join(home, ".ssh"), join(work, "keys"));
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
		symlinkSync(join(home, ".ssh"), join(work, "keys"));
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

describe("Windows lowbox strict grants", () => {
	const shell = {
		command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
		execFlag: "-Command",
		toolName: "boundless_pwsh",
		label: "PowerShell",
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

	it("flags writable roots that would expose a credential store", () => {
		expect(
			lowboxDenyReadConflicts(["C:\\work", "C:\\Users\\alice", "C:\\Users\\alice\\.ssh\\x"], deny),
		).toEqual(["C:\\Users\\alice"]);
		expect(lowboxDenyReadConflicts(["C:\\Users\\alice"], [])).toEqual([]);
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

import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildLowboxArgs,
	checkLowboxAvailable,
	filterPowerShellStartupStderr,
	materializeLowboxHelper,
	parseLowboxFailure,
	parseStaleAuthorityDiagnostic,
	resetMaterializedHelperForTest,
	resolveLowboxHelperPath,
	spawnLowbox,
	userPathReadonlyRoots,
} from "../tools/lowbox-runtime";

const shell = {
	command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
	execFlag: "-Command",
	toolName: "boundless_shell",
	label: "PowerShell",
	kind: "powershell",
};

const sandbox = {
	enabled: true,
	writablePaths: ["C:\\extra root"],
	network: "open" as const,
	onUnavailable: "error" as const,
};

it("captures helper close before awaiting readiness", async () => {
	const { PassThrough } = await import("node:stream");
	const { EventEmitter } = await import("node:events");
	const child = new EventEmitter() as EventEmitter & {
		stdio: Array<PassThrough | null>;
		stdout: PassThrough;
		stderr: PassThrough;
		kill: () => boolean;
	};
	const control = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.stdio = [null, child.stdout, child.stderr, control];
	child.kill = () => true;
	const spawn = () => {
		queueMicrotask(() => {
			child.emit("spawn");
			control.end('{"ok":true,"pid":4242}\n');
			child.emit("exit", 0);
		});
		control.once("end", () => child.emit("close", 0));
		return child;
	};
	const originalHelper = process.env.BOUND_LOWBOX_HELPER;
	process.env.BOUND_LOWBOX_HELPER = process.execPath;
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "win32" });
	try {
		const result = await spawnLowbox(
			"echo ok",
			process.cwd(),
			process.cwd(),
			shell,
			sandbox,
			"close-before-return-test",
			{ spawn, resolveCredentialHosts: async () => new Set<string>() },
		);
		expect(result.pid).toBe(4242);
		expect(await Promise.race([result.exited, Bun.sleep(100).then(() => "timeout")])).toBe(0);
	} finally {
		if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		if (originalHelper === undefined) delete process.env.BOUND_LOWBOX_HELPER;
		else process.env.BOUND_LOWBOX_HELPER = originalHelper;
	}
});

it("builds the full native-helper flag protocol in order", () => {
	expect(
		buildLowboxArgs(
			"Write-Output hi",
			"C:\\work",
			"C:\\repo",
			shell,
			sandbox,
			"C:\\tmp",
			"1234",
			undefined,
			[],
		),
	).toEqual([
		"spawn",
		"--control-handle",
		"1234",
		"--cwd",
		"C:\\work",
		"--shell",
		shell.command,
		"--shell-flag",
		"-Command",
		"--command",
		"Write-Output hi",
		"--network",
		"open",
		"--writable",
		"C:\\repo",
		"--writable",
		"C:\\work",
		"--writable",
		"C:\\tmp",
		"--writable",
		"C:\\extra root",
		"--shell-arg",
		"-NoProfile",
	]);
});

it("injects -NoProfile for PowerShell and pwsh but not cmd", () => {
	const flags = (command: string) =>
		buildLowboxArgs(
			"x",
			"C:\\w",
			"C:\\w",
			{ ...shell, command },
			sandbox,
			"C:\\t",
			"1",
			undefined,
			[],
		);
	expect(flags("C:\\pwsh\\pwsh.exe")).toContain("-NoProfile");
	expect(flags("powershell")).toContain("-NoProfile");
	expect(flags("C:\\Windows\\System32\\cmd.exe")).not.toContain("-NoProfile");
});

it("passes explicit readonly roots and never reads ambient PATH under a test namespace", () => {
	const args = buildLowboxArgs("x", "C:\\w", "C:\\w", shell, sandbox, "C:\\t", "1", undefined, [
		"C:\\Users\\u\\.bun\\bin",
	]);
	expect(args.filter((arg) => arg === "--readonly")).toHaveLength(1);
	expect(args[args.indexOf("--readonly") + 1]).toBe("C:\\Users\\u\\.bun\\bin");
	expect(buildLowboxArgs("x", "C:\\w", "C:\\w", shell, sandbox, "C:\\t", "1", "ns")).not.toContain(
		"--readonly",
	);
});

it("resolves PATH entries through links, includes non-system toolchains, skips broad containers, and dedupes", () => {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lowbox-path-")));
	try {
		const profile = join(root, "profile");
		const nvm = join(profile, "AppData", "Roaming", "nvm", "v22");
		const bunBin = join(profile, ".bun", "bin");
		// The fixture lives under %TEMP% (inside C:\\Users\\<me>), so a toolcache outside the
		// profile would sit in another user's \\Users subtree and be rejected by design.
		const toolcache = join(profile, "hostedtoolcache", "bin");
		const sysRoot = join(root, "Windows");
		const programFiles = join(root, "Program Files");
		const system32 = join(sysRoot, "System32");
		const gitCmd = join(programFiles, "Git", "cmd");
		const localAppData = join(profile, "AppData", "Local");
		const boundState = join(localAppData, "bound");
		for (const dir of [nvm, bunBin, toolcache, system32, gitCmd, boundState]) {
			mkdirSync(dir, { recursive: true });
		}
		mkdirSync(join(profile, "Documents"), { recursive: true });
		writeFileSync(join(toolcache, "bun.exe"), "");
		let fileLinks = true;
		try {
			symlinkSync(join(toolcache, "bun.exe"), join(bunBin, "bun.exe"), "file");
		} catch (error) {
			// File symlinks need Developer Mode or SeCreateSymbolicLinkPrivilege on Windows.
			if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
			fileLinks = false;
		}
		const junction = join(root, "nodejs");
		symlinkSync(nvm, junction, "junction");
		const pathValue = [
			junction,
			profile,
			join(profile, "AppData"),
			join(profile, "AppData", "Roaming"),
			join(profile, "Documents"),
			bunBin,
			`${bunBin}\\`,
			system32,
			gitCmd,
			boundState,
			join(profile, "missing"),
		].join(";");
		const env = {
			SystemRoot: sysRoot,
			ProgramFiles: programFiles,
			"ProgramFiles(x86)": join(root, "Program Files (x86)"),
			LOCALAPPDATA: localAppData,
		};
		expect(userPathReadonlyRoots(pathValue, profile, env)).toEqual(
			fileLinks ? [nvm, bunBin, toolcache] : [nvm, bunBin],
		);
		expect(userPathReadonlyRoots(`${pathValue};${toolcache}`, profile, env)).toEqual([
			nvm,
			bunBin,
			toolcache,
		]);
		expect(
			userPathReadonlyRoots("C:\\Windows\\System32;C:\\Program Files\\Git\\cmd;C:\\", profile),
		).toEqual([]);
		const redirected = join(root, "Redirected", "Roaming");
		mkdirSync(redirected, { recursive: true });
		expect(userPathReadonlyRoots(redirected, profile, { ...env, APPDATA: redirected })).toEqual([]);
		// Other users' profiles, Public, and SystemDrive trees are rejected even when the
		// profile lives on another drive or the process is 32-bit (ProgramW6432).
		const usersRoot = join(root, "Users");
		const userProfile = join(usersRoot, "me");
		const publicBin = join(usersRoot, "Public", "bin");
		const otherBin = join(usersRoot, "other", "bin");
		const ownBin = join(userProfile, ".bun", "bin");
		for (const dir of [publicBin, otherBin, ownBin]) mkdirSync(dir, { recursive: true });
		const usersEnv = { ...env, SystemDrive: root };
		expect(
			userPathReadonlyRoots(`;${otherBin};${usersRoot};${ownBin}`, userProfile, usersEnv),
		).toEqual([ownBin]);
		const w6432 = join(root, "PF64");
		mkdirSync(join(w6432, "tool"), { recursive: true });
		expect(
			userPathReadonlyRoots(join(w6432, "tool"), profile, { ...env, ProgramW6432: w6432 }),
		).toEqual([]);
		expect(
			userPathReadonlyRoots(
				"C:\\Windows\\System32;C:\\Program Files\\Git\\cmd;C:\\Users\\Public;C:\\ProgramData",
				profile,
				{ SystemDrive: "C:" },
			),
		).toEqual([]);
		// A directory symlink in a small bin dir grants the directory itself, never its parent.
		const dirTarget = join(profile, "tools", "linked-dir");
		mkdirSync(dirTarget, { recursive: true });
		const linkBin = join(profile, ".dirlink-bin");
		mkdirSync(linkBin, { recursive: true });
		let dirLinks = true;
		try {
			symlinkSync(dirTarget, join(linkBin, "sdk"), "junction");
		} catch {
			dirLinks = false;
		}
		if (dirLinks) {
			const got = userPathReadonlyRoots(linkBin, profile, env);
			expect(got).toEqual([linkBin, realpathSync.native(dirTarget)]);
			expect(got).not.toContain(join(profile, "tools"));
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("grants linked-worktree git directories as writable roots before git-protected paths", () => {
	const linked = {
		...sandbox,
		gitWorktreeMetadata: {
			gitdir: "C:\\main\\.git\\worktrees\\feature",
			commondir: "C:\\main\\.git",
			protectedPaths: ["C:\\main\\.git\\config", "C:\\main\\.git\\hooks"],
		},
	};
	const args = buildLowboxArgs(
		"git commit -m x",
		"C:\\feature",
		"C:\\feature",
		shell,
		linked,
		"C:\\tmp",
		"1234",
		undefined,
		[],
	);
	expect(args.slice(args.indexOf("--writable"))).toEqual([
		"--writable",
		"C:\\feature",
		"--writable",
		"C:\\feature",
		"--writable",
		"C:\\tmp",
		"--writable",
		"C:\\main\\.git\\worktrees\\feature",
		"--writable",
		"C:\\main\\.git",
		"--writable",
		"C:\\extra root",
		"--git-protected",
		"C:\\main\\.git\\config",
		"--git-protected",
		"C:\\main\\.git\\hooks",
		"--shell-arg",
		"-NoProfile",
	]);
});

it("parses escaped structured native failures", () => {
	expect(
		parseLowboxFailure(
			'{"ok":false,"code":"LOWBOX_CREATE_PROCESS","operation":"CreateProcessW","win32":5,"message":"Access is denied.\\r\\n"}',
		),
	).toEqual({
		ok: false,
		code: "LOWBOX_CREATE_PROCESS",
		operation: "CreateProcessW",
		win32: 5,
		message: "Access is denied.\r\n",
	});
});

it("refuses an absent helper with a structured availability error", () => {
	expect(() =>
		resolveLowboxHelperPath({
			platform: "win32",
			executablePath: "Z:\\missing.exe",
			helperPath: undefined,
			allowEmbedded: false,
		}),
	).toThrow(/LOWBOX_HELPER_UNAVAILABLE/);
});

it("refuses unsupported platforms", () => {
	expect(() => resolveLowboxHelperPath({ platform: "darwin" })).toThrow(
		/LOWBOX_HELPER_UNAVAILABLE/,
	);
});

it("checkLowboxAvailable reports helper availability without throwing", () => {
	const f = helperFixture();
	try {
		expect(
			checkLowboxAvailable({
				platform: "win32",
				executablePath: f.exe,
				allowEmbedded: false,
			}),
		).toEqual({ supported: true });
		const missing = checkLowboxAvailable({
			platform: "win32",
			executablePath: "Z:\\missing.exe",
			helperPath: undefined,
			allowEmbedded: false,
		});
		expect(missing.supported).toBe(false);
		expect(missing.reason).toContain("LOWBOX_HELPER_UNAVAILABLE");
		const nonWin = checkLowboxAvailable({ platform: "darwin" });
		expect(nonWin.supported).toBe(false);
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

function helperFixture(): {
	dir: string;
	exe: string;
	sibling: string;
	embedded: string;
	out: string;
} {
	const dir = mkdtempSync(join(tmpdir(), "lowbox-resolve-"));
	const exe = join(dir, "boundless.exe");
	const sibling = join(dir, "bound-lowbox.exe");
	const embedded = join(dir, "embedded-helper.bin");
	writeFileSync(sibling, "stale");
	writeFileSync(embedded, "fresh");
	return { dir, exe, sibling, embedded, out: join(dir, "materialized") };
}

it("prefers BOUND_LOWBOX_HELPER over the embedded and sibling helpers", () => {
	const f = helperFixture();
	const override = join(f.dir, "override.exe");
	writeFileSync(override, "override");
	const previous = process.env.BOUND_LOWBOX_HELPER;
	process.env.BOUND_LOWBOX_HELPER = override;
	try {
		resetMaterializedHelperForTest();
		expect(
			resolveLowboxHelperPath({
				platform: "win32",
				executablePath: f.exe,
				embeddedHelper: { path: f.embedded },
				embeddedHash: "h-env",
				materializeDir: f.out,
			}),
		).toBe(override);
	} finally {
		if (previous === undefined) delete process.env.BOUND_LOWBOX_HELPER;
		else process.env.BOUND_LOWBOX_HELPER = previous;
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("prefers the embedded helper over a stale sibling on every call", () => {
	const f = helperFixture();
	const previous = process.env.BOUND_LOWBOX_HELPER;
	delete process.env.BOUND_LOWBOX_HELPER;
	try {
		resetMaterializedHelperForTest();
		const options = {
			platform: "win32" as const,
			executablePath: f.exe,
			embeddedHelper: { path: f.embedded },
			embeddedHash: "h-embedded",
			materializeDir: f.out,
		};
		const first = resolveLowboxHelperPath(options);
		const second = resolveLowboxHelperPath(options);
		expect(first).toBe(join(f.out, "h-embedded", "bound-lowbox.exe"));
		expect(second).toBe(first);
		expect(readFileSync(first, "utf8")).toBe("fresh");
		rmSync(first);
		expect(resolveLowboxHelperPath(options)).toBe(first);
		expect(existsSync(first)).toBe(true);
	} finally {
		resetMaterializedHelperForTest();
		if (previous !== undefined) process.env.BOUND_LOWBOX_HELPER = previous;
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("falls back to the sibling helper when the embedded helper is disallowed", () => {
	const f = helperFixture();
	const previous = process.env.BOUND_LOWBOX_HELPER;
	delete process.env.BOUND_LOWBOX_HELPER;
	try {
		resetMaterializedHelperForTest();
		expect(
			resolveLowboxHelperPath({
				platform: "win32",
				executablePath: f.exe,
				embeddedHelper: { path: f.embedded },
				allowEmbedded: false,
			}),
		).toBe(f.sibling);
	} finally {
		if (previous !== undefined) process.env.BOUND_LOWBOX_HELPER = previous;
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("materializes the embedded helper under a content-hash dir and reuses it", () => {
	const dir = mkdtempSync(join(tmpdir(), "lowbox-embedded-"));
	// Materialize under a tmpdir base rather than the real home directory ÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
	// the default base writes to ~/.bound, which is unwritable under the
	// boundless sandbox and pollutes the developer's home dir on every run.
	const base = join(dir, "lowbox-runtime");
	const hash = "embedtest-hash";
	const staged = join(dir, "staged.exe");
	writeFileSync(staged, "MZ-fake-helper-bytes");

	const materialized = materializeLowboxHelper(hash, staged, base);
	expect(materialized).toContain(join("lowbox-runtime", hash));
	expect(existsSync(materialized)).toBe(true);
	expect(readFileSync(materialized, "utf8")).toBe("MZ-fake-helper-bytes");

	// Second call is a no-op even if the staged bytes changed (content-hash
	// directory names separate versions).
	writeFileSync(staged, "MZ-different");
	expect(readFileSync(materializeLowboxHelper(hash, staged, base), "utf8")).toBe(
		"MZ-fake-helper-bytes",
	);

	rmSync(dir, { recursive: true, force: true });
});

async function readAll(stream: ReadableStream<Uint8Array> | null): Promise<string> {
	return stream ? await new Response(stream).text() : "";
}

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		},
	});
}

const startupNoise =
	"Attempting to perform the InitializeDefaultDrives operation on the 'FileSystem' provider failed.";

it("strips the PowerShell 5.1 InitializeDefaultDrives startup line (#359)", async () => {
	expect(
		await readAll(filterPowerShellStartupStderr(streamOf(`${startupNoise}\r\nreal\r\n`))),
	).toBe("real\r\n");
	expect(await readAll(filterPowerShellStartupStderr(streamOf(`${startupNoise}\n`)))).toBe("");
	const localized =
		"Fehler beim AusfÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¼hren des Vorgangs InitializeDefaultDrives fÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¼r den Anbieter 'FileSystem'.\n";
	expect(await readAll(filterPowerShellStartupStderr(streamOf(localized, "after\n")))).toBe(
		"after\n",
	);
});

it("strips the pwsh 7 startup line, plain or coloured, and keeps later errors (#1106)", async () => {
	// PowerShell 7.6.11 writes exactly these 98 bytes when stderr is piped: ASCII, CRLF, no ANSI.
	const captured = `${startupNoise}\r\n`;
	expect(new TextEncoder().encode(captured)).toHaveLength(98);
	const error = "\x1b[31;1mGet-Item: \x1b[0mCannot find path 'C:\\nope'.\r\n";
	expect(await readAll(filterPowerShellStartupStderr(streamOf(captured + error)))).toBe(error);
	const coloured = `\x1b[31;1m${startupNoise}\x1b[0m\r\n`;
	expect(await readAll(filterPowerShellStartupStderr(streamOf(coloured, error)))).toBe(error);
	expect(await readAll(filterPowerShellStartupStderr(streamOf(error)))).toBe(error);
});

it("strips the startup line when delivered in chunks split mid-line (#359)", async () => {
	const parts = [
		startupNoise.slice(0, 10),
		startupNoise.slice(10, 40),
		startupNoise.slice(40),
		"\r",
		"\nnext 1\n",
		"next 2\n",
	];
	expect(await readAll(filterPowerShellStartupStderr(streamOf(...parts)))).toBe("next 1\nnext 2\n");
});

it("keeps stderr verbatim when the first line is something else (#359)", async () => {
	const text = `first error\n${startupNoise}\n`;
	expect(await readAll(filterPowerShellStartupStderr(streamOf(text)))).toBe(text);
	const long = `${"x".repeat(300)} InitializeDefaultDrives 'FileSystem'\n`;
	expect(await readAll(filterPowerShellStartupStderr(streamOf(long)))).toBe(long);
	expect(await readAll(filterPowerShellStartupStderr(streamOf("partial")))).toBe("partial");
	expect(filterPowerShellStartupStderr(null)).toBeNull();
});

it.skipIf(process.platform !== "win32")(
	"wraps stderr for Windows PowerShell 5.1 and pwsh, not cmd (#359, #1106)",
	async () => {
		const { EventEmitter } = await import("node:events");
		const { PassThrough } = await import("node:stream");
		const previousHelper = process.env.BOUND_LOWBOX_HELPER;
		process.env.BOUND_LOWBOX_HELPER = process.execPath;
		const run = async (command: string) => {
			const stderr = new PassThrough();
			const control = new PassThrough();
			const child = Object.assign(new EventEmitter(), {
				pid: 1,
				stdout: new PassThrough(),
				stderr,
				stdio: [null, null, null, control],
				kill: () => true,
			});
			const fake = (() => {
				queueMicrotask(() => {
					control.write('{"ok":true,"pid":7}\n');
					stderr.end(`${startupNoise}\r\nkept\r\n`);
				});
				return child;
			}) as never;
			const result = await spawnLowbox(
				"x",
				"C:\\w",
				"C:\\w",
				{ ...shell, command },
				sandbox as never,
				undefined,
				{ spawn: fake },
			);
			return readAll(result.stderr);
		};
		try {
			expect(await run("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe(
				"kept\r\n",
			);
			expect(await run("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe("kept\r\n");
			expect(await run("pwsh")).toBe("kept\r\n");
			expect(await run("C:\\Windows\\System32\\cmd.exe")).toBe(`${startupNoise}\r\nkept\r\n`);
		} finally {
			if (previousHelper === undefined) delete process.env.BOUND_LOWBOX_HELPER;
			else process.env.BOUND_LOWBOX_HELPER = previousHelper;
		}
	},
);

it.skipIf(process.platform !== "win32")(
	"resolves user-level git config path targets in the native helper (#360)",
	() => {
		const distHelper = join(import.meta.dir, "..", "..", "..", "..", "dist", "bound-lowbox.exe");
		const helper = process.env.BOUND_LOWBOX_HELPER ?? (existsSync(distHelper) ? distHelper : null);
		if (!helper || !existsSync(helper)) return;
		const dir = mkdtempSync(join(tmpdir(), "lowbox-gitcfg-"));
		try {
			const profile = join(dir, "profile");
			mkdirSync(join(profile, "sub"), { recursive: true });
			const main = join(profile, ".gitconfig");
			writeFileSync(
				main,
				[
					"# comment",
					"[CORE]",
					"\tExcludesFile = ~/custom-ignore ; trailing",
					`\tattributesFile = "${join(dir, "q a").replace(/\\/g, "\\\\")}"`,
					"[commit] template = tmpl.txt",
					"[include]",
					"\tpath = sub/inc.cfg",
					"[blame]",
					"\tignoreRevsFile = C:/repo/.git/revs",
					'[includeIf "gitdir:~/work/"]',
					"\tpath = cond.cfg",
				].join("\n"),
			);
			writeFileSync(
				join(profile, "sub", "inc.cfg"),
				`[gpg "ssh"]\n\tallowedSignersFile = ~\\signers\n[include]\n\tpath = ${main.replace(/\\/g, "/")}\n`,
			);
			const run = spawnSync(helper, ["self-test-git-config", main, profile], { encoding: "utf8" });
			expect(run.status, run.stderr).toBe(0);
			const lines = run.stdout.trim().split(/\r?\n/);
			expect(lines).toContain(`PATH\t${profile}\\custom-ignore`);
			expect(lines).toContain(`PATH\t${join(dir, "q a")}`);
			expect(lines).toContain(`PATH\t${profile}\\tmpl.txt`);
			expect(lines).toContain(`PATH\t${profile}\\sub\\inc.cfg`);
			expect(lines).toContain(`PATH\t${profile}\\signers`);
			expect(lines).toContain("SKIP\tC:\\repo\\.git\\revs");
			// includeIf conditions are not evaluated; every conditional include is granted.
			expect(lines).toContain(`PATH\t${profile}\\cond.cfg`);
			// Cycle guard: the re-include of the main config is listed once and not re-expanded.
			expect(lines.filter((line) => line.endsWith("custom-ignore"))).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

it("buildLowboxEnv: operator sandbox.env overrides defaults but never the credential broker", async () => {
	const { buildLowboxEnv } = await import("../tools/git-credential-env");
	const env = buildLowboxEnv(
		{ PATH: "C:\\bin", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" },
		{
			helperPath: "C:\\h\\bound-lowbox.exe",
			pipeName: "\\\\.\\pipe\\x",
			extraEnv: {
				PATH: "C:\\override",
				BOUND_CREDENTIAL_PIPE: "evil",
				GIT_CONFIG_COUNT: "0",
				GIT_TERMINAL_PROMPT: "1",
			},
		},
	);
	expect(env.PATH).toBe("C:\\override");
	expect(env.GIT_TERMINAL_PROMPT).toBe("0");
	expect(env.BOUND_CREDENTIAL_PIPE).toBe("\\\\.\\pipe\\x");
	expect(env.GIT_CONFIG_COUNT).toBe("3");
	expect(env.GIT_CONFIG_VALUE_1).toBe("!'C:/h/bound-lowbox.exe' credential-helper");
	expect(env.GIT_CONFIG_KEY_2).toBe("core.fsmonitor");
	expect(env.GIT_CONFIG_VALUE_2).toBe("false");
});

const STALE_LINE = JSON.stringify({
	ok: false,
	code: "LOWBOX_STALE_AUTHORITY_ACTIVE",
	operation: "C:\\tmp\\bound-lowbox-Bound.Lowbox.x.authority",
	owner_pid: 111,
	owner_created: "134420000000000001",
	owner_status: "alive",
	watcher_pid: 222,
	watcher_created: "134420000000000002",
	watcher_status: "alive",
});

async function spawnWithControl(lines: string[], exitCode: number) {
	const { PassThrough } = await import("node:stream");
	const { EventEmitter } = await import("node:events");
	const child = new EventEmitter() as EventEmitter & {
		stdio: Array<InstanceType<typeof PassThrough> | null>;
		stdout: InstanceType<typeof PassThrough>;
		stderr: InstanceType<typeof PassThrough>;
		pid: number;
		kill: () => boolean;
	};
	const control = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.stdio = [null, child.stdout, child.stderr, control];
	child.pid = 99;
	child.kill = () => true;
	const spawn = () => {
		// A child can exit before the parent receives any bytes already written to fd 3.
		setImmediate(() => {
			child.emit("exit", exitCode);
			setImmediate(() => {
				control.end(lines.map((line) => `${line}\n`).join(""));
			});
		});
		control.once("end", () => child.emit("close", exitCode));
		return child;
	};
	const notes: string[] = [];
	const originalHelper = process.env.BOUND_LOWBOX_HELPER;
	process.env.BOUND_LOWBOX_HELPER = process.execPath;
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "win32" });
	try {
		const result = await spawnLowbox(
			"echo ok",
			process.cwd(),
			process.cwd(),
			shell,
			sandbox,
			"stale-authority-test",
			{
				spawn: spawn as never,
				resolveCredentialHosts: async () => new Set<string>(),
				onStaleAuthority: (description) => notes.push(description),
			},
		).then(
			(value) => ({ ok: true as const, value }),
			(error: Error) => ({ ok: false as const, error }),
		);
		return { result, notes };
	} finally {
		if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		if (originalHelper === undefined) delete process.env.BOUND_LOWBOX_HELPER;
		else process.env.BOUND_LOWBOX_HELPER = originalHelper;
	}
}

it("parses the stale-authority diagnostic as its own code (#779)", () => {
	expect(parseStaleAuthorityDiagnostic(STALE_LINE)).toMatchObject({
		code: "LOWBOX_STALE_AUTHORITY_ACTIVE",
		owner_pid: 111,
		owner_created: "134420000000000001",
		owner_status: "alive",
		watcher_pid: 222,
		watcher_created: "134420000000000002",
	});
	expect(parseStaleAuthorityDiagnostic('{"ok":true,"pid":1}')).toBeNull();
	expect(parseStaleAuthorityDiagnostic("not json")).toBeNull();
});

it("does not present rounded legacy FILETIMEs as exact or guess the owner's status", () => {
	const legacy = STALE_LINE.replace('"owner_status":"alive",', "")
		.replace('"134420000000000001"', "134420000000000001")
		.replace('"134420000000000002"', "2");
	expect(parseStaleAuthorityDiagnostic(legacy)).toMatchObject({
		owner_status: "unknown",
		owner_created: null,
		watcher_created: "2",
	});
});

it("accepts readiness buffered on fd 3 after exit and reports journal identities (#779)", async () => {
	const { result, notes } = await spawnWithControl([STALE_LINE, '{"ok":true,"pid":4242}'], 0);
	expect(result.ok && result.value.pid).toBe(4242);
	if (result.ok) {
		expect(result.value.staleAuthorityNotes).toEqual(notes);
		expect(await result.value.exited).toBe(0);
	}
	expect(notes).toEqual([
		"LOWBOX_STALE_AUTHORITY_ACTIVE: journal C:\\tmp\\bound-lowbox-Bound.Lowbox.x.authority (recorded owner PID 111, creation 134420000000000001: live sibling session; recorded watcher PID 222, creation 134420000000000002: watcher alive)",
	]);
});

it("prefers the buffered native failure to an exit fallback (#779)", async () => {
	const failure = JSON.stringify({
		ok: false,
		code: "LOWBOX_FIXTURE_FAILURE",
		operation: "spawn",
		message: "denied",
	});
	const dead = STALE_LINE.replace('"owner_status":"alive"', '"owner_status":"dead"');
	const { result, notes } = await spawnWithControl([dead, failure], 125);
	expect(result.ok).toBe(false);
	expect(notes[0]).toContain("recorded owner PID 111, creation 134420000000000001: dead owner");
	expect(result.ok ? "" : result.error.message).toContain(
		`LOWBOX_FIXTURE_FAILURE (spawn): denied; ${notes[0]}`,
	);
});

it("reports exit with journal context when fd 3 drains without readiness (#779)", async () => {
	const { result, notes } = await spawnWithControl([STALE_LINE], 125);
	expect(result.ok).toBe(false);
	expect(result.ok ? "" : result.error.message).toContain(
		`native helper exited before readiness (125); ${notes[0]}`,
	);
});

it("reports watcher liveness separately from owner liveness (#779)", () => {
	const orphaned = STALE_LINE.replace('"owner_status":"alive"', '"owner_status":"dead"');
	expect(parseStaleAuthorityDiagnostic(orphaned)).toMatchObject({
		owner_status: "dead",
		watcher_status: "alive",
	});
	// Helpers that predate watcher_status never claim a watcher state they did not report.
	const legacy = STALE_LINE.replace(',"watcher_status":"alive"', "");
	expect(parseStaleAuthorityDiagnostic(legacy)?.watcher_status).toBe("unknown");
});

const UNRECOVERED_LINE = JSON.stringify({
	ok: false,
	code: "LOWBOX_STALE_AUTHORITY_UNRECOVERED",
	operation: "C:\\tmp\\bound-lowbox-Bound.Lowbox.y.authority",
	stage: "read",
	win32: 32,
	owner_pid: 0,
	owner_created: "0",
	watcher_pid: 0,
	watcher_created: "0",
});

it("spawns past a journal the helper could not read or reclaim and names it (#779)", async () => {
	const { result, notes } = await spawnWithControl([UNRECOVERED_LINE, '{"ok":true,"pid":4243}'], 0);
	expect(result.ok && result.value.pid).toBe(4243);
	expect(notes).toEqual([
		"LOWBOX_STALE_AUTHORITY_UNRECOVERED: journal C:\\tmp\\bound-lowbox-Bound.Lowbox.y.authority could not be read (win32 32; recorded owner PID 0, watcher PID 0); this command runs under a fresh profile",
	]);
	if (result.ok) expect(result.value.staleAuthorityNotes).toEqual(notes);
});

it("names the reclaim stage for a parsed journal whose cleanup failed (#779)", () => {
	const line = UNRECOVERED_LINE.replace('"stage":"read"', '"stage":"reclaim"').replace(
		'"win32":32',
		'"win32":5',
	);
	expect(parseStaleAuthorityDiagnostic(line)).toMatchObject({ stage: "reclaim", win32: 5 });
});

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { resolveLowboxHelperPath } from "./lowbox-runtime";

/**
 * One-time elevated host setup for the Windows lowbox (#335, #338).
 *
 * Two device objects refuse AppContainer opens by default and only an elevated
 * token can add the ACE: `\\.\NUL` (git opens /dev/null at startup) and
 * `\\.\MountPointManager` (git's getcwd asks it for the DOS volume name). The
 * ACEs live in memory until reboot, so setup grants them now and registers a
 * boot-time task that runs `bound-lowbox setup-host` as SYSTEM.
 *
 * The task runs a copy of the helper under %ProgramFiles%\bound, which only
 * administrators can write. Pointing a SYSTEM task at the per-user copy under
 * ~/.bound would let any process running as the user swap the binary and get
 * SYSTEM code execution at the next boot.
 */
export const LOWBOX_SETUP_TASK_NAME = "BoundLowboxHostSetup";

export interface LowboxSetupDeps {
	platform?: NodeJS.Platform;
	helperPath?: () => string;
	programFiles?: string;
	run?: (
		command: string,
		args: string[],
	) => { status: number | null; stdout: string; stderr: string };
	copy?: (from: string, to: string) => void;
	remove?: (path: string) => void;
	mkdir?: (path: string) => void;
	exists?: (path: string) => boolean;
}

export interface LowboxSetupResult {
	ok: boolean;
	message: string;
}

function defaultRun(command: string, args: string[]) {
	const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? (result.error ? result.error.message : ""),
	};
}

function resolveDeps(deps: LowboxSetupDeps) {
	return {
		platform: deps.platform ?? process.platform,
		helperPath: deps.helperPath ?? (() => resolveLowboxHelperPath()),
		programFiles: deps.programFiles ?? process.env.ProgramFiles ?? "C:\\Program Files",
		run: deps.run ?? defaultRun,
		copy: deps.copy ?? copyFileSync,
		remove: deps.remove ?? ((path: string) => rmSync(path, { force: true })),
		mkdir: deps.mkdir ?? ((path: string) => mkdirSync(path, { recursive: true })),
		exists: deps.exists ?? existsSync,
	};
}

export function installedHelperPath(programFiles: string): string {
	return join(programFiles, "bound", "bound-lowbox.exe");
}

function isElevated(run: ReturnType<typeof resolveDeps>["run"]): boolean {
	// `net session` succeeds only from an elevated token.
	return run("net", ["session"]).status === 0;
}

export function setupSandbox(deps: LowboxSetupDeps = {}): LowboxSetupResult {
	const d = resolveDeps(deps);
	if (d.platform !== "win32") {
		return { ok: true, message: "Sandbox host setup is only needed on Windows; nothing to do." };
	}
	if (!isElevated(d.run)) {
		return {
			ok: false,
			message:
				"boundless --setup-sandbox must run from an elevated (Administrator) terminal: the NUL and MountPointManager device DACLs are writable only by BUILTIN\\Administrators.",
		};
	}
	const target = installedHelperPath(d.programFiles);
	try {
		d.mkdir(join(d.programFiles, "bound"));
		d.copy(d.helperPath(), target);
	} catch (error) {
		return {
			ok: false,
			message: `Failed to install the lowbox helper at ${target}: ${(error as Error).message}`,
		};
	}
	const grant = d.run(target, ["setup-host"]);
	if (grant.status !== 0) {
		return {
			ok: false,
			message: `bound-lowbox setup-host failed (exit ${grant.status}): ${grant.stdout.trim() || grant.stderr.trim()}`,
		};
	}
	const task = d.run("schtasks", [
		"/Create",
		"/TN",
		LOWBOX_SETUP_TASK_NAME,
		"/SC",
		"ONSTART",
		"/RU",
		"SYSTEM",
		"/RL",
		"HIGHEST",
		"/TR",
		`"${target}" setup-host`,
		"/F",
	]);
	if (task.status !== 0) {
		return {
			ok: false,
			message: `Device grants applied for this boot, but registering the boot task failed: ${task.stderr.trim() || task.stdout.trim()}`,
		};
	}
	return {
		ok: true,
		message: `Lowbox host setup complete: ${grant.stdout.trim()}. Boot task ${LOWBOX_SETUP_TASK_NAME} re-applies the grants after each reboot.`,
	};
}

export function uninstallSandboxSetup(deps: LowboxSetupDeps = {}): LowboxSetupResult {
	const d = resolveDeps(deps);
	if (d.platform !== "win32") {
		return { ok: true, message: "Sandbox host setup is only used on Windows; nothing to remove." };
	}
	if (!isElevated(d.run)) {
		return {
			ok: false,
			message:
				"boundless --uninstall-sandbox-setup must run from an elevated (Administrator) terminal.",
		};
	}
	const task = d.run("schtasks", ["/Delete", "/TN", LOWBOX_SETUP_TASK_NAME, "/F"]);
	const taskMissing =
		task.status !== 0 && /cannot find|does not exist/i.test(task.stderr + task.stdout);
	if (task.status !== 0 && !taskMissing) {
		return {
			ok: false,
			message: `Failed to delete boot task ${LOWBOX_SETUP_TASK_NAME}: ${task.stderr.trim()}`,
		};
	}
	const target = installedHelperPath(d.programFiles);
	try {
		if (d.exists(target)) d.remove(target);
	} catch (error) {
		return { ok: false, message: `Failed to remove ${target}: ${(error as Error).message}` };
	}
	return {
		ok: true,
		message: `Removed boot task ${LOWBOX_SETUP_TASK_NAME} and ${target}. Device grants already applied stay in place until the next reboot.`,
	};
}

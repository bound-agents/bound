// The per-user service manager behind `bound service install|uninstall|status|stop`.
// launchd on macOS and systemd --user on Linux; Windows SCM is #27 slice D.
// Every manager shells out through an injected CommandRunner, so tests never
// run launchctl or systemctl.

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname } from "node:path";
import { type Result, err, ok } from "@bound/shared";
import { createLaunchdManager } from "./launchd.js";
import type { ServicePaths } from "./paths.js";
import { createSystemdManager } from "./systemd.js";

export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface CommandRunner {
	run(argv: string[]): Promise<CommandResult>;
}

type ServiceManagerKind = "launchd" | "systemd";

export interface ServiceStatus {
	manager: ServiceManagerKind;
	installed: boolean;
	active: boolean;
	pid: number | null;
	/** Manager-specific state, e.g. `active (running)` or `state = running`. */
	detail: string;
}

/** What an installed unit runs, parsed back out of the unit file. */
export interface InstalledUnit {
	execPath: string;
	configDir: string;
}

/** Environment the unit hands the supervisor. Secrets stay in service.env. */
export interface UnitEnv {
	home: string;
	path: string;
}

export interface ServiceManager {
	readonly kind: ServiceManagerKind;
	/** Absolute path of the unit file. */
	readonly unitPath: string;
	render(paths: ServicePaths, env: UnitEnv): string;
	/** Reads `execPath` / `configDir` back out of a unit this manager rendered; null if unrecognized. */
	parseInstalled(unitText: string): InstalledUnit | null;
	/**
	 * Writes the unit and starts it. `replace` means a unit was already there,
	 * so a running instance must pick up the new text. Resolves with warnings.
	 */
	install(
		unitText: string,
		opts: { linger: boolean; replace: boolean },
	): Promise<Result<string[], string>>;
	uninstall(): Promise<Result<void, string>>;
	stop(): Promise<Result<void, string>>;
	status(): Promise<ServiceStatus>;
}

export interface ManagerContext {
	runner: CommandRunner;
	uid: number;
	home: string;
	user: string;
}

/** Runs argv with Bun.spawn, capturing stdout/stderr. A missing binary is code 127. */
export const bunCommandRunner: CommandRunner = {
	async run(argv) {
		try {
			const proc = Bun.spawn({ cmd: argv, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { code, stdout, stderr };
		} catch (error) {
			return {
				code: 127,
				stdout: "",
				stderr: error instanceof Error ? error.message : String(error),
			};
		}
	},
};

/** First non-empty line of a failed command's output, for error messages. */
export function commandFailure(argv: string[], result: CommandResult): string {
	const output = (result.stderr.trim() || result.stdout.trim()).split("\n")[0] ?? "";
	return `\`${argv.join(" ")}\` exited ${result.code}${output ? `: ${output}` : ""}`;
}

/** Atomically writes a unit file (tmp + rename in the same directory). */
export function writeUnitFile(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, text, { mode: 0o644 });
	renameSync(tmp, path);
}

export function selectServiceManager(
	platform: NodeJS.Platform,
	runner: CommandRunner,
	uid: number,
	opts: { home?: string; user?: string } = {},
): Result<ServiceManager, string> {
	const ctx = (): ManagerContext => ({
		runner,
		uid,
		home: opts.home ?? homedir(),
		user: opts.user ?? userInfo().username,
	});
	switch (platform) {
		case "darwin":
			return ok(createLaunchdManager(ctx()));
		case "linux":
			return ok(createSystemdManager(ctx()));
		case "win32":
			return err(
				"Windows service support is not implemented yet (tracked as #27 slice D); run `bound start` by hand or under a scheduled task",
			);
		default:
			return err(`bound service is not supported on ${platform} (supported: macOS, Linux)`);
	}
}

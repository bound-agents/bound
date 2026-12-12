// systemd --user backend: ~/.config/systemd/user/bound.service, managed with
// `systemctl --user`. Linger keeps the user manager (and so the unit) running
// without an open login session.

import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "@bound/shared";
import {
	commandFailure,
	type InstalledUnit,
	type ManagerContext,
	type ServiceManager,
	type ServiceStatus,
	type UnitEnv,
	writeUnitFile,
} from "./manager.js";
import type { ServicePaths } from "./paths.js";

const SYSTEMD_UNIT = "bound.service";
/** `ActiveState` values that mean nothing of the unit is still running. */
const INACTIVE_STATES = new Set(["inactive", "failed"]);

function rejectLineBreak(value: string): string {
	if (/[\r\n]/.test(value))
		throw new Error(`unit value contains a line break: ${JSON.stringify(value)}`);
	return value;
}

/** `%` starts a systemd specifier in every unit setting. */
function escapeSpecifiers(value: string): string {
	return rejectLineBreak(value).replace(/%/g, "%%");
}

/**
 * One `ExecStart=` / `Environment=` word. Words with whitespace, quotes,
 * backslashes, or nothing at all are double-quoted with C-style escapes. In
 * `ExecStart=`, `$` also starts a variable reference, so it doubles.
 */
export function quoteSystemdWord(value: string, opts: { exec: boolean }): string {
	let escaped = escapeSpecifiers(value);
	if (opts.exec) escaped = escaped.replace(/\$/g, "$$$$");
	if (escaped !== "" && !/[\s"'\\]/.test(escaped)) return escaped;
	return `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** A path-valued setting (`WorkingDirectory=`, `append:`): taken to end of line, specifiers escaped. */
function pathSetting(value: string): string {
	return escapeSpecifiers(value);
}

/**
 * The user unit. `KillMode=mixed` sends SIGTERM to the supervisor only, so it
 * owns the daemon's shutdown grace; `TimeoutStopSec` stays above the
 * supervisor's 30 s SIGKILL deadline.
 */
export function renderSystemdUnit(paths: ServicePaths, env: UnitEnv): string {
	const exec = [paths.execPath, "supervise", "--config-dir", paths.configDir]
		.map((word) => quoteSystemdWord(word, { exec: true }))
		.join(" ");
	return [
		"[Unit]",
		"Description=Bound agent daemon",
		"After=network-online.target",
		"Wants=network-online.target",
		"",
		"[Service]",
		"Type=simple",
		`ExecStart=${exec}`,
		`WorkingDirectory=${pathSetting(paths.workDir)}`,
		`Environment=${quoteSystemdWord(`HOME=${env.home}`, { exec: false })}`,
		`Environment=${quoteSystemdWord(`PATH=${env.path}`, { exec: false })}`,
		"Restart=on-failure",
		"RestartSec=5",
		"KillMode=mixed",
		"TimeoutStopSec=45",
		`StandardOutput=append:${pathSetting(paths.serviceLog)}`,
		`StandardError=append:${pathSetting(paths.serviceLog)}`,
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	].join("\n");
}

/** Splits an `ExecStart=` value back into words, undoing {@link quoteSystemdWord}. */
export function splitSystemdWords(value: string): string[] | null {
	const words: string[] = [];
	let i = 0;
	while (i < value.length) {
		while (value[i] === " " || value[i] === "\t") i++;
		if (i >= value.length) break;
		let word = "";
		if (value[i] === '"') {
			i++;
			for (;;) {
				const ch = value[i];
				if (ch === undefined) return null;
				i++;
				if (ch === '"') break;
				if (ch === "\\") {
					const next = value[i];
					if (next === undefined) return null;
					word += next;
					i++;
				} else {
					word += ch;
				}
			}
		} else {
			while (i < value.length && value[i] !== " " && value[i] !== "\t") word += value[i++];
		}
		words.push(word.replace(/\$\$/g, "$").replace(/%%/g, "%"));
	}
	return words;
}

/** Reads ExecStart back out of a unit rendered by {@link renderSystemdUnit}. */
export function parseSystemdUnit(text: string): InstalledUnit | null {
	const line = /^ExecStart=(.*)$/m.exec(text)?.[1];
	if (line === undefined) return null;
	const words = splitSystemdWords(line);
	if (words?.length !== 4) return null;
	const [execPath, command, flag, configDir] = words;
	if (command !== "supervise" || flag !== "--config-dir") return null;
	if (execPath === undefined || configDir === undefined) return null;
	return { execPath, configDir };
}

/** Parses `systemctl show` `Key=Value` lines. */
export function parseSystemctlShow(stdout: string): Map<string, string> {
	const props = new Map<string, string>();
	for (const line of stdout.split("\n")) {
		const eq = line.indexOf("=");
		if (eq > 0) props.set(line.slice(0, eq), line.slice(eq + 1).trim());
	}
	return props;
}

export function createSystemdManager(ctx: ManagerContext): ServiceManager {
	const unitPath = join(ctx.home, ".config", "systemd", "user", SYSTEMD_UNIT);
	const systemctl = (...args: string[]) => ["systemctl", "--user", ...args];
	const runChecked = async (argv: string[]): Promise<Result<void, string>> => {
		const result = await ctx.runner.run(argv);
		return result.code === 0 ? ok(undefined) : err(commandFailure(argv, result));
	};

	/** `LoadState` / `ActiveState` of the unit, or why `systemctl show` failed. */
	const unitState = async (): Promise<Result<{ load: string; active: string }, string>> => {
		const argv = systemctl("show", SYSTEMD_UNIT, "-p", "LoadState,ActiveState");
		const result = await ctx.runner.run(argv);
		if (result.code !== 0) return err(commandFailure(argv, result));
		const props = parseSystemctlShow(result.stdout);
		return ok({
			load: props.get("LoadState") ?? "unknown",
			active: props.get("ActiveState") ?? "unknown",
		});
	};

	/** Restores `prior` (or removes a fresh unit) after a failed install, and restarts it. */
	const rollback = async (
		prior: string | null,
		primary: string,
	): Promise<Result<never, string>> => {
		if (prior === null) {
			await ctx.runner.run(systemctl("disable", "--now", SYSTEMD_UNIT));
			if (existsSync(unitPath)) unlinkSync(unitPath);
			await ctx.runner.run(systemctl("daemon-reload"));
			return err(primary);
		}
		try {
			writeUnitFile(unitPath, prior);
		} catch (error) {
			return err(
				`${primary}; rollback failed: restoring the previous unit: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		for (const argv of [systemctl("daemon-reload"), systemctl("restart", SYSTEMD_UNIT)]) {
			const result = await runChecked(argv);
			if (!result.ok) return err(`${primary}; rollback failed: ${result.error}`);
		}
		return err(`${primary}; restored and restarted the previous unit`);
	};

	return {
		kind: "systemd",
		unitPath,
		render: renderSystemdUnit,
		parseInstalled: parseSystemdUnit,

		async install(unitText, opts): Promise<Result<string[], string>> {
			// Snapshot the prior unit so a failed reinstall can put it back (#616).
			const prior = existsSync(unitPath) ? readFileSync(unitPath, "utf-8") : null;
			writeUnitFile(unitPath, unitText);
			const steps = [systemctl("daemon-reload"), systemctl("enable", "--now", SYSTEMD_UNIT)];
			// `enable --now` leaves an already-running unit on its old definition.
			if (opts.replace) steps.push(systemctl("restart", SYSTEMD_UNIT));
			for (const argv of steps) {
				const result = await runChecked(argv);
				if (!result.ok) return rollback(prior, result.error);
			}
			const warnings: string[] = [];
			if (opts.linger) {
				const argv = ["loginctl", "enable-linger", ctx.user];
				const result = await ctx.runner.run(argv);
				if (result.code !== 0) {
					warnings.push(
						`${commandFailure(argv, result)}. Without linger the service stops when you log out; run \`sudo loginctl enable-linger ${ctx.user}\` to keep it running.`,
					);
				}
			}
			return ok(warnings);
		},

		async uninstall(): Promise<Result<void, string>> {
			// Linger is left as is: other user units may depend on it.
			// `disable --now` waits for the stop job; when it fails, the unit file
			// goes only if systemd confirms the unit is unknown or already inactive.
			const disableArgv = systemctl("disable", "--now", SYSTEMD_UNIT);
			const disabled = await ctx.runner.run(disableArgv);
			if (disabled.code !== 0) {
				const state = await unitState();
				if (!state.ok) return err(`${commandFailure(disableArgv, disabled)}; ${state.error}`);
				if (state.value.load !== "not-found" && !INACTIVE_STATES.has(state.value.active)) {
					return err(
						`${commandFailure(disableArgv, disabled)}; ${SYSTEMD_UNIT} is still ${state.value.active}, so its unit file was kept`,
					);
				}
			}
			if (existsSync(unitPath)) unlinkSync(unitPath);
			return runChecked(systemctl("daemon-reload"));
		},

		stop(): Promise<Result<void, string>> {
			return runChecked(systemctl("stop", SYSTEMD_UNIT));
		},

		start(): Promise<Result<void, string>> {
			return runChecked(systemctl("start", SYSTEMD_UNIT));
		},

		async status(): Promise<ServiceStatus> {
			const installed = existsSync(unitPath);
			const result = await ctx.runner.run(
				systemctl(
					"show",
					SYSTEMD_UNIT,
					"-p",
					"LoadState,ActiveState,SubState,MainPID,ExecMainStatus",
				),
			);
			if (result.code !== 0) {
				return {
					manager: "systemd",
					installed,
					active: false,
					pid: null,
					detail: commandFailure(["systemctl", "--user", "show", SYSTEMD_UNIT], result),
				};
			}
			const props = parseSystemctlShow(result.stdout);
			const load = props.get("LoadState") ?? "unknown";
			const activeState = props.get("ActiveState") ?? "unknown";
			const sub = props.get("SubState") ?? "unknown";
			const pid = Number.parseInt(props.get("MainPID") ?? "0", 10);
			const exitStatus = props.get("ExecMainStatus");
			return {
				manager: "systemd",
				installed: installed || (load !== "not-found" && load !== "unknown"),
				active: activeState === "active",
				pid: Number.isInteger(pid) && pid > 0 ? pid : null,
				detail: `${activeState} (${sub})${exitStatus && exitStatus !== "0" ? `, last exit status ${exitStatus}` : ""}`,
			};
		},
	};
}

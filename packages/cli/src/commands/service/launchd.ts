// launchd backend: a per-user LaunchAgent at
// ~/Library/LaunchAgents/dev.bound.agent.plist, loaded into the gui/<uid> domain.

import { existsSync, unlinkSync } from "node:fs";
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

export const LAUNCHD_LABEL = "dev.bound.agent";

/**
 * `launchctl bootout` is asynchronous: it returns once teardown starts, while
 * `bound supervise` may still be draining the daemon (up to STOP_GRACE_MS = 30s).
 * Calling `bootstrap` before launchd finishes removing the old job fails with
 * `Bootstrap failed: 5: Input/output error`.
 */
const BOOTOUT_POLL_MS = 150;
const BOOTOUT_MAX_POLLS = 240; // ~36s, past supervisor STOP_GRACE_MS (30s)
const BOOTSTRAP_RETRY_DELAYS_MS = [200, 500, 1_000, 2_000, 3_000] as const;

export function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function unescapeXml(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

const str = (value: string) => `<string>${escapeXml(value)}</string>`;

/**
 * The LaunchAgent plist. `KeepAlive.SuccessfulExit = false` restarts the
 * supervisor only after a failure, so `bound service stop` (supervisor exits 0)
 * stays stopped until the next login or `bound service install`.
 */
export function renderLaunchdPlist(paths: ServicePaths, env: UnitEnv): string {
	const args = [paths.execPath, "supervise", "--config-dir", paths.configDir];
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"\t<key>Label</key>",
		`\t${str(LAUNCHD_LABEL)}`,
		"\t<key>ProgramArguments</key>",
		"\t<array>",
		...args.map((arg) => `\t\t${str(arg)}`),
		"\t</array>",
		"\t<key>WorkingDirectory</key>",
		`\t${str(paths.workDir)}`,
		"\t<key>EnvironmentVariables</key>",
		"\t<dict>",
		"\t\t<key>HOME</key>",
		`\t\t${str(env.home)}`,
		"\t\t<key>PATH</key>",
		`\t\t${str(env.path)}`,
		"\t</dict>",
		"\t<key>RunAtLoad</key>",
		"\t<true/>",
		"\t<key>KeepAlive</key>",
		"\t<dict>",
		"\t\t<key>SuccessfulExit</key>",
		"\t\t<false/>",
		"\t</dict>",
		"\t<key>StandardOutPath</key>",
		`\t${str(paths.serviceLog)}`,
		"\t<key>StandardErrorPath</key>",
		`\t${str(paths.serviceLog)}`,
		// Standard, not Background: Background applies PRIO_DARWIN_BG CPU, I/O,
		// and timer throttling, which stalls the HTTP/WS server (#608).
		"\t<key>ProcessType</key>",
		`\t${str("Standard")}`,
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

/** Reads ProgramArguments back out of a plist rendered by {@link renderLaunchdPlist}. */
export function parseLaunchdPlist(text: string): InstalledUnit | null {
	const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
	if (block === undefined) return null;
	const args = [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) =>
		unescapeXml(m[1] ?? ""),
	);
	const [execPath, command, flag, configDir] = args;
	if (args.length !== 4 || command !== "supervise" || flag !== "--config-dir") return null;
	if (execPath === undefined || configDir === undefined) return null;
	return { execPath, configDir };
}

/** Parses `state = running` / `pid = 123` out of `launchctl print`. */
export function parseLaunchctlPrint(stdout: string): { state: string | null; pid: number | null } {
	const state = /^\s*state = (.+)$/m.exec(stdout)?.[1]?.trim() ?? null;
	const pidText = /^\s*pid = (\d+)$/m.exec(stdout)?.[1];
	return { state, pid: pidText ? Number.parseInt(pidText, 10) : null };
}

export function createLaunchdManager(ctx: ManagerContext): ServiceManager {
	const unitPath = join(ctx.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
	const domain = `gui/${ctx.uid}`;
	const target = `${domain}/${LAUNCHD_LABEL}`;
	const launchctl = (...args: string[]) => ["launchctl", ...args];
	const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

	async function bootoutAndWait(): Promise<void> {
		const res = await ctx.runner.run(launchctl("bootout", target));
		// 0 = unloaded (or teardown started); 36 = EINPROGRESS (teardown in flight).
		// Any other code (e.g. 3 / 113 = not loaded) means nothing is tearing down.
		if (res.code !== 0 && res.code !== 36) return;
		for (let i = 0; i < BOOTOUT_MAX_POLLS; i++) {
			const probe = await ctx.runner.run(launchctl("print", target));
			if (probe.code !== 0) return;
			await sleep(BOOTOUT_POLL_MS);
		}
	}

	async function bootstrapWithRetry(): Promise<Result<void, string>> {
		// Clear any prior `launchctl disable` override, which also causes EIO (5).
		await ctx.runner.run(launchctl("enable", target));
		const argv = launchctl("bootstrap", domain, unitPath);
		let result = await ctx.runner.run(argv);
		for (const delayMs of BOOTSTRAP_RETRY_DELAYS_MS) {
			if (result.code === 0) return ok(undefined);
			if (result.code !== 5) break;
			await sleep(delayMs);
			result = await ctx.runner.run(argv);
		}
		return result.code === 0 ? ok(undefined) : err(commandFailure(argv, result));
	}

	return {
		kind: "launchd",
		unitPath,
		render: renderLaunchdPlist,
		parseInstalled: parseLaunchdPlist,

		async install(unitText): Promise<Result<string[], string>> {
			writeUnitFile(unitPath, unitText);
			// Unload any previous instance and wait for launchd to finish tearing it down
			// so bootstrap does not race with the exiting supervisor/daemon (EIO / exit 5).
			await bootoutAndWait();
			const booted = await bootstrapWithRetry();
			if (!booted.ok) return booted;
			return ok([]);
		},

		async uninstall(): Promise<Result<void, string>> {
			// bootout fails when the agent is not loaded; the unit file is still removed.
			await bootoutAndWait();
			if (existsSync(unitPath)) unlinkSync(unitPath);
			return ok(undefined);
		},

		async stop(): Promise<Result<void, string>> {
			const argv = launchctl("kill", "SIGTERM", target);
			const result = await ctx.runner.run(argv);
			return result.code === 0 ? ok(undefined) : err(commandFailure(argv, result));
		},

		async start(): Promise<Result<void, string>> {
			// A stopped or crashed agent can be unloaded; bootstrap loads it again
			// (RunAtLoad starts it). A loaded one starts with kickstart.
			const loaded = await ctx.runner.run(launchctl("print", target));
			if (loaded.code !== 0) {
				const booted = await bootstrapWithRetry();
				if (!booted.ok) return booted;
			}
			const argv = launchctl("kickstart", target);
			const result = await ctx.runner.run(argv);
			return result.code === 0 ? ok(undefined) : err(commandFailure(argv, result));
		},

		async status(): Promise<ServiceStatus> {
			const installed = existsSync(unitPath);
			const result = await ctx.runner.run(launchctl("print", target));
			if (result.code !== 0) {
				return {
					manager: "launchd",
					installed,
					active: false,
					pid: null,
					detail: installed ? "not loaded" : "not installed",
				};
			}
			const { state, pid } = parseLaunchctlPrint(result.stdout);
			return {
				manager: "launchd",
				installed: true,
				active: state === "running",
				pid,
				detail: `state = ${state ?? "unknown"}`,
			};
		},
	};
}

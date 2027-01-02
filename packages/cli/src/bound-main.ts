#!/usr/bin/env bun
// Implementation of the `bound` command; bound.ts is the binary entry point.
//
// `runStart` and `createLogger` are imported LAZILY below. `bound init` must
// not evaluate any module that calls `createLogger()` at module scope: doing
// so materializes the pino root (which opens a sonic-boom async file stream
// for logs/bound.log). When `bound init` then calls `process.exit(0)`, the
// stream has not yet been "ready" and pino throws "sonic boom is not ready
// yet" on shutdown. Dynamic import keeps init entirely logger-free.

import { resolve } from "node:path";
import { formatVersionLine, loadBuildInfo } from "@bound/shared";
import { buildApplication, buildCommand, buildRouteMap } from "@stricli/core";
import { type InitArgs, runInit } from "./commands/init.js";
import type { LoginArgs } from "./commands/login.js";
import type {
	ServiceCommandArgs,
	ServiceInstallArgs as ServiceInstallFlags,
} from "./commands/service/commands.js";
import type { ServiceUpgradeArgs as ServiceUpgradeFlags } from "./commands/service/upgrade.js";
import {
	booleanFlag,
	type CliContext,
	type CliIO,
	cliText,
	defaultCliIO,
	defaultedStringFlag,
	errorMessage,
	exitWith,
	runCliApp,
	stringFlag,
} from "./lib/cli-app.js";

export type { ServiceCommandArgs } from "./commands/service/commands.js";
export { type CliIO, defaultCliIO } from "./lib/cli-app.js";

const ROOT_HELP = `
bound - Bound agent system CLI

USAGE:
  bound <command> [options]
  bound <command> --help           Show the flags for one command

COMMANDS:
  init        Initialize config files (add a preset such as --ollama for local inference)
  login       Sign in to a provider or resolve an MCP OAuth challenge
  start       Start the Bound orchestrator
  supervise   Run the daemon under the restart supervisor (used by service units)
  service     Manage the per-user Bound service (install, uninstall, status, stop, start, restart, upgrade)
  doctor      Run read-only health and configuration checks
  --help      Show this help message
  --version   Print the release version, commit, and build time (-V)
  --licenses  Print the licence notices of the third-party programs this binary embeds

OPTIONS:
  bound init                       Initialize with no local inference
  bound init --ollama              Initialize with Ollama preset
  bound init --bedrock --region <region>  Initialize with AWS Bedrock
  bound init --cerebras            Initialize with Cerebras Cloud preset
  bound init --zai                 Initialize with z.AI (GLM) preset
  bound init --opencode-go         Initialize with OpenCode Go preset
  bound init --umans               Initialize with umans.ai preset (self-configuring; needs UMANS_API_KEY)
  bound init --hub                 Initialize as relay hub (no local inference; proxies to spokes)
  bound init --name <name>         Set operator name
  bound init --with-sync           Also add a spoke sync section to config.js
  bound init --with-sync --with-psk
                                   Also generate data/host.psk (spoke; optional sync pre-shared key)
  bound init --with-mcp            Also add an mcp section to config.js
  bound init --force               Overwrite existing config

  bound login --chatgpt            Sign in with ChatGPT (OAuth) for the chatgpt-oauth provider
  bound login --copilot            Sign in with GitHub (device flow) for the github-copilot provider
  bound login --copilot --token-store-path copilot-work.json
                                   Sign in a second account into its own token store
  bound login --challenge <id>     Resolve a raised MCP OAuth challenge (needs a running local daemon)
  bound login --mcp <server>       Warm up an MCP server: raise-and-resolve its OAuth challenge now
  bound login --backend <id> [--host <host>]
                                   Sign in a declared OAuth backend on any cluster host (needs a running local daemon)

  bound start                       Start the orchestrator
  bound start --reseed              Back up and replace the local DB from a full hub snapshot
  bound start --reseed --reseed-without-backup
                                     Allow a reseed even if its backup fails

  bound supervise                   Run bound start as a child; respawn it when it asks to restart
  bound service install             Install and start the per-user service (launchd / systemd --user / Windows SCM)
  bound service install --env KEY=VALUE --env-file FILE
                                    Add variables to <data_dir>/service.env (bare --env KEY copies your shell's value)
  bound service install --no-linger systemd: skip loginctl enable-linger
  bound service install --force     Replace a unit that runs another binary or config dir, or downgrade the service binary
  bound service uninstall           Stop and remove the unit (--purge-env also deletes service.env)
  bound service status              Show manager, supervisor, and daemon state (exit 0 active, 3 inactive, 1 not installed)
  bound service stop                Stop the service until the next login or boot
  bound service start               Start the installed service (refuses when a daemon is already running)
  bound service restart             Restart a supervised daemon in place (waits for the respawn)
  bound service restart --no-wait   Send the restart request and return immediately
  bound service upgrade             Install the latest release: verify SHA256SUMS, preflight a DB copy,
                                    swap the binaries, restart, and roll back if the daemon fails
  bound service upgrade --version v0.0.277 --repo owner/repo --readiness-timeout 60000
  bound service upgrade --local ./dist
                                    Install a local build (dist/ or one bound binary) instead of a release
  bound service preflight --db-path FILE
                                    Load the config and open FILE at the current schema, then exit

  bound doctor                      Check config, database, daemon, backends, sync, MCP, and sandbox
  bound doctor --json               Same checks as structured JSON (exit 1 when any check fails)
  bound doctor --url http://localhost:3001

EXAMPLES:
  bound init --ollama
  bound start
  bound init --ollama --with-sync --with-mcp
  bound init --opencode-go
  bound init --hub --name hub-node  # Initialize relay hub
`;

const configDirFlag = defaultedStringFlag("Config directory", "config", "dir");

// `bound service upgrade` defaults. Declared here so `bound init` never loads upgrade.ts.
const DEFAULT_UPGRADE_REPO = "bound-agents/bound";

function parsePositiveInt(value: string): number {
	const n = Number(value);
	if (!Number.isInteger(n) || n <= 0) throw new Error(`expected a positive integer, got ${value}`);
	return n;
}

/** `bound init` flags: every preset/switch is a presence flag, values stay optional. */
type InitFlags = Required<Omit<InitArgs, "anthropic" | "region" | "name">> &
	Pick<InitArgs, "region" | "name">;

const initCommand = buildCommand({
	docs: { brief: "Initialize config files; without a preset, no local inference is configured" },
	parameters: {
		flags: {
			hub: booleanFlag("Initialize as relay hub (no local inference; proxies to spokes)"),
			ollama: booleanFlag("Initialize with Ollama preset"),
			bedrock: booleanFlag("Initialize with AWS Bedrock (use with --region)"),
			cerebras: booleanFlag("Initialize with Cerebras Cloud preset"),
			zai: booleanFlag("Initialize with z.AI (GLM) preset"),
			opencodeGo: booleanFlag("Initialize with OpenCode Go preset"),
			umans: booleanFlag("Initialize with umans.ai preset (needs UMANS_API_KEY)"),
			region: stringFlag("AWS region for --bedrock", "region"),
			name: stringFlag("Operator name", "name"),
			withSync: booleanFlag("Also add a spoke sync section to config.js"),
			withPsk: booleanFlag("With --with-sync on a spoke: also generate data/host.psk"),
			withMcp: booleanFlag("Also add an mcp section to config.js"),
			force: booleanFlag("Overwrite existing config"),
			configDir: configDirFlag,
		},
	},
	async func(this: CliContext, flags: InitFlags) {
		try {
			await runInit(flags);
			exitWith(this, 0);
		} catch (error) {
			this.io.error(`Init failed: ${errorMessage(error)}`);
			exitWith(this, 1);
		}
	},
});

interface LoginFlags {
	readonly chatgpt: boolean;
	readonly copilot: boolean;
	readonly challenge?: string;
	readonly mcp?: string;
	readonly backend?: string;
	readonly host?: string;
	readonly configDir: string;
	readonly tokenStorePath?: string;
	readonly url?: string;
}

/** Maps parsed `bound login` flags onto {@link LoginArgs}. */
function toLoginArgs(flags: LoginFlags): LoginArgs {
	return {
		chatgpt: flags.chatgpt,
		copilot: flags.copilot,
		challenge: flags.challenge,
		mcp: flags.mcp,
		backend: flags.backend,
		host: flags.host,
		configDir: flags.configDir,
		tokenStorePath: flags.tokenStorePath,
		daemonUrl: flags.url,
	};
}

/** `bound login`, with the action injectable so the flag mapping is testable. */
function buildLoginCommand(action: (ctx: CliContext, args: LoginArgs) => Promise<number>) {
	return buildCommand({
		docs: { brief: "Sign in to a provider or resolve an MCP OAuth challenge" },
		parameters: {
			flags: {
				chatgpt: booleanFlag("Sign in with ChatGPT (OAuth) for the chatgpt-oauth provider"),
				copilot: booleanFlag("Sign in with GitHub (device flow) for the github-copilot provider"),
				challenge: stringFlag(
					"Resolve a raised MCP OAuth challenge (needs a running daemon)",
					"id",
				),
				mcp: stringFlag(
					"Warm up an MCP server: raise-and-resolve its OAuth challenge now",
					"server",
				),
				backend: stringFlag(
					"Sign in a declared OAuth backend through the running daemon, on any cluster host",
					"id",
				),
				host: stringFlag("Host (name or site id) that declares --backend", "host"),
				configDir: configDirFlag,
				tokenStorePath: stringFlag(
					"OAuth token store file for --chatgpt/--copilot (relative paths resolve against --config-dir)",
					"path",
				),
				url: stringFlag("Local daemon URL", "url"),
			},
		},
		async func(this: CliContext, flags: LoginFlags) {
			exitWith(this, await action(this, toLoginArgs(flags)));
		},
	});
}

const loginCommand = buildLoginCommand(async (ctx, loginArgs) => {
	const { runLogin } = await import("./commands/login.js");
	try {
		await runLogin(loginArgs);
		return 0;
	} catch (error) {
		ctx.io.error(`Login failed: ${errorMessage(error)}`);
		return 1;
	}
});

const buildStartCommand = (enableRecoveryVerifier: boolean) =>
	buildCommand({
		docs: { brief: "Start the Bound orchestrator" },
		parameters: {
			flags: {
				configDir: configDirFlag,
				reseed: booleanFlag("Back up and replace the local DB from a full hub snapshot"),
				reseedWithoutBackup: booleanFlag("With --reseed: continue even if its backup fails"),
			},
		},
		async func(
			this: CliContext,
			flags: { configDir: string; reseed: boolean; reseedWithoutBackup: boolean },
		) {
			// Lazy import: keeps `bound init` off the start-subtree load path, which
			// avoids materializing the pino logger (sonic-boom) before we need it.
			const [{ runStart }, { createLogger }] = await Promise.all([
				import("./commands/start/index.js"),
				import("@bound/shared"),
			]);

			try {
				exitWith(this, await runStart(flags, undefined, enableRecoveryVerifier));
			} catch (error) {
				// createLogger is idempotent; bootstrap may or may not have already
				// materialized the pino root, either way we reuse it here.
				createLogger("@bound/cli", "bound").error("Start failed", {
					error: errorMessage(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
				exitWith(this, 1);
			}
		},
	});

/** Parsed `bound supervise`: the config dir, resolved to an absolute path. */
export interface SuperviseArgs {
	readonly configDir: string;
}

/** `bound supervise`, with the action injectable so the flag mapping is testable. */
function buildSuperviseCommand(action: (ctx: CliContext, args: SuperviseArgs) => Promise<number>) {
	return buildCommand({
		docs: { brief: "Run the daemon under the restart supervisor (used by service units)" },
		parameters: { flags: { configDir: configDirFlag } },
		async func(this: CliContext, flags: { configDir: string }) {
			exitWith(this, await action(this, { configDir: resolve(flags.configDir) }));
		},
	});
}

// Lazy imports keep `supervise` off every module that materializes the pino
// root, so the supervisor never opens a cwd-relative logs/bound.log.
const superviseCommand = buildSuperviseCommand(async (ctx, { configDir }) => {
	const [{ runSupervisor }, { resolveServicePaths }] = await Promise.all([
		import("./commands/service/supervisor.js"),
		import("./commands/service/paths.js"),
	]);
	return runSupervisor(resolveServicePaths(configDir), { io: ctx.io });
});

/** Parsed `bound service restart`. */
export interface ServiceRestartFlags {
	readonly configDir: string;
	readonly wait: boolean;
}

/** `bound service restart`, with the action injectable so the flag mapping is testable. */
function buildServiceRestartCommand(
	action: (ctx: CliContext, args: ServiceRestartFlags) => Promise<number>,
) {
	return buildCommand({
		docs: { brief: "Restart a daemon running under `bound supervise`" },
		parameters: {
			flags: {
				configDir: configDirFlag,
				wait: {
					kind: "boolean",
					brief: "Wait for the supervisor to report the respawn (--no-wait to return at once)",
					default: true,
				},
			},
		},
		async func(this: CliContext, flags: { configDir: string; wait: boolean }) {
			exitWith(this, await action(this, { configDir: resolve(flags.configDir), wait: flags.wait }));
		},
	});
}

const serviceRestartCommand = buildServiceRestartCommand(async (ctx, { configDir, wait }) => {
	const [{ loadRestartWaitMs, runServiceRestart }, { resolveServicePaths }] = await Promise.all([
		import("./commands/service/restart.js"),
		import("./commands/service/paths.js"),
	]);
	return runServiceRestart(
		{ paths: resolveServicePaths(configDir), wait },
		{ io: ctx.io, timeoutMs: await loadRestartWaitMs(configDir) },
	);
});

type ServiceAction = (ctx: CliContext, parsed: ServiceCommandArgs) => Promise<number>;

/** `bound service install|uninstall|status|stop|preflight|upgrade`, with one injectable action so flag mapping is testable. */
function buildServiceCommands(action: ServiceAction) {
	const install = buildCommand({
		docs: {
			brief: "Install and start the per-user service (launchd / systemd --user / Windows SCM)",
		},
		parameters: {
			flags: {
				configDir: configDirFlag,
				env: {
					kind: "parsed",
					parse: String,
					brief: "Add KEY=VALUE to service.env (a bare KEY copies the current environment's value)",
					variadic: true,
					optional: true,
					placeholder: "KEY[=VALUE]",
				},
				envFile: stringFlag("Merge KEY=VALUE lines from this file into service.env", "file"),
				linger: {
					kind: "boolean",
					brief:
						"systemd: enable lingering so the service outlives your login (--no-linger to skip)",
					default: true,
				},
				force: booleanFlag(
					"Replace a unit that runs another binary or config dir, or replace a release service binary with an older release or dev build",
				),
			},
		},
		async func(
			this: CliContext,
			flags: {
				configDir: string;
				env?: string[];
				envFile?: string;
				linger: boolean;
				force: boolean;
			},
		) {
			const args: ServiceInstallFlags = {
				configDir: resolve(flags.configDir),
				env: flags.env ?? [],
				envFile: flags.envFile === undefined ? undefined : resolve(flags.envFile),
				linger: flags.linger,
				force: flags.force,
			};
			exitWith(this, await action(this, { command: "install", args }));
		},
	});
	const uninstall = buildCommand({
		docs: { brief: "Stop and remove the per-user service" },
		parameters: {
			flags: {
				configDir: configDirFlag,
				purgeEnv: booleanFlag("Also delete <data_dir>/service.env"),
			},
		},
		async func(this: CliContext, flags: { configDir: string; purgeEnv: boolean }) {
			const args = { configDir: resolve(flags.configDir), purgeEnv: flags.purgeEnv };
			exitWith(this, await action(this, { command: "uninstall", args }));
		},
	});
	const status = buildCommand({
		docs: {
			brief:
				"Show service, supervisor, and daemon state (exit 0 active, 3 inactive, 1 not installed)",
		},
		parameters: { flags: { configDir: configDirFlag } },
		async func(this: CliContext, flags: { configDir: string }) {
			const args = { configDir: resolve(flags.configDir) };
			exitWith(this, await action(this, { command: "status", args }));
		},
	});
	const stop = buildCommand({
		docs: { brief: "Stop the per-user service until the next login or boot" },
		parameters: {},
		async func(this: CliContext) {
			exitWith(this, await action(this, { command: "stop", args: {} }));
		},
	});
	const start = buildCommand({
		docs: {
			brief: "Start the installed per-user service; refuses when a daemon is already running",
		},
		parameters: { flags: { configDir: configDirFlag } },
		async func(this: CliContext, flags: { configDir: string }) {
			const args = { configDir: resolve(flags.configDir) };
			exitWith(this, await action(this, { command: "start", args }));
		},
	});
	const preflight = buildCommand({
		docs: {
			brief: "Load the config and open a database at the current schema, then exit (no servers)",
		},
		parameters: {
			flags: {
				configDir: configDirFlag,
				dbPath: {
					kind: "parsed",
					parse: String,
					brief: "Database to open; pass a scratch copy, since migrations write to it",
					placeholder: "file",
				},
				readOnlyLive: {
					kind: "boolean",
					brief:
						"Only read --db-path (the live database): exit 0 when it needs no migration, 2 when a copy must be preflighted",
					default: false,
				},
			},
		},
		async func(
			this: CliContext,
			flags: { configDir: string; dbPath: string; readOnlyLive: boolean },
		) {
			const args = {
				configDir: resolve(flags.configDir),
				dbPath: resolve(flags.dbPath),
				...(flags.readOnlyLive ? { readOnlyLive: true } : {}),
			};
			exitWith(this, await action(this, { command: "preflight", args }));
		},
	});
	const upgrade = buildCommand({
		docs: {
			brief:
				"Upgrade to a release: verify, preflight a DB copy, swap, restart, and roll back on failure",
		},
		parameters: {
			flags: {
				configDir: configDirFlag,
				version: defaultedStringFlag("Release tag to install, or latest", "latest", "vX.Y.Z"),
				repo: defaultedStringFlag(
					"GitHub repository that publishes the releases",
					DEFAULT_UPGRADE_REPO,
					"owner/repo",
				),
				readinessTimeout: {
					kind: "parsed",
					parse: parsePositiveInt,
					brief:
						"Milliseconds to wait for the restarted daemon (default: service.drain_timeout_ms plus 60000)",
					optional: true,
					placeholder: "ms",
				},
				artifactUrlTemplate: stringFlag(
					"Download binaries from this URL template ({asset}, {tag}, {version}) instead of the GitHub API",
					"url",
				),
				sha256sumsUrl: stringFlag("SHA256SUMS URL (with --artifact-url-template)", "url"),
				sha256sumsSigUrl: stringFlag(
					"Detached ML-DSA-87 signature over SHA256SUMS (with --signing-public-key)",
					"url",
				),
				signingPublicKey: stringFlag("Base64 SPKI ML-DSA-87 key for --sha256sums-sig-url", "key"),
				outcomeFile: stringFlag("Write a JSON outcome record here when the upgrade ends", "path"),
				local: stringFlag(
					"Install from a local build (a dist/ directory or one bound binary) instead of a release",
					"path",
				),
			},
		},
		async func(
			this: CliContext,
			flags: {
				configDir: string;
				version: string;
				repo: string;
				readinessTimeout?: number;
				artifactUrlTemplate?: string;
				sha256sumsUrl?: string;
				sha256sumsSigUrl?: string;
				signingPublicKey?: string;
				outcomeFile?: string;
				local?: string;
			},
		) {
			if (
				flags.local !== undefined &&
				(flags.artifactUrlTemplate !== undefined || flags.sha256sumsSigUrl !== undefined)
			) {
				this.io.error(
					"Error: --local installs a local build; it does not take --artifact-url-template or --sha256sums-sig-url",
				);
				return exitWith(this, 1);
			}
			if ((flags.artifactUrlTemplate === undefined) !== (flags.sha256sumsUrl === undefined)) {
				this.io.error("Error: --artifact-url-template and --sha256sums-url go together");
				return exitWith(this, 1);
			}
			if ((flags.sha256sumsSigUrl === undefined) !== (flags.signingPublicKey === undefined)) {
				this.io.error("Error: --sha256sums-sig-url and --signing-public-key go together");
				return exitWith(this, 1);
			}
			const args: ServiceUpgradeFlags = {
				configDir: resolve(flags.configDir),
				version: flags.version,
				repo: flags.repo,
				...(flags.readinessTimeout !== undefined
					? { readinessTimeoutMs: flags.readinessTimeout }
					: {}),
				...(flags.artifactUrlTemplate !== undefined && flags.sha256sumsUrl !== undefined
					? {
							source: {
								artifactUrlTemplate: flags.artifactUrlTemplate,
								sha256sumsUrl: flags.sha256sumsUrl,
							},
						}
					: {}),
				...(flags.sha256sumsSigUrl !== undefined && flags.signingPublicKey !== undefined
					? { signature: { url: flags.sha256sumsSigUrl, publicKey: flags.signingPublicKey } }
					: {}),
				...(flags.outcomeFile !== undefined ? { outcomeFile: resolve(flags.outcomeFile) } : {}),
				...(flags.local !== undefined ? { local: resolve(flags.local) } : {}),
			};
			exitWith(this, await action(this, { command: "upgrade", args }));
		},
	});
	return { install, uninstall, status, stop, start, preflight, upgrade };
}

const serviceCommands = buildServiceCommands(async (ctx, parsed) => {
	const { runServiceCommand } = await import("./commands/service/commands.js");
	return runServiceCommand(parsed, { io: ctx.io });
});

const serviceRoutes = buildRouteMap({
	routes: { ...serviceCommands, restart: serviceRestartCommand },
	docs: { brief: "Manage the per-user Bound service" },
});

/** Parsed `bound doctor` flags. */
export interface DoctorFlags {
	readonly configDir: string;
	readonly url?: string;
	readonly json: boolean;
}

/** `bound doctor`, with the action injectable so the flag mapping is testable. */
function buildDoctorCommand(action: (ctx: CliContext, args: DoctorFlags) => Promise<number>) {
	return buildCommand({
		docs: { brief: "Run read-only health and configuration checks" },
		parameters: {
			flags: {
				configDir: configDirFlag,
				url: stringFlag("Local daemon web URL (default http://localhost:$WEB_PORT or 3001)", "url"),
				json: booleanFlag("Print the report as JSON"),
			},
		},
		async func(this: CliContext, flags: { configDir: string; url?: string; json: boolean }) {
			exitWith(
				this,
				await action(this, {
					configDir: resolve(flags.configDir),
					url: flags.url,
					json: flags.json,
				}),
			);
		},
	});
}

const doctorCommand = buildDoctorCommand(async (ctx, args) => {
	const { runDoctor } = await import("./commands/doctor.js");
	return runDoctor(args, { io: ctx.io });
});

const APP_CONFIG = {
	name: "bound",
	scanner: { caseStyle: "allow-kebab-for-camel" },
	documentation: { caseStyle: "convert-camel-to-kebab" },
	localization: cliText("bound"),
} as const;

const buildBoundApp = (enableRecoveryVerifier: boolean) =>
	buildApplication<CliContext>(
		buildRouteMap({
			routes: {
				init: initCommand,
				login: loginCommand,
				start: buildStartCommand(enableRecoveryVerifier),
				supervise: superviseCommand,
				service: serviceRoutes,
				doctor: doctorCommand,
			},
			docs: { brief: "Bound agent system CLI" },
		}),
		APP_CONFIG,
	);

/**
 * Parses `bound login ...` argv (command word included) with the real login
 * command definition and returns the mapped {@link LoginArgs} without running
 * the login. Throws with Stricli's diagnostic when the flags do not parse.
 */
export async function parseLoginArgs(args: string[]): Promise<LoginArgs> {
	let parsed: LoginArgs | undefined;
	const errors: string[] = [];
	const probe = buildApplication<CliContext>(
		buildRouteMap({
			routes: {
				login: buildLoginCommand(async (_ctx, loginArgs) => {
					parsed = loginArgs;
					return 0;
				}),
			},
			docs: { brief: "bound login parser" },
		}),
		APP_CONFIG,
	);
	await runCliApp(probe, args, { log: () => {}, error: (m) => errors.push(m) });
	if (!parsed) throw new Error(errors.join("\n") || "login arguments did not parse");
	return parsed;
}

/**
 * Parses `bound doctor ...` argv (command word included) with the real command
 * definition and returns the mapped {@link DoctorFlags} without running checks.
 */
export async function parseDoctorArgs(args: string[]): Promise<DoctorFlags> {
	let parsed: DoctorFlags | undefined;
	const errors: string[] = [];
	const probe = buildApplication<CliContext>(
		buildRouteMap({
			routes: {
				doctor: buildDoctorCommand(async (_ctx, doctorArgs) => {
					parsed = doctorArgs;
					return 0;
				}),
			},
			docs: { brief: "bound doctor parser" },
		}),
		APP_CONFIG,
	);
	await runCliApp(probe, args, { log: () => {}, error: (m) => errors.push(m) });
	if (!parsed) throw new Error(errors.join("\n") || "doctor arguments did not parse");
	return parsed;
}

/**
 * Parses `bound supervise ...` argv (command word included) with the real
 * command definition and returns the mapped {@link SuperviseArgs} without
 * running the supervisor.
 */
export async function parseSuperviseArgs(args: string[]): Promise<SuperviseArgs> {
	let parsed: SuperviseArgs | undefined;
	const errors: string[] = [];
	const probe = buildApplication<CliContext>(
		buildRouteMap({
			routes: {
				supervise: buildSuperviseCommand(async (_ctx, superviseArgs) => {
					parsed = superviseArgs;
					return 0;
				}),
			},
			docs: { brief: "bound supervise parser" },
		}),
		APP_CONFIG,
	);
	await runCliApp(probe, args, { log: () => {}, error: (m) => errors.push(m) });
	if (!parsed) throw new Error(errors.join("\n") || "supervise arguments did not parse");
	return parsed;
}

/**
 * Parses `bound service restart ...` argv (command words included) with the
 * real command definition and returns the mapped flags without restarting.
 */
export async function parseServiceRestartArgs(args: string[]): Promise<ServiceRestartFlags> {
	let parsed: ServiceRestartFlags | undefined;
	const errors: string[] = [];
	const probe = buildApplication<CliContext>(
		buildRouteMap({
			routes: {
				service: buildRouteMap({
					routes: {
						restart: buildServiceRestartCommand(async (_ctx, restartArgs) => {
							parsed = restartArgs;
							return 0;
						}),
					},
					docs: { brief: "bound service parser" },
				}),
			},
			docs: { brief: "bound service restart parser" },
		}),
		APP_CONFIG,
	);
	await runCliApp(probe, args, { log: () => {}, error: (m) => errors.push(m) });
	if (!parsed) throw new Error(errors.join("\n") || "service restart arguments did not parse");
	return parsed;
}

/**
 * Parses `bound service install|uninstall|status|stop|preflight|upgrade ...` argv (command
 * words included) with the real command definitions and returns the mapped
 * flags without touching the service manager.
 */
export async function parseServiceArgs(args: string[]): Promise<ServiceCommandArgs> {
	let parsed: ServiceCommandArgs | undefined;
	const errors: string[] = [];
	const probe = buildApplication<CliContext>(
		buildRouteMap({
			routes: {
				service: buildRouteMap({
					routes: buildServiceCommands(async (_ctx, serviceArgs) => {
						parsed = serviceArgs;
						return 0;
					}),
					docs: { brief: "bound service parser" },
				}),
			},
			docs: { brief: "bound service command parser" },
		}),
		APP_CONFIG,
	);
	await runCliApp(probe, args, { log: () => {}, error: (m) => errors.push(m) });
	if (!parsed) throw new Error(errors.join("\n") || "service arguments did not parse");
	return parsed;
}

/**
 * Real `bound` entry point. Parses argv (WITHOUT the leading `node`/`bun` +
 * script path — pass `process.argv.slice(2)`), dispatches to the matching
 * command, and RETURNS an exit code instead of calling `process.exit` inside
 * the tested path. The thin {@link bound.ts} launcher maps the return to
 * `process.exit`. The bare / `--help` / `-h` overview is the curated text
 * above; `bound <command> --help` is generated from the command definition.
 */
export async function main(
	args: string[],
	io: CliIO = defaultCliIO(),
	enableRecoveryVerifier = false,
): Promise<number> {
	const command = args[0];
	if (command === "--version" || command === "-V") {
		await loadBuildInfo();
		io.log(formatVersionLine("bound"));
		return 0;
	}
	if (command === "--licenses") {
		const { formatGuestToolLicenses } = await import("@bound/sandbox");
		io.log(formatGuestToolLicenses());
		return 0;
	}
	if (!command || command === "--help" || command === "-h") {
		io.log(ROOT_HELP);
		return 0;
	}
	return runCliApp(buildBoundApp(enableRecoveryVerifier), args, io);
}

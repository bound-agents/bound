#!/usr/bin/env bun
// Implementation of the `boundctl` command; boundctl.ts is the binary entry
// point. Arguments are parsed by Stricli: one route per command, nested route
// maps for the `config`/`skill`/`webhook`/`task`/`db` families.

import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runWorkspoolOperator } from "@bound/agent";
import { getSiteId } from "@bound/core";
import { formatVersionLine, loadBuildInfo } from "@bound/shared";
import { buildApplication, buildCommand, buildRouteMap } from "@stricli/core";
import { runBuildIndexes } from "./commands/build-indexes.js";
import {
	type CheckCreateOptions,
	type CheckUpdateOptions,
	checkCreate,
	checkDelete,
	checkList,
	checkRun,
	checkShow,
	checkUpdate,
} from "./commands/check.js";
import { runConfigConsolidate } from "./commands/config-consolidate.js";
import { runConfigReload } from "./commands/config-reload.js";
import { runConsistencyCheck } from "./commands/consistency-check.js";
import {
	credentialDelete,
	credentialList,
	credentialPruneKeys,
	credentialRotateKey,
	credentialSet,
	credentialSetOwner,
} from "./commands/credential.js";
import { runDrain } from "./commands/drain.js";
import { runEffortClear, runEffortSet, runEffortShow } from "./commands/effort.js";
import { runGuestLayerList, runGuestLayerRemove } from "./commands/guest-layer.js";
import { runKeygen, runPubkey } from "./commands/keygen.js";
import { mcpAdd, mcpList, mcpRemove, mcpSetEnabled, mcpUpdate } from "./commands/mcp.js";
import {
	runMemoryForget,
	runMemoryGet,
	runMemoryList,
	runMemorySet,
	runMemoryTier,
} from "./commands/memory.js";
import { runCatalogRefresh, runSyncReconnect } from "./commands/operator-actions.js";
import { runRestore } from "./commands/restore.js";
import { runSetAgentName } from "./commands/set-agent-name.js";
import { runSetHub } from "./commands/set-hub.js";
import { runSetPersona } from "./commands/set-persona.js";
import { skillDelete, skillImport, skillList, skillView } from "./commands/skill.js";
import { runResume, runStop } from "./commands/stop-resume.js";
import { runSyncRecoveryReset } from "./commands/sync-recovery-reset.js";
import { runSyncStatus } from "./commands/sync-status.js";
import { type TaskUpdateOptions, taskUpdate } from "./commands/task.js";
import {
	type WebhookCreateOptions,
	type WebhookUpdateOptions,
	webhookCreate,
	webhookDelete,
	webhookList,
	webhookRotateSecret,
	webhookSetUnauthenticated,
	webhookUpdate,
} from "./commands/webhook.js";
import {
	booleanFlag,
	type CliContext,
	type CliIO,
	cliText,
	defaultCliIO,
	defaultedStringFlag,
	errorMessage,
	exitWith,
	optionalBooleanFlag,
	optionalPositional,
	restPositionals,
	runCliApp,
	stringFlag,
} from "./lib/cli-app.js";
import { openBoundDB } from "./lib/db.js";

export { type CliIO, defaultCliIO } from "./lib/cli-app.js";

const ROOT_HELP = `
boundctl - Bound orchestrator management CLI

USAGE:
  boundctl <command> [options]
  boundctl <command> --help  Show the flags for one command or command family

COMMANDS:
  set-hub <host-name>       Set the cluster_hub designation (spokes keep their sync.hub)
  set-persona [--file <path>]  Set the cluster-wide operator persona (stdin if no --file)
  set-agent-name <name>      Set the main agent's name (--clear to remove it)
  stop                       Emergency stop all hosts
  resume                     Resume operations after emergency stop
  restore                    Point-in-time recovery
  config reload <target>     Hot-reload configuration
  sync-status                Show sync status for all peers
  sync-recovery-reset        Clear one peer's recovery verification timeout
  guest-layer list           List shared guest layers
  guest-layer remove <distro|key> --yes  Remove a shared guest layer on this host
  consistency-check          Compare local DB against hub via sync protocol
  sync-reconnect             Cycle this spoke's hub connection without a restart
  catalog-refresh            Refresh models.dev now and re-run the readiness gate
  effort show|set|clear      Show or change runtime reasoning effort (no restart)
  drain <new-hub>            Pause scheduling and change the cluster_hub designation
  workspool list|redrive|purge  Inspect or recover durable work on this host
  keygen --alg <alg>         Stage a host identity keypair (ml-dsa-87)
  pubkey --alg <alg>         Print a staged host public key for keyring.json
  skill list                 List all skills with usage telemetry
  skill view <name>          View SKILL.md and file listing for a skill
  skill delete <name>        Delete a skill; use --reason "..." to explain
  skill import <path>        Import a skill from a local directory
  credential list            List credential metadata (--scope <type>; never secrets)
  credential set <id>        Create or update a credential (--kind, --scope <type>:<id>, --stdin)
  credential delete <id>     Delete a credential
  credential set-owner <id> <host>  Reassign an oauth_bundle's refresh owner
  credential rotate-key      Mint a new vault key and re-seal every credential
  credential prune-keys      Prune retired vault keys (--key-id <id>)
  mcp list                   List cluster-registered remote MCP servers (never secrets)
  mcp add <name>             Register a remote MCP server (--url, --headers-stdin, --oauth, ...)
  mcp update <name>          Update a cluster-registered remote MCP server
  mcp remove <name>          Remove a cluster-registered remote MCP server and its credentials
  mcp enable <name>          Switch an MCP server back on for the whole cluster
  mcp disable <name>         Switch an MCP server off for the whole cluster (any source)
  memory list                List memory entries (--tier, --prefix, --search, --agent)
  memory search <text>       Search memory keys and values
  memory get <key>           Show an entry's value, metadata, and edges
  memory set <key>           Create or edit an entry (--file or stdin, --tier)
  memory tier <key> <tier>   Promote or demote an entry
  memory forget <key>        Soft-delete an entry (--prefix to prune a key prefix)
  webhook list               List all webhooks
  webhook create             Create a new webhook
  webhook delete <name>      Delete a webhook
  webhook update             Update a webhook (--name, --prompt, --description, --format)
  webhook rotate-secret <name>  Rotate webhook secret
  check list                 List scheduled pre-checks
  check create               Create a check (--name, --command, --trigger, --interval)
  check show <name>          Show a check's definition and last run
  check update               Update a check (--name plus fields to change)
  check delete <name>        Delete a check
  check run <name>           Test-run a check on the running daemon (--fire to deliver)
  task update <id>           Update a task's history, model, or alert threshold
  db vacuum                  Run VACUUM to reclaim disk space
  db build-indexes           Build missing indexes while Bound is stopped (--list to only list)
  rollout status|set|clear|resume  Staged cluster rollout of daemon upgrades
  --help                     Show this help message
  --version                  Print the release version, commit, and build time (-V)
  --licenses                 Print the licence notices of the third-party programs this binary embeds

OPTIONS:
  boundctl set-hub <host-name> [--wait] [--timeout <seconds>]
    Set the cluster_hub designation. --wait waits until every registered peer
    has synced since the change; it does not move spoke connections. Each
    spoke keeps dialing its own sync.hub until that config changes and Bound
    restarts there; the command lists those spokes.

  boundctl set-persona [--file <path>]
    Set the cluster-wide operator persona. Reads from <path> with --file, or
    from stdin otherwise. Stored as a single synced cluster_config row, read
    live at assembly time, so it propagates to every host and takes effect on
    the next turn. Capped at 64 KB.

  boundctl set-agent-name <name> | --clear
    Set the cluster-wide main-agent name, shown as the sender on errands the
    main agent sends to aux agents. Trimmed; at most 64 characters, no control
    characters. --clear removes it. Propagates to every host on the next sync.

  boundctl stop
    Set emergency stop flag. All hosts halt autonomous operations on next sync.

  boundctl resume
    Clear emergency stop flag. Normal operations resume.

  boundctl restore --before <timestamp> [--preview] [--tables ...]
    Restore to point-in-time state. Use --preview to see changes without executing.

  boundctl config reload <target>
    Validate the target config, then SIGHUP the running bound daemon, which
    reloads every hot-reloadable config. Targets: all, model_backends, mcp,
    keyring, psk, sync, platforms, network, memory. allowlist needs a restart.
    Not available on Windows (no SIGHUP); restart instead.

  boundctl config consolidate [--write] [--remove-legacy]
    Fold legacy per-section files (allowlist, model_backends, network, ...)
    into config.json, or config.js when any input is JavaScript. Prints the
    result unless --write; --remove-legacy deletes the folded-in files.

  boundctl sync-status
    Display write propagation status for all peers

  boundctl sync-recovery-reset <peer-site-id> --yes [--config-dir <dir>]
    Clear only the local timeout block. Retry backoff and the recovery obligation remain.

  boundctl consistency-check [--spoke-url <url>] [--tables <t1,t2,...>] [--verbose]
    Compare synced table row sets between local spoke and remote hub.

  boundctl sync-reconnect [--url <url>]
    Close and immediately redial this spoke's hub WebSocket. The new session
    re-drains the changelog and runs a backfill. Refused on the hub.

  boundctl catalog-refresh [--url <url>]
    Force a conditional models.dev refresh and re-run the model readiness gate.

  boundctl effort show [--url <url>]
  boundctl effort set <level> [--model <logical-model>] [--url <url>]
  boundctl effort clear [--model <logical-model>] [--url <url>]
    Edit the synced routing.default_effort / routing.model_efforts rows.
    Levels: none, minimal, low, medium, high, xhigh, max. The executing host
    reads them on every inference; no restart. Precedence: explicit invocation
    > per-model > cluster default > model_backends effort.

  boundctl drain <new-hub> [--timeout <seconds>]
    Pause scheduling, wait for running tasks (default timeout: 120s), set the
    cluster_hub designation, and resume scheduling. Spoke connections do not
    move; the command lists the spokes whose sync.hub must change first.

  boundctl keygen [--alg ml-dsa-87]
    Generate host.<alg>.key / host.<alg>.pub in the data directory without
    touching the running process, and print the public_keys entry peers add to keyring.json. Refuses to
    overwrite an existing keypair.

  boundctl pubkey [--alg ml-dsa-87]
    Print the base64 SPKI public key of a staged keypair.

  boundctl memory list [--tier <tier>] [--prefix <prefix>] [--search <text>] [--agent <name>]
  boundctl memory get <key> [--agent <name>]
  boundctl memory set <key> [--tier <tier>] [--file <path>] [--agent <name>]
  boundctl memory tier <key> <tier> [--agent <name>]
  boundctl memory forget <key | --prefix <prefix>> [--agent <name>]
    Curate semantic memory through the running daemon's /api/memory routes
    (--url, default http://localhost:3001). Writes enforce the pinned-memory
    caps and replicate to every host on the next sync. --agent targets an
    auxiliary agent's namespace.

  boundctl db vacuum
    Run a full VACUUM to reclaim disk space immediately

  boundctl db build-indexes [--list] [--ignore-pid-file] [--data-dir <dir>]
    Build the large-table indexes that Bound normally builds after startup.
    Refuses while Bound is running. --list only names the missing ones and
    is safe while Bound runs. Exits 1 if an index is still missing or the
    command could not run.

EXAMPLES:
  boundctl set-hub primary-host
  boundctl set-hub primary-host --wait
  boundctl set-persona --file my-persona.md
  cat my-persona.md | boundctl set-persona
  boundctl set-agent-name Polaris
  boundctl stop
  boundctl resume
  boundctl restore --before "2024-01-01T12:00:00Z" --preview
  boundctl config reload mcp
  boundctl sync-status
  boundctl drain new-hub --timeout 180
  boundctl db vacuum
`;

interface ConfigDirFlags {
	readonly configDir: string;
}
interface DataDirFlags {
	readonly dataDir: string;
}

const configDirFlag = defaultedStringFlag("Config directory", "config", "dir");
const dataDirFlag = defaultedStringFlag("Data directory holding bound.db", "data", "dir");

/** Runs `body`, mapping a throw to `<label> failed: <message>` and exit 1. */
async function guarded(
	io: CliIO,
	label: string,
	body: () => Promise<void> | void,
): Promise<number> {
	try {
		await body();
		return 0;
	} catch (error) {
		io.error(`${label} failed: ${errorMessage(error)}`);
		return 1;
	}
}

/**
 * Opens bound.db under `dataDir`, runs `body`, and always closes the handle. A
 * throw from the open or the body maps to `<label> failed: <message>` and
 * exit 1, so a missing or unopenable data dir reads like any other failure.
 */
async function withDb(
	io: CliIO,
	dataDir: string,
	label: string,
	body: (db: Database) => Promise<number> | number,
): Promise<number> {
	let db: Database | undefined;
	try {
		db = openBoundDB(dataDir);
		return await body(db);
	} catch (error) {
		io.error(`${label} failed: ${errorMessage(error)}`);
		return 1;
	} finally {
		db?.close();
	}
}

/** Parses an optional `--timeout` value; undefined when absent, null when invalid. */
function parseTimeout(raw: string | undefined): number | undefined | null {
	if (!raw) return undefined;
	const parsed = Number.parseInt(raw, 10);
	return Number.isNaN(parsed) || parsed <= 0 ? null : parsed;
}

/**
 * Catch-all for a command family: registered as the route map's hidden
 * default command, so an unknown subcommand word reaches it as a positional
 * and prints the family's own usage error. A missing subcommand, or a flag in
 * the subcommand position, never gets here: {@link main} prints the family
 * usage first, because Stricli rejects a flag the default command doesn't
 * declare before any command code runs.
 */
function unknownSubcommand(
	flags: Record<string, ReturnType<typeof defaultedStringFlag>>,
	report: (io: CliIO, input: string) => void,
) {
	return buildCommand({
		docs: { brief: "Unknown subcommand" },
		parameters: { flags, positional: restPositionals("input", "Unrecognized subcommand") },
		func(this: CliContext, _flags: Record<string, string>, ...input: string[]) {
			report(this.io, input[0] ?? "");
			exitWith(this, 1);
		},
	});
}

/**
 * One-line usage per command family, printed for an unknown subcommand and,
 * by {@link main}, for a missing one.
 */
const FAMILY_USAGE = {
	config: "Usage: boundctl config {reload <target>|consolidate [--write] [--remove-legacy]}",
	skill: "Usage: boundctl skill {list|view|delete|import}",
	credential: "Usage: boundctl credential {list|set|delete|set-owner|rotate-key|prune-keys}",
	mcp: "Usage: boundctl mcp {list|add|update|remove|enable|disable}",
	memory: "Usage: boundctl memory {list|search|get|set|tier|forget}",
	webhook:
		"Usage: boundctl webhook {create|list|delete|update|rotate-secret|allow-unauthenticated|disallow-unauthenticated}",
	check: "Usage: boundctl check {create|list|show|update|delete|run}",
	task: "Usage: boundctl task update <id> [--no-history|--history] [--model <id>] [--alert-threshold <n>]",
	db: "Usage: boundctl db {vacuum|build-indexes [--list]}",
	effort: "Usage: boundctl effort {show|set <level>|clear} [--model <logical-model>]",
	rollout: "Usage: boundctl rollout {status|set <version>|clear|resume}",
	workspool: "Usage: boundctl workspool {list|redrive|purge} [--data-dir DIR]",
	"guest-layer": "Usage: boundctl guest-layer {list|remove <distro|key> --yes} [--config-dir DIR]",
} as const;

/**
 * The family usage when `args` names a command family but no subcommand: the
 * family word alone, or followed by a flag other than `--help`/`-h`. Stricli
 * would hand the first case to the family's default command with no input and
 * reject the second as an unregistered flag before any command code runs.
 */
function missingSubcommandUsage(args: readonly string[]): string | undefined {
	const [family, next] = args;
	if (!family || !Object.hasOwn(FAMILY_USAGE, family)) return undefined;
	if (next !== undefined && (!next.startsWith("-") || next === "--help" || next === "-h")) {
		return undefined;
	}
	return FAMILY_USAGE[family as keyof typeof FAMILY_USAGE];
}

const UNKNOWN_ROUTE = "unknown-subcommand";
const HIDE_UNKNOWN = { [UNKNOWN_ROUTE]: true } as const;

// ---------------------------------------------------------------------------
// Cluster commands
// ---------------------------------------------------------------------------

const setHubCommand = buildCommand({
	docs: { brief: "Set the cluster_hub designation (spokes keep their sync.hub)" },
	parameters: {
		flags: {
			wait: booleanFlag("Wait for all peers to sync after the designation change"),
			timeout: stringFlag("Seconds to wait with --wait", "seconds"),
			configDir: configDirFlag,
		},
		positional: optionalPositional("host-name", "Host to designate as cluster hub"),
	},
	async func(
		this: CliContext,
		flags: { wait: boolean; timeout?: string; configDir: string },
		hostName?: string,
	) {
		if (!hostName) {
			this.io.error("Error: host-name is required");
			return exitWith(this, 1);
		}
		const timeout = parseTimeout(flags.timeout);
		if (timeout === null) {
			this.io.error("Error: --timeout must be a positive integer");
			return exitWith(this, 1);
		}
		const args = { hostName, wait: flags.wait, timeout, configDir: flags.configDir };
		exitWith(this, await guarded(this.io, "set-hub", () => runSetHub(args)));
	},
});

const setPersonaCommand = buildCommand({
	docs: { brief: "Set the cluster-wide operator persona (stdin if no --file)" },
	parameters: {
		flags: {
			file: stringFlag("Read the persona from this file", "path"),
			configDir: configDirFlag,
		},
	},
	async func(this: CliContext, flags: { file?: string; configDir: string }) {
		exitWith(this, await guarded(this.io, "set-persona", () => runSetPersona(flags)));
	},
});

const setAgentNameCommand = buildCommand({
	docs: { brief: "Set the main agent's name (--clear to remove it)" },
	parameters: {
		flags: {
			clear: booleanFlag("Clear the configured name"),
			configDir: configDirFlag,
		},
		positional: optionalPositional("name", "The main agent's name"),
	},
	async func(this: CliContext, flags: { clear: boolean; configDir: string }, name?: string) {
		if (flags.clear && name !== undefined) {
			this.io.error("Error: pass either <name> or --clear, not both");
			return exitWith(this, 1);
		}
		if (!flags.clear && name === undefined) {
			this.io.error("Error: name is required (or pass --clear)");
			return exitWith(this, 1);
		}
		const args = { name, clear: flags.clear, configDir: flags.configDir };
		exitWith(this, await guarded(this.io, "set-agent-name", () => runSetAgentName(args)));
	},
});

const stopCommand = buildCommand({
	docs: { brief: "Emergency stop all hosts" },
	parameters: { flags: { configDir: configDirFlag } },
	async func(this: CliContext, flags: ConfigDirFlags) {
		exitWith(this, await guarded(this.io, "stop", () => runStop(flags)));
	},
});

const resumeCommand = buildCommand({
	docs: { brief: "Resume operations after emergency stop" },
	parameters: { flags: { configDir: configDirFlag } },
	async func(this: CliContext, flags: ConfigDirFlags) {
		exitWith(this, await guarded(this.io, "resume", () => runResume(flags)));
	},
});

const restoreCommand = buildCommand({
	docs: { brief: "Point-in-time recovery" },
	parameters: {
		flags: {
			before: stringFlag("Restore to the state before this timestamp", "timestamp"),
			preview: booleanFlag("Show the changes without executing"),
			tables: {
				kind: "parsed",
				parse: String,
				brief: "Limit the restore to these tables",
				optional: true,
				variadic: true,
				placeholder: "table",
			},
			configDir: configDirFlag,
		},
		positional: restPositionals("table", "Further tables for --tables"),
	},
	async func(
		this: CliContext,
		flags: { before?: string; preview: boolean; tables?: string[]; configDir: string },
		...moreTables: string[]
	) {
		if (flags.before === undefined) {
			this.io.error("Error: --before <timestamp> is required");
			return exitWith(this, 1);
		}
		// `--tables a b c`: Stricli binds `a` to the flag and the rest as
		// positionals; both belong to the table list.
		const tables = flags.tables ? [...flags.tables, ...moreTables] : [];
		const args = {
			before: flags.before,
			preview: flags.preview,
			tables,
			configDir: flags.configDir,
		};
		exitWith(this, await guarded(this.io, "restore", () => runRestore(args)));
	},
});

const configRoutes = buildRouteMap({
	docs: { brief: "Hot-reload or consolidate configuration", hideRoute: HIDE_UNKNOWN },
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		reload: buildCommand({
			docs: {
				brief:
					"Validate config and SIGHUP the daemon. Targets: all, model_backends, mcp, keyring, psk, sync, platforms, network, memory",
			},
			parameters: {
				flags: { configDir: configDirFlag },
				positional: optionalPositional(
					"target",
					"Configuration to validate before reloading (all, mcp, ...)",
				),
			},
			async func(this: CliContext, flags: ConfigDirFlags, target?: string) {
				if (!target) {
					this.io.error("Error: target is required. Example: boundctl config reload mcp");
					return exitWith(this, 1);
				}
				const args = { target, configDir: flags.configDir };
				exitWith(this, await guarded(this.io, "config reload", () => runConfigReload(args)));
			},
		}),
		consolidate: buildCommand({
			docs: {
				brief:
					"Fold legacy per-section config files into config.json (or config.js when any input is JavaScript)",
			},
			parameters: {
				flags: {
					configDir: configDirFlag,
					write: booleanFlag("Write the consolidated file instead of printing it"),
					removeLegacy: booleanFlag("With --write: delete the legacy files that were folded in"),
				},
			},
			async func(
				this: CliContext,
				flags: { configDir: string; write: boolean; removeLegacy: boolean },
			) {
				const args = {
					configDir: flags.configDir,
					write: flags.write,
					removeLegacy: flags.removeLegacy,
				};
				exitWith(
					this,
					await guarded(this.io, "config consolidate", async () => {
						await runConfigConsolidate(args, { log: (line) => this.io.log(line) });
					}),
				);
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({ configDir: configDirFlag }, (io) => {
			io.error(
				"Error: unknown config subcommand. Use 'config reload <target>' or 'config consolidate'",
			);
		}),
	},
});

const syncStatusCommand = buildCommand({
	docs: { brief: "Show sync status for all peers" },
	parameters: { flags: { configDir: configDirFlag } },
	async func(this: CliContext, flags: ConfigDirFlags) {
		exitWith(this, await guarded(this.io, "sync-status", () => runSyncStatus(flags)));
	},
});

const syncRecoveryResetCommand = buildCommand({
	docs: { brief: "Clear one peer's local recovery verification timeout" },
	parameters: {
		flags: {
			configDir: configDirFlag,
			yes: booleanFlag("Confirm clearing only the timeout block"),
		},
		positional: optionalPositional("peer-site-id", "Exact peer site ID as shown by sync-status"),
	},
	async func(this: CliContext, flags: ConfigDirFlags & { yes: boolean }, peer?: string) {
		exitWith(
			this,
			await guarded(this.io, "sync-recovery-reset", () =>
				runSyncRecoveryReset(flags, peer, (line) => this.io.log(line)),
			),
		);
	},
});

const guestLayerRoutes = buildRouteMap({
	docs: {
		brief: "List or remove shared guest layers",
		hideRoute: HIDE_UNKNOWN,
	},
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		list: buildCommand({
			docs: { brief: "List shared guest layers as JSON lines" },
			parameters: { flags: { configDir: configDirFlag } },
			async func(this: CliContext, flags: ConfigDirFlags) {
				exitWith(
					this,
					await guarded(this.io, "guest-layer list", () =>
						runGuestLayerList(flags, (line) => this.io.log(line)),
					),
				);
			},
		}),
		remove: buildCommand({
			docs: { brief: "Remove a shared guest layer on this host; check list again later" },
			parameters: {
				flags: {
					configDir: configDirFlag,
					yes: booleanFlag("Confirm removal of the shared layer"),
				},
				positional: optionalPositional("distro", "Decoded remove field from guest-layer list"),
			},
			async func(this: CliContext, flags: ConfigDirFlags & { yes: boolean }, distro?: string) {
				exitWith(
					this,
					await guarded(this.io, "guest-layer remove", () =>
						runGuestLayerRemove(flags, distro, (line) => this.io.log(line)),
					),
				);
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({ configDir: configDirFlag }, (io) => {
			io.error(FAMILY_USAGE["guest-layer"]);
		}),
	},
});

const consistencyCheckCommand = buildCommand({
	docs: { brief: "Compare local DB against hub via sync protocol" },
	parameters: {
		flags: {
			spokeUrl: stringFlag("Spoke URL (default http://localhost:3001)", "url"),
			tables: stringFlag("Comma-separated tables to compare", "t1,t2"),
			verbose: booleanFlag("Print per-row differences"),
		},
	},
	async func(this: CliContext, flags: { spokeUrl?: string; tables?: string; verbose: boolean }) {
		exitWith(this, await guarded(this.io, "consistency-check", () => runConsistencyCheck(flags)));
	},
});

const keygenAlgFlag = stringFlag(
	"Signature algorithm: ml-dsa-87 (the default and only algorithm)",
	"alg",
);

const keygenCommand = buildCommand({
	docs: { brief: "Stage a host identity keypair (ml-dsa-87) or a sync pre-shared key" },
	parameters: {
		flags: {
			alg: keygenAlgFlag,
			psk: booleanFlag("Generate data/host.psk (32-byte sync pre-shared key) instead"),
			configDir: configDirFlag,
		},
	},
	async func(this: CliContext, flags: { alg?: string; psk: boolean; configDir: string }) {
		exitWith(this, await guarded(this.io, "keygen", () => runKeygen(flags)));
	},
});

const pubkeyCommand = buildCommand({
	docs: { brief: "Print a staged host public key for keyring.json" },
	parameters: { flags: { alg: keygenAlgFlag, configDir: configDirFlag } },
	async func(this: CliContext, flags: { alg?: string; configDir: string }) {
		exitWith(this, await guarded(this.io, "pubkey", () => runPubkey(flags)));
	},
});

const syncReconnectCommand = buildCommand({
	docs: { brief: "Cycle this spoke's hub connection without a restart" },
	parameters: {
		flags: { url: stringFlag("Local bound web URL (default http://localhost:3001)", "url") },
	},
	async func(this: CliContext, flags: { url?: string }) {
		exitWith(this, await guarded(this.io, "sync-reconnect", () => runSyncReconnect(flags)));
	},
});

const catalogRefreshCommand = buildCommand({
	docs: { brief: "Refresh models.dev now and re-run the readiness gate" },
	parameters: {
		flags: { url: stringFlag("Local bound web URL (default http://localhost:3001)", "url") },
	},
	async func(this: CliContext, flags: { url?: string }) {
		exitWith(this, await guarded(this.io, "catalog-refresh", () => runCatalogRefresh(flags)));
	},
});

const effortUrlFlag = stringFlag("Local bound web URL (default http://localhost:3001)", "url");
const effortModelFlag = stringFlag(
	"Logical model to target (omit for the cluster default)",
	"logical-model",
);

const effortRoutes = buildRouteMap({
	docs: {
		brief: "Show or change runtime reasoning effort (no restart)",
		hideRoute: HIDE_UNKNOWN,
	},
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		show: buildCommand({
			docs: { brief: "Show the cluster default and per-model efforts" },
			parameters: { flags: { url: effortUrlFlag } },
			async func(this: CliContext, flags: { url?: string }) {
				exitWith(this, await guarded(this.io, "effort show", () => runEffortShow(flags)));
			},
		}),
		set: buildCommand({
			docs: { brief: "Set the cluster default effort, or one model's effort with --model" },
			parameters: {
				flags: { url: effortUrlFlag, model: effortModelFlag },
				positional: optionalPositional("level", "none|minimal|low|medium|high|xhigh|max"),
			},
			async func(this: CliContext, flags: { url?: string; model?: string }, level?: string) {
				if (!level) {
					this.io.error("Error: level is required. Example: boundctl effort set high --model opus");
					return exitWith(this, 1);
				}
				const args = { ...flags, level };
				exitWith(this, await guarded(this.io, "effort set", () => runEffortSet(args)));
			},
		}),
		clear: buildCommand({
			docs: { brief: "Clear the cluster default effort, or one model's effort with --model" },
			parameters: { flags: { url: effortUrlFlag, model: effortModelFlag } },
			async func(this: CliContext, flags: { url?: string; model?: string }) {
				exitWith(this, await guarded(this.io, "effort clear", () => runEffortClear(flags)));
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({}, (io) => {
			io.error(FAMILY_USAGE.effort);
		}),
	},
});

const drainCommand = buildCommand({
	docs: { brief: "Pause scheduling and change the cluster_hub designation" },
	parameters: {
		flags: {
			timeout: stringFlag("Seconds to wait for the drain (default 120)", "seconds"),
			configDir: configDirFlag,
		},
		positional: optionalPositional("new-hub", "Host to designate as cluster hub"),
	},
	async func(this: CliContext, flags: { timeout?: string; configDir: string }, newHub?: string) {
		if (!newHub) {
			this.io.error("Error: new-hub is required");
			return exitWith(this, 1);
		}
		const timeout = parseTimeout(flags.timeout);
		if (timeout === null) {
			this.io.error("Error: --timeout must be a positive integer");
			return exitWith(this, 1);
		}
		const args = { newHub, timeout, configDir: flags.configDir };
		exitWith(this, await guarded(this.io, "drain", () => runDrain(args)));
	},
});

// ---------------------------------------------------------------------------
// skill
// ---------------------------------------------------------------------------

const skillRoutes = buildRouteMap({
	docs: { brief: "Manage skills", hideRoute: HIDE_UNKNOWN },
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		list: buildCommand({
			docs: { brief: "List all skills with usage telemetry" },
			parameters: {
				flags: { verbose: booleanFlag("Show full telemetry"), dataDir: dataDirFlag },
			},
			async func(this: CliContext, flags: { verbose: boolean; dataDir: string }) {
				const code = await withDb(this.io, flags.dataDir, "skill command", (db) => {
					skillList(db, { verbose: flags.verbose });
					return 0;
				});
				exitWith(this, code);
			},
		}),
		view: buildCommand({
			docs: { brief: "View SKILL.md and file listing for a skill" },
			parameters: {
				flags: { dataDir: dataDirFlag },
				positional: optionalPositional("name", "Skill name"),
			},
			async func(this: CliContext, flags: DataDirFlags, name?: string) {
				if (!name) {
					this.io.error("Error: skill name is required. Usage: boundctl skill view <name>");
					return exitWith(this, 1);
				}
				const code = await withDb(this.io, flags.dataDir, "skill command", (db) => {
					skillView(db, name);
					return 0;
				});
				exitWith(this, code);
			},
		}),
		delete: buildCommand({
			docs: { brief: "Delete a skill" },
			parameters: {
				flags: { reason: stringFlag("Why the skill is deleted", "text"), dataDir: dataDirFlag },
				positional: optionalPositional("name", "Skill name"),
			},
			async func(this: CliContext, flags: { reason?: string; dataDir: string }, name?: string) {
				if (!name) {
					this.io.error(
						'Error: skill name is required. Usage: boundctl skill delete <name> [--reason "..."]',
					);
					return exitWith(this, 1);
				}
				const code = await withDb(this.io, flags.dataDir, "skill command", (db) => {
					skillDelete(db, getSiteId(db), name, flags.reason);
					return 0;
				});
				exitWith(this, code);
			},
		}),
		import: buildCommand({
			docs: { brief: "Import a skill from a local directory" },
			parameters: {
				flags: { dataDir: dataDirFlag },
				positional: optionalPositional("path", "Skill directory"),
			},
			async func(this: CliContext, flags: DataDirFlags, localPath?: string) {
				if (!localPath) {
					this.io.error("Error: path is required. Usage: boundctl skill import <path>");
					return exitWith(this, 1);
				}
				const code = await withDb(this.io, flags.dataDir, "skill command", async (db) => {
					await skillImport(db, getSiteId(db), localPath);
					return 0;
				});
				exitWith(this, code);
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({ dataDir: dataDirFlag }, (io, input) => {
			io.error(`Error: unknown skill subcommand '${input}'.`);
			io.error(FAMILY_USAGE.skill);
		}),
	},
});

// ---------------------------------------------------------------------------
// memory (#469)
// ---------------------------------------------------------------------------

const memoryUrlFlag = stringFlag("Local bound web URL (default http://localhost:3001)", "url");
const memoryAgentFlag = stringFlag("Auxiliary-agent namespace (omit for the main agent)", "name");

function memoryListCommand(brief: string, withSearchPositional: boolean) {
	return buildCommand({
		docs: { brief },
		parameters: {
			flags: {
				tier: stringFlag("Only this tier (pinned|summary|default|detail)", "tier"),
				prefix: stringFlag("Only keys starting with this literal prefix", "prefix"),
				search: stringFlag("Case-insensitive substring over key and value", "text"),
				limit: stringFlag("Maximum entries to show (default 100, max 500)", "n"),
				agent: memoryAgentFlag,
				url: memoryUrlFlag,
			},
			positional: restPositionals("query", "Search text (search only)"),
		},
		async func(
			this: CliContext,
			flags: {
				tier?: string;
				prefix?: string;
				search?: string;
				limit?: string;
				agent?: string;
				url?: string;
			},
			...words: string[]
		) {
			const label = withSearchPositional ? "memory search" : "memory list";
			const query = words.join(" ").trim();
			if (withSearchPositional && !query) {
				this.io.error("Error: search text is required. Usage: boundctl memory search <text>");
				return exitWith(this, 1);
			}
			if (!withSearchPositional && query) {
				this.io.error(`Error: unexpected argument '${words[0]}'. Use --search <text>.`);
				return exitWith(this, 1);
			}
			const opts = withSearchPositional ? { ...flags, search: query } : flags;
			const out = (line: string) => this.io.log(line);
			exitWith(this, await guarded(this.io, label, () => runMemoryList(opts, out)));
		},
	});
}

const memoryRoutes = buildRouteMap({
	docs: {
		brief: "Curate agent memory (list, search, get, set, tier, forget)",
		hideRoute: HIDE_UNKNOWN,
	},
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		list: memoryListCommand("List memory entries", false),
		search: memoryListCommand("Search memory keys and values", true),
		get: buildCommand({
			docs: { brief: "Show one entry's value, metadata, and edges" },
			parameters: {
				flags: { agent: memoryAgentFlag, url: memoryUrlFlag },
				positional: optionalPositional("key", "Memory key"),
			},
			async func(this: CliContext, flags: { agent?: string; url?: string }, key?: string) {
				if (!key) {
					this.io.error("Error: key is required. Usage: boundctl memory get <key>");
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(this, await guarded(this.io, "memory get", () => runMemoryGet(key, flags, out)));
			},
		}),
		set: buildCommand({
			docs: { brief: "Create or edit an entry (value from --file or stdin)" },
			parameters: {
				flags: {
					tier: stringFlag("Tier to store at (pinned|summary|default|detail)", "tier"),
					file: stringFlag("Read the value from this file", "path"),
					agent: memoryAgentFlag,
					url: memoryUrlFlag,
				},
				positional: optionalPositional("key", "Memory key"),
			},
			async func(
				this: CliContext,
				flags: { tier?: string; file?: string; agent?: string; url?: string },
				key?: string,
			) {
				if (!key) {
					this.io.error("Error: key is required. Usage: boundctl memory set <key> [--file <path>]");
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(this, await guarded(this.io, "memory set", () => runMemorySet(key, flags, out)));
			},
		}),
		tier: buildCommand({
			docs: { brief: "Promote or demote an entry to another tier" },
			parameters: {
				flags: { agent: memoryAgentFlag, url: memoryUrlFlag },
				positional: restPositionals("key tier", "Memory key, then pinned|summary|default|detail"),
			},
			async func(this: CliContext, flags: { agent?: string; url?: string }, ...words: string[]) {
				const [key, tier] = words;
				if (!key || !tier || words.length > 2) {
					this.io.error("Error: Usage: boundctl memory tier <key> <pinned|summary|default|detail>");
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(
					this,
					await guarded(this.io, "memory tier", () => runMemoryTier(key, tier, flags, out)),
				);
			},
		}),
		forget: buildCommand({
			docs: { brief: "Soft-delete an entry, or every entry under --prefix" },
			parameters: {
				flags: {
					prefix: stringFlag("Delete every entry whose key starts with this prefix", "prefix"),
					agent: memoryAgentFlag,
					url: memoryUrlFlag,
				},
				positional: optionalPositional("key", "Memory key"),
			},
			async func(
				this: CliContext,
				flags: { prefix?: string; agent?: string; url?: string },
				key?: string,
			) {
				const out = (line: string) => this.io.log(line);
				exitWith(
					this,
					await guarded(this.io, "memory forget", () => runMemoryForget(key, flags, out)),
				);
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({}, (io, input) => {
			io.error(`Error: unknown memory subcommand '${input}'.`);
			io.error(FAMILY_USAGE.memory);
		}),
	},
});

// ---------------------------------------------------------------------------
// webhook
// ---------------------------------------------------------------------------

const webhookModelFlag = stringFlag(
	'Model for the webhook task; --model "" restores the default',
	"id",
);

/** A webhook subcommand that only needs the DB and its site id. */
function webhookDbCommand(brief: string, body: (db: Database, siteId: string) => void) {
	return buildCommand({
		docs: { brief },
		parameters: { flags: { dataDir: dataDirFlag } },
		async func(this: CliContext, flags: DataDirFlags) {
			const code = await withDb(this.io, flags.dataDir, "webhook command", (db) => {
				body(db, getSiteId(db));
				return 0;
			});
			exitWith(this, code);
		},
	});
}

/** A webhook subcommand addressed by a positional `<name>`. */
function webhookNamedCommand(
	brief: string,
	usage: string,
	body: (db: Database, siteId: string, name: string) => void,
) {
	return buildCommand({
		docs: { brief },
		parameters: {
			flags: { dataDir: dataDirFlag },
			positional: optionalPositional("name", "Webhook name"),
		},
		async func(this: CliContext, flags: DataDirFlags, name?: string) {
			if (!name) {
				this.io.error(usage);
				return exitWith(this, 1);
			}
			const code = await withDb(this.io, flags.dataDir, "webhook command", (db) => {
				body(db, getSiteId(db), name);
				return 0;
			});
			exitWith(this, code);
		},
	});
}

const webhookRoutes = buildRouteMap({
	docs: { brief: "Manage webhooks", hideRoute: HIDE_UNKNOWN },
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		create: buildCommand({
			docs: { brief: "Create a new webhook" },
			parameters: {
				flags: {
					name: stringFlag("Webhook name (lowercase, digits, _ and -)", "name"),
					format: stringFlag("Signature format: github|stripe|slack|raw|none", "format"),
					description: stringFlag("Description", "text"),
					prompt: stringFlag("System prompt addition for the webhook task", "text"),
					model: webhookModelFlag,
					noHistory: optionalBooleanFlag("Run each delivery with a clean context window"),
					dataDir: dataDirFlag,
				},
			},
			async func(this: CliContext, { dataDir, ...options }: WebhookCreateOptions & DataDirFlags) {
				const code = await withDb(this.io, dataDir, "webhook command", (db) => {
					webhookCreate(db, getSiteId(db), options);
					return 0;
				});
				exitWith(this, code);
			},
		}),
		list: webhookDbCommand("List all webhooks", (db) => webhookList(db)),
		delete: webhookNamedCommand(
			"Delete a webhook",
			"Usage: boundctl webhook delete <name>",
			webhookDelete,
		),
		update: buildCommand({
			docs: { brief: "Update a webhook" },
			parameters: {
				flags: {
					name: stringFlag("Webhook to update", "name"),
					prompt: stringFlag("New system prompt addition", "text"),
					description: stringFlag('New description; --description "" clears it', "text"),
					format: stringFlag("New signature format", "format"),
					model: webhookModelFlag,
					noHistory: optionalBooleanFlag("Disable history for future deliveries"),
					history: optionalBooleanFlag("Re-enable history for future deliveries"),
					dataDir: dataDirFlag,
				},
			},
			async func(this: CliContext, { dataDir, ...options }: WebhookUpdateOptions & DataDirFlags) {
				const code = await withDb(this.io, dataDir, "webhook command", (db) => {
					webhookUpdate(db, getSiteId(db), options);
					return 0;
				});
				exitWith(this, code);
			},
		}),
		"rotate-secret": webhookNamedCommand(
			"Rotate webhook secret",
			"Usage: boundctl webhook rotate-secret <name>",
			webhookRotateSecret,
		),
		"allow-unauthenticated": webhookDbCommand(
			"Allow --format none webhooks cluster-wide",
			(db, siteId) => webhookSetUnauthenticated(db, siteId, true),
		),
		"disallow-unauthenticated": webhookDbCommand(
			"Disallow --format none webhooks cluster-wide (default)",
			(db, siteId) => webhookSetUnauthenticated(db, siteId, false),
		),
		[UNKNOWN_ROUTE]: unknownSubcommand({ dataDir: dataDirFlag }, (io) => {
			io.error(FAMILY_USAGE.webhook);
		}),
	},
});

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

const checkModelFlag = stringFlag(
	'Model for the check task; --model "" restores the default',
	"id",
);

/** A check subcommand addressed by a positional `<name>`. */
function checkNamedCommand(
	brief: string,
	usage: string,
	body: (db: Database, siteId: string, name: string) => void,
) {
	return buildCommand({
		docs: { brief },
		parameters: {
			flags: { dataDir: dataDirFlag },
			positional: optionalPositional("name", "Check name"),
		},
		async func(this: CliContext, flags: DataDirFlags, name?: string) {
			if (!name) {
				this.io.error(usage);
				return exitWith(this, 1);
			}
			const code = await withDb(this.io, flags.dataDir, "check command", (db) => {
				body(db, getSiteId(db), name);
				return 0;
			});
			exitWith(this, code);
		},
	});
}

const checkRoutes = buildRouteMap({
	docs: { brief: "Manage zero-LLM scheduled pre-checks", hideRoute: HIDE_UNKNOWN },
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		create: buildCommand({
			docs: { brief: "Create a scheduled pre-check" },
			parameters: {
				flags: {
					name: stringFlag("Check name (lowercase, digits, _ and -)", "name"),
					command: stringFlag("Shell command run in the sandbox", "cmd"),
					trigger: stringFlag("Trigger mode: on_nonzero|on_change|on_nonempty", "mode"),
					interval: stringFlag("Run cadence in seconds (>= 60, default 300)", "seconds"),
					timeout: stringFlag("Per-run timeout in seconds (default 60)", "seconds"),
					description: stringFlag("Description", "text"),
					prompt: stringFlag("System prompt addition for the check task", "text"),
					model: checkModelFlag,
					noHistory: optionalBooleanFlag("Run each wakeup with a clean context window"),
					workspace: stringFlag(
						"Headless boundless workspace to run wakeups in: name or name@host",
						"ref",
					),
					paused: optionalBooleanFlag("Create the check paused"),
					dataDir: dataDirFlag,
				},
			},
			async func(this: CliContext, { dataDir, ...options }: CheckCreateOptions & DataDirFlags) {
				const code = await withDb(this.io, dataDir, "check command", (db) => {
					checkCreate(db, getSiteId(db), options);
					return 0;
				});
				exitWith(this, code);
			},
		}),
		list: buildCommand({
			docs: { brief: "List scheduled pre-checks" },
			parameters: { flags: { dataDir: dataDirFlag } },
			async func(this: CliContext, flags: DataDirFlags) {
				const code = await withDb(this.io, flags.dataDir, "check command", (db) => {
					checkList(db);
					return 0;
				});
				exitWith(this, code);
			},
		}),
		show: checkNamedCommand("Show a check", "Usage: boundctl check show <name>", (db, _s, name) =>
			checkShow(db, name),
		),
		delete: checkNamedCommand("Delete a check", "Usage: boundctl check delete <name>", checkDelete),
		update: buildCommand({
			docs: { brief: "Update a check" },
			parameters: {
				flags: {
					name: stringFlag("Check to update", "name"),
					command: stringFlag("New command", "cmd"),
					trigger: stringFlag("New trigger mode", "mode"),
					interval: stringFlag("New cadence in seconds", "seconds"),
					timeout: stringFlag("New per-run timeout in seconds", "seconds"),
					description: stringFlag('New description; --description "" clears it', "text"),
					prompt: stringFlag("New system prompt addition", "text"),
					model: checkModelFlag,
					noHistory: optionalBooleanFlag("Disable history for future wakeups"),
					history: optionalBooleanFlag("Re-enable history for future wakeups"),
					workspace: stringFlag('Workspace name or name@host; --workspace "" clears it', "ref"),
					pause: optionalBooleanFlag("Pause the check (the runner skips it)"),
					resume: optionalBooleanFlag("Resume a paused check"),
					dataDir: dataDirFlag,
				},
			},
			async func(this: CliContext, { dataDir, ...options }: CheckUpdateOptions & DataDirFlags) {
				const code = await withDb(this.io, dataDir, "check command", (db) => {
					checkUpdate(db, getSiteId(db), options);
					return 0;
				});
				exitWith(this, code);
			},
		}),
		run: buildCommand({
			docs: { brief: "Test-run a check on the running daemon" },
			parameters: {
				flags: {
					fire: optionalBooleanFlag(
						"Run for real: advance the cursor and wake the task if it fires",
					),
					url: stringFlag("Local bound web URL (default http://localhost:3001)", "url"),
					dataDir: dataDirFlag,
				},
				positional: optionalPositional("name", "Check name"),
			},
			async func(
				this: CliContext,
				{ dataDir, fire, url }: { fire?: boolean; url?: string } & DataDirFlags,
				name?: string,
			) {
				if (!name) {
					this.io.error("Usage: boundctl check run <name> [--fire] [--url <url>]");
					return exitWith(this, 1);
				}
				const code = await withDb(this.io, dataDir, "check command", async (db) => {
					await checkRun(db, name, { fire, url });
					return 0;
				});
				exitWith(this, code);
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({ dataDir: dataDirFlag }, (io) => {
			io.error(FAMILY_USAGE.check);
		}),
	},
});

// ---------------------------------------------------------------------------
// task
// ---------------------------------------------------------------------------

const taskRoutes = buildRouteMap({
	docs: { brief: "Change settings on scheduled tasks", hideRoute: HIDE_UNKNOWN },
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		update: buildCommand({
			docs: { brief: "Update a task's history, model, or alert threshold" },
			parameters: {
				flags: {
					id: stringFlag("Task id (alternative to the positional)", "id"),
					noHistory: optionalBooleanFlag("Disable history"),
					history: optionalBooleanFlag("Re-enable history"),
					model: stringFlag('Model hint; --model "" restores the default', "id"),
					alertThreshold: stringFlag("Consecutive failures before an advisory (> 0)", "n"),
					dataDir: dataDirFlag,
				},
				positional: optionalPositional("id", "Task id"),
			},
			async func(
				this: CliContext,
				{ dataDir, id, ...options }: TaskUpdateOptions & DataDirFlags,
				positionalId?: string,
			) {
				const code = await withDb(this.io, dataDir, "task command", (db) => {
					taskUpdate(db, getSiteId(db), { id: id ?? positionalId, ...options });
					return 0;
				});
				exitWith(this, code);
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({ dataDir: dataDirFlag }, (io) => {
			io.error(FAMILY_USAGE.task);
		}),
	},
});

// ---------------------------------------------------------------------------
// db
// ---------------------------------------------------------------------------

function vacuum(io: CliIO, db: Database): void {
	io.log("Running VACUUM...");
	// Raw read justification: PRAGMA page_count reads SQLite file metadata.
	const before = db.query("PRAGMA page_count").get() as { page_count: number };
	// Raw read justification: PRAGMA freelist_count reads SQLite file metadata.
	const freeListBefore = db.query("PRAGMA freelist_count").get() as {
		freelist_count: number;
	};
	db.run("VACUUM");
	// Raw read justification: PRAGMA page_count reads SQLite file metadata.
	const after = db.query("PRAGMA page_count").get() as { page_count: number };
	// Raw read justification: PRAGMA page_size reads SQLite file metadata.
	const pageSize = (db.query("PRAGMA page_size").get() as { page_size: number }).page_size;
	const reclaimedPages = before.page_count - after.page_count;
	const reclaimedBytes = reclaimedPages * pageSize;
	io.log("VACUUM complete.");
	io.log(`  Pages before: ${before.page_count} (${freeListBefore.freelist_count} free)`);
	io.log(`  Pages after:  ${after.page_count}`);
	io.log(
		`  Reclaimed:    ${reclaimedPages} pages (${(reclaimedBytes / 1024 / 1024).toFixed(1)}MB)`,
	);
}

const dbRoutes = buildRouteMap({
	docs: { brief: "Database maintenance", hideRoute: HIDE_UNKNOWN },
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		vacuum: buildCommand({
			docs: { brief: "Run VACUUM to reclaim disk space" },
			parameters: { flags: { dataDir: dataDirFlag } },
			async func(this: CliContext, flags: DataDirFlags) {
				const code = await withDb(this.io, flags.dataDir, "VACUUM", (db) => {
					vacuum(this.io, db);
					return 0;
				});
				exitWith(this, code);
			},
		}),
		"build-indexes": buildCommand({
			docs: { brief: "Build missing indexes while Bound is stopped" },
			parameters: {
				flags: {
					dataDir: dataDirFlag,
					list: booleanFlag("Only list the missing indexes; safe while Bound runs"),
					ignorePidFile: booleanFlag(
						"Build even though bound.pid exists; only when Bound is certainly stopped",
					),
				},
			},
			async func(
				this: CliContext,
				flags: DataDirFlags & { list: boolean; ignorePidFile: boolean },
			) {
				let code = 0;
				const failed = await guarded(this.io, "build-indexes", () => {
					code = runBuildIndexes(flags, this.io);
				});
				exitWith(this, failed || code);
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({ dataDir: dataDirFlag }, (io, input) => {
			io.error(`Unknown db subcommand: ${input}`);
			io.error(FAMILY_USAGE.db);
		}),
	},
});

// ---------------------------------------------------------------------------
// Staged rollout (#344)
// ---------------------------------------------------------------------------

const rolloutRoutes = buildRouteMap({
	docs: { brief: "Staged cluster rollout of daemon upgrades", hideRoute: HIDE_UNKNOWN },
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		status: buildCommand({
			docs: { brief: "Show the rollout target, canary order, per-host state, and any halt" },
			parameters: {
				flags: {
					json: booleanFlag("Print the status as JSON"),
					dataDir: dataDirFlag,
					configDir: configDirFlag,
				},
			},
			async func(this: CliContext, flags: { json: boolean; dataDir: string; configDir: string }) {
				const { runRolloutStatus } = await import("./commands/rollout.js");
				exitWith(
					this,
					await withDb(this.io, flags.dataDir, "rollout status", (db) =>
						runRolloutStatus(db, this.io, flags.json, flags.configDir),
					),
				);
			},
		}),
		set: buildCommand({
			docs: { brief: "Set the release every host upgrades to (resets any halt)" },
			parameters: {
				flags: {
					artifactUrlTemplate: stringFlag(
						"Per-asset URL template ({asset}, {tag}, {version}); default GitHub releases",
						"url",
					),
					sha256sumsUrl: stringFlag("SHA256SUMS URL; default the GitHub release asset", "url"),
					sha256sumsSigUrl: stringFlag("Detached ML-DSA-87 signature over SHA256SUMS", "url"),
					signingPublicKey: stringFlag("Base64 SPKI ML-DSA-87 public key", "key"),
					hubFirst: booleanFlag("Upgrade the hub before the spokes"),
					hubOnly: booleanFlag("Upgrade only the hub and skip all spokes"),
					repo: stringFlag("GitHub owner/repo for the default URLs", "owner/repo"),
					dataDir: dataDirFlag,
				},
				positional: optionalPositional("version", "Release version, e.g. v0.0.280"),
			},
			async func(
				this: CliContext,
				flags: {
					artifactUrlTemplate?: string;
					sha256sumsUrl?: string;
					sha256sumsSigUrl?: string;
					signingPublicKey?: string;
					hubFirst: boolean;
					hubOnly: boolean;
					repo?: string;
					dataDir: string;
				},
				version?: string,
			) {
				if (!version) {
					this.io.error("Error: version is required. Usage: boundctl rollout set <version>");
					return exitWith(this, 1);
				}
				const { runRolloutSet } = await import("./commands/rollout.js");
				const { dataDir, ...rest } = flags;
				exitWith(
					this,
					await withDb(this.io, dataDir, "rollout set", (db) =>
						runRolloutSet(db, this.io, { ...rest, version }),
					),
				);
			},
		}),
		clear: buildCommand({
			docs: { brief: "Clear the rollout target, halt, and per-host statuses" },
			parameters: { flags: { dataDir: dataDirFlag } },
			async func(this: CliContext, flags: DataDirFlags) {
				const { runRolloutClear } = await import("./commands/rollout.js");
				exitWith(
					this,
					await withDb(this.io, flags.dataDir, "rollout clear", (db) =>
						runRolloutClear(db, this.io),
					),
				);
			},
		}),
		resume: buildCommand({
			docs: { brief: "Lift a halt and retry the same target" },
			parameters: { flags: { dataDir: dataDirFlag } },
			async func(this: CliContext, flags: DataDirFlags) {
				const { runRolloutResume } = await import("./commands/rollout.js");
				exitWith(
					this,
					await withDb(this.io, flags.dataDir, "rollout resume", (db) =>
						runRolloutResume(db, this.io),
					),
				);
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({ dataDir: dataDirFlag }, (io, input) => {
			io.error(`Unknown rollout subcommand: ${input}`);
			io.error(FAMILY_USAGE.rollout);
		}),
	},
});

const credentialUrlFlag = stringFlag("Local bound web URL (default http://localhost:3001)", "url");

const credentialRoutes = buildRouteMap({
	docs: { brief: "Manage replicated credentials (write-only)", hideRoute: HIDE_UNKNOWN },
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		list: buildCommand({
			docs: { brief: "List credential metadata (never secret values)" },
			parameters: {
				flags: {
					scope: stringFlag(
						"Only this scope type (mcp|platform|webhook|web_auth|provider|custom)",
						"type",
					),
					url: credentialUrlFlag,
				},
			},
			async func(this: CliContext, flags: { scope?: string; url?: string }) {
				const out = (line: string) => this.io.log(line);
				exitWith(this, await guarded(this.io, "credential list", () => credentialList(flags, out)));
			},
		}),
		set: buildCommand({
			docs: { brief: "Create or update a credential (payload via --stdin or a hidden prompt)" },
			parameters: {
				flags: {
					kind: stringFlag("secret | header_map | oauth_client | oauth_bundle", "kind"),
					scope: stringFlag("Owning scope as <type>:<id>, e.g. mcp:sentry", "type:id"),
					stdin: booleanFlag("Read the payload JSON object from stdin"),
					refreshOwner: stringFlag("refresh_owner site id for a new oauth_bundle", "site-id"),
					url: credentialUrlFlag,
				},
				positional: optionalPositional("id", "Credential id"),
			},
			async func(
				this: CliContext,
				flags: {
					kind?: string;
					scope?: string;
					stdin: boolean;
					refreshOwner?: string;
					url?: string;
				},
				id?: string,
			) {
				if (!id) {
					this.io.error(
						"Error: credential id is required. Usage: boundctl credential set <id> --kind <kind> --scope <type>:<id> [--stdin]",
					);
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(
					this,
					await guarded(this.io, "credential set", () => credentialSet(id, flags, {}, out)),
				);
			},
		}),
		delete: buildCommand({
			docs: { brief: "Delete a credential" },
			parameters: {
				flags: { url: credentialUrlFlag },
				positional: optionalPositional("id", "Credential id"),
			},
			async func(this: CliContext, flags: { url?: string }, id?: string) {
				if (!id) {
					this.io.error("Error: credential id is required. Usage: boundctl credential delete <id>");
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(
					this,
					await guarded(this.io, "credential delete", () => credentialDelete(id, flags, out)),
				);
			},
		}),
		"set-owner": buildCommand({
			docs: { brief: "Reassign an oauth_bundle's refresh owner" },
			parameters: {
				flags: { url: credentialUrlFlag },
				positional: {
					kind: "array",
					parameter: { brief: "<id> <host-name-or-site-id>", parse: String },
				},
			},
			async func(this: CliContext, flags: { url?: string }, ...input: string[]) {
				const [id, target] = input;
				if (!id || !target || input.length > 2) {
					this.io.error("Error: Usage: boundctl credential set-owner <id> <host-name-or-site-id>");
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(
					this,
					await guarded(this.io, "credential set-owner", () =>
						credentialSetOwner(id, target, flags, out),
					),
				);
			},
		}),
		"rotate-key": buildCommand({
			docs: { brief: "Mint a new vault key on the running daemon and re-seal credentials" },
			parameters: { flags: { url: credentialUrlFlag } },
			async func(this: CliContext, flags: { url?: string }) {
				const out = (line: string) => this.io.log(line);
				exitWith(
					this,
					await guarded(this.io, "credential rotate-key", () => credentialRotateKey(flags, out)),
				);
			},
		}),
		"prune-keys": buildCommand({
			docs: { brief: "Prune retired vault keys no live credential references" },
			parameters: {
				flags: {
					keyId: stringFlag("Prune only this key id (vk_...)", "key-id"),
					url: credentialUrlFlag,
				},
			},
			async func(this: CliContext, flags: { keyId?: string; url?: string }) {
				const out = (line: string) => this.io.log(line);
				exitWith(
					this,
					await guarded(this.io, "credential prune-keys", () => credentialPruneKeys(flags, out)),
				);
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({}, (io, input) => {
			io.error(`Error: unknown credential subcommand '${input}'.`);
			io.error(FAMILY_USAGE.credential);
		}),
	},
});

const mcpWriteFlags = {
	serverUrl: stringFlag("Remote MCP server URL (http transport)", "url"),
	allowTools: stringFlag("Comma-separated tools to expose", "tools"),
	confirm: stringFlag("Comma-separated tools that need confirmation", "tools"),
	headersStdin: booleanFlag("Read a JSON object of static headers from stdin (sealed)"),
	oauth: booleanFlag("Authorize with OAuth 2.1"),
	scopes: stringFlag("OAuth scopes (comma- or space-separated)", "scopes"),
	clientId: stringFlag("Pre-registered OAuth client id", "id"),
	clientSecretStdin: booleanFlag("Read the OAuth client secret from stdin (sealed)"),
	url: stringFlag("Local bound web URL (default http://localhost:3001)", "daemon-url"),
} as const;

interface McpWriteFlags {
	serverUrl?: string;
	allowTools?: string;
	confirm?: string;
	headersStdin: boolean;
	oauth: boolean;
	scopes?: string;
	clientId?: string;
	clientSecretStdin: boolean;
	url?: string;
}

const mcpRoutes = buildRouteMap({
	docs: { brief: "Manage cluster-registered remote MCP servers", hideRoute: HIDE_UNKNOWN },
	defaultCommand: UNKNOWN_ROUTE,
	routes: {
		list: buildCommand({
			docs: { brief: "List cluster-registered remote MCP servers (never secret values)" },
			parameters: { flags: { url: credentialUrlFlag } },
			async func(this: CliContext, flags: { url?: string }) {
				const out = (line: string) => this.io.log(line);
				exitWith(this, await guarded(this.io, "mcp list", () => mcpList(flags, out)));
			},
		}),
		add: buildCommand({
			docs: { brief: "Register a remote MCP server for the whole cluster" },
			parameters: {
				flags: mcpWriteFlags,
				positional: optionalPositional("name", "Server name"),
			},
			async func(this: CliContext, flags: McpWriteFlags, name?: string) {
				if (!name) {
					this.io.error("Error: Usage: boundctl mcp add <name> --server-url <url> [flags]");
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(this, await guarded(this.io, "mcp add", () => mcpAdd(name, flags, {}, out)));
			},
		}),
		update: buildCommand({
			docs: { brief: "Update a cluster-registered remote MCP server" },
			parameters: {
				flags: mcpWriteFlags,
				positional: optionalPositional("name", "Server name"),
			},
			async func(this: CliContext, flags: McpWriteFlags, name?: string) {
				if (!name) {
					this.io.error("Error: Usage: boundctl mcp update <name> [flags]");
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(this, await guarded(this.io, "mcp update", () => mcpUpdate(name, flags, {}, out)));
			},
		}),
		remove: buildCommand({
			docs: { brief: "Remove a cluster-registered remote MCP server and its credentials" },
			parameters: {
				flags: { url: credentialUrlFlag },
				positional: optionalPositional("name", "Server name"),
			},
			async func(this: CliContext, flags: { url?: string }, name?: string) {
				if (!name) {
					this.io.error("Error: Usage: boundctl mcp remove <name>");
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(this, await guarded(this.io, "mcp remove", () => mcpRemove(name, flags, out)));
			},
		}),
		enable: buildCommand({
			docs: { brief: "Switch an MCP server back on for the whole cluster" },
			parameters: {
				flags: { url: credentialUrlFlag },
				positional: optionalPositional("name", "Server name"),
			},
			async func(this: CliContext, flags: { url?: string }, name?: string) {
				if (!name) {
					this.io.error("Error: Usage: boundctl mcp enable <name>");
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(
					this,
					await guarded(this.io, "mcp enable", () => mcpSetEnabled(name, true, flags, out)),
				);
			},
		}),
		disable: buildCommand({
			docs: { brief: "Switch an MCP server off for the whole cluster (any source)" },
			parameters: {
				flags: { url: credentialUrlFlag },
				positional: optionalPositional("name", "Server name"),
			},
			async func(this: CliContext, flags: { url?: string }, name?: string) {
				if (!name) {
					this.io.error("Error: Usage: boundctl mcp disable <name>");
					return exitWith(this, 1);
				}
				const out = (line: string) => this.io.log(line);
				exitWith(
					this,
					await guarded(this.io, "mcp disable", () => mcpSetEnabled(name, false, flags, out)),
				);
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({}, (io, input) => {
			io.error(`Error: unknown mcp subcommand '${input}'.`);
			io.error(FAMILY_USAGE.mcp);
		}),
	},
});

async function runLocalWorkspool(ctx: CliContext, dataDir: string, args: Record<string, string>) {
	let code = 0;
	const failed = await guarded(ctx.io, `workspool ${args.action}`, () => {
		using db = new Database(join(dataDir, "bound.db"), {
			create: false,
			readonly: args.action === "list",
		});
		db.run("PRAGMA busy_timeout = 5000");
		const result = runWorkspoolOperator(args, { db });
		code = result.exitCode;
		// A partial redrive still prints its per-row JSON on stdout for scripts;
		// the summary goes to stderr alongside the non-zero exit.
		if (code === 0 || result.stderr) ctx.io.log(result.stdout.trimEnd());
		if (result.stderr) ctx.io.error(result.stderr.trimEnd());
		else if (code !== 0) ctx.io.error(result.stdout.trimEnd());
	});
	exitWith(ctx, failed || code);
}

const workspoolRoutes = buildRouteMap({
	docs: { brief: "Inspect and recover this host's durable work queue" },
	routes: {
		list: buildCommand({
			docs: { brief: "List dead letters and stale work with payload previews" },
			parameters: {
				flags: {
					dataDir: dataDirFlag,
					staleMs: stringFlag("Staleness threshold in milliseconds", "ms"),
				},
			},
			async func(this: CliContext, { dataDir, staleMs }: DataDirFlags & { staleMs?: string }) {
				await runLocalWorkspool(this, dataDir, {
					action: "list",
					...(staleMs !== undefined && { "stale-ms": staleMs }),
				});
			},
		}),
		redrive: buildCommand({
			docs: { brief: "Retry a row by ID, or all dead letters of one kind" },
			parameters: {
				flags: {
					dataDir: dataDirFlag,
					id: stringFlag("Row ID", "id"),
					kind: stringFlag("Work kind", "kind"),
					allDeadLettered: booleanFlag("Retry all dead letters of the selected kind"),
				},
			},
			async func(
				this: CliContext,
				{
					dataDir,
					id,
					kind,
					allDeadLettered,
				}: DataDirFlags & { id?: string; kind?: string; allDeadLettered: boolean },
			) {
				await runLocalWorkspool(this, dataDir, {
					action: "redrive",
					id: id ?? "",
					kind: kind ?? "",
					"all-dead-lettered": String(allDeadLettered),
				});
			},
		}),
		purge: buildCommand({
			docs: { brief: "Permanently remove eligible rows" },
			parameters: {
				flags: {
					dataDir: dataDirFlag,
					kind: stringFlag("Restrict to this work kind", "kind"),
					olderThan: stringFlag("Minimum age in milliseconds", "ms"),
					deadLettered: booleanFlag("Remove dead letters only"),
					allUnclaimed: booleanFlag("Also remove eligible pending rows"),
					force: booleanFlag("Allow fresh and peer-targeted pending rows"),
				},
			},
			async func(
				this: CliContext,
				flags: DataDirFlags & {
					kind?: string;
					olderThan?: string;
					deadLettered: boolean;
					allUnclaimed: boolean;
					force: boolean;
				},
			) {
				await runLocalWorkspool(this, flags.dataDir, {
					action: "purge",
					...(flags.kind !== undefined && { kind: flags.kind }),
					...(flags.olderThan !== undefined && { "older-than": flags.olderThan }),
					"dead-lettered": String(flags.deadLettered),
					"all-unclaimed": String(flags.allUnclaimed),
					force: String(flags.force),
				});
			},
		}),
		[UNKNOWN_ROUTE]: unknownSubcommand({}, (io) => io.error(FAMILY_USAGE.workspool)),
	},
});

const app = buildApplication<CliContext>(
	buildRouteMap({
		docs: { brief: "Bound orchestrator management CLI" },
		routes: {
			"set-hub": setHubCommand,
			"set-persona": setPersonaCommand,
			"set-agent-name": setAgentNameCommand,
			stop: stopCommand,
			resume: resumeCommand,
			restore: restoreCommand,
			config: configRoutes,
			"sync-status": syncStatusCommand,
			"sync-recovery-reset": syncRecoveryResetCommand,
			"guest-layer": guestLayerRoutes,
			"consistency-check": consistencyCheckCommand,
			"sync-reconnect": syncReconnectCommand,
			"catalog-refresh": catalogRefreshCommand,
			effort: effortRoutes,
			drain: drainCommand,
			keygen: keygenCommand,
			pubkey: pubkeyCommand,
			skill: skillRoutes,
			credential: credentialRoutes,
			mcp: mcpRoutes,
			memory: memoryRoutes,
			webhook: webhookRoutes,
			check: checkRoutes,
			task: taskRoutes,
			db: dbRoutes,
			rollout: rolloutRoutes,
			workspool: workspoolRoutes,
		},
	}),
	{
		name: "boundctl",
		scanner: { caseStyle: "allow-kebab-for-camel" },
		documentation: { caseStyle: "convert-camel-to-kebab" },
		localization: cliText("boundctl"),
	},
);

/**
 * Real `boundctl` entry point. Parses argv (WITHOUT the leading `node`/`bun` +
 * script path — pass `process.argv.slice(2)`), dispatches to the matching
 * command, and RETURNS an exit code instead of calling `process.exit` inside
 * the tested path. The thin {@link boundctl.ts} launcher maps the return to
 * `process.exit`. The bare / `--help` / `-h` overview is the curated text
 * above; `boundctl <command> --help` is generated from the command definition.
 */
export async function main(args: string[], io: CliIO = defaultCliIO()): Promise<number> {
	const command = args[0];
	if (command === "--version" || command === "-V") {
		await loadBuildInfo();
		io.log(formatVersionLine("boundctl"));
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
	const familyUsage = missingSubcommandUsage(args);
	if (familyUsage) {
		io.error(familyUsage);
		return 1;
	}
	return runCliApp(app, args, io);
}

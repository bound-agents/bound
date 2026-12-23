/**
 * `bms-mcp`: manage BMS-jailed local MCP servers from `bms_bash` (#467).
 *
 * A BMS-jailed server is an MCP server program that runs inside the unkernel
 * BMS guest. Its files live under `/home/user/mcp-servers/<name>/` (synced
 * like any workspace file) and its registration lives in the replicated
 * `cluster_config['mcp.bms:<name>']` row, so `install` never touches host
 * config. Writing the row emits `changelog:written`, which drives the MCP
 * reload queue: the server connects (or disconnects) without a restart.
 */
import {
	clearMcpServerToggle,
	deleteClusterBmsMcpServer,
	getClusterBmsMcpServer,
	listClusterBmsMcpServers,
	listHostMcpInfo,
	upsertClusterBmsMcpServer,
} from "@bound/core";
import type { CommandContext, CommandDefinition, CommandResult } from "@bound/sandbox";
import {
	bmsMcpRuntimeInputSchema,
	type ClusterBmsMcpServer,
	type ClusterBmsMcpServerStatus,
	clusterBmsMcpServerSchema,
	clusterRemoteMcpNameSchema,
	defaultBmsMcpCwd,
	isBuiltinMcpServerName,
	reservedMcpServerNameMessage,
	toClusterBmsMcpMetadata,
} from "@bound/shared";
import { getBmsMcpDiagnostics, resetBmsMcpDiagnostics } from "./bms-mcp-diagnostics";

const USAGE = `Usage:
  bms-mcp install <name> --command <cmd> [--args <json-array> | --args <a> --args <b>]
                  [--cwd <path>] [--network deny|allow] [--env KEY=VAL ...]
                  [--runtimes bun,node,...]
                  [--allow_tools <json-array>] [--confirm <json-array>]
  bms-mcp list
  bms-mcp inspect <name>
  bms-mcp remove <name>

Installs an MCP server that runs inside this BMS guest. Put the server's files
under /home/user/mcp-servers/<name>/ (the default working directory; install
creates it when missing). The registration replicates cluster-wide; every
host starts the server on demand in its own guest. Network defaults to deny.
--runtimes (bun, node, uv, claude, opencode, fx) are installed once per host
into the server VM's persistent root before its first start; a command that
names one (bun, node, npx, ...) declares it implicitly.`;

function ok(stdout: string): CommandResult {
	return { stdout: stdout.endsWith("\n") ? stdout : `${stdout}\n`, stderr: "", exitCode: 0 };
}

function fail(message: string, exitCode = 1): CommandResult {
	return { stdout: "", stderr: `bms-mcp: ${message}\n`, exitCode };
}

/**
 * A flag passed once arrives as its raw value, which may itself be a JSON
 * array; a repeated flag arrives as every value (`ctx.repeatedFlags`).
 * Returns null on a non-string entry.
 */
export function parseListFlag(
	value: string | readonly string[] | undefined,
): string[] | null | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		// A repeated flag whose own values were JSON arrays: flatten one level.
		const out: string[] = [];
		for (const item of value) {
			const nested = item.trim().startsWith("[") ? parseListFlag(item) : [item];
			if (!nested) return null;
			out.push(...nested);
		}
		return out;
	}
	const trimmed = value.trim();
	if (trimmed.startsWith("[")) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			return [value];
		}
		if (!Array.isArray(parsed)) return null;
		// A repeated flag whose own values were JSON arrays: flatten one level.
		const out: string[] = [];
		for (const item of parsed) {
			if (typeof item === "string") {
				const nested = item.trim().startsWith("[") ? parseListFlag(item) : [item];
				if (!nested) return null;
				out.push(...nested);
			} else {
				return null;
			}
		}
		return out;
	}
	return [value];
}

/** `KEY=VAL` pairs (repeated flags or a JSON object) into an env map. */
export function parseEnvFlag(
	value: string | readonly string[] | undefined,
): Record<string, string> | null | undefined {
	if (value === undefined) return undefined;
	const trimmed = typeof value === "string" ? value.trim() : "";
	if (trimmed.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
			const env: Record<string, string> = {};
			for (const [k, v] of Object.entries(parsed)) {
				if (typeof v !== "string") return null;
				env[k] = v;
			}
			return env;
		} catch {
			return null;
		}
	}
	const pairs = parseListFlag(value);
	if (!pairs) return null;
	const env: Record<string, string> = {};
	for (const pair of pairs) {
		const at = pair.indexOf("=");
		if (at <= 0) return null;
		env[pair.slice(0, at)] = pair.slice(at + 1);
	}
	return env;
}

function connectionOf(ctx: CommandContext, name: string): ClusterBmsMcpServerStatus["connection"] {
	const client = ctx.mcpClients?.get(name) as
		{ isConnected?: () => boolean; isParked?: () => boolean } | undefined;
	if (!client || typeof client.isConnected !== "function")
		return ctx.mcpClients ? "disconnected" : "unknown";
	if (client.isParked?.()) return "idle";
	return client.isConnected() ? "connected" : "disconnected";
}

function toolsOf(ctx: CommandContext, name: string): string[] {
	for (const host of listHostMcpInfo(ctx.db)) {
		if (host.site_id !== ctx.siteId) continue;
		try {
			const caps = JSON.parse(host.mcp_capabilities ?? "{}") as Record<
				string,
				{ tools?: Array<{ name?: unknown }> }
			>;
			const tools = caps[name]?.tools;
			if (Array.isArray(tools)) {
				return tools
					.map((t) => t?.name)
					.filter((t): t is string => typeof t === "string")
					.sort();
			}
		} catch {
			// Malformed inventory: no tools to report.
		}
	}
	return [];
}

async function directoryExists(ctx: CommandContext, path: string): Promise<boolean | null> {
	if (!ctx.fs) return null;
	try {
		return (await ctx.fs.stat(path)).isDirectory;
	} catch {
		return false;
	}
}

/** Config + this host's live status for one server. */
export async function inspectBmsMcpServer(
	ctx: CommandContext,
	name: string,
): Promise<ClusterBmsMcpServerStatus | null> {
	const entry = getClusterBmsMcpServer(ctx.db, name);
	if (!entry) return null;
	const meta = toClusterBmsMcpMetadata(entry.server, entry.modified_at);
	const diag = getBmsMcpDiagnostics(name);
	return {
		...meta,
		directory_exists: await directoryExists(ctx, meta.cwd),
		connection: connectionOf(ctx, name),
		tools: toolsOf(ctx, name),
		last_error: diag?.last_error ?? null,
		last_error_at: diag?.last_error_at ?? null,
		last_exit: diag?.last_exit ?? null,
		stderr_tail: diag?.stderr_tail ?? [],
	};
}

async function install(args: Record<string, string>, ctx: CommandContext): Promise<CommandResult> {
	const name = args.name;
	if (!name || !clusterRemoteMcpNameSchema.safeParse(name).success) {
		return fail("install needs a valid <name> (letters, digits, '.', '_', '-')", 2);
	}
	if (isBuiltinMcpServerName(name)) {
		return fail(reservedMcpServerNameMessage(name), 2);
	}
	if (!args.command) return fail("install needs --command <cmd>", 2);
	const flag = (key: string) => ctx.repeatedFlags?.[key] ?? args[key];
	const argv = parseListFlag(flag("args"));
	if (argv === null) return fail("--args must be a JSON array of strings or repeated flags", 2);
	const env = parseEnvFlag(flag("env"));
	if (env === null) return fail("--env must be KEY=VAL (repeatable) or a JSON object", 2);
	const allowTools = parseListFlag(flag("allow_tools"));
	if (allowTools === null) return fail("--allow_tools must be a JSON array of strings", 2);
	const confirm = parseListFlag(flag("confirm"));
	if (confirm === null) return fail("--confirm must be a JSON array of strings", 2);
	if (args.network !== undefined && args.network !== "deny" && args.network !== "allow") {
		return fail("--network must be deny or allow", 2);
	}
	const runtimeList = parseListFlag(flag("runtimes"));
	const runtimes = bmsMcpRuntimeInputSchema.safeParse(runtimeList === undefined ? [] : runtimeList);
	if (!runtimes.success) {
		return fail(`invalid --runtimes: ${runtimes.error.issues[0]?.message}`, 2);
	}

	const candidate = {
		name,
		transport: "bms" as const,
		command: args.command,
		...(argv && argv.length > 0 && { args: argv }),
		...(args.cwd && { cwd: args.cwd }),
		...(env && Object.keys(env).length > 0 && { env }),
		...(allowTools && { allow_tools: allowTools }),
		...(confirm && { confirm }),
		...(args.log_level && { log_level: args.log_level }),
		...(args.network && { network: args.network }),
		...(runtimes.data.length > 0 && { runtimes: runtimes.data }),
	};
	const parsed = clusterBmsMcpServerSchema.safeParse(candidate);
	if (!parsed.success) {
		const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`);
		return fail(`invalid server config: ${issues.join("; ")}`, 2);
	}
	const server: ClusterBmsMcpServer = parsed.data;
	const cwd = server.cwd ?? defaultBmsMcpCwd(name);

	if (ctx.fs) {
		const exists = await directoryExists(ctx, cwd);
		if (!exists) {
			if (server.cwd) return fail(`working directory ${cwd} does not exist`);
			try {
				await ctx.fs.mkdir(cwd, { recursive: true });
			} catch (error) {
				return fail(
					`cannot create ${cwd}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}

	const existed = getClusterBmsMcpServer(ctx.db, name) !== null;
	upsertClusterBmsMcpServer(ctx.db, server, ctx.siteId);
	return ok(
		[
			`${existed ? "updated" : "installed"} BMS MCP server "${name}"`,
			`  command: ${[server.command, ...(server.args ?? [])].join(" ")}`,
			`  cwd: ${cwd}`,
			`  network: ${server.network ?? "deny"}`,
			...(server.runtimes ? [`  runtimes: ${server.runtimes.join(", ")}`] : []),
			"The MCP reload picks it up; it starts on first use.",
		].join("\n"),
	);
}

function list(ctx: CommandContext): CommandResult {
	const entries = listClusterBmsMcpServers(ctx.db);
	if (entries.length === 0) return ok("no BMS MCP servers installed");
	const lines = entries.map(({ server, modified_at }) => {
		const meta = toClusterBmsMcpMetadata(server, modified_at);
		const connection = connectionOf(ctx, meta.name);
		const lastError =
			connection === "connected" ? null : getBmsMcpDiagnostics(meta.name)?.last_error;
		return `${meta.name}\t${connection}\tnetwork=${meta.network}\t${[meta.command, ...meta.args].join(" ")}\t(${meta.cwd})${lastError ? `\tlast error: ${lastError}` : ""}`;
	});
	return ok(lines.join("\n"));
}

async function inspect(args: Record<string, string>, ctx: CommandContext): Promise<CommandResult> {
	if (!args.name) return fail("inspect needs <name>", 2);
	const status = await inspectBmsMcpServer(ctx, args.name);
	if (!status) return fail(`no BMS MCP server named "${args.name}"`);
	return ok(JSON.stringify(status, null, 2));
}

async function remove(args: Record<string, string>, ctx: CommandContext): Promise<CommandResult> {
	if (!args.name) return fail("remove needs <name>", 2);
	if (!deleteClusterBmsMcpServer(ctx.db, args.name, ctx.siteId)) {
		return fail(`no BMS MCP server named "${args.name}"`);
	}
	// The server is gone, so its on/off toggle is orphaned state (#557).
	clearMcpServerToggle(ctx.db, args.name, ctx.siteId);
	resetBmsMcpDiagnostics(args.name);
	return ok(
		`removed BMS MCP server "${args.name}"; the MCP reload disconnects it. Its files stay in ${defaultBmsMcpCwd(args.name)}.`,
	);
}

export function createBmsMcpCommand(): CommandDefinition {
	return {
		name: "bms-mcp",
		description: "Install, list, inspect, and remove MCP servers jailed in the BMS guest",
		helpText: USAGE,
		preserveRepeatedFlags: true,
		args: [
			{ name: "action", required: true, description: "install | list | inspect | remove" },
			{ name: "name", required: false, description: "Server name" },
			{ name: "command", required: false, description: "Program to run (install)" },
			{ name: "args", required: false, description: "Program arguments (install)" },
			{ name: "cwd", required: false, description: "Guest working directory (install)" },
			{ name: "network", required: false, description: "deny | allow (install)" },
			{ name: "env", required: false, description: "KEY=VAL environment (install)" },
			{
				name: "runtimes",
				required: false,
				description: "Runtimes installed persistently before the first start (install)",
			},
			{ name: "allow_tools", required: false, description: "Tool allowlist (install)" },
			{ name: "confirm", required: false, description: "Tools that need confirmation (install)" },
			{ name: "log_level", required: false, description: "MCP logging level (install)" },
		],
		handler: async (args, ctx) => {
			switch (args.action) {
				case "install":
					return install(args, ctx);
				case "list":
					return list(ctx);
				case "inspect":
					return inspect(args, ctx);
				case "remove":
					return remove(args, ctx);
				default:
					return fail(`unknown action "${args.action ?? ""}"\n${USAGE}`, 2);
			}
		},
	};
}

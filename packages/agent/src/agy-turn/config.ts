/**
 * The harness configuration Bound writes before every harness start
 * (2026-12-29-antigravity-external-turns.md R-ET23, R-ET116 to R-ET122,
 * R-ET130 to R-ET132, R-ET135).
 *
 * Every file Bound writes lives in the layer's `gemini-config` directory outside
 * the overlay, which the namespace binds read-only at {@link AGY_CONFIG_DIR}
 * (where the harness discovers rules and skills) and at {@link AGY_RUN_CONFIG_DIR}
 * under the read-only `/run` (R-ET121). The settings, the hook, and its check
 * are named by their `/run` paths, so renaming the writable `~/.gemini` cannot
 * swap them out. The files are the settings
 * (permission rules, the `PreToolUse` hook, feedback surveys off), the hook and
 * its check, the bridge's MCP configuration with a new token, and the rules and
 * skills the caller adds. The permission rules and the hook enforce one list,
 * because the rules do not cover every built-in tool (R-ET118); both follow the
 * same decision as the ACP permission answer (`decideToolPermission`).
 *
 * {@link writeAgyHarnessConfig} first runs {@link agyHarnessCleanupScript},
 * which empties the configuration directory (keeping the directory itself, so
 * a live namespace's bind of it stays valid for a replacement harness, R-ET163)
 * and removes every other place in
 * `~/.gemini` the harness loads rules, hooks, skills, plugins, or MCP servers
 * from, so nothing Bound did not write survives into the start (R-ET122). The
 * login and the sessions stay. Like login staging, it runs while no command of
 * the thread's namespace is live: the link checks and the deletes are not
 * atomic against a process inside the layer.
 */
import type { ToolDefinition } from "@bound/llm";
import { agyHarnessSettings, BRIDGE_ENTRY_POINTS, TASK_CONTROL_TOOLS } from "@bound/llm";
import type { UnkernelExecResult } from "@bound/sandbox";
import { filterBridgeTools } from "../agy-bridge/bridge";
import { buildBridgeMcpConfig, generateBridgeToken } from "../agy-bridge/config";
import type { AgyLayerFile } from "../agy-guest/guest";
import {
	AGY_HARNESS_CONFIG_DIR,
	AGY_RUN_CONFIG_DIR,
	type AgyLayerPaths,
	agyWriteLayerFileScript,
	assertAgyLayerFilePath,
} from "../agy-guest/namespace";

const GEMINI = "/root/.gemini";
/** Where the harness discovers Bound's rules and skills. */
export const AGY_CONFIG_DIR = AGY_HARNESS_CONFIG_DIR;
/** Named by path in the harness argv and settings: under the read-only `/run` (R-ET121). */
export const AGY_SETTINGS_PATH = `${AGY_RUN_CONFIG_DIR}/settings.json`;
export const AGY_MCP_CONFIG_PATH = `${AGY_CONFIG_DIR}/mcp_config.json`;
export const AGY_HOOK_PATH = `${AGY_RUN_CONFIG_DIR}/hooks/bound-pre-tool-use.sh`;
export const AGY_HOOK_CHECK_PATH = `${AGY_RUN_CONFIG_DIR}/hooks/bound-tool-check.sh`;
const AGY_RULES_DIR = `${AGY_CONFIG_DIR}/rules`;
const AGY_SKILLS_DIR = `${AGY_CONFIG_DIR}/skills`;

/** The harness's limit for the hook; the check's own is shorter (R-ET119). */
export const AGY_HOOK_TIMEOUT_SECONDS = 10;
export const AGY_HOOK_CHECK_TIMEOUT_SECONDS = 5;

/** Built-in command and file tools, allowed only when the loop has `bms_bash` (R-ET116). */
const COMMAND_AND_FILE_TOOLS: readonly string[] = [
	"run_command",
	"command_status",
	"send_command_input",
	"read_terminal",
	"list_dir",
	"find_by_name",
	"grep_search",
	"view_file_outline",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
];
/** Reads, allowed always; without `bms_bash` the permission rules keep them to the harness's own directories. */
const READ_TOOLS: readonly string[] = ["view_file"];

/** URL tools, denied in every loop (R-ET117). */
const URL_RULES: readonly string[] = ["read_url(*)", "execute_url(*)", "download_url(*)"];

/**
 * Places in the layer's `~/.gemini` that the harness loads rules, hooks,
 * skills, plugins, or MCP servers from (R-ET122). Not `config`: the namespace
 * covers it with Bound's read-only bind, and a live namespace's mount sits on
 * it while a replacement harness's cleanup runs (R-ET163).
 */
const FOREIGN_CONFIG_ENTRIES: readonly string[] = [
	"hooks",
	"plugins",
	"extensions",
	"skills",
	"rules",
	"agents",
	"settings.json",
	"mcp_config.json",
	"GEMINI.md",
	"AGENTS.md",
];

const TOOL_NAME = /^[A-Za-z0-9_.-]+$/;

export interface AgyHarnessConfig {
	/** The start's bridge token (R-ET135); give the same one to its `AgyBridge`. */
	token: string;
	files: AgyLayerFile[];
	/** Extra `agy acp` arguments. */
	argv: string[];
	/** The ACP permission answer's context, the same decision as the rules and the hook. */
	policy: { hasBmsBash: boolean; harnessDirs: string[] };
	/** Built-in tool names the hook allows. */
	allowedTools: string[];
}

export interface AgyHarnessConfigInput {
	/** The tools of the loop the turn serves. */
	tools: readonly ToolDefinition[];
	/** Further rules files and skills, under `config/rules` or `config/skills` (R-ET89). */
	files?: readonly AgyLayerFile[];
	/** Directories of the harness's own tool schemas and task output, readable without `bms_bash` (R-ET116). */
	harnessDirs?: readonly string[];
	randomToken?: () => string;
}

function assertToolName(name: string): void {
	if (!TOOL_NAME.test(name)) throw new Error(`invalid harness tool name ${JSON.stringify(name)}`);
}

/**
 * The hook's check: reads the hook input and exits 0 only when its one
 * `tool_name` key names a listed tool. A name inside a JSON string is escaped
 * and never matches; a second `tool_name` key (for example nested in the
 * call's input) is ambiguous and denied.
 */
export function agyHookCheckScript(allowed: readonly string[]): string {
	for (const name of allowed) assertToolName(name);
	const arms =
		allowed.length === 0 ? "" : `\t${allowed.map((n) => `'${n}'`).join("|")}) exit 0 ;;\n`;
	return [
		"input=$(cat) || exit 1",
		`n=$(printf '%s' "$input" | grep -o '"tool_name"[[:space:]]*:' | wc -l | tr -d ' ')`,
		'[ "$n" = 1 ] || exit 1',
		`name=$(printf '%s' "$input" | tr -d '\\n' | sed -n 's/.*"tool_name"[[:space:]]*:[[:space:]]*"\\([A-Za-z0-9_.-]*\\)".*/\\1/p')`,
		'[ -n "$name" ] || exit 1',
		`case "$name" in\n${arms}esac`,
		"exit 1",
		"",
	].join("\n");
}

/**
 * The hook itself: runs the check under a time limit shorter than the
 * harness's and denies unless it exits 0, so a check that crashes, is
 * missing, or hangs blocks the tool (R-ET119).
 */
export function agyHookScript(opts: { checkPath: string; checkTimeoutSeconds: number }): string {
	if (!/^\/[A-Za-z0-9_./-]+$/.test(opts.checkPath)) throw new Error("invalid hook check path");
	if (!Number.isInteger(opts.checkTimeoutSeconds) || opts.checkTimeoutSeconds < 1) {
		throw new Error("invalid hook check time limit");
	}
	return [
		`input=$(timeout -s KILL ${opts.checkTimeoutSeconds} cat) || input=`,
		`if [ -f '${opts.checkPath}' ] && printf '%s' "$input" | timeout -s KILL ${opts.checkTimeoutSeconds} sh '${opts.checkPath}' >/dev/null 2>&1; then exit 0; fi`,
		`printf '%s\\n' '{"decision":"deny","reason":"Bound does not allow this tool in this turn"}'`,
		"exit 2",
		"",
	].join("\n");
}

/**
 * Empties Bound's configuration directory ({@link AgyLayerPaths.geminiConfig})
 * and removes every rules file, hook, skill, plugin, and MCP server the layer's
 * `~/.gemini` holds (R-ET122). The configuration directory itself stays, so a
 * running namespace's read-only bind of it shows the next start's files
 * (R-ET163). Fails on a link where `/root`, `~/.gemini`, or the configuration
 * directory should be, so it never deletes outside the layer.
 */
export function agyHarnessCleanupScript(paths: AgyLayerPaths): string {
	const root = `${paths.upper}/root`;
	const gemini = `${paths.upper}${GEMINI}`;
	const own = paths.geminiConfig;
	return [
		"set -eu",
		`for p in '${root}' '${gemini}' '${own}'; do [ -L "$p" ] && exit 3; done`,
		`mkdir -p '${own}'`,
		`find '${own}' -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +`,
		`[ -d '${gemini}' ] || exit 0`,
		`for e in ${FOREIGN_CONFIG_ENTRIES.map((e) => `'${e}'`).join(" ")}; do rm -rf -- '${gemini}'/"$e"; done`,
		"exit 0",
	].join("\n");
}

function assertExtraFile(file: AgyLayerFile, reserved: ReadonlySet<string>): void {
	assertAgyLayerFilePath(file.path);
	const underOwn =
		file.path.startsWith(`${AGY_RULES_DIR}/`) || file.path.startsWith(`${AGY_SKILLS_DIR}/`);
	if (!underOwn || reserved.has(file.path)) {
		throw new Error(
			`harness configuration file ${JSON.stringify(file.path)} is not a rules file or skill`,
		);
	}
}

/** The configuration of one harness start; a new bridge token each call (R-ET135). */
export function buildAgyHarnessConfig(input: AgyHarnessConfigInput): AgyHarnessConfig {
	const hasBmsBash = input.tools.some((t) => t.function.name === "bms_bash");
	const harnessDirs = [AGY_SKILLS_DIR, ...(input.harnessDirs ?? [])];
	const token = (input.randomToken ?? generateBridgeToken)();

	const allowedTools = [
		...BRIDGE_ENTRY_POINTS,
		...TASK_CONTROL_TOOLS,
		...READ_TOOLS,
		...(hasBmsBash ? COMMAND_AND_FILE_TOOLS : []),
	];
	const permissions = hasBmsBash
		? {
				allow: ["mcp(*)", "command(*)", "read_file(*)", "write_file(*)"],
				deny: [...URL_RULES],
			}
		: {
				allow: ["mcp(*)", ...harnessDirs.map((d) => `read_file(${d}/**)`)],
				deny: ["command(*)", "write_file(*)", ...URL_RULES],
			};
	const settings = {
		...agyHarnessSettings(permissions),
		hooks: {
			PreToolUse: [
				{
					matcher: "*",
					hooks: [
						{ type: "command", command: `sh ${AGY_HOOK_PATH}`, timeout: AGY_HOOK_TIMEOUT_SECONDS },
					],
				},
			],
		},
	};
	const offered = filterBridgeTools(input.tools).map((t) => t.function.name);
	const mcp = buildBridgeMcpConfig({ token, offeredTools: offered });

	const own: AgyLayerFile[] = [
		{ path: AGY_SETTINGS_PATH, content: JSON.stringify(settings, null, 2) },
		{
			path: AGY_HOOK_PATH,
			content: agyHookScript({
				checkPath: AGY_HOOK_CHECK_PATH,
				checkTimeoutSeconds: AGY_HOOK_CHECK_TIMEOUT_SECONDS,
			}),
		},
		{ path: AGY_HOOK_CHECK_PATH, content: agyHookCheckScript(allowedTools) },
		// Only the harness's namespace reads the token (R-ET135).
		{ path: AGY_MCP_CONFIG_PATH, content: JSON.stringify(mcp, null, 2), mode: "0400" },
	];
	const reserved = new Set(own.map((f) => f.path));
	const extra = (input.files ?? []).map((f) => {
		assertExtraFile(f, reserved);
		return { path: f.path, content: f.content, mode: "0444" as const };
	});
	return {
		token,
		files: [...own.map((f) => ({ mode: "0444" as const, ...f })), ...extra],
		argv: ["--settings", AGY_SETTINGS_PATH],
		policy: { hasBmsBash, harnessDirs },
		allowedTools,
	};
}

/** The slice of the guest executor the configuration needs: root-namespace commands. */
interface AgyConfigExec {
	exec(command: string, options?: { stdin?: string }): Promise<UnkernelExecResult>;
}

/**
 * Cleans the layer's harness configuration, then writes this start's
 * (R-ET120, R-ET122). Nothing is written when the cleanup fails. Errors name
 * the file, never its content.
 */
export async function writeAgyHarnessConfig(
	exec: AgyConfigExec,
	paths: AgyLayerPaths,
	config: AgyHarnessConfig,
): Promise<void> {
	const clean = await exec.exec(agyHarnessCleanupScript(paths));
	if (clean.exitCode !== 0) {
		throw new Error(`cleaning the harness configuration failed (exit ${clean.exitCode})`);
	}
	for (const file of config.files) {
		const result = await exec.exec(agyWriteLayerFileScript(paths, file.path, file.mode), {
			stdin: file.content,
		});
		if (result.exitCode !== 0) {
			throw new Error(`writing ${file.path} failed (exit ${result.exitCode})`);
		}
	}
}

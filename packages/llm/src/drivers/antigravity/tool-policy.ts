/**
 * Tool policy for the Antigravity harness (R-ET116, R-ET117).
 *
 * One pure decision is shared by every enforcement point: the ACP permission
 * answer in this package, and (in a later piece) the `PreToolUse` hook check
 * and the written permission rules (R-ET118, R-ET120). Anything not allowed
 * here is denied, so an unknown tool kind or name fails closed.
 */

import type { PermissionOption, RequestPermissionOutcome } from "@agentclientprotocol/sdk/unstable";

export type ToolDecision = "allow" | "deny";

/** What the decision needs to know about the loop the turn serves. */
export interface ToolPolicyContext {
	/** The loop has `bms_bash`, so built-in command and file tools stand in for it (R-ET116). */
	hasBmsBash: boolean;
	/**
	 * Absolute directories holding the harness's own skills, tool schemas and
	 * task output. Reads inside them are allowed without `bms_bash` (R-ET116).
	 */
	harnessDirs?: readonly string[];
}

/**
 * A harness tool call as the harness reports it: a non-standard `name`, the
 * ACP `kind`, and every path the call names (its locations and path inputs).
 */
export interface HarnessToolIdentity {
	name: string | null;
	kind: string | null;
	paths?: readonly string[];
}

/**
 * Harness entry points into MCP servers. R-ET122 leaves Bound's bridge as the
 * only MCP server, and the bridge applies the caller's own tool list and read
 * scope (R-ET116, R-ET127), so these are always allowed. The bridge's dispatcher
 * stores these calls' rows itself, so the built-in call recorder only guards
 * them (R-ET123, R-ET124).
 */
export const BRIDGE_ENTRY_POINTS: ReadonlySet<string> = new Set([
	"call_mcp_tool",
	"list_resources",
	"read_resource",
]);

/**
 * Timer and background-task control (R-ET117). Recorded agy traffic names the
 * timer `schedule` (ACP kind `other`) and task control `manage_task`.
 */
export const TASK_CONTROL_TOOLS: ReadonlySet<string> = new Set(["manage_task", "schedule"]);

/**
 * ACP kinds treated as command and file tools under R-ET116. `search`,
 * `delete` and `move` act on the same shared directories as `read` and
 * `edit`, and `bms_bash` can already do all of them, so they share the gate.
 */
const COMMAND_AND_FILE_KINDS: ReadonlySet<string> = new Set([
	"read",
	"edit",
	"delete",
	"move",
	"search",
	"execute",
]);

/** An absolute POSIX path with no `.`, `..` or empty segments. */
function isPlainAbsolute(path: string): boolean {
	if (!path.startsWith("/") || path.includes("\0")) return false;
	const segments = path.split("/").slice(1);
	if (segments.length > 0 && segments[segments.length - 1] === "") segments.pop();
	return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function insideDir(path: string, dir: string): boolean {
	if (!isPlainAbsolute(dir)) return false;
	const root = dir.replace(/\/+$/, "");
	if (root === "") return false;
	const target = path.replace(/\/+$/, "");
	return target === root || target.startsWith(`${root}/`);
}

/** Every path is plain, absolute and inside one of the harness directories; none means no. */
function readsOnlyHarnessDirs(
	paths: readonly string[] | undefined,
	dirs: readonly string[],
): boolean {
	if (!paths || paths.length === 0 || dirs.length === 0) return false;
	return paths.every((path) => isPlainAbsolute(path) && dirs.some((dir) => insideDir(path, dir)));
}

/**
 * Decides whether a built-in harness tool call may run. `fetch` (web access),
 * `think`, `switch_mode`, `other` (except task control) and anything unknown
 * are denied (R-ET117).
 */
export function decideToolPermission(
	call: HarnessToolIdentity,
	context: ToolPolicyContext,
): ToolDecision {
	if (
		call.name !== null &&
		(BRIDGE_ENTRY_POINTS.has(call.name) || TASK_CONTROL_TOOLS.has(call.name))
	) {
		return "allow";
	}
	if (call.kind !== null && COMMAND_AND_FILE_KINDS.has(call.kind)) {
		if (context.hasBmsBash) return "allow";
		if (call.kind === "read" && readsOnlyHarnessDirs(call.paths, context.harnessDirs ?? []))
			return "allow";
		return "deny";
	}
	return "deny";
}

/**
 * Maps a decision onto the options the harness offered. Only one-shot options
 * are chosen: an `*_always` answer would persist past the current loop's tool
 * list. An allow with no `allow_once` option falls back to denial.
 */
export function permissionOutcome(
	decision: ToolDecision,
	options: readonly PermissionOption[],
): RequestPermissionOutcome {
	if (decision === "allow") {
		const allow = options.find((option) => option.kind === "allow_once");
		if (allow) return { outcome: "selected", optionId: allow.optionId };
	}
	const reject = options.find((option) => option.kind === "reject_once");
	return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
}

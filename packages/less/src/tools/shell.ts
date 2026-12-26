import { existsSync } from "node:fs";
import {
	isShellToolName as isSharedShellToolName,
	SHELL_TOOL_NAME,
	type ShellKind,
} from "@bound/shared";

/**
 * Extract the final path segment, splitting on both POSIX (`/`) and Windows
 * (`\`) separators. `node:path`'s `basename` is platform-specific (POSIX-only
 * on non-Windows hosts), so it cannot classify a Windows shell path when
 * boundless itself runs on macOS/Linux. This handles both regardless of host.
 */
function shellBasename(shellPath: string): string {
	const segments = shellPath.split(/[/\\]/);
	return segments[segments.length - 1] ?? shellPath;
}

/**
 * A resolved shell for the boundless shell tool. The shell determines the
 * subprocess invocation (`command` + `execFlag`) and the `kind` reported by
 * `boundless_shell_info` and the satellite roster. The LLM-facing name is
 * always `boundless_shell` (#806): each satellite runs it with its own shell,
 * so `target` reaches any satellite regardless of the caller's shell.
 */
export interface ResolvedShell {
	/** Executable to spawn (bare name resolved on PATH, or an absolute path). */
	command: string;
	/** Flag that introduces the command string: `-c`, `/c`, or `-Command`. */
	execFlag: string;
	/** LLM-facing tool name: always `boundless_shell`. */
	toolName: string;
	/** Human-readable shell description for the tool's `description` field. */
	label: string;
	/** Shell family: picks the complexity parser and highlighter. */
	kind: ShellKind;
}

/** Injectable dependencies so platform/PATH behavior is testable off-Windows. */
export interface ShellResolverDeps {
	/** Defaults to `process.platform`. */
	platform?: NodeJS.Platform;
	/** Resolves a bare command name on PATH; defaults to `Bun.which`. */
	which?: (command: string) => string | null;
	/** Checks whether a path exists; defaults to `node:fs` `existsSync`. */
	exists?: (path: string) => boolean;
	/** Defaults to `process.env`. */
	env?: NodeJS.ProcessEnv;
}

/**
 * Classify a shell executable (path or bare name) into a {@link ResolvedShell}.
 * The family is derived from the basename, lowercased and with a trailing
 * `.exe` stripped:
 *   - `cmd`                  → `/c`,       kind `cmd`
 *   - `powershell` | `pwsh`  → `-Command`, kind `powershell`
 *   - everything else        → `-c`,       kind `posix` (POSIX `-c` semantics)
 */
function classifyShell(shellPath: string): ResolvedShell {
	const base = shellBasename(shellPath)
		.toLowerCase()
		.replace(/\.exe$/, "");
	if (base === "cmd") {
		return {
			command: shellPath,
			execFlag: "/c",
			toolName: SHELL_TOOL_NAME,
			label: "Windows Command Prompt (cmd.exe)",
			kind: "cmd",
		};
	}
	if (base === "powershell" || base === "pwsh") {
		return {
			command: shellPath,
			execFlag: "-Command",
			toolName: SHELL_TOOL_NAME,
			label: "PowerShell",
			kind: "powershell",
		};
	}
	return {
		command: shellPath,
		execFlag: "-c",
		toolName: SHELL_TOOL_NAME,
		label: `POSIX shell (${base})`,
		kind: "posix",
	};
}

/**
 * Whether a tool name is the boundless shell tool: `boundless_shell`, or a
 * retired per-platform name (`boundless_bash` / `boundless_pwsh` /
 * `boundless_cmd`) that persisted history may still carry. Display and ACP
 * mapping use it; dispatch only ever sees `boundless_shell`.
 */
export function isShellToolName(toolName: string): boolean {
	return isSharedShellToolName(toolName);
}

/** The daemon's sandbox shell (`bms_bash`), which runs server-side. */
const DAEMON_SHELL_TOOL_NAME = "bms_bash";

/** Whether a tool name is the daemon-run shell, which this host never executes. */
export function isDaemonShellToolName(toolName: string): boolean {
	return toolName === DAEMON_SHELL_TOOL_NAME;
}

/**
 * Whether a tool name gets a live shell card (#655): the boundless shell, or
 * the daemon's `bms_bash`. Display only — {@link isShellToolName} stays
 * anchored on `boundless_` because it also selects the local executor.
 */
export function isLiveShellToolName(toolName: string): boolean {
	return isShellToolName(toolName) || isDaemonShellToolName(toolName);
}

/**
 * Resolve a shell executable on the host: a path (containing a separator) is
 * checked for existence directly; a bare name is resolved on PATH. Returns the
 * resolved reference (the original string) or `null` if not found.
 */
function resolveExecutable(
	shell: string,
	which: (command: string) => string | null,
	exists: (path: string) => boolean,
): string | null {
	if (shell.includes("/") || shell.includes("\\")) {
		return exists(shell) ? shell : null;
	}
	return which(shell) ? shell : null;
}

/**
 * Resolve the shell for the boundless bash-family tool.
 *
 * With an explicit `override` (from `config.json`'s `shell` field), the shell is
 * validated for existence and a missing shell throws — a fatal error at attach
 * time, surfaced to the operator rather than silently falling back.
 *
 * With no override, the shell is auto-detected:
 *   - non-Windows → POSIX `sh` (preserves historical behavior exactly)
 *   - Windows     → PowerShell if present (pwsh, then legacy powershell.exe),
 *                   else `%COMSPEC%` / `cmd.exe`
 */
export function resolveShell(
	override: string | undefined,
	deps: ShellResolverDeps = {},
): ResolvedShell {
	const platform = deps.platform ?? process.platform;
	const which = deps.which ?? ((c: string) => Bun.which(c));
	const exists = deps.exists ?? existsSync;
	const env = deps.env ?? process.env;

	if (override !== undefined && override !== "") {
		if (!resolveExecutable(override, which, exists)) {
			throw new Error(
				`boundless: configured shell '${override}' was not found on this system. Set a valid shell path or executable name in config.json's "shell" field, or remove it to auto-detect.`,
			);
		}
		return classifyShell(override);
	}

	if (platform === "win32") {
		const pwsh = which("pwsh") ?? which("powershell.exe") ?? which("powershell");
		if (pwsh) {
			return classifyShell(pwsh);
		}
		return classifyShell(env.COMSPEC ?? "cmd.exe");
	}

	return classifyShell("sh");
}

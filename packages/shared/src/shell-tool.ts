/**
 * The boundless shell tool's names (#806). Every satellite registers one
 * `boundless_shell` and runs it with its own shell, so a thread attached to a
 * POSIX satellite can `target` a Windows one with the same tool.
 *
 * Dependency-free so the web SPA can import it through `./shell-output`.
 */

/** The one shell tool every satellite registers. */
export const SHELL_TOOL_NAME = "boundless_shell";

/** Reports the target satellite's shell facts without running a command. */
export const SHELL_INFO_TOOL_NAME = "boundless_shell_info";

/** Shell family a satellite runs `boundless_shell` with. */
export type ShellKind = "posix" | "powershell" | "cmd";

const SHELL_KINDS: ReadonlySet<string> = new Set<ShellKind>(["posix", "powershell", "cmd"]);

/**
 * Retired per-platform shell tool names and the shell each ran. Display and
 * history only: persisted rows that name them still render and replay, but no
 * satellite advertises them and no call dispatches to them.
 */
export const LEGACY_SHELL_TOOL_NAMES: Readonly<Record<string, ShellKind>> = {
	boundless_bash: "posix",
	boundless_sh: "posix",
	boundless_zsh: "posix",
	boundless_pwsh: "powershell",
	boundless_powershell: "powershell",
	boundless_cmd: "cmd",
};

/** The shell kind a retired shell tool name ran, or undefined for any other name. */
export function legacyShellKind(toolName: string): ShellKind | undefined {
	return Object.hasOwn(LEGACY_SHELL_TOOL_NAMES, toolName)
		? LEGACY_SHELL_TOOL_NAMES[toolName]
		: undefined;
}

/** True for `boundless_shell` and for the retired names history may still carry. */
export function isShellToolName(toolName: string): boolean {
	return toolName === SHELL_TOOL_NAME || legacyShellKind(toolName) !== undefined;
}

/**
 * A satellite's shell kind from its synced descriptor. Accepts a kind, or the
 * retired tool name a pre-#806 client sent in `satellite.shell`.
 */
export function normalizeShellKind(raw: unknown): ShellKind | undefined {
	if (typeof raw !== "string") return undefined;
	if (SHELL_KINDS.has(raw)) return raw as ShellKind;
	return legacyShellKind(raw);
}

/** Highlighter language for a shell kind's command strings. */
export function shellKindLang(kind: ShellKind): "bash" | "powershell" | "bat" {
	if (kind === "powershell") return "powershell";
	if (kind === "cmd") return "bat";
	return "bash";
}

/**
 * The error a call to a retired shell tool name gets: it names the rename
 * instead of reporting a missing tool or session. Undefined for other names.
 */
export function describeRetiredShellTool(toolName: string): string | undefined {
	if (legacyShellKind(toolName) === undefined) return undefined;
	return `${toolName} was renamed ${SHELL_TOOL_NAME}: one tool runs each satellite's own shell (bash/sh, PowerShell, or cmd), chosen by target. Call ${SHELL_TOOL_NAME} with the same arguments, or ${SHELL_INFO_TOOL_NAME} to see which shell a satellite runs.`;
}

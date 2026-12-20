import { arch, platform, release } from "node:os";
import { SHELL_INFO_TOOL_NAME, type ShellKind } from "@bound/shared";
import { formatProvenance } from "./provenance";
import type { ResolvedSandboxConfig } from "./sandbox-policy";
import type { ResolvedShell } from "./shell";
import type { ToolHandler } from "./types";

/** The shell facts `boundless_shell_info` reports for one satellite (#806). */
export interface ShellInfo {
	kind: ShellKind;
	/** Resolved executable path, or the configured name when PATH lookup fails. */
	path: string;
	/** e.g. "bash 5.2.37", "PowerShell 7.4.6 (Core)", "cmd 10.0.26100.2605"; null when the probe failed. */
	version: string | null;
	os: string;
	osRelease: string;
	arch: string;
	sandbox: {
		/** `off`, or the confinement backend: `seatbelt`, `bubblewrap`, `appcontainer-lowbox`. */
		mode: "off" | "seatbelt" | "bubblewrap" | "appcontainer-lowbox";
		network?: string;
		onUnavailable?: string;
		profile?: string;
	};
}

/** Runs a probe command; returns stdout, or null on any failure. Injectable for tests. */
type ShellProbeRunner = (argv: string[]) => Promise<string | null>;

const PROBE_TIMEOUT_MS = 10_000;

const defaultRunner: ShellProbeRunner = async (argv) => {
	try {
		const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
		const timer = setTimeout(() => proc.kill(), PROBE_TIMEOUT_MS);
		const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		clearTimeout(timer);
		return code === 0 ? out : null;
	} catch {
		return null;
	}
};

/** The version probe argv and parser for each shell kind. */
function versionProbe(shell: ResolvedShell): {
	argv: string[];
	parse: (out: string) => string | null;
} {
	if (shell.kind === "powershell") {
		return {
			argv: [
				shell.command,
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"Write-Output ('{0} {1}' -f $PSVersionTable.PSEdition, $PSVersionTable.PSVersion)",
			],
			parse: (out) => {
				const m = /^(\w+)\s+(\S+)/.exec(out.trim());
				if (!m) return null;
				const edition = m[1] === "Desktop" ? "Windows PowerShell" : "PowerShell";
				return `${edition} ${m[2]} (${m[1]})`;
			},
		};
	}
	if (shell.kind === "cmd") {
		return {
			argv: [shell.command, "/d", "/c", "ver"],
			parse: (out) => {
				const m = /Version\s+([\d.]+)/i.exec(out);
				return m ? `cmd ${m[1]}` : null;
			},
		};
	}
	return {
		argv: [
			shell.command,
			"-c",
			'if [ -n "$BASH_VERSION" ]; then echo "bash $BASH_VERSION"; elif [ -n "$ZSH_VERSION" ]; then echo "zsh $ZSH_VERSION"; else echo sh; fi',
		],
		parse: (out) => {
			const line = out.trim().split("\n")[0]?.trim() ?? "";
			if (!line) return null;
			// "bash 5.2.37(1)-release" -> "bash 5.2.37"
			return line.replace(/\(\d+\)-\w+$/, "");
		},
	};
}

function sandboxFacts(sandbox: ResolvedSandboxConfig, os: string): ShellInfo["sandbox"] {
	if (!sandbox.enabled) return { mode: "off" };
	const mode = os === "win32" ? "appcontainer-lowbox" : os === "darwin" ? "seatbelt" : "bubblewrap";
	return {
		mode,
		network: sandbox.network,
		onUnavailable: sandbox.onUnavailable,
		profile: sandbox.profile ?? "default",
	};
}

export interface ShellInfoProbeDeps {
	run?: ShellProbeRunner;
	which?: (command: string) => string | null;
	os?: string;
	osRelease?: string;
	arch?: string;
}

/**
 * Probe the satellite's shell once and cache it for the process lifetime: the
 * shell executable never changes after startup, so `boundless_shell_info` must
 * not spawn a shell per call. Only the sandbox mode is read per call, because
 * `/sandbox` can change it mid-session.
 */
export function createShellInfoProbe(
	shell: ResolvedShell,
	deps: ShellInfoProbeDeps = {},
): (sandbox: ResolvedSandboxConfig) => Promise<ShellInfo> {
	const run = deps.run ?? defaultRunner;
	const which = deps.which ?? ((c: string) => Bun.which(c));
	const os = deps.os ?? platform();
	let cached: Promise<Omit<ShellInfo, "sandbox">> | undefined;
	const probe = async (): Promise<Omit<ShellInfo, "sandbox">> => {
		const { argv, parse } = versionProbe(shell);
		const out = await run(argv);
		return {
			kind: shell.kind,
			path: which(shell.command) ?? shell.command,
			version: out === null ? null : parse(out),
			os,
			osRelease: deps.osRelease ?? release(),
			arch: deps.arch ?? arch(),
		};
	};
	return async (sandbox) => {
		cached ??= probe();
		return { ...(await cached), sandbox: sandboxFacts(sandbox, os) };
	};
}

export function createShellInfoTool(
	hostname: string,
	probe: (sandbox: ResolvedSandboxConfig) => Promise<ShellInfo>,
	sandbox: ResolvedSandboxConfig,
): ToolHandler {
	return async (_args, _signal, cwd, context) => {
		const info = await probe(context?.sandbox ?? sandbox);
		return {
			content: [
				formatProvenance(hostname, cwd, SHELL_INFO_TOOL_NAME),
				{ type: "text", text: JSON.stringify(info, null, 2) },
			],
		};
	};
}

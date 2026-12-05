import type { MountableFs } from "just-bash";
import { Bash, type BashExecResult, type CustomCommand, type ExecOptions } from "just-bash";
import type { CommandContext, CommandDefinition } from "./commands";
import {
	type MemoryThresholdResult,
	MemoryTracker,
	wrapWithMemoryTracking,
} from "./memory-tracker";
import { materializeSandboxRuntime } from "./runtime/materialize";
import {
	createUnkernelExecutor,
	type UnkernelExecutor,
	type UnkernelExecutorOptions,
} from "./unkernel/executor";
import { UrlFilter } from "./url-filter";

/**
 * Which Linux executor accompanies the just-bash shell. `"just-bash"` (the
 * default) adds none; `"unkernel"` opts in to the experimental unkernel guest
 * on `Sandbox.linuxExecutor`. just-bash keeps serving `bash` either way.
 */
export type SandboxExecutorKind = "just-bash" | "unkernel";

/**
 * The sandbox's only exec seam. just-bash's default script normalization
 * `trimStart()`s every non-heredoc line without tracking quotes, so indentation
 * inside a quoted multiline argument is silently dropped (#308, #319). Every
 * exec is forced to `rawScript: true`; all other options (signal, cwd, env,
 * stdin) pass through. The interpreter re-enters through `this.exec`, so nested
 * `bash -c` and `source` inherit the flag. Never construct a just-bash `Bash`
 * anywhere else — `scripts/validate-sandbox-exec-seam.ts` enforces it.
 */
/**
 * Defense-in-depth options shared by every Bash in a process (just-bash keeps
 * one box per process and rejects instances whose options differ).
 * `performance_timing` is excluded because the box wraps `globalThis.performance`
 * in a proxy whose getters lose their receiver, and OTel 3 reads
 * `performance.timeOrigin` on every span start: any trusted command handler that
 * traces (MCP bridge commands, sandbox command telemetry) would throw
 * "The Performance.timeOrigin getter can only be used on instances of Performance".
 */
export const SANDBOX_DEFENSE_IN_DEPTH = {
	excludeViolationTypes: ["performance_timing"],
} satisfies NonNullable<ConstructorParameters<typeof Bash>[0]>["defenseInDepth"];

/**
 * Filesystem errnos that mean "this path refuses writes". just-bash turns only
 * ENOENT / ENOTDIR from a redirect target into a shell error; any other code
 * (e.g. EROFS from the read-only `/mcp` resource mount) escapes `exec()` as a
 * rejection. The seam converts these into a failed command result instead.
 */
const WRITE_REFUSAL_CODES = new Set(["EROFS", "EACCES", "EPERM"]);

function writeRefusalMessage(error: unknown): string | null {
	const code = (error as { code?: unknown } | null)?.code;
	if (typeof code !== "string" || !WRITE_REFUSAL_CODES.has(code)) return null;
	return error instanceof Error ? error.message : code;
}

class RawScriptBash extends Bash {
	override async exec(commandLine: string, options?: ExecOptions): Promise<BashExecResult> {
		try {
			return await super.exec(commandLine, { ...options, rawScript: true });
		} catch (error) {
			const message = writeRefusalMessage(error);
			if (message === null) throw error;
			return { stdout: "", stderr: `bash: ${message}\n`, exitCode: 1, env: {} };
		}
	}
}

export interface SandboxConfig {
	clusterFs: MountableFs;
	commands: CustomCommand[];
	/** Memory threshold in bytes for the in-memory filesystem. Defaults to 500MB. */
	memoryThresholdBytes?: number;
	/** Allowed URL prefixes for outbound requests. Empty array allows all. */
	allowedUrlPrefixes?: string[];
	/** Opt in to an additional Linux executor. Default `"just-bash"` (none). */
	executor?: SandboxExecutorKind;
	/** unkernel executor tuning, used only when `executor` is `"unkernel"`. */
	unkernel?: Omit<UnkernelExecutorOptions, "clusterFs">;
	/**
	 * Bound command definitions bridged into the unkernel guest as host
	 * commands (`/run/kw/bin/<name>`), used only when `executor` is
	 * `"unkernel"` and `commandContext` is set too. just-bash takes its
	 * commands from `commands`.
	 */
	commandDefinitions?: CommandDefinition[];
	commandContext?: CommandContext;
}

export interface Sandbox {
	bash: Bash;
	checkMemoryThreshold: () => MemoryThresholdResult;
	memoryTracker: MemoryTracker;
	/** Outbound request allowlist; callers must check it before fetching. */
	urlFilter: UrlFilter;
	/**
	 * The opt-in unkernel executor, or `null` under the default `"just-bash"`
	 * selection. On an unsupported OS/architecture it is still present and its
	 * `exec()` rejects with `UnkernelUnsupportedError` (see `support`).
	 */
	linuxExecutor: UnkernelExecutor | null;
}

export async function createSandbox(config: SandboxConfig): Promise<Sandbox> {
	// Materialize embedded worker assets to disk before any python3/js-exec
	// command can spawn its Worker. Idempotent after the first call per
	// process — see packages/sandbox/src/runtime/materialize.ts for why
	// this copy step is load-bearing under `bun build --compile`.
	materializeSandboxRuntime();

	const memoryTracker = new MemoryTracker(config.memoryThresholdBytes);
	wrapWithMemoryTracking(config.clusterFs, memoryTracker);
	const urlFilter = new UrlFilter(config.allowedUrlPrefixes ?? []);

	const bashOptions: ConstructorParameters<typeof Bash>[0] = {
		fs: config.clusterFs,
		customCommands: config.commands,
		python: true,
		javascript: true,
		executionLimits: { maxCallDepth: 50, maxCommandCount: 10000, maxLoopIterations: 10000 },
		defenseInDepth: SANDBOX_DEFENSE_IN_DEPTH,
	};

	const bash = new RawScriptBash(bashOptions);

	const linuxExecutor =
		config.executor === "unkernel"
			? createUnkernelExecutor({
					...(config.commandDefinitions && config.commandContext
						? {
								commandDefinitions: config.commandDefinitions,
								commandContext: config.commandContext,
							}
						: {}),
					...config.unkernel,
					clusterFs: config.clusterFs,
				})
			: null;

	return {
		bash,
		checkMemoryThreshold: () => memoryTracker.checkMemoryThreshold(),
		memoryTracker,
		urlFilter,
		linuxExecutor,
	};
}

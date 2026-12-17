import type Database from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Logger, McpAppBinding, McpCallRecord, TypedEventEmitter } from "@bound/shared";
import { formatError } from "@bound/shared";
import { withCommandTelemetry } from "./telemetry";
import type { IFileSystem } from "./vfs";

/**
 * Per-loop execution context injected by the agent loop factory.
 * Used to propagate threadId and taskId to command handlers without
 * requiring a mutable shared context (which would be unsafe for
 * concurrent agent loops running on different threads).
 *
 * Usage in the agent factory's bms_bash wrapper:
 *   loopContextStorage.run({ threadId, taskId }, () => sandbox.executor.exec(cmd, opts))
 */
export const loopContextStorage = new AsyncLocalStorage<{
	threadId?: string;
	taskId?: string;
	/**
	 * Side-channel for relay requests from remote MCP proxy commands. A
	 * command's result is reduced to { stdout, stderr, exitCode } before it
	 * reaches the agent loop, so handlers that need to signal a relay request
	 * set this field; the agent loop checks it after the exec returns.
	 */
	relayRequest?: unknown;
	/**
	 * Side-channel for MCP Apps bindings, set by MCP bridge command handlers
	 * when the dispatched tool carries a `_meta.ui.resourceUri`. Same rationale
	 * as `relayRequest`: the exec wrapper lifts this off the store after
	 * `.run()` returns.
	 */
	mcpApp?: McpAppBinding;
	/**
	 * Side-channel for MCP dispatches (#682): bridge command handlers push one
	 * entry per tool call they actually send, so the agent loop can record
	 * them on the persisted tool_result row. Help listings never append.
	 */
	mcpCalls?: McpCallRecord[];
}>();

export interface CommandResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export interface CommandContext {
	db: Database;
	siteId: string;
	eventBus: TypedEventEmitter;
	logger: Logger;
	threadId?: string;
	taskId?: string;
	mcpClients?: Map<string, unknown>;
	modelRouter?: unknown; // ModelRouter from @bound/llm, optional for backward compatibility
	fs?: IFileSystem;
	/** Cluster role ("hub"|"spoke"), for durable-relay routing. Optional: absent
	 * on synthetic contexts, where relay routing falls back to legacy. */
	topologyRole?: "hub" | "spoke";
	/** Piped stdin as UTF-8 text, forwarded by the unkernel host-command bridge. */
	stdin?: string;
	/** Cancellation of the invoking guest process, set only by the unkernel host-command bridge. */
	signal?: AbortSignal;
	/**
	 * Every value of each flag passed more than once, in command-line order, set
	 * only for a definition with `preserveRepeatedFlags`. The handler's `args`
	 * still holds the last value, so `args` never re-encodes a flag value.
	 */
	repeatedFlags?: Record<string, string[]>;
}

/** Per-invocation I/O an executor forwards into a {@link CommandDefinition} handler. */
export interface CommandInvocationIo {
	stdin?: string;
	signal?: AbortSignal;
}

export interface CommandDefinition {
	name: string;
	description: string;
	helpText?: string;
	customHelp?: boolean;
	/**
	 * When true, every value of a flag passed more than once is kept on
	 * `ctx.repeatedFlags`: `--tag a --tag b` → `args.tag = "b"` and
	 * `ctx.repeatedFlags.tag = ["a", "b"]`. A flag passed once stays a plain
	 * string whatever its JSON shape. Set on all MCP-generated commands so
	 * array-typed tool parameters can be built from repeated flags.
	 */
	preserveRepeatedFlags?: boolean;
	args: Array<{ name: string; required: boolean; description?: string }>;
	handler: (args: Record<string, string>, ctx: CommandContext) => Promise<CommandResult>;
}

/** Uses `helpText` verbatim when set; otherwise generates usage from the args schema. */
function formatHelp(def: CommandDefinition): CommandResult {
	let body: string;
	if (def.helpText) {
		body = def.helpText;
	} else {
		const lines: string[] = [];
		const argSyntax = def.args.map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(" ");
		lines.push(`Usage: ${def.name}${argSyntax ? ` ${argSyntax}` : ""}`);
		if (def.args.length > 0) {
			lines.push("");
			lines.push("Arguments:");
			for (const a of def.args) {
				const req = a.required ? "(required)" : "(optional)";
				lines.push(`  ${a.name} ${req}${a.description ? ` — ${a.description}` : ""}`);
			}
		}
		body = lines.join("\n");
	}

	return {
		stdout: `${def.name} — ${def.description}\n\n${body}\n`,
		stderr: "",
		exitCode: 0,
	};
}

/**
 * Parse `argv` the way every Bound command sees it and run the handler: the
 * unkernel host-command bridge and direct callers share flag, repeated-flag,
 * `--help`, positional and JSON argument parsing.
 */
export async function runCommandDefinition(
	def: CommandDefinition,
	context: CommandContext,
	argv: readonly string[],
	io?: CommandInvocationIo,
): Promise<CommandResult> {
	if (!def.customHelp && argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
		return formatHelp(def);
	}

	// Null prototype: a flag named `__proto__` (or any Object.prototype key)
	// becomes an own property instead of touching the prototype chain.
	const args: Record<string, string> = Object.create(null);
	const repeated = new Map<string, string[]>();
	// Every named write (--flag value, bare --flag, key=value) goes through
	// here, so a flag seen again under any syntax appends to `repeated` and
	// the last write wins in both `args` and the repeated list.
	const setNamed = (key: string, value: string): void => {
		if (def.preserveRepeatedFlags && Object.hasOwn(args, key)) {
			const values = repeated.get(key) ?? [args[key]];
			values.push(value);
			repeated.set(key, values);
		}
		args[key] = value;
	};

	// Detect if argv uses --key value or key=value format.
	// Use a strict regex: a key=value token must start with an identifier
	// (no whitespace before "="). This prevents SQL strings like
	// "SELECT … WHERE deleted=0" from triggering key=value parsing — those
	// tokens contain spaces before "=", so they fail /^[^\s=]+=/
	const hasFlags = argv.some((a) => a === "-h" || a.startsWith("--") || /^[^\s=]+=/.test(a));

	if (hasFlags) {
		// Parse --key value pairs, key=value pairs, and leading positional args.
		// Commands may mix positional and named-flag syntax, e.g.:
		//   emit event_name --payload json
		//   memorize key value --source agent
		// Tokens that are neither --flags nor key=value are assigned to the
		// next unfilled positional arg definition in declaration order.
		let positionalCount = 0;
		for (let i = 0; i < argv.length; i++) {
			const arg = argv[i];
			if (arg === "-h") {
				args.help = "true";
			} else if (arg.startsWith("--")) {
				const flag = arg.slice(2);
				const next = argv[i + 1];
				if (next !== undefined && !next.startsWith("--")) {
					// --flag value: consume next token as the value (last wins in args).
					// With preserveRepeatedFlags, a flag seen before also keeps every
					// value in `repeated`, so MCP array params can be built from
					// multiple --flag passes (e.g. --tag a --tag b).
					setNamed(flag, next);
					i++;
				} else {
					// Bare --flag (last token or followed by another --flag): boolean true
					setNamed(flag, "true");
				}
			} else if (/^[^\s=]+=/.test(arg)) {
				const eqIdx = arg.indexOf("=");
				setNamed(arg.slice(0, eqIdx), arg.slice(eqIdx + 1));
			} else if (positionalCount < def.args.length) {
				args[def.args[positionalCount].name] = arg;
				positionalCount++;
			}
		}
	} else if (def.args.length > 0) {
		let argIndex = 0;
		for (const argDef of def.args) {
			if (argIndex < argv.length) {
				args[argDef.name] = argv[argIndex];
				argIndex++;
			} else if (argDef.required) {
				return {
					stdout: "",
					stderr: `Missing required argument: ${argDef.name}\n(run '${def.name} --help' for usage)\n`,
					exitCode: 1,
				};
			}
		}
	} else if (argv.length > 0) {
		try {
			const jsonArgs = JSON.parse(argv.join(" "));
			if (typeof jsonArgs === "object" && jsonArgs !== null) {
				for (const [k, v] of Object.entries(jsonArgs)) {
					args[k] = String(v);
				}
			}
		} catch {
			for (let i = 0; i < argv.length; i++) {
				args[`arg${i}`] = argv[i];
			}
		}
	}

	try {
		// Merge per-loop threadId/taskId from AsyncLocalStorage with the shared
		// startup context, so commands like `purge --last` and `schedule` can
		// access ctx.threadId without it being passed as an explicit argument.
		// Safe for concurrent agent loops: AsyncLocalStorage propagates the
		// correct value through async/await for each independent execution.
		const loopStore = loopContextStorage.getStore();
		let effectiveCtx: CommandContext = loopStore
			? {
					...context,
					threadId: loopStore.threadId ?? context.threadId,
					taskId: loopStore.taskId ?? context.taskId,
				}
			: context;
		if (io) effectiveCtx = { ...effectiveCtx, stdin: io.stdin, signal: io.signal };
		if (repeated.size > 0 || context.repeatedFlags) {
			effectiveCtx = {
				...effectiveCtx,
				repeatedFlags: repeated.size > 0 ? Object.fromEntries(repeated) : undefined,
			};
		}

		return await withCommandTelemetry(def.name, (span) => {
			span.addEvent("sandbox.command.dispatch");
			return def.handler(args, effectiveCtx);
		});
	} catch (error) {
		const errorMsg = formatError(error);
		return {
			stdout: "",
			stderr: `${errorMsg}\n`,
			exitCode: 1,
		};
	}
}

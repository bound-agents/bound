/**
 * Bridges Bound's {@link CommandDefinition}s (MCP server commands, local and
 * relayed) into unkernel host commands (#435).
 *
 * unkernel links each registered host command to `/run/kw/bin/<name>` in the
 * guest, first on `PATH`; a guest process that runs it calls the handler here
 * with its arguments, stdin, stdout, stderr and an AbortSignal. The adapter
 * parses arguments through {@link runCommandDefinition}, the same parser the
 * just-bash custom commands use, so `--flag value`, repeated flags
 * (`preserveRepeatedFlags`), `key=value`, positional and JSON arguments and
 * `--help` behave identically under both executors.
 *
 * Safety bounds:
 * - piped stdin is read up to `maxStdinBytes` (default 1 MiB); more fails the
 *   command with exit 1 before the handler runs. A terminal stdin is never
 *   read, so an interactive guest shell does not hang on the handler.
 * - stdout and stderr are each truncated to `maxOutputBytes` (default 8 MiB),
 *   with a note on stderr.
 * - exit codes are clamped to 0..255; a throw is reported on stderr with
 *   exit 1; the guest process going away (Ctrl-C, closed pipe, VM teardown)
 *   aborts the handler's signal and ends the call with exit 130. Nothing a
 *   handler does rejects into unkernel.
 */

import type { HostCommand, HostCommandContext, HostCommandResult } from "unkernel";
import {
	type CommandContext,
	type CommandDefinition,
	type CommandResult,
	loopContextStorage,
	runCommandDefinition,
} from "../commands";

const HOST_COMMAND_DEFAULT_MAX_STDIN_BYTES = 1024 * 1024;
const HOST_COMMAND_DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** Exit status of a host command whose guest process went away (128 + SIGINT). */
export const HOST_COMMAND_ABORT_EXIT_CODE = 130;

/** Names unkernel reserves for its own guest helpers. */
const RESERVED_COMMAND_NAMES = new Set(["kwcmd", "kwbox"]);
const COMMAND_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/;

type LoopStore = NonNullable<ReturnType<typeof loopContextStorage.getStore>>;

export interface HostCommandLimits {
	/** Most piped stdin bytes a command reads. Default 1 MiB. */
	maxStdinBytes?: number;
	/** Most bytes each of stdout and stderr carries back to the guest. Default 8 MiB. */
	maxOutputBytes?: number;
}

export interface HostCommandBridgeOptions extends HostCommandLimits {
	/**
	 * The agent-loop store (threadId, taskId, relay side channels) of the
	 * `exec()` that is running now. unkernel invokes handlers from its vsock
	 * listener, outside that exec's async context, so the executor hands the
	 * store over explicitly and the handler runs inside it.
	 */
	loopContext?: () => LoopStore | undefined;
}

/** Whether unkernel can link `name` into `/run/kw/bin/`. */
export function isValidHostCommandName(name: string): boolean {
	return COMMAND_NAME_PATTERN.test(name) && !RESERVED_COMMAND_NAMES.has(name);
}

export function assertValidHostCommandName(name: string): void {
	if (!isValidHostCommandName(name)) {
		throw new RangeError(`unkernel host command name is not valid: ${JSON.stringify(name)}`);
	}
}

function boundedLimit(value: number | undefined, fallback: number, name: string): number {
	const v = value ?? fallback;
	if (!Number.isInteger(v) || v < 1) {
		throw new RangeError(`unkernel host command ${name} must be a positive integer, got ${v}`);
	}
	return v;
}

class StdinLimitError extends Error {}

/** Read the guest's piped stdin, refusing more than `limit` bytes. */
async function readStdin(
	stream: ReadableStream<Uint8Array>,
	limit: number,
	signal: AbortSignal,
): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	const onAbort = () => {
		reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done || signal.aborted) break;
			total += value.byteLength;
			if (total > limit) {
				await reader.cancel().catch(() => {});
				throw new StdinLimitError(`stdin exceeds the ${limit}-byte limit`);
			}
			chunks.push(value);
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/** Write `data` to a guest stream; a guest that went away is not an error here. */
async function writeTo(
	stream: WritableStream<Uint8Array | string>,
	data: Uint8Array,
): Promise<void> {
	if (data.byteLength === 0) return;
	const writer = stream.getWriter();
	try {
		await writer.write(data);
	} catch {
		// The guest process is gone; its output has nowhere to go.
	} finally {
		writer.releaseLock();
	}
}

function truncate(bytes: Uint8Array, limit: number): { bytes: Uint8Array; truncated: boolean } {
	if (bytes.byteLength <= limit) return { bytes, truncated: false };
	return { bytes: bytes.subarray(0, limit), truncated: true };
}

function clampExitCode(code: unknown): number {
	if (typeof code !== "number" || !Number.isInteger(code)) return 1;
	return Math.min(255, Math.max(0, code));
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Adapt one {@link CommandDefinition} to an unkernel {@link HostCommand}. The
 * returned handler never throws: every failure becomes stderr text and a
 * non-zero exit status in the guest.
 */
export function bridgeCommandDefinition(
	def: CommandDefinition,
	context: CommandContext,
	options: HostCommandBridgeOptions = {},
): HostCommand {
	assertValidHostCommandName(def.name);
	const maxStdinBytes = boundedLimit(
		options.maxStdinBytes,
		HOST_COMMAND_DEFAULT_MAX_STDIN_BYTES,
		"maxStdinBytes",
	);
	const maxOutputBytes = boundedLimit(
		options.maxOutputBytes,
		HOST_COMMAND_DEFAULT_MAX_OUTPUT_BYTES,
		"maxOutputBytes",
	);

	async function invoke(ctx: HostCommandContext): Promise<HostCommandResult> {
		const signal = ctx.signal;
		let stdin = "";
		if (!ctx.isTTY.stdin) {
			try {
				stdin = decoder.decode(await readStdin(ctx.stdin, maxStdinBytes, signal));
			} catch (error) {
				const message = error instanceof StdinLimitError ? error.message : errorText(error);
				await writeTo(ctx.stderr, encoder.encode(`${def.name}: ${message}\n`));
				return { exitCode: 1 };
			}
		}
		if (signal.aborted) return { exitCode: HOST_COMMAND_ABORT_EXIT_CODE };

		let onAbort: (() => void) | undefined;
		const aborted = new Promise<"aborted">((resolve) => {
			onAbort = () => resolve("aborted");
			signal.addEventListener("abort", onAbort, { once: true });
		});
		let outcome: CommandResult | "aborted";
		try {
			outcome = await Promise.race([
				runCommandDefinition(def, context, ctx.args, { stdin, signal }),
				aborted,
			]);
		} finally {
			if (onAbort) signal.removeEventListener("abort", onAbort);
		}
		if (outcome === "aborted") return { exitCode: HOST_COMMAND_ABORT_EXIT_CODE };

		const out = truncate(encoder.encode(outcome.stdout ?? ""), maxOutputBytes);
		const err = truncate(encoder.encode(outcome.stderr ?? ""), maxOutputBytes);
		await writeTo(ctx.stdout, out.bytes);
		await writeTo(ctx.stderr, err.bytes);
		if (out.truncated || err.truncated) {
			await writeTo(
				ctx.stderr,
				encoder.encode(`${def.name}: output truncated at ${maxOutputBytes} bytes\n`),
			);
		}
		return { exitCode: clampExitCode(outcome.exitCode) };
	}

	return async (ctx) => {
		try {
			const store = options.loopContext?.();
			return await (store ? loopContextStorage.run(store, () => invoke(ctx)) : invoke(ctx));
		} catch (error) {
			await writeTo(ctx.stderr, encoder.encode(`${def.name}: ${errorText(error)}\n`));
			return { exitCode: 1 };
		}
	};
}

/** Adapt every definition; later definitions with the same name replace earlier ones. */
export function bridgeCommandDefinitions(
	definitions: readonly CommandDefinition[],
	context: CommandContext,
	options: HostCommandBridgeOptions = {},
): Map<string, HostCommand> {
	const commands = new Map<string, HostCommand>();
	for (const def of definitions) {
		commands.set(def.name, bridgeCommandDefinition(def, context, options));
	}
	return commands;
}

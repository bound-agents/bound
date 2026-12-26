/**
 * The finished form of a shell card in ACP: a terminal holding the full output,
 * offloaded results included (#655).
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ToolCallContent } from "@agentclientprotocol/sdk";
import type { BoundClient } from "@bound/client";
import {
	type Message,
	offloadToolResultPath,
	parseOffloadPointer,
	stripToolDuration,
} from "@bound/shared";

/**
 * Zed's scrollback for the terminals it creates from `terminal_info`
 * (`DEFAULT_SCROLL_HISTORY_LINES`). Longer output would lose its beginning, so
 * it goes in a text block; ACP sets no size limit on one.
 */
const EDITOR_TERMINAL_ROWS = 10_000;
/** The scrollback counts wrapped rows and the editor's width is unknown; assume a narrow one. */
const EDITOR_TERMINAL_COLUMNS = 80;

/**
 * The most of one offloaded output sent to the editor. A saved host output has
 * no size limit, and each card carries it twice on a single stdio stream.
 */
const MAX_CARD_OUTPUT = 2 * 1024 * 1024;
/** `getFile` has no timeout of its own, and the prompt waits for the final card. */
export const OFFLOAD_READ_TIMEOUT_MS = 15_000;

/**
 * Where a call's offloaded output was saved. The pointer is only text in a tool
 * result, which a command can print itself, so each source accepts only the
 * paths its own shell writes.
 */
export type OffloadSource =
	| {
			/** `bms_bash`: the daemon's file store. */
			kind: "daemon";
			/** The thread whose saved results this card may read. */
			threadId: string;
			callId: string;
			client: Pick<BoundClient, "getFile">;
			/** How long to wait; zero or less does not read at all. */
			timeoutMs?: number;
			/** When the result row was written ({@link resultWrittenAt}). */
			resultAt?: string;
			/** When a row older than the call was written; required to read a flat path. */
			startedAfter?: string;
	  }
	/** The boundless shell: this host's temporary directory. */
	| {
			kind: "local";
			/** Platform open flags; overridden to exercise a platform that lacks some. */
			openFlags?: Partial<typeof constants>;
	  };

export function rowMetadata(row: Partial<Message> | undefined): Record<string, unknown> {
	try {
		return (JSON.parse(row?.metadata ?? "null") as Record<string, unknown> | null) ?? {};
	} catch {
		return {};
	}
}

/**
 * When a result row got its result, on the clock of the daemon that ran the
 * call: its insert, or for a background call the update that delivered it.
 */
export function resultWrittenAt(row: Partial<Message> | undefined): string | undefined {
	if (rowMetadata(row).background_delivered) return row?.modified_at ?? row?.created_at;
	return row?.created_at;
}

const BLOCK_KEYS: Record<string, readonly string[]> = {
	text: ["type", "text"],
	image: ["type", "source", "description"],
	document: ["type", "source", "text_representation", "title", "filename"],
};

function isStoredBlock(item: unknown): boolean {
	if (!item || typeof item !== "object") return false;
	const block = item as { type?: unknown; text?: unknown; source?: { type?: unknown } };
	const keys = typeof block.type === "string" ? BLOCK_KEYS[block.type] : undefined;
	if (!keys || !Object.keys(block).every((key) => keys.includes(key))) return false;
	if (block.type === "text") return typeof block.text === "string";
	return block.source?.type === "base64" || block.source?.type === "file_ref";
}

/**
 * The printed text of a result that is a JSON array but not message content
 * blocks, or null. The duration marker is appended into any JSON array, so it
 * is removed first.
 */
export function printedJsonArray(content: string): string | null {
	if (!content.startsWith("[")) return null;
	const printed = stripToolDuration(content);
	try {
		const parsed: unknown = JSON.parse(printed);
		if (!Array.isArray(parsed)) return null;
		return parsed.length > 0 && parsed.every(isStoredBlock) ? null : printed;
	} catch {
		return null;
	}
}

function fitsEditorTerminal(output: string): boolean {
	let rows = 0;
	for (const line of output.split("\n")) {
		rows += Math.max(1, Math.ceil(line.length / EDITOR_TERMINAL_COLUMNS));
		if (rows > EDITOR_TERMINAL_ROWS) return false;
	}
	return true;
}

function joinEnds(head: string, tail: string, omitted: string, path: string): string {
	return `${head}\n... [${omitted} omitted; the full output is in ${path}] ...\n${tail}`;
}

/**
 * The daemon saves under the thread, so only `threadId`'s file is accepted.
 * History and older daemons use the flat path named after the call id alone; an
 * id containing a slash is refused there, since it could spell another thread's
 * file.
 */
function isDaemonOffloadPath(path: string, threadId: string, callId: string): boolean {
	if (path === offloadToolResultPath(threadId, callId)) return true;
	return !callId.includes("/") && path === `/home/user/.tool-results/${callId}.txt`;
}

/** The path `boundless_shell` offloads to: `<tmpdir>/bound-tool-results/<uuid>.txt`. */
function isLocalOffloadPath(path: string): boolean {
	return (
		dirname(resolve(path)) === resolve(join(tmpdir(), "bound-tool-results")) &&
		/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.txt$/.test(basename(path))
	);
}

/**
 * Opens a saved output. A later command can leave a symlink or a FIFO at its
 * path, so neither is followed or waited on. Where the flags are missing
 * (Windows), the `lstat` and the identity check still refuse a link.
 */
function openSavedFile(path: string, flags: Partial<typeof constants>) {
	const link = lstatSync(path, { bigint: true });
	if (!link.isFile()) throw new Error("offload is not a regular file");
	const fd = openSync(
		path,
		(flags.O_RDONLY ?? 0) | (flags.O_NOFOLLOW ?? 0) | (flags.O_NONBLOCK ?? 0),
	);
	const stat = fstatSync(fd, { bigint: true });
	if (!stat.isFile() || stat.dev !== link.dev || stat.ino !== link.ino) {
		closeSync(fd);
		throw new Error("offload is not a regular file");
	}
	return { fd, size: Number(stat.size) };
}

/** Reads the whole file, or just its two ends, without loading the middle. */
function readLocalEnds(path: string, flags: Partial<typeof constants>): string {
	const { fd, size } = openSavedFile(path, flags);
	try {
		const read = (position: number, length: number) => {
			const buffer = Buffer.alloc(length);
			return buffer.subarray(0, readSync(fd, buffer, 0, length, position)).toString("utf-8");
		};
		if (size <= MAX_CARD_OUTPUT) return read(0, size);
		const half = MAX_CARD_OUTPUT / 2;
		return joinEnds(
			read(0, half),
			read(size - half, half),
			`${size - MAX_CARD_OUTPUT} bytes`,
			path,
		);
	} finally {
		closeSync(fd);
	}
}

/**
 * Call ids can repeat (some providers number them `call_1`, `call_2`): across
 * threads on the flat path, within one thread on the per-thread path. A file
 * whose length differs from the pointer's, or that was modified after the result
 * row was written, is another call's. The two times come from one clock only when
 * the same daemon wrote both; a skewed peer can slip an equal-length file past
 * the time check.
 *
 * Every thread shares the flat path, and a command can forge a pointer to it
 * with its own call id. A file there must therefore also date from after
 * `startedAfter`, which refuses anything saved before the call. What remains is
 * a file that another thread's older daemon saved between that row and this
 * result, under the same id and with the same length. File rows name no thread,
 * so the two cannot be told apart. Daemons through v0.0.346 still write the flat
 * path.
 */
async function readDaemonOffload(
	source: Extract<OffloadSource, { kind: "daemon" }>,
	path: string,
	length: number,
): Promise<string> {
	const timeoutMs = source.timeoutMs ?? OFFLOAD_READ_TIMEOUT_MS;
	if (timeoutMs <= 0) throw new Error("no time left to read");
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("offload read timed out")), timeoutMs);
	});
	try {
		const file = await Promise.race([source.client.getFile(path), expired]);
		const { content } = file;
		if (content?.length !== length) throw new Error("offload is missing or was overwritten");
		if (source.resultAt && file.modified_at && file.modified_at > source.resultAt) {
			throw new Error("offload was modified after its result");
		}
		const flat = path !== offloadToolResultPath(source.threadId, source.callId);
		if (flat && !(source.startedAfter && file.modified_at > source.startedAfter)) {
			throw new Error("offload is not known to be from this call");
		}
		if (length <= MAX_CARD_OUTPUT) return content;
		const half = MAX_CARD_OUTPUT / 2;
		return joinEnds(
			content.slice(0, half),
			content.slice(-half),
			`${length - MAX_CARD_OUTPUT} characters`,
			path,
		);
	} finally {
		clearTimeout(timer);
	}
}

/** `text`, or the saved output it points to when it is this call's offload pointer. */
export async function resolveShellOutput(text: string, source: OffloadSource): Promise<string> {
	const pointer = parseOffloadPointer(text);
	if (!pointer) return text;
	const { filePath, originalLength } = pointer;
	const own =
		source.kind === "daemon"
			? isDaemonOffloadPath(filePath, source.threadId, source.callId)
			: isLocalOffloadPath(filePath);
	if (!own) return text;
	try {
		return source.kind === "daemon"
			? await readDaemonOffload(source, filePath, originalLength)
			: readLocalEnds(filePath, source.openFlags ?? constants);
	} catch {
		return `${text}\n\nOffloaded output unavailable: offload file was pruned or is unreadable.`;
	}
}

/**
 * The fields of a shell call's final `tool_call_update`. `replace` clears the
 * terminal first (RIS), so a live preview is not repeated above the result.
 */
export function shellResultUpdate(
	terminalId: string,
	output: string,
	rawText: string,
	exitCode: number | null,
	replace = false,
): {
	_meta: Record<string, unknown>;
	rawOutput: Record<string, unknown>;
	content?: ToolCallContent[];
} {
	const fits = fitsEditorTerminal(output);
	const code = exitCode !== null ? { exit_code: exitCode } : {};
	return {
		_meta: {
			...(fits
				? {
						terminal_output: {
							terminal_id: terminalId,
							data: replace ? `\x1bc${output}` : output,
						},
					}
				: {}),
			terminal_exit: { terminal_id: terminalId, ...code },
		},
		rawOutput: { output: rawText, ...(exitCode !== null ? { exitCode } : {}) },
		...(fits ? {} : { content: [{ type: "content", content: { type: "text", text: output } }] }),
	};
}

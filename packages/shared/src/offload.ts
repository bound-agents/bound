/**
 * Tool-result offloading: shared pieces.
 *
 * When a tool result exceeds the size threshold, the full content is written
 * to a file and the in-context result is replaced with a short pointer message
 * telling the agent where to read it. This keeps the context window bounded
 * WITHOUT losing any bytes — the full output stays grep-able on disk.
 *
 * The threshold and the pointer-message format live here so both surfaces that
 * offload (the agent VFS path and the host `boundless_shell` path) cannot drift
 * on either value. The destination PATH is surface-specific (VFS vs. real fs),
 * so each surface computes its own.
 */

/** Results larger than this (in characters) are offloaded to a file. */
export const TOOL_RESULT_OFFLOAD_THRESHOLD = 50_000;

/** Build the replacement message that tells the agent where the full output lives. */
export function buildOffloadMessage(
	filePath: string,
	originalLength: number,
	toolName: string,
): string {
	return `[Tool result offloaded: ${originalLength} characters from "${toolName}"]
The full output was too large for the context window and has been saved to: ${filePath}
Use bash to read or filter it, e.g.:
  cat ${filePath} | head -100
  cat ${filePath} | grep "pattern"
  wc -l ${filePath}`;
}

/** Leading marker of every pointer produced by {@link buildOffloadMessage}. */
export const OFFLOAD_POINTER_PREFIX = "[Tool result offloaded: ";

/** Leading marker of a pointer whose offloaded file is no longer available. */
export const OFFLOAD_UNAVAILABLE_PREFIX = "[Tool result offload unavailable: ";

export interface ParsedOffloadPointer {
	filePath: string;
	originalLength: number;
	toolName: string;
}

const OFFLOAD_POINTER_RE =
	/^\[Tool result offloaded: (\d+) characters from "([^"]*)"\]\nThe full output was too large for the context window and has been saved to: (\S[^\r\n]*)/;

/** Parse a pointer produced by {@link buildOffloadMessage}; null for anything else. */
export function parseOffloadPointer(content: string): ParsedOffloadPointer | null {
	if (!content.startsWith(OFFLOAD_POINTER_PREFIX)) return null;
	const m = content.match(OFFLOAD_POINTER_RE);
	if (!m) return null;
	return { originalLength: Number(m[1]), toolName: m[2], filePath: m[3] };
}

/** True for an offload pointer in either its live or unavailable form. */
export function isOffloadPointer(content: string): boolean {
	return (
		content.startsWith(OFFLOAD_POINTER_PREFIX) || content.startsWith(OFFLOAD_UNAVAILABLE_PREFIX)
	);
}

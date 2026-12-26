/**
 * Tool result offloading (agent / VFS surface).
 *
 * The threshold and the pointer-message format are shared with the host
 * `boundless_shell` surface via `@bound/shared` so the two cannot drift. Only
 * the destination path differs: here it is a VFS path the sandbox writes to.
 */

import { createHash } from "node:crypto";
import { buildOffloadMessage, TOOL_RESULT_OFFLOAD_THRESHOLD } from "@bound/shared";

export { buildOffloadMessage, TOOL_RESULT_OFFLOAD_THRESHOLD };

/**
 * One path segment for an id Bound did not mint. An ordinary id is kept as is.
 * Any other is reduced to safe characters plus a hash of the original, so it
 * cannot leave its directory and two such ids do not share a file. An ordinary
 * id crafted to equal another id's reduced form does share its file, but only
 * within the same thread.
 */
function pathSegment(id: string): string {
	if (/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(id)) return id;
	const readable = id.slice(0, 60).replace(/[^A-Za-z0-9_-]/g, "_");
	return `${readable}-${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}

/**
 * VFS path for an offloaded tool result. Providers choose call ids and can reuse
 * them across threads, so the thread id keeps one user's result from replacing
 * another's (#865).
 */
export function offloadToolResultPath(threadId: string, toolCallId: string): string {
	return `/home/user/.tool-results/${pathSegment(threadId)}/${pathSegment(toolCallId)}.txt`;
}

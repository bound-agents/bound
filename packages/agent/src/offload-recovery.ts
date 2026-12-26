/**
 * #482: offload-pointer recovery for reduced history.
 *
 * A tool result above TOOL_RESULT_OFFLOAD_THRESHOLD is persisted as a short
 * pointer (`buildOffloadMessage`) naming a VFS path under
 * `/home/user/.tool-results/`. The daemon commits the offload to `files`
 * before publishing the result pointer. The pointer's own `bash cat` hint
 * only works while the file is hydrated into the sandbox. Older pointers
 * may predate persistence, and any offload can be deleted by workspace
 * cleanup or `rm`.
 *
 * At assembly time each pointer is resolved against `files`:
 *   - live row   → the pointer gains an exact, paged SQL recovery route over
 *                  `files.content` that works without the sandbox;
 *   - deleted or
 *     missing    → the pointer is replaced by an explicit "unavailable" note so
 *                  the model does not chase a dead path.
 * A row the caller's own `query` could not read (#865) resolves as missing, in
 * the same words, so the note does not confirm that the file exists.
 *
 * Pure over the DB: same rows → same bytes.
 */

import type { Database } from "bun:sqlite";
import { findFileIdContentDeletedByPath } from "@bound/core";
import { OFFLOAD_UNAVAILABLE_PREFIX, parseOffloadPointer } from "@bound/shared";
import { canUserReadFile } from "@bound/shared/file-ownership";
import { EXACT_BODY_NOTE } from "./progressive-fidelity/tier-allocation";
import { type ReadCaller, resolveReadScope } from "./task-ownership";

type OffloadStatus = "available" | "deleted" | "missing";

export interface ResolvedOffload {
	content: string;
	status: OffloadStatus;
}

/** SQL route that pages an offloaded payload out of the synced file store. */
function offloadRecoveryQuery(filePath: string): string {
	return `query "SELECT length(content) AS chars, json_quote(substr(content, 1, 4000)) AS body_json FROM files WHERE path = '${filePath.replace(/'/g, "''")}' AND deleted = 0"`;
}

/**
 * Resolve one tool_result body. Returns null when the body is not an offload
 * pointer (callers leave it untouched).
 */
export function resolveOffloadPointer(
	db: Database,
	content: string,
	caller: ReadCaller,
): ResolvedOffload | null {
	const pointer = parseOffloadPointer(content);
	if (!pointer) return null;
	let row = findFileIdContentDeletedByPath(db, pointer.filePath);
	if (row) {
		const scope = resolveReadScope(db, caller);
		const file = { path: pointer.filePath, created_by: row.created_by };
		if (!scope || (scope !== "all" && !canUserReadFile(file, scope))) row = null;
	}
	if (row && row.deleted === 0) {
		return {
			status: "available",
			content: `${content}\nIf the file is not present in the sandbox, read it from the synced file store: ${offloadRecoveryQuery(pointer.filePath)} (${EXACT_BODY_NOTE}).`,
		};
	}
	const status: OffloadStatus = row ? "deleted" : "missing";
	const why =
		status === "deleted"
			? "that file has since been deleted"
			: "that file was never persisted, was removed before a restart, or is not readable from this conversation";
	return {
		status,
		content: `${OFFLOAD_UNAVAILABLE_PREFIX}${pointer.originalLength} characters from "${pointer.toolName}"]
The full output was offloaded to ${pointer.filePath}, but ${why}. The original output cannot be recovered from this conversation; re-run the tool if you still need it.`,
	};
}

/**
 * Tool result offloading (agent / VFS surface).
 *
 * The threshold, the pointer-message format and the VFS destination path are
 * shared via `@bound/shared`, so the host `boundless_shell` surface and readers
 * of saved results cannot drift from what the agent writes.
 */

import {
	buildOffloadMessage,
	offloadToolResultPath,
	TOOL_RESULT_OFFLOAD_THRESHOLD,
} from "@bound/shared";

export { buildOffloadMessage, offloadToolResultPath, TOOL_RESULT_OFFLOAD_THRESHOLD };

/**
 * `files` paths that belong to one user (#865): offloaded tool results, event
 * bodies, stored media, uploads, and refused request bodies. `files.created_by`
 * names the owner. That user and the operator may read the row; a row with no
 * recorded owner, which includes every refusal capture (#802), is readable by the
 * operator only. Every other path is the shared workspace.
 */
export const USER_OWNED_FILE_PREFIXES = [
	"/home/user/.tool-results/",
	"/home/user/.wakeup-payloads/",
	"/home/user/.refusal-captures/",
	"/home/user/uploads/",
	"connector-attachment/",
	"mcp-resource/",
	"shown-media/",
] as const;

/** Whether a caller acting for `userIds` may read a file, by the rule above. */
export function canUserReadFile(
	file: { path: string; created_by: string | null },
	userIds: ReadonlySet<string>,
): boolean {
	if (!USER_OWNED_FILE_PREFIXES.some((prefix) => file.path.startsWith(prefix))) return true;
	return file.created_by !== null && userIds.has(file.created_by);
}

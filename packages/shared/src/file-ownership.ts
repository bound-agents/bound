import { posix } from "node:path";

/** User-owned directories: as `files.path` spells them, and where the workspace holds them. */
export const USER_OWNED_DIRECTORIES: ReadonlyArray<{ stored: string; mounted: string }> = [
	"/home/user/.tool-results/",
	"/home/user/.wakeup-payloads/",
	"/home/user/.refusal-captures/",
	"/home/user/uploads/",
	"connector-attachment/",
	"mcp-resource/",
	"shown-media/",
].map((stored) => ({ stored, mounted: posix.join("/", stored) }));

/**
 * `files` paths that belong to one user (#865): offloaded tool results, event
 * bodies, stored media, uploads, and refused request bodies. `files.created_by`
 * names the owner. That user and the operator may read the row; a row with no
 * recorded owner, which includes every refusal capture (#802), is readable by the
 * operator only. Every other path is the shared workspace. Media counts with a
 * leading slash too: a workspace save can store a copy under that path.
 */
export const USER_OWNED_FILE_PREFIXES: readonly string[] = [
	...new Set(USER_OWNED_DIRECTORIES.flatMap(({ stored, mounted }) => [stored, mounted])),
];

/** Whether a caller acting for `userIds` may read a file, by the rule above. */
export function canUserReadFile(
	file: { path: string; created_by: string | null },
	userIds: ReadonlySet<string>,
): boolean {
	if (!USER_OWNED_FILE_PREFIXES.some((prefix) => file.path.startsWith(prefix))) return true;
	return file.created_by !== null && userIds.has(file.created_by);
}

/**
 * Where a stored path is loaded in the workspace, or null when it may not be. A
 * media path can contain a URL or file name its creator chose, so its dot segments
 * must not lead out of the row's own entry (`mcp-resource/<id>...`), and no other
 * path may reach a user-owned directory except by its exact spelling.
 */
export function workspaceLocation(stored: string): string | null {
	if (stored.includes("\0")) return null;
	const normalized = posix.normalize(posix.join("/", stored));
	const location = normalized.length > 1 ? normalized.replace(/\/$/, "") : normalized;
	if (location === stored) return location;
	const media = USER_OWNED_DIRECTORIES.find(
		(directory) => directory.stored !== directory.mounted && stored.startsWith(directory.stored),
	);
	if (media) {
		const entry = stored.slice(media.stored.length).split("/", 1)[0];
		if (!entry || entry === "." || entry === "..") return null;
		return `${location}/`.startsWith(`${media.mounted}${entry}/`) ? location : null;
	}
	if (stored.split("/").includes("..")) return null;
	return USER_OWNED_DIRECTORIES.some(({ mounted }) => `${location}/`.startsWith(mounted))
		? null
		: location;
}

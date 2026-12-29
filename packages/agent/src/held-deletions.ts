/** Workspace deletions not stored yet, because the content may live on in an unsaved file. */
export interface HeldDeletions {
	paths: string[];
	/** Unsaved files they wait for that the reader may be shown. */
	waitsFor: string[];
	/** How many more they wait for that belong to other threads or terminals. */
	waitsForOthers: number;
}

/** One line for all of them; `list` renders paths and shortens a long list. */
export function describeHeldDeletions(
	held: HeldDeletions,
	list: (paths: string[]) => string,
): string {
	const { paths, waitsFor, waitsForOthers: others } = held;
	const files = [
		...(waitsFor.length > 0 ? [list(waitsFor)] : []),
		...(others > 0
			? [`${others} unsaved ${others === 1 ? "file" : "files"} of another thread or terminal`]
			: []),
	];
	const count = `${paths.length} ${paths.length === 1 ? "deletion" : "deletions"}`;
	const reason =
		files.length > 0
			? `until ${files.join(" and ")} ${waitsFor.length + others === 1 ? "is" : "are"} saved or deleted`
			: "because the content may have moved to a file that was not saved. To finish, create a deleted file again in one run and delete it in a later run";
	return `${count} postponed ${reason}: ${list(paths)}. Until then, other hosts still see these files, and restarting Bound restores them.`;
}

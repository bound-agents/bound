/**
 * Workspace edits that live only in this host's memory because the last save
 * could not store them.
 *
 * The record belongs to the live filesystem, not to one agent run: the next run
 * snapshots a workspace that already contains the edit, so without it the edit
 * would look saved. The agent loops, the terminals and re-hydration of one
 * filesystem all share it.
 */
export interface UnsavedEdit {
	/** Hash of the version the edit was made against; undefined when there was none. */
	readonly savedHash: string | undefined;
	/** Hash of the edit itself; undefined for a deletion. */
	readonly hash: string | undefined;
	/** The writer that made the edit. A retry by anyone else still belongs to it. */
	readonly owner: string;
	/** The thread that dispatched the owner, when the owner is an auxiliary agent. */
	readonly dispatchedBy: string | undefined;
	/** User to record on the row when a retry stores the edit; undefined leaves it unset. */
	readonly createdBy: string | null | undefined;
	/** Why the edit is unsaved. A change makes it worth reporting again. */
	readonly state: string;
	/** The state each writer was last told about. */
	readonly told: Map<string, string>;
	/** Another writer's version arrived and was not loaded over the edit. */
	peerChanged: boolean;
	/**
	 * For a deletion: unsaved paths its content may have moved to. The stored row
	 * can be the only stored copy until each of them is stored or gone.
	 */
	waitsFor: ReadonlySet<string>;
}

export interface UnsavedEdits {
	edits: Map<string, UnsavedEdit>;
	/** Paths whose stored version still has to be loaded, now that the edit is gone. */
	refetch: Set<string>;
	/** Per writer: edits it was told are unsaved and that another save has stored since. */
	savedLater: Map<string, Set<string>>;
	/** Per writer: deletions it was told are postponed and that gave way to a newer version. */
	abandoned: Map<string, Set<string>>;
}

/** News is kept for this many writers; a thread that never runs again would otherwise keep its own forever. */
const MAX_WRITERS_WITH_NEWS = 100;
const MAX_NEWS_PER_WRITER = 1000;

const byFilesystem = new WeakMap<object, UnsavedEdits>();

export function unsavedEditsOf(fs: object): UnsavedEdits {
	let record = byFilesystem.get(fs);
	if (!record) {
		record = { edits: new Map(), refetch: new Set(), savedLater: new Map(), abandoned: new Map() };
		byFilesystem.set(fs, record);
	}
	return record;
}

/** Queue `path` for everyone who was told about `edit`, dropping the writers waiting longest. */
export function addNews(news: Map<string, Set<string>>, edit: UnsavedEdit, path: string): void {
	for (const writer of edit.told.keys()) {
		const pending = news.get(writer) ?? new Set();
		if (pending.size < MAX_NEWS_PER_WRITER) pending.add(path);
		news.delete(writer);
		news.set(writer, pending);
	}
	for (const writer of news.keys()) {
		if (news.size <= MAX_WRITERS_WITH_NEWS) break;
		news.delete(writer);
	}
}

/** Drop news about `paths`, for one writer or for all. */
export function dropNews(
	news: Map<string, Set<string>>,
	paths: Iterable<string>,
	writer?: string,
): void {
	const dropped = [...paths];
	for (const [reader, pending] of news) {
		if (writer !== undefined && reader !== writer) continue;
		for (const path of dropped) pending.delete(path);
		if (pending.size === 0) news.delete(reader);
	}
}

/** Forget a writer that can never be told anything again. Its unsaved edits stay. */
export function forgetWriter(fs: object, writer: string): void {
	const { edits, savedLater, abandoned } = unsavedEditsOf(fs);
	for (const edit of edits.values()) edit.told.delete(writer);
	savedLater.delete(writer);
	abandoned.delete(writer);
}

interface Baseline {
	hashes: ReadonlyMap<string, string>;
	covers: (path: string) => boolean;
}
const baselines = new WeakMap<object, Set<Baseline>>();

/**
 * Announce a run or terminal flush that will save every difference from `hashes`.
 * Until the returned function is called, hydration keeps those differences instead
 * of loading a stored version over them (#929). Call it however the run ends.
 */
export function openBaseline(
	fs: object,
	hashes: ReadonlyMap<string, string>,
	covers: (path: string) => boolean = () => true,
): () => void {
	const open = baselines.get(fs) ?? new Set();
	baselines.set(fs, open);
	const baseline = { hashes, covers };
	open.add(baseline);
	return () => void open.delete(baseline);
}

/** Whether an open run or flush would save the live content `hash` of `path`; undefined is no file. */
export function willBeSaved(fs: object, path: string, hash: string | undefined): boolean {
	for (const { hashes, covers } of baselines.get(fs) ?? []) {
		if (covers(path) && hashes.get(path) !== hash) return true;
	}
	return false;
}

/** Whether the next save by `writer` has something to do even if nothing changed. */
export function hasUnsavedWork(fs: object, writer: string): boolean {
	const { edits, savedLater, abandoned } = unsavedEditsOf(fs);
	return edits.size > 0 || savedLater.has(writer) || abandoned.has(writer);
}

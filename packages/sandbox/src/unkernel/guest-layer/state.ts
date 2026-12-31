/**
 * Host state of one distro's guest root layer (#817).
 *
 * `state-<distro>.json` in the store root records what this host last agreed
 * with the cluster (`base`), what it last published, and the data disk stamp
 * of its last clean capture or apply. It is written whole to a temp file,
 * fsynced, renamed, and the directory fsynced, so a crash or power loss leaves
 * either the old or the new state, never half of one, and a save that returned
 * is on disk. Objects are always stored before the state that names them, and the
 * collector keeps every object a recorded manifest or a recorded transfer
 * needs, so a crash between any two writes loses at most work that is redone.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	fsyncSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import {
	ancestorsOf,
	GuestLayerLinkConflictError,
	isExcludedLayerPath,
	isObjectHash,
	isValidLayerPath,
	type LayerEntry,
	type LayerManifest,
	type LayerSeen,
	MAX_SEEN_VALUE,
	manifestObjects,
	mergeManifests,
	normalizeManifest,
	parseManifest,
	parseSeen,
	refuseUnsafeLinks,
	sameEntry,
	sameLayer,
	serializeManifest,
} from "./manifest";
import { GUEST_LAYER_MANIFEST_MAX_BYTES, type GuestLayerStore } from "./store";

const GUEST_LAYER_STATE_VERSION = 1;

/** Largest state file read; a bigger one is unusable. */
const GUEST_LAYER_STATE_MAX_BYTES = 64 * 1024 * 1024;

/** Size and mtime of the data disk image when the layer was last in step with it. */
export interface DiskStamp {
	size: number;
	mtimeMs: number;
}

/** Earlier layers kept as possible merge bases. Only their manifests are kept, not their files. */
const GUEST_LAYER_MAX_ANCESTORS = 8;

/**
 * `seen` keys kept for layers published without one, and for hosts; the highest
 * values stay, and always this host's own. Together they stay below the parser's
 * limit of 1024 keys. Dropping a key only makes a row claim less.
 */
const MAX_SEEN_MANIFESTS = 16;
const MAX_SEEN_HOSTS = 1000;
/** Keys kept for this host itself; more than one only after a peer used a key up. */
const MAX_SEEN_OWN = 16;

/**
 * A layer that was `base` before, or that a merge took in or stands for.
 */
interface GuestLayerAncestor extends GuestLayerRowRef {
	/** What this guest had taken in when this was its base, when the manifest records less. */
	had?: LayerSeen;
	/** Taken in by a merge published at stop that this guest has not applied yet. */
	unapplied?: true;
	/**
	 * Set once the manifest is no longer kept: what a row must have seen to have
	 * possibly been built on this layer or on a newer evicted one next to it.
	 */
	evicted?: LayerSeen;
}

export interface GuestLayerState {
	v: typeof GUEST_LAYER_STATE_VERSION;
	distro: string;
	/** Manifest hash last applied from, or published to, the cluster. */
	base: string | null;
	/** Generation of the row `base` came from. */
	baseGeneration: number;
	/** Manifest hash this host last published. */
	published: string | null;
	/**
	 * Layers this host took in before `base`, newest first (#924). `base` may be a
	 * publish of this host that lost to another host's row; the merge then starts
	 * from the one both have in common. v0.0.350 ignores and drops it.
	 */
	ancestors: GuestLayerAncestor[];
	/** Every publish this guest's content took in, beyond what `base` itself records. */
	seen: LayerSeen;
	disk: DiskStamp | null;
	/**
	 * The stamp of this host's latest publish, saved before its row goes out (#953).
	 * Not part of `seen`: whether that publish happened, and with what, is unknown
	 * until the state after it is saved. v0.0.351 and earlier ignore and drop it.
	 */
	stamped?: LayerSeen;
	/**
	 * Manifests whose objects are being fetched. Their objects and partial
	 * downloads survive collection until the transfer is dropped.
	 */
	pending: string[];
	/** Set before an apply runs and cleared only after a clean one (see {@link resolveApplyIntent}). */
	applying: ApplyIntent | null;
	/**
	 * The state file existed but could not be used, so what this host holds is
	 * unknown: nothing is published until the row applies cleanly once (or,
	 * with no row, until the next capture).
	 */
	held?: boolean;
}

/**
 * Paths an apply was writing or removing. Times are the GUEST's own wall clock
 * (the clock that stamps the partial files), never the host's: `startedAt` is
 * the guest time read just before the script; `endedAt` is 2 s past the later
 * of (that time plus the guest's monotonic uptime elapsed) and the guest wall
 * time read after the failure, so a clock stepped forward or back during the
 * apply stays inside the window (a step forward that is undone before the apply
 * ends does not). `endedAt` null means the end is unknown (a crash, or a guest
 * that cannot be read): every intent path then counts as partial until a clean
 * apply.
 */
export interface ApplyIntent {
	paths: string[];
	startedAt: number;
	endedAt: number | null;
	/**
	 * Stored manifest of what the guest held at `paths` before the first apply
	 * touched them (#925); a path it lacks was not in the guest layer. Absent in
	 * an intent of v0.0.350, and in one that extends such an intent.
	 */
	before?: string;
	/** Stored manifests of what the applies wrote at `paths`, to recognise their files. */
	wrote?: string[];
	/**
	 * Which of `wrote` the latest apply wrote (#977). Absent in an intent of
	 * v0.0.382 and earlier, whose `wrote` does not tell it.
	 */
	lastWrote?: string;
	/**
	 * Directories the applies emptied of what the layer lacks, or removed. The
	 * image files lost there are known only afterwards, as whiteouts `before`
	 * lacks (#951).
	 */
	pruned?: string[];
	/** That list was unreadable or too long: any whiteout not known otherwise may be an apply's. */
	prunedLost?: true;
	/**
	 * Stored manifest of what the guest held at the paths a later apply that ran
	 * to its end, or an undo, could not take back (#951). No apply writes there any
	 * more, so whatever its times, a difference from it is a local edit. Only a
	 * directory the layer lists but that hides its image files is opaque in it. A
	 * directory made over a deletion in it hides them too, and is held on (#961).
	 */
	left?: string;
}

/** Most directories {@link ApplyIntent.pruned} lists. */
const MAX_PRUNED = 100_000;

interface IntentRecord {
	before: LayerManifest;
	wrote: { hash: string; entries: Map<string, LayerEntry> }[];
	/** What the latest apply wrote; null unless it is known and every manifest of `wrote` loaded. */
	last: Map<string, LayerEntry> | null;
}

function intentRecord(store: GuestLayerStore, intent: ApplyIntent): IntentRecord | null {
	const before = loadManifest(store, intent.before ?? null);
	if (!before) return null;
	const listed = intent.wrote ?? [];
	const wrote = listed.flatMap((hash) => {
		const m = loadManifest(store, hash);
		return m ? [{ hash, entries: new Map(m.entries.map((e) => [e.path, e])) }] : [];
	});
	const last =
		wrote.length === listed.length
			? (wrote.find((w) => w.hash === intent.lastWrote)?.entries ?? null)
			: null;
	return { before, wrote, last };
}

/** Whether two entries hold the same content; owners, modes and times aside. */
function sameContent(a: LayerEntry, b: LayerEntry): boolean {
	if (a.type === "file") return b.type === "file" && a.hash === b.hash;
	if (a.type === "symlink") return b.type === "symlink" && a.target === b.target;
	return a.type === b.type;
}

/** Whether `found` is `written`, whole or cut short: its bytes are then the start of the file. */
function isWritten(
	store: GuestLayerStore,
	found: LayerEntry,
	written: LayerEntry | undefined,
): boolean {
	if (!written) return false;
	if (sameContent(found, written)) return true;
	if (found.type !== "file" || written.type !== "file") return false;
	if (found.size >= written.size || !store.has(written.hash)) return false;
	const h = createHash("sha256");
	for (let at = 0; at < found.size;) {
		const chunk = store.readSlice(written.hash, at, Math.min(1024 * 1024, found.size - at));
		if (chunk.length === 0) return false;
		h.update(chunk);
		at += chunk.length;
	}
	return h.digest("hex") === found.hash;
}

/**
 * A local change stamped after the interrupted apply ended. A shared file can
 * carry a later time than that when its publisher's clock runs ahead, so one
 * with the content and time an apply wrote is that apply's (#951).
 */
function editedAfter(
	e: LayerEntry | undefined,
	intent: ApplyIntent,
	record: IntentRecord | null,
): boolean {
	if (!e || e.type === "whiteout" || intent.endedAt === null || e.mtime <= intent.endedAt)
		return false;
	return !record?.wrote.some((w) => {
		const written = w.entries.get(e.path);
		return (
			!!written &&
			written.type !== "whiteout" &&
			written.mtime === e.mtime &&
			sameContent(written, e)
		);
	});
}

/**
 * A file or link where the latest apply wrote only a directory (#977), and that
 * no apply wrote there, whole or cut short: this guest's own whatever its time.
 * A write over a held path drops it from `left` and leaves it to the interruption
 * window again. Without a full record of what the applies wrote, or of which was
 * the latest, nothing is taken for this guest's own here.
 */
function overWrittenDir(
	store: GuestLayerStore,
	e: LayerEntry | undefined,
	record: IntentRecord | null,
): boolean {
	if (!e || (e.type !== "file" && e.type !== "symlink") || !record?.last) return false;
	if (record.last.get(e.path)?.type !== "dir") return false;
	return !record.wrote.some((w) => isWritten(store, e, w.entries.get(e.path)));
}

/** What {@link ApplyIntent.left} holds, by path; empty when there is none or it cannot be read. */
function leftEntries(store: GuestLayerStore, intent: ApplyIntent | null): Map<string, LayerEntry> {
	const m = loadManifest(store, intent?.left ?? null);
	const paths = new Set(intent?.paths ?? []);
	return new Map((m?.entries ?? []).filter((e) => paths.has(e.path)).map((e) => [e.path, e]));
}

/**
 * The paths of `intent` left by applies or undos that ran to their end, and the
 * directories among them that show no image file. Nothing is written there any more.
 */
export function heldPaths(store: GuestLayerStore, intent: ApplyIntent | null): UndoLeftovers {
	const left = [...leftEntries(store, intent).values()];
	return { paths: left.map((e) => e.path), emptied: left.filter(isOpaque).map((e) => e.path) };
}

/** {@link heldPaths} when that is all `intent` covers; null when an apply is still open. */
export function heldOnly(store: GuestLayerStore, intent: ApplyIntent | null): UndoLeftovers | null {
	if (!intent?.left || intent.pruned || intent.prunedLost) return null;
	const held = heldPaths(store, intent);
	const paths = new Set(held.paths);
	return intent.paths.every((p) => paths.has(p)) ? held : null;
}

/**
 * Held paths where the image files stay hidden whatever this guest makes there:
 * an emptied directory, and a deletion that is a directory by now (#961).
 */
function hiddenLeft(
	left: ReadonlyMap<string, LayerEntry>,
	now: ReadonlyMap<string, LayerEntry>,
): Set<string> {
	const hidden = [...left.values()].filter(
		(e) => isOpaque(e) || (e.type === "whiteout" && now.get(e.path)?.type === "dir"),
	);
	return new Set(hidden.map((e) => e.path));
}

/**
 * Held paths where the guest shows no directory. No apply has written there since
 * they were held, so this guest left it so, and what was beneath went with it.
 */
function goneLeft(
	left: ReadonlyMap<string, LayerEntry>,
	now: ReadonlyMap<string, LayerEntry>,
): Set<string> {
	return new Set([...left.keys()].filter((p) => now.get(p)?.type !== "dir"));
}

/** Held paths, those of {@link hiddenLeft} aside, that the guest changed since: local files again. */
export function changedLeftovers(
	store: GuestLayerStore,
	intent: ApplyIntent | null,
	captured: LayerManifest,
): Set<string> {
	const left = leftEntries(store, intent);
	if (left.size === 0) return new Set();
	const now = new Map(captured.entries.map((e) => [e.path, e]));
	const hidden = hiddenLeft(left, now);
	const changed = [...left.values()].filter((e) => {
		if (hidden.has(e.path)) return false;
		const found = now.get(e.path);
		return e.type === "dir" ? found?.type !== "dir" : !sameEntry(found, e);
	});
	return new Set(changed.map((e) => e.path));
}

function isOpaque(e: LayerEntry | undefined): boolean {
	return e?.type === "dir" && !!e.opaque;
}

/** `e` without a claim that the image shows nothing beneath it. */
function notOpaque(e: LayerEntry): LayerEntry {
	if (e.type !== "dir") return e;
	const { opaque: _, ...rest } = e;
	return rest;
}

function isBeneath(path: string, dirs: ReadonlySet<string>): boolean {
	return ancestorsOf(path).some((p) => dirs.has(p));
}

export interface UndoLeftovers {
	paths: string[];
	/** Directories that show no image file and would be shared as opaque. */
	emptied: string[];
}

/**
 * The paths where the guest, holding `after` once an undo ran, does not hold
 * what `target` says (#951). An apply never deletes a path that can hold an
 * excluded one (`root/.<name>`), and deleting a file over an image file leaves a
 * whiteout. A missing file is as good as a wanted whiteout. A directory put back
 * over its own whiteout is opaque and hides the image files it showed, and so is
 * all beneath it: every directory at or beneath a path of `intent`, or beneath a
 * directory it pruned (anywhere when that list is lost), that is opaque while
 * `target` lists it as not opaque counts, and is in `emptied` too. One
 * elsewhere is new, or lost its image files one by one, and those are whiteouts;
 * it is only in `emptied`, when it lies above a path that counts. Beyond the
 * paths of `intent`, any whiteout `target` lacks counts as well, unless a
 * directory `target` wants opaque hides it. `unsure` paths are left alone; one
 * that is opaque now but was not in `before` is only in `emptied`.
 */
export function undoLeftovers(
	intent: ApplyIntent,
	after: LayerManifest,
	target: LayerManifest,
	unsure: readonly string[] = [],
	before: LayerManifest | null = null,
): UndoLeftovers {
	const has = new Map(after.entries.map((e) => [e.path, e]));
	const want = new Map(target.entries.map((e) => [e.path, e]));
	const hidden = new Set(target.entries.filter(isOpaque).map((e) => e.path));
	const left = new Set<string>();
	for (const h of after.entries)
		if (h.type === "whiteout" && !want.has(h.path) && !isBeneath(h.path, hidden)) left.add(h.path);
	for (const path of intent.paths) {
		const [h, w] = [has.get(path), want.get(path)];
		const differs = h ? !w || !sameContent(h, w) : !!w && w.type !== "whiteout";
		if (differs) left.add(path);
	}
	const kept = new Set(unsure);
	const wasOpaque = new Set((before?.entries ?? []).filter(isOpaque).map((e) => e.path));
	const covered = new Set(intent.paths);
	const removed = new Set([...intent.paths, ...(intent.pruned ?? [])]);
	const opaque = after.entries.filter((e) => {
		if (!isOpaque(e) || kept.has(e.path)) return false;
		const wanted = want.get(e.path);
		return wanted?.type === "dir" && !wanted.opaque;
	});
	for (const { path } of opaque)
		if (intent.prunedLost || covered.has(path) || isBeneath(path, removed)) left.add(path);
	const touched = new Set([...left, ...kept].flatMap((path) => [path, ...ancestorsOf(path)]));
	const emptied = [
		...opaque.filter((e) => touched.has(e.path)),
		...after.entries.filter((e) => isOpaque(e) && kept.has(e.path) && !wasOpaque.has(e.path)),
	];
	return { paths: [...left].sort(), emptied: emptied.map((e) => e.path).sort() };
}

/**
 * `intent` for only the paths of `left`, or null for none. Its end stays, and the
 * other paths leave its record, so no later undo brings back what the user has
 * since deleted there (#951). A path it did not cover before is to become what
 * `target` holds. So is an emptied directory: recorded as not opaque, it is never
 * taken for one this guest emptied itself, whatever its time (see
 * {@link resolveApplyIntent}). What a prune removed is named by the paths from here on.
 * `after` is what the guest holds now at paths known not to be half written; it
 * becomes {@link ApplyIntent.left}.
 */
export function narrowIntent(
	store: GuestLayerStore,
	intent: ApplyIntent,
	left: UndoLeftovers,
	target: LayerManifest,
	after: LayerManifest | null = null,
): ApplyIntent | null {
	const { paths } = left;
	if (paths.length === 0) return null;
	const keep = new Set(paths);
	const emptied = new Set(left.emptied);
	const shows = new Set(
		target.entries.filter((e) => emptied.has(e.path) && !isOpaque(e)).map((e) => e.path),
	);
	const known = new Set(intent.paths.filter((p) => !shows.has(p)));
	const above = new Set(paths.flatMap(ancestorsOf));
	const before = loadManifest(store, intent.before ?? null);
	const { pruned: _, prunedLost: __, left: ___, ...rest } = intent;
	const found = (after?.entries ?? [])
		.filter((e) => keep.has(e.path))
		.map((e) => (shows.has(e.path) || isBeneath(e.path, shows) ? e : notOpaque(e)));
	return {
		...rest,
		...(after && found.length > 0
			? { left: store.putBytes(serializeManifest({ ...after, entries: found })) }
			: {}),
		paths: [...keep].sort(),
		...(before
			? {
					before: store.putBytes(
						serializeManifest({
							...before,
							entries: [
								...before.entries.filter((e) =>
									keep.has(e.path) ? known.has(e.path) : e.type === "dir" && above.has(e.path),
								),
								...target.entries.filter((e) => keep.has(e.path) && !known.has(e.path)),
							],
						}),
					),
				}
			: {}),
	};
}

/**
 * What an intent for `paths` records beside them (see {@link ApplyIntent}),
 * given the guest's content `captured` and the entries about to be written. An
 * earlier intent's record of a path stands, unless the path was edited after
 * that apply ended. Of the earlier writes, only those still found are kept, so
 * retries do not pile up objects. For `pruned` directories (emptied or removed)
 * the whiteouts and opaque directories already beneath them are recorded too, and
 * so are all directories above a path, to tell later which of them still showed
 * image files. What an earlier apply may have deleted or emptied is never recorded
 * as the guest's.
 * Nothing is recorded beneath a file or link, or the record could not be read
 * back: the earlier record of the parent stands, unless the parent is the edit.
 *
 * What an apply that ended left behind ({@link ApplyIntent.left}) stays known as
 * such unless this one removes or replaces it (`removals`, `writes`). A write at
 * or beneath a path where the guest holds no directory replaces it by one. Over a
 * deletion that directory hides the image files, so it is recorded as pruned (#961).
 * A directory this guest made over a deletion that stays in `left` is not recorded
 * in `before`: once deleted, it is that deletion again, with nothing to put back.
 * Nor is anything beneath a held path where the guest shows no directory now.
 */
export function recordIntent(
	store: GuestLayerStore,
	earlier: ApplyIntent | null,
	captured: LayerManifest,
	writes: readonly LayerEntry[],
	paths: ReadonlySet<string>,
	pruned: readonly string[] = [],
	removals: readonly string[] = [],
): Pick<ApplyIntent, "before" | "wrote" | "lastWrote" | "pruned" | "prunedLost" | "left"> {
	const record = earlier && intentRecord(store, earlier);
	const earlierPruned = new Set(earlier?.pruned ?? []);
	const wasLost = !!earlier?.prunedLost;
	const left = leftEntries(store, earlier);
	const changed = changedLeftovers(store, earlier, captured);
	const holds = new Map(captured.entries.map((e) => [e.path, e]));
	const hidden = hiddenLeft(left, holds);
	const madeDirs = writes
		.flatMap((e) => (e.type === "dir" ? [e.path, ...ancestorsOf(e.path)] : ancestorsOf(e.path)))
		.filter((p) => left.has(p) && holds.get(p)?.type !== "dir");
	const touched = new Set([
		...removals,
		...writes.filter((e) => e.type !== "dir").map((e) => e.path),
		...madeDirs,
	]);
	const allPruned = new Set([
		...earlierPruned,
		...pruned,
		...madeDirs.filter((p) => left.get(p)?.type === "whiteout"),
	]);
	const stillLeft = [...left.values()].filter(
		(e) => paths.has(e.path) && !touched.has(e.path) && !changed.has(e.path),
	);
	const put = (entries: LayerEntry[]) => {
		const { seen: _, ...rest } = captured;
		return store.putBytes(serializeManifest({ ...rest, entries }));
	};
	const dirs: Pick<ApplyIntent, "pruned" | "prunedLost"> =
		wasLost || allPruned.size > MAX_PRUNED
			? { prunedLost: true }
			: allPruned.size > 0
				? { pruned: [...allPruned].sort() }
				: {};
	const held = stillLeft.length > 0 ? { left: put(stillLeft) } : {};
	if (earlier && !record) return { ...dirs, ...held };
	const known = new Set(earlier?.paths ?? []);
	const now = captured.entries.filter((e) => paths.has(e.path));
	const before = new Map((record?.before.entries ?? []).map((e) => [e.path, e]));
	const isEdit = (e: LayerEntry) =>
		changed.has(e.path) ||
		hidden.has(e.path) ||
		overWrittenDir(store, e, record) ||
		(!!earlier && editedAfter(e, earlier, record));
	for (const path of left.keys()) if (!holds.has(path) || !paths.has(path)) before.delete(path);
	const madeOver = new Set(
		stillLeft.filter((e) => e.type === "whiteout" && hidden.has(e.path)).map((e) => e.path),
	);
	for (const path of madeOver) before.delete(path);
	const gone = goneLeft(left, holds);
	for (const path of [...before.keys()]) if (isBeneath(path, gone)) before.delete(path);
	const replaced = new Set<string>();
	for (const e of now) if (e.type !== "dir" && known.has(e.path) && isEdit(e)) replaced.add(e.path);
	if (replaced.size > 0)
		for (const path of [...before.keys()]) if (isBeneath(path, replaced)) before.delete(path);
	const fits = (path: string) =>
		ancestorsOf(path).every((p) => (before.get(p)?.type ?? "dir") === "dir");
	const doubtful = (path: string) =>
		wasLost || earlierPruned.has(path) || isBeneath(path, earlierPruned);
	for (const e of now) {
		if (madeOver.has(e.path) || !fits(e.path)) continue;
		if (known.has(e.path)) {
			if (isEdit(e)) before.set(e.path, isOpaque(before.get(e.path)) ? e : notOpaque(e));
		} else if (!doubtful(e.path)) before.set(e.path, e);
		else if (e.type !== "whiteout" && !before.has(e.path)) before.set(e.path, notOpaque(e));
	}
	// With an earlier intent, only what its applies cannot have changed is recorded.
	const above = new Set([...paths, ...allPruned].flatMap(ancestorsOf));
	const earlierAbove = new Set([...known, ...earlierPruned].flatMap(ancestorsOf));
	for (const e of captured.entries) {
		if (before.has(e.path) || known.has(e.path) || !fits(e.path)) continue;
		if (e.type === "whiteout") {
			if (isBeneath(e.path, allPruned) && !doubtful(e.path)) before.set(e.path, e);
		} else if (isOpaque(e) && isBeneath(e.path, allPruned)) {
			if (!doubtful(e.path)) before.set(e.path, e);
		} else if (e.type === "dir" && (above.has(e.path) || allPruned.has(e.path))) {
			if (!earlierAbove.has(e.path) && !earlierPruned.has(e.path))
				before.set(e.path, wasLost ? notOpaque(e) : e);
		}
	}
	const found = (record?.wrote ?? []).filter((w) =>
		now.some((e) => isWritten(store, e, w.entries.get(e.path))),
	);
	const wrote = put(writes.filter((e) => paths.has(e.path)));
	return {
		before: put([...before.values()]),
		wrote: [...new Set([...found.map((w) => w.hash), wrote])],
		lastWrote: wrote,
		...dirs,
		...held,
	};
}

/**
 * A capture taken while an interrupted apply is recorded, without that apply's
 * work. A change stamped after the apply's end is a genuine local edit and is
 * kept. There is no lower bound: a guest clock stepping back mid-apply cannot
 * make a partial file look like an edit.
 *
 * Any other intent path that `row` (null when the row is gone) lists is taken
 * from it, so partial contents are never merged or published. A local edit or
 * deletion made before the end cannot be told apart there and yields to it.
 *
 * What an apply that ended left behind (`left`) is no longer being written. An
 * emptied directory there, one that took the place of a deletion (#961), and any
 * made beneath either since, is this guest's own but
 * for its opaque flag, whatever the times: the merge sees it replaced, deleted or
 * with another mode as that edit. Anything else there is an edit once it differs.
 * Where a held path shows no directory, nothing the row does not list is put
 * back beneath it: it was deleted with the directory, whatever is held there.
 *
 * A path no row lists must not lose this guest's own file (#925). A file that
 * is what the guest held before stays; one that is what an apply wrote, or the
 * start of it, and a missing one become what the guest held before. Anything
 * else is an edit or damage: it stays and is returned in `unsure`, and the
 * caller must not publish or delete it. An intent without a record takes `base`
 * for what the guest held, and cannot recognise what the apply wrote.
 *
 * Image files the apply removed (#951): a whiteout beneath a pruned or removed
 * directory that was not there before is left out. Such a directory, and any
 * beneath it, does not count as opaque unless it was before or the row says so;
 * nor does an intent path the row lists as not opaque. This holds whatever their
 * times, so a deletion of the user's own there is left out too, never undone.
 * When the list of those directories is lost, that goes for every whiteout
 * neither the record, the row nor `base` has.
 *
 * Nothing stays beneath a path that becomes or is a file, link or whiteout,
 * with a row or without, whether the apply wrote, removed or emptied it. When an
 * edit, an `unsure` path or another file of this guest's own lies there, the
 * directory stays instead: the merge then decides, and where no row lists it, it
 * is `unsure` too. So no `unsure` path is ever removed or overwritten. What the
 * guest held beneath a file or link that is `unsure` cannot be put back and is
 * returned in `lost`.
 */
export function resolveApplyIntent(
	store: GuestLayerStore,
	local: LayerManifest,
	intent: ApplyIntent,
	row: LayerManifest | null,
	base: LayerManifest | null,
): { manifest: LayerManifest; unsure: string[]; lost: string[] } {
	const record = intentRecord(store, intent);
	const byPath = (m: LayerManifest | null | undefined) =>
		new Map((m?.entries ?? []).map((e) => [e.path, e]));
	const l = byPath(local);
	const r = byPath(row);
	const b = byPath(base);
	const before = record ? byPath(record.before) : b;
	const pruned = new Set(intent.pruned ?? []);
	const prunedLost = !!intent.prunedLost;
	const paths = new Set(intent.paths);
	const left = leftEntries(store, intent);
	const leftDirs = hiddenLeft(left, l);
	const gone = goneLeft(left, l);
	const changed = changedLeftovers(store, intent, local);
	const edits = new Set<string>();
	const unsure = new Set<string>();
	const lost: string[] = [];
	/** An image file may show at `path` again: no directory above became opaque by itself. */
	const uncover = (path: string) => {
		for (const p of ancestorsOf(path)) {
			const dir = l.get(p);
			if (!dir || !isOpaque(dir) || isOpaque(r.get(p))) continue;
			if (!isOpaque(before.get(p) ?? b.get(p))) l.set(p, notOpaque(dir));
		}
	};
	const removed = new Set([...paths, ...pruned]);
	/** `path` lies in a directory that is rightly opaque, so its own flag says nothing more. */
	const inOpaque = (path: string) =>
		ancestorsOf(path).some(
			(p) => isOpaque(l.get(p)) && (isOpaque(r.get(p)) || isOpaque(before.get(p) ?? b.get(p))),
		);
	const emptiedBelow = local.entries.filter(
		(e) =>
			isOpaque(e) &&
			(isBeneath(e.path, removed) || (prunedLost && !isOpaque(b.get(e.path)))) &&
			!inOpaque(e.path),
	);
	const below = new Set(emptiedBelow.map((e) => e.path));
	for (const path of new Set([...removed, ...below])) {
		const found = l.get(path);
		const was = before.get(path);
		const shared = r.get(path);
		if (leftDirs.has(path) || (!removed.has(path) && isBeneath(path, leftDirs))) {
			if (!found) continue;
			edits.add(path);
			if (isOpaque(found) && !isOpaque(shared) && !inOpaque(path)) l.set(path, notOpaque(found));
			continue;
		}
		if (!shared && isBeneath(path, gone)) {
			l.delete(path);
			continue;
		}
		const edited =
			changed.has(path) ||
			editedAfter(found, intent, record) ||
			overWrittenDir(store, found, record);
		if (edited) edits.add(path);
		if (
			found &&
			isOpaque(found) &&
			!isOpaque(shared) &&
			(was?.type === "dir" || (was && shared?.type !== "dir")
				? was.type === "dir" && !isOpaque(was)
				: shared?.type === "dir" || prunedLost || pruned.has(path) || below.has(path))
		) {
			l.set(path, shared && !edited ? shared : notOpaque(found));
			continue;
		}
		if (edited || !paths.has(path)) continue;
		if (shared) {
			l.set(path, shared);
			continue;
		}
		// A directory of the image, never changed here, that a cut removal touched.
		if (found?.type === "dir" && !was && record && (prunedLost || pruned.has(path))) continue;
		if (found && found.type !== "whiteout") {
			const ours = record?.wrote.some((w) => isWritten(store, found, w.entries.get(path)));
			if (!ours) {
				if (!was || !sameContent(found, was)) unsure.add(path);
				continue;
			}
		}
		if (was) l.set(path, was);
		else {
			l.delete(path);
			if (found?.type === "whiteout") uncover(path);
		}
	}
	const blockers = new Set([...l.values()].filter((e) => e.type !== "dir").map((e) => e.path));
	if (blockers.size > 0) {
		const found = byPath(local);
		for (const e of local.entries) {
			if (!unsure.has(e.path)) {
				if (e.type === "whiteout" || e.type === "dir") continue;
				if (paths.has(e.path) && !edits.has(e.path)) continue;
			}
			for (const p of ancestorsOf(e.path)) {
				if (!blockers.delete(p)) continue;
				const dir = found.get(p);
				const merges = r.has(p);
				if (!dir) l.delete(p);
				else l.set(p, !merges || isOpaque(before.get(p)) ? dir : notOpaque(dir));
				if (!merges) unsure.add(p);
			}
		}
		for (const [path, e] of [...l]) {
			if (!isBeneath(path, blockers)) continue;
			l.delete(path);
			if (e.type !== "whiteout" && e === before.get(path) && isBeneath(path, unsure))
				lost.push(path);
		}
	}
	// A manifest cannot hold an opaque directory above one that is not, so what lies
	// beneath an `unsure` opaque one stays as found, or the undo would write it.
	const keptOpaque = new Set([...unsure].filter((p) => isOpaque(l.get(p))));
	if (keptOpaque.size > 0)
		for (const e of local.entries)
			if (isOpaque(e) && l.get(e.path)?.type === "dir" && isBeneath(e.path, keptOpaque))
				l.set(e.path, e);
	for (const e of local.entries) {
		if (e.type !== "whiteout" || !(prunedLost ? !b.has(e.path) : isBeneath(e.path, pruned)))
			continue;
		if (before.has(e.path) || r.has(e.path) || l.get(e.path) !== e) continue;
		l.delete(e.path);
		uncover(e.path);
	}
	const manifest = normalizeManifest({ ...local, entries: [...l.values()] });
	return { manifest, unsure: [...unsure].sort(), lost };
}

/** `value` as {@link ApplyIntent.pruned}; one bad path voids it, since a dropped one loses protection. */
function parsePruned(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length > MAX_PRUNED) return null;
	const ok = value.every(
		(p) => typeof p === "string" && isValidLayerPath(p) && !isExcludedLayerPath(p),
	);
	return ok ? value : null;
}

function parseIntent(value: unknown): ApplyIntent | null {
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	if (!Array.isArray(v.paths) || typeof v.startedAt !== "number") return null;
	const pruned = v.pruned === undefined ? undefined : parsePruned(v.pruned);
	const lost = pruned === null || (v.prunedLost !== undefined && v.prunedLost !== false);
	return {
		paths: v.paths.filter((p): p is string => typeof p === "string"),
		startedAt: v.startedAt,
		endedAt: typeof v.endedAt === "number" ? v.endedAt : null,
		...(isObjectHash(v.before) && Array.isArray(v.wrote)
			? {
					before: v.before,
					wrote: v.wrote.filter(isObjectHash),
					...(isObjectHash(v.lastWrote) ? { lastWrote: v.lastWrote } : {}),
				}
			: {}),
		...(lost ? { prunedLost: true as const } : pruned ? { pruned } : {}),
		...(isObjectHash(v.left) ? { left: v.left } : {}),
	};
}

export function emptyGuestLayerState(distro: string): GuestLayerState {
	return {
		v: GUEST_LAYER_STATE_VERSION,
		distro,
		base: null,
		baseGeneration: 0,
		published: null,
		ancestors: [],
		seen: {},
		disk: null,
		pending: [],
		applying: null,
	};
}

function statePath(store: GuestLayerStore, distro: string): string {
	if (!/^[a-z0-9]+$/.test(distro)) throw new Error(`invalid distro name ${JSON.stringify(distro)}`);
	return join(store.root, `state-${distro}.json`);
}

function hashOrNull(value: unknown): string | null {
	return isObjectHash(value) ? value : null;
}

/** One bad entry empties the list: a merge must not skip a layer it cannot judge. */
function parseAncestors(value: unknown): GuestLayerAncestor[] {
	if (!Array.isArray(value)) return [];
	const out: GuestLayerAncestor[] = [];
	for (const a of value.slice(0, 2 * GUEST_LAYER_MAX_ANCESTORS)) {
		const evicted = parseSeen(a?.evicted);
		const had = parseSeen(a?.had);
		if (!isObjectHash(a?.manifest) || !Number.isSafeInteger(a.generation) || a.generation < 0)
			return [];
		if (a.evicted !== undefined && !evicted) return [];
		out.push({
			manifest: a.manifest,
			generation: a.generation,
			...(evicted ? { evicted } : {}),
			...(had ? { had } : {}),
			...(a.unapplied === true ? { unapplied: true as const } : {}),
		});
	}
	return out;
}

/**
 * Read the state, or an empty one when it is missing. A state file that
 * exists but cannot be used (torn, foreign, too large) reads as empty with
 * `held` set, so a partial capture cannot win a merge before the row has
 * applied cleanly once.
 */
export function readGuestLayerState(store: GuestLayerStore, distro: string): GuestLayerState {
	if (!existsSync(statePath(store, distro))) return emptyGuestLayerState(distro);
	return readStateFile(store, distro).state;
}

/** The state in an existing file; `whole` is false when a manifest it names was dropped as malformed. */
function readStateFile(
	store: GuestLayerStore,
	distro: string,
): { state: GuestLayerState; whole: boolean } {
	const path = statePath(store, distro);
	const unusable = { state: { ...emptyGuestLayerState(distro), held: true }, whole: false };
	try {
		let text: string;
		const fd = openSync(path, "r");
		try {
			const size = fstatSync(fd).size;
			if (size > GUEST_LAYER_STATE_MAX_BYTES) return unusable;
			const buf = Buffer.alloc(size);
			let n = 0;
			while (n < size) {
				const r = readSync(fd, buf, n, size - n, n);
				if (r === 0) break;
				n += r;
			}
			text = buf.toString("utf8", 0, n);
		} finally {
			closeSync(fd);
		}
		const raw = JSON.parse(text) as Record<string, unknown>;
		if (!raw || raw.v !== GUEST_LAYER_STATE_VERSION || raw.distro !== distro) return unusable;
		const disk = raw.disk as Record<string, unknown> | null;
		const state: GuestLayerState = {
			v: GUEST_LAYER_STATE_VERSION,
			distro,
			base: hashOrNull(raw.base),
			baseGeneration:
				typeof raw.baseGeneration === "number" && Number.isInteger(raw.baseGeneration)
					? Math.max(0, raw.baseGeneration)
					: 0,
			published: hashOrNull(raw.published),
			ancestors: parseAncestors(raw.ancestors),
			seen: parseSeen(raw.seen) ?? {},
			...(raw.stamped ? { stamped: parseSeen(raw.stamped) ?? {} } : {}),
			disk:
				disk && typeof disk.size === "number" && typeof disk.mtimeMs === "number"
					? { size: disk.size, mtimeMs: disk.mtimeMs }
					: null,
			pending: Array.isArray(raw.pending) ? raw.pending.filter(isObjectHash) : [],
			applying: parseIntent(raw.applying),
			// A base that was there but cannot be told is not "no base" (#925).
			...(raw.held === true || (raw.base !== null && !isObjectHash(raw.base))
				? { held: true }
				: {}),
		};
		const count = (value: unknown) => (Array.isArray(value) ? value.length : value ? -1 : 0);
		const intent = raw.applying as Record<string, unknown> | null | undefined;
		const whole =
			(intent?.before ?? null) === (state.applying?.before ?? null) &&
			count(intent?.wrote) === (state.applying?.wrote?.length ?? 0) &&
			(intent?.lastWrote ?? null) === (state.applying?.lastWrote ?? null) &&
			(intent?.left ?? null) === (state.applying?.left ?? null) &&
			(raw.base ?? null) === state.base &&
			(raw.published ?? null) === state.published &&
			count(raw.pending) === state.pending.length &&
			count(raw.ancestors) === state.ancestors.length;
		return { state, whole };
	} catch {
		return unusable;
	}
}

/**
 * File calls the state writer makes, injectable so tests can check their order
 * and failures. `platform` decides whether the directory is fsynced.
 */
export interface GuestLayerStateFileOps {
	platform: NodeJS.Platform;
	openSync(path: string, flags: string, mode?: number): number;
	writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
	fsyncSync(fd: number): void;
	closeSync(fd: number): void;
	renameSync(from: string, to: string): void;
	rmSync(path: string, options: { force: boolean }): void;
}

const NODE_STATE_FILE_OPS: GuestLayerStateFileOps = {
	platform: process.platform,
	openSync: (path, flags, mode) => openSync(path, flags, mode),
	writeSync: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length),
	fsyncSync: (fd) => fsyncSync(fd),
	closeSync: (fd) => closeSync(fd),
	renameSync: (from, to) => renameSync(from, to),
	rmSync: (path, options) => rmSync(path, options),
};

/** Error codes a filesystem gives when it cannot fsync a directory at all. */
const DIR_FSYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

/**
 * Make the rename durable. Windows cannot open a directory as a file, and its
 * rename is not ordered by a directory fsync, so it is skipped there; a
 * filesystem that reports it cannot fsync directories is tolerated. Any other
 * error (EIO, ENOSPC) is real and thrown.
 */
function fsyncDir(ops: GuestLayerStateFileOps, dir: string): void {
	if (ops.platform === "win32") return;
	const fd = ops.openSync(dir, "r");
	try {
		ops.fsyncSync(fd);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (!code || !DIR_FSYNC_UNSUPPORTED.has(code)) throw error;
	} finally {
		ops.closeSync(fd);
	}
}

/**
 * Replace the state durably: temp file, fsync, rename, directory fsync. When
 * it throws, the old state is still the one on disk (the temp file is removed);
 * callers must not start work the new state was meant to record.
 */
export function writeGuestLayerState(
	store: GuestLayerStore,
	state: GuestLayerState,
	ops: GuestLayerStateFileOps = NODE_STATE_FILE_OPS,
): void {
	const path = statePath(store, state.distro);
	const tmp = join(store.root, `.state-${state.distro}-${randomUUID()}.tmp`);
	try {
		const data = Buffer.from(`${JSON.stringify(state)}\n`);
		const fd = ops.openSync(tmp, "wx", 0o600);
		try {
			let n = 0;
			while (n < data.length) n += ops.writeSync(fd, data, n, data.length - n);
			ops.fsyncSync(fd);
		} finally {
			ops.closeSync(fd);
		}
		ops.renameSync(tmp, path);
	} catch (error) {
		ops.rmSync(tmp, { force: true });
		throw error;
	}
	fsyncDir(ops, store.root);
}

/** Whether the disk changed since the last clean capture or apply. */
export function diskChanged(state: GuestLayerState, now: DiskStamp): boolean {
	return !state.disk || state.disk.size !== now.size || state.disk.mtimeMs !== now.mtimeMs;
}

/** Load a stored manifest, or null when it is missing or invalid. */
export function loadManifest(store: GuestLayerStore, hash: string | null): LayerManifest | null {
	if (!hash || !store.has(hash)) return null;
	try {
		if (store.size(hash) > GUEST_LAYER_MANIFEST_MAX_BYTES) return null;
		return parseManifest(store.readText(hash));
	} catch {
		return null;
	}
}

/** The replicated row's view of the layer, as far as publishing needs it. */
export interface GuestLayerRowRef {
	manifest: string;
	generation: number;
}

export interface PublishPlan {
	/** Manifest to publish; null when there is nothing new to publish. */
	manifest: LayerManifest | null;
	manifestHash: string | null;
	generation: number;
	/** Content conflicts, restored directory ancestors, and dropped descendants (see mergeManifests). */
	conflicts: string[];
	/** Files kept although the other side may have deleted them: the common layer is unknown. */
	unsure: string[];
	/** The row moved on since `base` and the result is a merge. */
	merged: boolean;
	/** What this guest has taken in once `manifest` (or, without one, the row) is its base. */
	seen: LayerSeen;
	/** Layers to keep as ancestors once this guest took the row in. */
	taken: GuestLayerRowRef[];
	/** With a merge to publish: the capture it was made from, stamped like it. */
	capture?: LayerManifest;
}

/** Store only a manifest that every peer's bounded loader can read back. */
function storePublishManifest(store: GuestLayerStore, manifest: LayerManifest): string {
	const text = serializeManifest(manifest);
	if (Buffer.byteLength(text) > GUEST_LAYER_MANIFEST_MAX_BYTES) {
		throw new Error(
			`guest layer exceeds the manifest byte limit of ${GUEST_LAYER_MANIFEST_MAX_BYTES}; nothing was published`,
		);
	}
	return store.putBytes(text);
}

/** {@link mergeManifests}, naming the links this guest can change when it refuses. */
function mergeWithRow(base: LayerManifest | null, local: LayerManifest, row: LayerManifest) {
	try {
		return mergeManifests(base, local, row);
	} catch (error) {
		if (!(error instanceof GuestLayerLinkConflictError)) throw error;
		const shared = new Map(row.entries.map((e) => [e.path, e]));
		const own = new Map(local.entries.map((e) => [e.path, e]));
		throw new GuestLayerLinkConflictError(
			error.reason,
			error.links,
			error.links.filter((path) => {
				const mine = own.get(path);
				if (mine?.type !== "symlink") return false;
				const theirs = shared.get(path);
				return theirs?.type !== "symlink" || theirs.target !== mine.target;
			}),
		);
	}
}

function seenOf(layer: GuestLayerRowRef, manifest: LayerManifest | null): LayerSeen {
	return manifest?.seen ?? { [layer.manifest]: layer.generation };
}

/** Whether `key` stamps publishes of `siteId` (see {@link stampKey}). */
function isOwnKey(siteId: string, key: string): boolean {
	return key === siteId || key.startsWith(`${siteId}+`);
}

/** This host's stamps in `seen`. */
export function ownStamps(siteId: string, seen: LayerSeen): LayerSeen {
	return Object.fromEntries(Object.entries(seen).filter(([key]) => isOwnKey(siteId, key)));
}

/**
 * The key of this host's next stamp and the highest value known for it (#953).
 * The first of `sources` with a key of this host decides, so what this host
 * recorded comes before what a row claims. A key a peer used up is replaced by
 * a random one no layer can have named, so its stamp is above every earlier one
 * whatever the clock says. The plain site id is only for a host with no key yet.
 */
function stampKey(siteId: string, sources: readonly LayerSeen[]): { key: string; last: number } {
	const own = sources.map((seen) => ownStamps(siteId, seen));
	const first = own.find((seen) => Object.keys(seen).length > 0);
	if (!first) return { key: siteId, last: 0 };
	const live = Object.keys(first)
		.map((key) => ({ key, last: Math.max(...own.map((seen) => seen[key] ?? 0)) }))
		.filter(({ last }) => last < MAX_SEEN_VALUE)
		.sort((a, b) => b.last - a.last);
	return live[0] ?? { key: `${siteId}+${randomBytes(8).toString("hex")}`, last: 0 };
}

/**
 * Every publish `all` took in, bounded. `own` is this host and `live` the key it
 * stamps with, which always has a place, even before its first stamp; of its
 * other keys those named first stay, so
 * a row cannot push out what this host recorded.
 */
function joinSeen(own: string, live: string, ...all: readonly LayerSeen[]): Record<string, number> {
	const out = new Map<string, number>();
	for (const seen of all) {
		for (const [key, n] of Object.entries(seen)) out.set(key, Math.max(n, out.get(key) ?? 0));
	}
	const mine = [...out.keys()]
		.filter((key) => isOwnKey(own, key))
		.sort((a, b) => Number(b === live) - Number(a === live));
	const newest = [...out].sort((a, b) => b[1] - a[1]).map(([key]) => key);
	const manifests = newest.filter(isObjectHash).slice(MAX_SEEN_MANIFESTS);
	const reserved = out.has(live) ? 0 : 1;
	const extra = mine.splice(MAX_SEEN_OWN - reserved);
	const hosts = newest
		.filter((key) => !isObjectHash(key) && !isOwnKey(own, key))
		.slice(MAX_SEEN_HOSTS - mine.length - reserved);
	for (const key of [...manifests, ...extra, ...hosts]) out.delete(key);
	return Object.fromEntries(out);
}

/** `seen` with every key of this host but `live` used up, so none of them is ever stamped again. */
function retireKeys(own: string, live: string, seen: LayerSeen): Record<string, number> {
	return Object.fromEntries(
		Object.entries(seen).map(([key, n]) => [
			key,
			key !== live && isOwnKey(own, key) ? MAX_SEEN_VALUE : n,
		]),
	);
}

/** Whether `outer` took in every publish `inner` did. */
function includesSeen(outer: LayerSeen, inner: LayerSeen): boolean {
	return Object.entries(inner).every(([key, n]) => (outer[key] ?? -1) >= n);
}

/**
 * Whether `row` was built on `layer`, or null when that cannot be told: the row
 * may have dropped the missing keys as too many, or the layer came from a
 * version that records nothing.
 *
 * A row without `seen` counts as built on every layer of a lower generation,
 * which simultaneous publishes never have. So does a row with `seen` on a base
 * without it that another host published.
 */
function builtOn(
	row: GuestLayerRowRef,
	seen: LayerSeen | undefined,
	layer: GuestLayerAncestor,
	layerSeen: LayerSeen | undefined,
	adopted: boolean,
): boolean | null {
	const newer = row.generation > layer.generation;
	if (!seen) return newer;
	if (!layerSeen) {
		if ((seen[layer.manifest] ?? -1) >= layer.generation) return true;
		return newer && (adopted || null);
	}
	const missing = Object.entries(layerSeen).filter(([key, n]) => !((seen[key] ?? -1) >= n));
	if (missing.length === 0) return true;
	const manifests = Object.keys(seen).filter(isObjectHash).length;
	const hosts = Object.keys(seen).length - manifests;
	const dropped = missing.every(
		([key]) =>
			seen[key] === undefined &&
			(isObjectHash(key) ? manifests >= MAX_SEEN_MANIFESTS : hosts >= MAX_SEEN_HOSTS),
	);
	return dropped ? null : false;
}

interface MergeBase {
	base: LayerManifest | null;
	/** Why there is no base: the common layer is not known, or none of `known` is common. */
	lost: boolean;
	/** This host has no record of any layer, as after a guest reset. */
	unrecorded?: boolean;
	known: LayerManifest[];
}

/**
 * The layer a merge with `row` starts from (#924): one both this guest and the
 * row's publishers took in, that itself took in everything both did. A path it
 * has and one side lacks was then deleted there. A layer that misses a publish
 * both took in is never used: what that publish changed would read as a change
 * of one side. Nor is any other when the common layer is evicted, unreadable or
 * unknown. There is then no base, and both sides are kept whole.
 *
 * A row that took in a publish of this host its state does not hold has none
 * either: the publish was a merge made with an apply pending, or the state was
 * lost or not saved after it. What this guest held then is unknown, so any layer
 * it does know would show the row's answer to that publish as this guest's change.
 *
 * A row without `seen` starts from the newest layer of a lower generation.
 */
function mergeBase(
	siteId: string,
	store: GuestLayerStore,
	state: GuestLayerState,
	row: GuestLayerRowRef,
	remote: LayerManifest,
	held: LayerSeen,
): MergeBase {
	const known: LayerManifest[] = [];
	if (!includesSeen(held, ownStamps(siteId, remote.seen ?? {})))
		return { base: null, lost: true, known, unrecorded: !state.base && !state.published };
	if (!state.base) return { base: null, lost: false, known };
	const rowTaken = includesSeen(held, seenOf(row, remote));
	const both = commonSeen(held, remote.seen ?? {});
	const base = { manifest: state.base, generation: state.baseGeneration, had: held };
	let lost = false;
	for (const layer of [base, ...state.ancestors] as GuestLayerAncestor[]) {
		if (layer.unapplied) continue;
		if (layer.manifest === row.manifest && rowTaken) return { base: remote, lost: false, known };
		const manifest = layer.evicted ? null : loadManifest(store, layer.manifest);
		if (manifest || layer.evicted) {
			const adopted = layer === base && state.published !== state.base;
			const built = builtOn(row, remote.seen, layer, layer.evicted ?? manifest?.seen, adopted);
			if (built === false) {
				if (manifest) known.push(manifest);
				continue;
			}
			const has = layer.had ?? seenOf(layer, manifest);
			if (built && manifest && includesSeen(has, both))
				return { base: manifest, lost: false, known };
			lost = true;
			// `both` then lacks what the row dropped, so an older layer could pass wrongly.
			if (built === null) break;
		}
		lost = true;
		if (!remote.seen) break;
	}
	return { base: null, lost: lost || Object.keys(both).length > 0, known };
}

/**
 * The merge of `base` and `row` without this guest's unpublished changes, when
 * neither was built on the other: another host that took both in may have made
 * it too, and a row built there has no other layer in common with this guest.
 */
function storeCommonMerge(
	store: GuestLayerStore,
	from: LayerManifest | null,
	base: { layer: LayerManifest | null; seen: LayerSeen; generation: number },
	row: { layer: LayerManifest; generation: number },
	seen: LayerSeen,
): GuestLayerRowRef[] {
	if (!from || !base.layer || !row.layer.seen) return [];
	if (includesSeen(row.layer.seen, base.seen) || includesSeen(base.seen, row.layer.seen)) return [];
	try {
		const { manifest } = mergeManifests(from, base.layer, row.layer);
		return [
			{
				manifest: storePublishManifest(store, { ...manifest, seen }),
				generation: Math.max(base.generation, row.generation),
			},
		];
	} catch (error) {
		// Only this guest's unpublished changes made the merge possible.
		if (error instanceof GuestLayerLinkConflictError) return [];
		throw error;
	}
}

/**
 * Files, links and empty directories a merge without a base kept that may have
 * been deleted. With the common layer lost, that is any path only one side has.
 * Otherwise the row was built on nothing this host held, so only a path missing
 * here can be one. A host with no record of any layer lacks shared paths because
 * it never held them, so only a path the row lacks can be one there (#946).
 */
function unsurePaths(
	from: MergeBase,
	local: LayerManifest,
	row: LayerManifest,
	merged: LayerManifest,
): string[] {
	if (from.base) return [];
	const paths = (m: LayerManifest) => new Set(m.entries.map((e) => e.path));
	const [l, r] = [paths(local), paths(row)];
	const held = new Set(from.known.flatMap((m) => m.entries.map((e) => e.path)));
	const parents = new Set(
		merged.entries
			.filter((e) => e.type !== "whiteout")
			.map((e) => e.path.slice(0, Math.max(0, e.path.lastIndexOf("/")))),
	);
	// An empty directory that is not opaque shows image files.
	const counts = (e: LayerEntry) =>
		e.type === "file" ||
		e.type === "symlink" ||
		(e.type === "dir" && e.opaque && !parents.has(e.path));
	return merged.entries
		.filter(counts)
		.map((e) => e.path)
		.filter((p) => {
			if (from.unrecorded) return l.has(p) && !r.has(p);
			return from.lost ? l.has(p) !== r.has(p) : !l.has(p) && held.has(p);
		});
}

/** What a row built on either of two neighbouring layers has seen at least. */
function commonSeen(a: LayerSeen, b: LayerSeen): LayerSeen {
	const other = new Map(Object.entries(b));
	return Object.fromEntries(
		Object.entries(a).flatMap(([key, n]) => {
			const m = other.get(key);
			return m === undefined ? [] : [[key, Math.min(n, m)]];
		}),
	);
}

/**
 * Make `next` the base, keeping the old one and `next.taken` as ancestors. Past
 * the limit the ancestor that leaves the smallest gap for its age is evicted, so
 * recent ones are dense, old ones sparse, and the oldest stays. An evicted layer
 * leaves what it had seen, so {@link mergeBase} notices a row that needs it.
 * Neighbouring evicted layers share one such marker, so there are fewer markers
 * than ancestors.
 */
export function advanceBase(
	store: GuestLayerStore,
	state: GuestLayerState,
	next: {
		manifest: string;
		generation: number;
		seen: LayerSeen;
		taken: readonly GuestLayerRowRef[];
	},
): void {
	if (state.base !== next.manifest) {
		const all: GuestLayerAncestor[] = [...next.taken];
		if (state.base) {
			const layer = { manifest: state.base, generation: state.baseGeneration };
			const recorded = seenOf(layer, loadManifest(store, state.base));
			all.push({
				...layer,
				...(includesSeen(recorded, state.seen) ? {} : { had: state.seen }),
			});
		}
		const fresh = new Set(all.map((a) => a.manifest));
		for (const a of state.ancestors) {
			if (!a.evicted && fresh.has(a.manifest)) continue;
			const { unapplied, ...layer } = a;
			const applied =
				!unapplied || includesSeen(next.seen, seenOf(layer, loadManifest(store, a.manifest)));
			all.push(applied ? layer : a);
		}
		const at = all.findIndex((a) => !a.evicted && a.manifest === next.manifest);
		if (at >= 0) all.splice(at, 1);
		const kept = all.filter((a) => !a.evicted);
		while (kept.length > GUEST_LAYER_MAX_ANCESTORS) {
			const at = (i: number) => kept[i]?.generation ?? 0;
			let drop = 1;
			let least = Infinity;
			for (let i = 1; i < kept.length - 1; i++) {
				const gap = (at(i - 1) - at(i + 1)) / Math.max(1, next.generation - at(i));
				if (gap < least) [least, drop] = [gap, i];
			}
			for (const layer of kept.splice(drop, 1)) {
				// Without a record any row may have been built on it.
				const evicted = loadManifest(store, layer.manifest)?.seen ?? {};
				all[all.indexOf(layer)] = {
					manifest: layer.manifest,
					generation: layer.generation,
					evicted,
				};
			}
		}
		state.ancestors = [];
		for (const layer of all) {
			const last = state.ancestors.at(-1);
			if (!last?.evicted || !layer.evicted) {
				state.ancestors.push(layer);
				continue;
			}
			state.ancestors[state.ancestors.length - 1] = {
				manifest: layer.manifest,
				generation: Math.min(last.generation, layer.generation),
				evicted: commonSeen(last.evicted, layer.evicted),
			};
		}
	}
	state.base = next.manifest;
	state.baseGeneration = next.generation;
	state.seen = next.seen;
}

/**
 * Record a merge this guest publishes but has not applied: the capture it was
 * made from becomes the base, so a later change here counts as one, and what the
 * merge took in waits among the ancestors until it is applied. With an apply
 * pending the capture may hold partial files and `base` is what an undo restores,
 * so nothing changes; {@link mergeBase} notices a row built on the merge.
 */
export function noteMergedPublish(
	store: GuestLayerStore,
	state: GuestLayerState,
	plan: PublishPlan,
): void {
	if (!plan.capture || state.applying) return;
	advanceBase(store, state, {
		manifest: storePublishManifest(store, plan.capture),
		generation: plan.generation,
		seen: plan.capture.seen ?? {},
		taken: plan.taken.map((layer) => ({ ...layer, unapplied: true })),
	});
}

/**
 * Decide what to publish after a local capture. When the row still names
 * `base`, the capture is published as is. When the row moved on, the capture
 * is merged three ways with the row's manifest (see {@link mergeBase} for the
 * third), which must be in the store;
 * the caller fetches it first. Publishing nothing is the answer when the
 * result equals the row.
 *
 * No row: either nothing was ever published, or the row was deleted, which
 * retires the layer (#869). A capture that still equals this host's base or
 * its last publish (modification times aside) publishes nothing, so a deleted
 * layer is not brought back by a host that merely holds it. Any other capture
 * is a genuine local change and is published whole, above every generation
 * this host has seen.
 *
 * Throws {@link GuestLayerLinkConflictError}, publishing nothing, when this
 * guest's symlinks are unsafe alone or combined with the row's. A row that
 * cannot be loaded is refused too, unless it is `base`: this guest then held
 * all of it, so its valid capture replaces the row and loses nothing. A merge
 * published at stop never becomes `base` before it is applied. A pending apply
 * keeps the refusal, since its paths resolve from the row.
 */
export function planPublish(options: {
	store: GuestLayerStore;
	/** This host; stamps what it publishes. */
	siteId: string;
	state: GuestLayerState;
	local: LayerManifest;
	row: GuestLayerRowRef | null;
}): PublishPlan {
	const { store, state, row, siteId } = options;
	const remote = row ? loadManifest(store, row.manifest) : null;
	// Capture/intent reconciliation is also a composition of layers. Fail
	// closed before storing or publishing even on the no-merge fast path.
	refuseUnsafeLinks(normalizeManifest(options.local), remote);
	const { seen: _, ...local } = parseManifest(serializeManifest(options.local));
	if (row && !remote && (row.manifest !== state.base || state.applying)) {
		if (store.has(row.manifest)) {
			throw new Error(
				`guest layer manifest ${row.manifest} is invalid; upgrade every host and use boundctl guest-layer remove ${local.distro} --yes from an operator shell`,
			);
		}
		throw new Error(`guest layer manifest ${row.manifest} of the row is not in the store yet`);
	}
	const generation = Math.max(row?.generation ?? 0, state.baseGeneration) + 1;
	const baseManifest = loadManifest(store, state.base);
	const baseSeen = state.base
		? seenOf({ manifest: state.base, generation: state.baseGeneration }, baseManifest)
		: {};
	const rowSeen = row ? seenOf(row, remote) : {};
	// Later than every publish of this host that it or the row knows of. A host
	// restored from an older state or backup takes its stamp from the row, and so
	// also claims its publishes in between, which it no longer has.
	const last = loadManifest(store, state.published)?.seen ?? {};
	const next = stampKey(siteId, [state.stamped ?? {}, state.seen, last, baseSeen, rowSeen]);
	const held = joinSeen(siteId, next.key, state.seen, baseSeen);
	const seen = retireKeys(siteId, next.key, joinSeen(siteId, next.key, held, rowSeen));
	const stamp = {
		...ownStamps(siteId, seen),
		[next.key]: Math.max(Date.now(), next.last + 1),
	};
	const published = { ...seen, ...stamp };
	if (!row) {
		const held = [state.base, state.published].map((h) => loadManifest(store, h));
		if (held.some((m) => m !== null && sameLayer(m, local))) {
			return {
				manifest: null,
				manifestHash: null,
				generation: state.baseGeneration,
				conflicts: [],
				unsure: [],
				merged: false,
				seen,
				taken: [],
			};
		}
	}
	if (!row || row.manifest === state.base) {
		if (row && baseManifest && sameLayer(baseManifest, local)) {
			return {
				manifest: null,
				manifestHash: null,
				generation: row.generation,
				conflicts: [],
				unsure: [],
				merged: false,
				seen,
				taken: [],
			};
		}
		const manifest = { ...local, seen: published };
		return {
			manifest,
			manifestHash: storePublishManifest(store, manifest),
			generation,
			conflicts: [],
			unsure: [],
			merged: false,
			seen: published,
			taken: [],
		};
	}
	const shared = remote as LayerManifest;
	const from = mergeBase(siteId, store, state, row, shared, held);
	const result = mergeWithRow(from.base, local, shared);
	const unsure = unsurePaths(from, local, shared, result.manifest);
	const taken = [
		{ manifest: row.manifest, generation: row.generation },
		...storeCommonMerge(
			store,
			from.base,
			{ layer: baseManifest, seen: held, generation: state.baseGeneration },
			{ layer: shared, generation: row.generation },
			seen,
		),
	];
	if (sameLayer(result.manifest, shared)) {
		return {
			manifest: null,
			manifestHash: null,
			generation: row.generation,
			conflicts: result.conflicts,
			unsure,
			merged: true,
			seen,
			taken,
		};
	}
	const manifest = { ...result.manifest, seen: published };
	return {
		manifest,
		manifestHash: storePublishManifest(store, manifest),
		generation,
		conflicts: result.conflicts,
		unsure,
		merged: true,
		seen: published,
		taken,
		capture: { ...local, seen: joinSeen(siteId, next.key, held, stamp) },
	};
}

/**
 * Delete objects no recorded manifest needs. The store is shared by every
 * distro, so besides `states` every `state-<distro>.json` in it counts (#945).
 * Kept: the manifests `base`, `published`, every `pending` entry and those a
 * pending apply's intent records (and
 * `extra`, e.g. the row's manifest and one being captured), every object they
 * name, partial downloads of those objects, and of each ancestor not evicted
 * the manifest alone. A pending manifest not yet in the store keeps every partial
 * download, since its object list is unknown. Returns bytes freed. Throws,
 * deleting nothing, when a state file cannot be read in full. Runs only
 * when it can take the store exclusively (no capture, apply or fetch holds
 * it); otherwise it skips and returns 0, and the next collection catches up.
 */
export function collectGuestLayerGarbage(
	store: GuestLayerStore,
	states: readonly GuestLayerState[],
	extra: readonly (string | null | undefined)[] = [],
): number {
	let freed = 0;
	store.tryExclusive(() => {
		freed = collectUnlocked(store, [...states, ...recordedStates(store)], extra);
	});
	return freed;
}

/** Every distro's state on disk; throws when one may name more than can be read. */
function recordedStates(store: GuestLayerStore): GuestLayerState[] {
	const out: GuestLayerState[] = [];
	for (const name of readdirSync(store.root)) {
		const distro = /^state-([a-z0-9]+)\.json$/.exec(name)?.[1];
		if (!distro) continue;
		const { state, whole } = readStateFile(store, distro);
		// A held state replaced one that could not be read.
		if (!whole || state.held) {
			throw new Error(
				`${name} cannot be read, so the files it needs are unknown; nothing was deleted. Do not delete ${name}. Run a bms_bash command on ${distro} and let its guest stop, which rebuilds the file (if this host uses another distro now, set sandbox.distro to ${distro} and restart Bound first, and set it back afterwards). If the message stays, check that guest's files, which can be half written, create the file ${join(store.root, `clear-apply-${distro}`)} and run another command there`,
			);
		}
		out.push(state);
	}
	return out;
}

function collectUnlocked(
	store: GuestLayerStore,
	states: readonly GuestLayerState[],
	extra: readonly (string | null | undefined)[],
): number {
	const keep = new Set(
		states.flatMap((s) => s.ancestors.filter((a) => !a.evicted).map((a) => a.manifest)),
	);
	const parts = new Set<string>();
	let keepAllParts = false;
	const named = states.flatMap((s) => [
		s.base,
		s.published,
		...s.pending,
		s.applying?.before,
		s.applying?.left,
		...(s.applying?.wrote ?? []),
	]);
	const roots = [...named, ...extra].filter(isObjectHash);
	const pending = new Set(states.flatMap((s) => s.pending));
	for (const hash of roots) {
		keep.add(hash);
		const manifest = loadManifest(store, hash);
		if (!manifest) {
			if (pending.has(hash)) keepAllParts = true;
			parts.add(hash);
			continue;
		}
		for (const object of manifestObjects(manifest).keys()) {
			keep.add(object);
			parts.add(object);
		}
	}
	return store.collect(keep, keepAllParts ? null : parts);
}

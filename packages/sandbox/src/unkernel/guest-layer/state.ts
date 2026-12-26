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

import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	fsyncSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import {
	GuestLayerLinkConflictError,
	isObjectHash,
	type LayerManifest,
	manifestObjects,
	mergeManifests,
	normalizeManifest,
	parseManifest,
	refuseUnsafeLinks,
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

export interface GuestLayerState {
	v: typeof GUEST_LAYER_STATE_VERSION;
	distro: string;
	/** Manifest hash last applied from, or published to, the cluster. */
	base: string | null;
	/** Generation of the row `base` came from. */
	baseGeneration: number;
	/** Manifest hash this host last published. */
	published: string | null;
	disk: DiskStamp | null;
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
}

/**
 * A capture taken while an interrupted apply is recorded: every intent path
 * whose local entry is missing, a deletion, or has a guest mtime no later than
 * the apply's end is taken from `row` (the incoming manifest, or the host's
 * base when the row is gone), or dropped when it lacks the path, so partial
 * contents are never merged or published. There is no lower bound: a guest
 * clock stepping back mid-apply cannot make a partial file look like an
 * edit, and an older untouched file is one the apply was replacing anyway. A
 * change stamped after the end is a genuine local edit and is kept. A local
 * edit made before the end, and a local deletion of one of those paths, cannot
 * be told apart from the apply's own work and yield to the row.
 */
export function resolveApplyIntent(
	local: LayerManifest,
	intent: ApplyIntent | null,
	row: LayerManifest,
): LayerManifest {
	if (!intent) return local;
	const l = new Map(local.entries.map((e) => [e.path, e]));
	const r = new Map(row.entries.map((e) => [e.path, e]));
	for (const path of intent.paths) {
		const le = l.get(path);
		const partial =
			!le || le.type === "whiteout" || intent.endedAt === null || le.mtime <= intent.endedAt;
		if (!partial) continue;
		const re = r.get(path);
		if (re) l.set(path, re);
		else l.delete(path);
	}
	return normalizeManifest({ ...local, entries: [...l.values()] });
}

function parseIntent(value: unknown): ApplyIntent | null {
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	if (!Array.isArray(v.paths) || typeof v.startedAt !== "number") return null;
	return {
		paths: v.paths.filter((p): p is string => typeof p === "string"),
		startedAt: v.startedAt,
		endedAt: typeof v.endedAt === "number" ? v.endedAt : null,
	};
}

export function emptyGuestLayerState(distro: string): GuestLayerState {
	return {
		v: GUEST_LAYER_STATE_VERSION,
		distro,
		base: null,
		baseGeneration: 0,
		published: null,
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

/**
 * Read the state, or an empty one when it is missing. A state file that
 * exists but cannot be used (torn, foreign, too large) reads as empty with
 * `held` set, so a partial capture cannot win a merge before the row has
 * applied cleanly once.
 */
export function readGuestLayerState(store: GuestLayerStore, distro: string): GuestLayerState {
	const path = statePath(store, distro);
	if (!existsSync(path)) return emptyGuestLayerState(distro);
	const unusable = { ...emptyGuestLayerState(distro), held: true };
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
		return {
			v: GUEST_LAYER_STATE_VERSION,
			distro,
			base: hashOrNull(raw.base),
			baseGeneration:
				typeof raw.baseGeneration === "number" && Number.isInteger(raw.baseGeneration)
					? Math.max(0, raw.baseGeneration)
					: 0,
			published: hashOrNull(raw.published),
			disk:
				disk && typeof disk.size === "number" && typeof disk.mtimeMs === "number"
					? { size: disk.size, mtimeMs: disk.mtimeMs }
					: null,
			pending: Array.isArray(raw.pending) ? raw.pending.filter(isObjectHash) : [],
			applying: parseIntent(raw.applying),
			...(raw.held === true ? { held: true } : {}),
		};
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
	/** The row moved on since `base` and the result is a merge. */
	merged: boolean;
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

/**
 * Decide what to publish after a local capture. When the row still names
 * `base`, the capture is published as is. When the row moved on, the capture
 * is merged three ways with the row's manifest, which must be in the store;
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
	state: GuestLayerState;
	local: LayerManifest;
	row: GuestLayerRowRef | null;
}): PublishPlan {
	const { store, state, row } = options;
	const remote = row ? loadManifest(store, row.manifest) : null;
	// Capture/intent reconciliation is also a composition of layers. Fail
	// closed before storing or publishing even on the no-merge fast path.
	refuseUnsafeLinks(normalizeManifest(options.local), remote);
	const local = parseManifest(serializeManifest(options.local));
	if (row && !remote && (row.manifest !== state.base || state.applying)) {
		if (store.has(row.manifest)) {
			throw new Error(
				`guest layer manifest ${row.manifest} is invalid; upgrade every host and use boundctl guest-layer remove ${local.distro} --yes from an operator shell`,
			);
		}
		throw new Error(`guest layer manifest ${row.manifest} of the row is not in the store yet`);
	}
	const generation = Math.max(row?.generation ?? 0, state.baseGeneration) + 1;
	if (!row) {
		const held = [state.base, state.published].map((h) => loadManifest(store, h));
		if (held.some((m) => m !== null && sameLayer(m, local))) {
			return {
				manifest: null,
				manifestHash: null,
				generation: state.baseGeneration,
				conflicts: [],
				merged: false,
			};
		}
	}
	if (!row || row.manifest === state.base) {
		const base = loadManifest(store, state.base);
		if (row && base && sameLayer(base, local)) {
			return {
				manifest: null,
				manifestHash: null,
				generation: row.generation,
				conflicts: [],
				merged: false,
			};
		}
		return {
			manifest: local,
			manifestHash: storePublishManifest(store, local),
			generation,
			conflicts: [],
			merged: false,
		};
	}
	const result = mergeWithRow(loadManifest(store, state.base), local, remote as LayerManifest);
	if (sameLayer(result.manifest, remote as LayerManifest)) {
		return {
			manifest: null,
			manifestHash: null,
			generation: row.generation,
			conflicts: result.conflicts,
			merged: true,
		};
	}
	return {
		manifest: result.manifest,
		manifestHash: storePublishManifest(store, result.manifest),
		generation,
		conflicts: result.conflicts,
		merged: true,
	};
}

/**
 * Delete objects no recorded manifest needs. Kept: the manifests `base`,
 * `published` and every `pending` entry (and `extra`, e.g. the row's manifest
 * and one being captured), every object they name, and partial downloads of
 * those objects. A pending manifest not yet in the store keeps every partial
 * download, since its object list is unknown. Returns bytes freed. Runs only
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
		freed = collectUnlocked(store, states, extra);
	});
	return freed;
}

function collectUnlocked(
	store: GuestLayerStore,
	states: readonly GuestLayerState[],
	extra: readonly (string | null | undefined)[],
): number {
	const keep = new Set<string>();
	const parts = new Set<string>();
	let keepAllParts = false;
	const roots = [...states.flatMap((s) => [s.base, s.published, ...s.pending]), ...extra].filter(
		isObjectHash,
	);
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

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	findFileByPathActive,
	findFileIdByPathActive,
	isRedactedFilePath,
	lastFileArrival,
	listFileArrivals,
	listRedactedFilePaths,
	listWorkspaceFiles,
} from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { USER_OWNED_DIRECTORIES, workspaceLocation } from "@bound/shared/file-ownership";
import { addNews, unsavedEditsOf, willBeSaved } from "./unsaved-edits";
import { type IFileSystem, InMemoryFs, MountableFs, type WriteGuard } from "./vfs";
import { recordWorkspaceWriters } from "./workspace-writers";

/**
 * Whether `err` means the path holds no file content: missing, a directory, or a
 * symlink that never resolves. One such link must not fail the whole snapshot.
 */
function isExpectedFsError(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException)?.code;
	return code === "ENOENT" || code === "EISDIR" || code === "ELOOP" || code === "ENOTDIR";
}

export interface ClusterFsConfig {
	hostName: string;
	syncEnabled: boolean;
	db?: Database;
	siteId?: string;
}

export interface ClusterFsResult {
	fs: MountableFs;
	/**
	 * Enumerate all paths that exist in the in-memory filesystem instances
	 * (baseFs and homeUserFs). Used by snapshotWorkspace to diff only
	 * agent-written paths.
	 */
	getInMemoryPaths: () => string[];
	/**
	 * Monotonic mutation generation of the in-memory filesystem. Every call to a
	 * mutating method on baseFs / homeUserFs (and every mount/unmount on the
	 * MountableFs) advances it, both when the call starts and when it settles.
	 * Equal versions mean no mutation started or finished in between.
	 */
	getMutationVersion: () => number;
	/**
	 * Content-hash snapshot of every in-memory path, memoized per mutation
	 * version: while the version holds still, repeat calls skip the read +
	 * SHA-256 pass and return a fresh copy of the cached map. `version` is the
	 * generation the snapshot was started at; a snapshot that raced a mutation
	 * is returned but never cached, and its version no longer matches
	 * {@link getMutationVersion}, so callers comparing versions fall back to a
	 * full recompute.
	 */
	snapshot: () => Promise<WorkspaceSnapshot>;
}

interface WorkspaceSnapshot {
	version: number;
	hashes: Map<string, string>;
}

/**
 * Every InMemoryFs method that can change stored entries. The cluster-fs
 * test pins this list against InMemoryFs.prototype, so a new mutator fails
 * loudly instead of slipping past the snapshot cache.
 */
const IN_MEMORY_FS_MUTATORS = [
	"writeFile",
	"writeFileSync",
	"seedFileSync",
	"appendFile",
	"mkdir",
	"mkdirSync",
	"rm",
	"cp",
	"mv",
	"chmod",
	"symlink",
	"link",
	"utimes",
	"writeFileIf",
	"removeFileIf",
] as const;

/** MountableFs methods that change which filesystem serves a path. */
const MOUNTABLE_FS_MUTATORS = ["mount", "unmount"] as const;

/**
 * Shadow each named method with an own-property wrapper that calls `bump`
 * before the call and again once it settles (returns, throws, resolves, or
 * rejects). Bumping on both edges means a snapshot that starts or finishes
 * while a mutation is in flight sees the version move. Internal
 * `this.method()` calls inside InMemoryFs hit the wrapper too, so they bump
 * more than once; the counter only has to be monotonic.
 */
function instrumentMutators(target: object, names: readonly string[], bump: () => void): void {
	const record = target as Record<string, unknown>;
	for (const name of names) {
		const original = record[name];
		if (typeof original !== "function") continue;
		record[name] = function (this: unknown, ...args: unknown[]): unknown {
			bump();
			let result: unknown;
			try {
				result = (original as (...a: unknown[]) => unknown).apply(this, args);
			} catch (err) {
				bump();
				throw err;
			}
			if (result instanceof Promise) {
				return result.finally(bump);
			}
			bump();
			return result;
		};
	}
}

/** Refused request bodies (#802). Guests and file tools can read, copy out and delete them only. */
export const REFUSAL_CAPTURE_ROOT = "/home/user/.refusal-captures";

const HOME = "/home/user";

export const isCapturePath = (path: string) =>
	path === REFUSAL_CAPTURE_ROOT || path.startsWith(`${REFUSAL_CAPTURE_ROOT}/`);

/** Host-side access to a ClusterFs's capture directory, which its public API cannot write. */
interface CaptureAccess {
	seed: (path: string, content: string | Uint8Array, mtime?: Date) => void;
	/**
	 * Captures removed from the live filesystem whose stored row may still be
	 * active. A run whose baseline predates the capture cannot see the removal by
	 * comparing snapshots, and hydration must not bring the capture back.
	 */
	removed: Set<string>;
}
const captureAccess = new WeakMap<IFileSystem, CaptureAccess>();

/** Snapshots of a whole workspace, as opposed to selected paths. */
const wholeSnapshots = new WeakSet<Map<string, string>>();

export interface FileChange {
	path: string;
	operation: "created" | "modified" | "deleted";
	content?: string;
	/** When true, `content` is base64 rather than UTF-8 text. */
	isBinary?: true;
	sizeBytes?: number;
}

export function createClusterFs(config: ClusterFsConfig): MountableFs;
export function createClusterFs(
	config: ClusterFsConfig & { db: Database; siteId: string },
): ClusterFsResult;
export function createClusterFs(config: ClusterFsConfig): MountableFs | ClusterFsResult {
	const baseFs = new InMemoryFs();
	const fs = new MountableFs({ base: baseFs });

	const removed = new Set<string>();
	const homeUserFs = new InMemoryFs({
		deleteOnly: {
			root: REFUSAL_CAPTURE_ROOT.slice(HOME.length),
			onRemove: (path) => removed.add(`${HOME}${path}`),
		},
	});
	fs.mount(HOME, homeUserFs);
	// Before the mutation counter, so the writer is known when a change starts.
	recordWorkspaceWriters(fs);
	captureAccess.set(fs, {
		seed: (path, content, mtime) =>
			homeUserFs.seedFileSync(path.slice(HOME.length), content, mtime),
		removed,
	});

	if (config.db && config.siteId) {
		let mutationVersion = 0;
		const bump = (): void => {
			mutationVersion++;
		};
		instrumentMutators(baseFs, IN_MEMORY_FS_MUTATORS, bump);
		instrumentMutators(homeUserFs, IN_MEMORY_FS_MUTATORS, bump);
		instrumentMutators(fs, MOUNTABLE_FS_MUTATORS, bump);

		const getInMemoryPaths = (): string[] => {
			const paths: string[] = [];
			for (const p of baseFs.getAllPaths()) {
				paths.push(p);
			}
			for (const p of homeUserFs.getAllPaths()) {
				// homeUserFs stores paths with the /home/user prefix stripped,
				// e.g., "/foo.txt" for the VFS path "/home/user/foo.txt".
				paths.push(`/home/user${p}`);
			}
			return paths;
		};

		const copyOf = (
			version: number,
			hashes: Map<string, string>,
			stored: StoredVersions | undefined,
		): WorkspaceSnapshot => {
			const copy = new Map(hashes);
			wholeSnapshots.add(copy);
			if (stored) snapshotVersions.set(copy, stored);
			// A removed capture may still be stored although nothing changes from here
			// on. A version that never matches makes the caller compare and save it.
			return { version: removed.size > 0 ? -1 : version, hashes: copy };
		};
		let cached: WorkspaceSnapshot | null = null;
		const snapshot = async (): Promise<WorkspaceSnapshot> => {
			const version = mutationVersion;
			if (cached && cached.version === version) {
				// A save can have stored these same bytes since, which changes no file.
				return copyOf(version, cached.hashes, currentVersions(fs));
			}
			const hashes = await snapshotWorkspace(fs, { paths: getInMemoryPaths() });
			if (mutationVersion === version) {
				cached = { version, hashes };
			}
			return copyOf(version, hashes, snapshotVersions.get(hashes));
		};

		return {
			fs,
			getInMemoryPaths,
			getMutationVersion: () => mutationVersion,
			snapshot,
		};
	}

	return fs;
}

export async function snapshotWorkspace(
	fs: IFileSystem,
	options?: { paths?: string[] },
): Promise<Map<string, string>> {
	const snapshot = new Map<string, string>();
	const toSnapshot: Iterable<string> =
		options?.paths !== undefined
			? options.paths
			: [...fs.getAllPaths()].filter((p) => p.startsWith("/home/user/"));

	const state = hydrationStates.get(fs);
	const stored = currentVersions(fs);
	if (state && stored) {
		state.snapshotting.add(stored);
		snapshotVersions.set(snapshot, stored);
	}
	try {
		await hashPaths(fs, toSnapshot, snapshot);
	} finally {
		if (stored) state?.snapshotting.delete(stored);
	}

	if (options?.paths === undefined) wholeSnapshots.add(snapshot);
	return snapshot;
}

async function hashPaths(
	fs: IFileSystem,
	paths: Iterable<string>,
	snapshot: Map<string, string>,
): Promise<void> {
	for (const path of paths) {
		try {
			const content = await fs.readFileBuffer(path);
			const hash = createHash("sha256").update(content).digest("hex");
			snapshot.set(path, hash);
		} catch (err: unknown) {
			if (!isExpectedFsError(err)) throw err;
		}
	}
}

export function diffWorkspace(
	before: Map<string, string>,
	after: Map<string, string>,
): FileChange[] {
	const changes: FileChange[] = [];
	for (const path of new Set([...before.keys(), ...after.keys()])) {
		const beforeHash = before.get(path);
		const afterHash = after.get(path);
		// The capture's producer stored it. Another loop can hydrate it after this
		// loop's baseline; saving it again could resurrect a deleted capture.
		if (isCapturePath(path) && afterHash) continue;
		if (!beforeHash && afterHash) {
			changes.push({ path, operation: "created" });
		} else if (beforeHash && !afterHash) {
			changes.push({ path, operation: "deleted" });
		} else if (beforeHash && afterHash && beforeHash !== afterHash) {
			changes.push({ path, operation: "modified" });
		}
	}
	return changes;
}

/**
 * Like {@link diffWorkspace}, but also reads content for created/modified paths
 * when `fs` is given, and lists captures removed from `fs` that `before` never held.
 */
export async function diffWorkspaceAsync(
	before: Map<string, string>,
	after: Map<string, string>,
	fs?: IFileSystem,
): Promise<FileChange[]> {
	const changes = diffWorkspace(before, after);
	if (!fs) return changes;
	if (wholeSnapshots.has(after)) {
		for (const path of captureAccess.get(fs)?.removed ?? []) {
			if (!before.has(path) && !after.has(path)) changes.push({ path, operation: "deleted" });
		}
	}
	for (const change of changes) {
		if (change.operation === "deleted") continue;
		try {
			const bytes = Buffer.from(await fs.readFileBuffer(change.path));
			const text = bytes.toString("utf8");
			if (Buffer.from(text).equals(bytes)) {
				change.content = text;
			} else {
				change.content = bytes.toString("base64");
				change.isBinary = true;
			}
			change.sizeBytes = bytes.length;
		} catch (err: unknown) {
			if (!isExpectedFsError(err)) throw err;
		}
	}
	return changes;
}

/**
 * Decode a `files` row's stored content into the VFS representation.
 *
 * `is_binary = 1` rows store base64 in `files.content` (the web upload path does
 * `Buffer.from(data).toString("base64")`); they decode to the exact raw bytes,
 * so `readFileBuffer` (what workspace-bridge hands the unkernel guest) and
 * `readFileBytes` reproduce the upload byte-for-byte. Writing them as a latin1
 * string under the default UTF-8 encoding would re-encode every byte >= 0x80
 * as two. Text rows pass through as UTF-8 strings.
 *
 * Shared by both hydration paths so boot-time and per-turn re-hydration cannot
 * drift on binary handling.
 */
function decodeFileContent(content: string | null, isBinary: number): string | Uint8Array {
	const raw = content ?? "";
	return isBinary === 1 ? new Uint8Array(Buffer.from(raw, "base64")) : raw;
}

/**
 * Write one `files` row into the VFS and stamp the file's mtime with the row's
 * `modified_at`, so `ls -l` in a terminal (and anything else reading `stat`)
 * shows when the file last changed rather than when this host hydrated it.
 * A `modified_at` that does not parse keeps the write time.
 *
 * A row is skipped when its stored path normalizes onto another row's file, or
 * when a symlink leads it into or out of a user-owned directory (#865): the live
 * file would hold another row's bytes, and an overlapping save would store them.
 * Links between shared paths are followed. This covers loading only; a guest
 * that writes to another user's file directly is not stopped here.
 *
 * Captures go through the host-only seed. A row in the capture directory that is
 * not `<root>/<host>/<file>` is not a capture and is skipped, as is a row whose
 * path the filesystem refuses (a symlink can lead into the capture directory);
 * throwing would stop every later row from loading.
 *
 * With `guard`, the file is written only if the guard accepts what is there.
 *
 * Returns why the row was skipped, or null once it is written or refused by `guard`.
 */
export async function writeFileRow(
	fs: IFileSystem,
	row: { path: string; content: string | null; is_binary: number; modified_at: string },
	guard?: WriteGuard,
): Promise<string | null> {
	const location = workspaceLocation(row.path);
	if (location === null) return UNLOADABLE;
	const content = decodeFileContent(row.content, row.is_binary);
	const parsed = new Date(row.modified_at);
	const mtime = Number.isFinite(parsed.getTime()) ? parsed : undefined;
	const captures = captureAccess.get(fs);
	if (captures && isCapturePath(row.path)) {
		const parts = row.path.slice(REFUSAL_CAPTURE_ROOT.length + 1).split("/");
		if (parts.length !== 2 || !parts.every(isPlainName)) return "not the path of a refusal capture";
		if (captures.removed.has(row.path)) return "removed here; the removal is not stored yet";
		captures.seed(row.path, content, mtime);
		return null;
	}
	try {
		const target = await fs.resolveLinks(location);
		if (target !== location && (isUserOwned(target) || isUserOwned(location))) {
			return "a symlink leads into or out of a user-owned directory";
		}
		if (guard && fs instanceof MountableFs) {
			await fs.writeFileIf(target, content, { ...guard, mtime });
			return null;
		}
		await fs.writeFile(target, content);
		if (mtime) await fs.utimes(target, mtime, mtime);
		return null;
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code !== "EROFS") throw err;
		return errorText(err);
	}
}

const UNLOADABLE = "its path does not lead to a place of its own in the workspace";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const isPlainName = (name: string) => name !== "" && name !== "." && name !== "..";

const isUserOwned = (path: string) =>
	USER_OWNED_DIRECTORIES.some(({ mounted }) => `${path}/`.startsWith(mounted));

/** Forget removed captures whose deletion has been stored. */
function settleRemovedCaptures(fs: MountableFs, db: Database): void {
	const removed = captureAccess.get(fs)?.removed;
	for (const path of removed ?? []) {
		if (!findFileIdByPathActive(db, path)) removed?.delete(path);
	}
}

type Warn = (message: string, context: Record<string, unknown>) => void;

/** What this host has applied from the `files` table to one live filesystem (#922). */
interface HydrationState {
	db: Database;
	/** Last entry read from `file_arrivals`. */
	cursor: number;
	/** Paths whose stored state still has to be applied, including failed and skipped ones. */
	pending: Set<string>;
	/**
	 * Hash of the stored version each path was last in step with, or null when the
	 * file was removed with its row. A live file that differs has been edited here.
	 */
	versions: Map<string, string | null>;
	/** Snapshots being taken; each collects the versions remembered meanwhile. */
	snapshotting: Set<StoredVersions>;
	/** The failure last logged for each path, or for removing its redacted copy. */
	warned: Map<string, string>;
	queue: Promise<void>;
}
const hydrationStates = new WeakMap<object, HydrationState>();

/** The versions remembered at any moment while a snapshot was taken. */
interface StoredVersions {
	atStart: ReadonlyMap<string, string | null>;
	during: Array<[path: string, hash: string | null]>;
}
/**
 * Kept with each snapshot, so that a save compares the files it saw with what was
 * stored or loaded then, not with what hydration has loaded since (#929).
 */
const snapshotVersions = new WeakMap<object, StoredVersions>();

function currentVersions(fs: object): StoredVersions | undefined {
	const state = hydrationStates.get(fs);
	return state && { atStart: new Map(state.versions), during: [] };
}

function setVersion(state: HydrationState, path: string, hash: string | null): void {
	state.versions.set(path, hash);
	for (const { during } of state.snapshotting) during.push([path, hash]);
}

function newHydrationState(fs: object, db: Database, cursor: number): HydrationState {
	const state: HydrationState = {
		db,
		cursor,
		pending: new Set(),
		versions: new Map(),
		snapshotting: new Set(),
		warned: new Map(),
		queue: Promise.resolve(),
	};
	hydrationStates.set(fs, state);
	return state;
}

function hydrationStateOf(fs: object, db: Database): HydrationState {
	const state = hydrationStates.get(fs);
	return state?.db === db ? state : newHydrationState(fs, db, 0);
}

/**
 * Record that the live file at `path` and its row agree on `hash`; undefined means both are gone.
 * `snapshot` is what the save read. A version loaded after it began is still in the live file when
 * the save deletes the row, so it stays remembered and the next pass removes the file (#929).
 */
export function recordStoredVersion(
	fs: object,
	db: Database,
	path: string,
	hash: string | undefined,
	snapshot?: Map<string, string>,
): void {
	const state = hydrationStateOf(fs, db);
	const read = snapshot && snapshotVersions.get(snapshot);
	if (hash === undefined && read) {
		const current = state.versions.get(path);
		if (current && current !== read.atStart.get(path)) return;
	}
	setVersion(state, path, hash ?? null);
}

/**
 * Whether `snapshot` holds `path` as it was last stored or loaded here when the
 * snapshot was taken, so it shows no edit of its own.
 */
export function isStoredVersion(
	fs: object,
	db: Database,
	path: string,
	snapshot: Map<string, string>,
): boolean {
	const hash = snapshot.get(path) ?? null;
	const { atStart, during } = snapshotVersions.get(snapshot) ?? {
		atStart: hydrationStateOf(fs, db).versions,
		during: [],
	};
	return (
		atStart.get(path) === hash || during.some(([changed, to]) => changed === path && to === hash)
	);
}

/**
 * Bring an open run's `baseline` up to date with `snapshot`, taken later in the same run.
 * Only paths that hold the version last loaded or saved here move on; any other
 * difference is an edit that the run still has to save (#929).
 */
export function advanceBaseline(
	fs: object,
	db: Database,
	baseline: Map<string, string>,
	snapshot: Map<string, string>,
): void {
	for (const path of new Set([...baseline.keys(), ...snapshot.keys()])) {
		const hash = snapshot.get(path);
		if (baseline.get(path) === hash || !isStoredVersion(fs, db, path, snapshot)) continue;
		if (hash === undefined) baseline.delete(path);
		else baseline.set(path, hash);
	}
}

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Hash of a row's decoded content, comparable with a workspace snapshot's. */
export const hashFileRow = (row: { content: string | null; is_binary: number }) =>
	sha256(decodeFileContent(row.content, row.is_binary));

/** Log a failure unless it is the one last logged under `key`. */
function warnOnce(
	state: HydrationState,
	key: string,
	warn: Warn | undefined,
	message: string,
	context: { path: string; error: string },
): void {
	if (!warn || state.warned.get(key) === context.error) return;
	state.warned.set(key, context.error);
	warn(message, context);
}

/**
 * Run one row's work. It returns true when done, false to be tried again, or the
 * reason the row was skipped. A failure or skip is logged when its reason changes
 * and leaves the path pending.
 */
async function applyPath(
	state: HydrationState,
	path: string,
	apply: () => Promise<boolean | string>,
	warn?: Warn,
): Promise<boolean> {
	let result: boolean | string;
	try {
		result = await apply();
	} catch (err: unknown) {
		result = errorText(err);
	}
	if (result === UNLOADABLE) {
		// The path itself is at fault, so there is nothing to retry.
		state.pending.delete(path);
		warnOnce(state, path, warn, "Stored file cannot be loaded", { path, error: result });
		return true;
	}
	if (typeof result === "string") {
		state.pending.add(path);
		const message = "Stored file not applied to the workspace; it will be retried";
		warnOnce(state, path, warn, message, { path, error: result });
		return false;
	}
	state.warned.delete(path);
	if (result) state.pending.delete(path);
	else state.pending.add(path);
	return result;
}

/**
 * Load every active row, once at startup. Rows stored while this runs, or later
 * with an older timestamp, are left to {@link rehydrateWorkspaceIncremental}: the
 * arrival cursor is read before the rows.
 */
export async function hydrateWorkspace(fs: MountableFs, db: Database, warn?: Warn): Promise<void> {
	const state = newHydrationState(fs, db, lastFileArrival(db));
	settleRemovedCaptures(fs, db);
	for (const row of listWorkspaceFiles(db)) {
		// Nothing here has been edited yet, so nothing is kept or reported.
		await applyPath(state, row.path, () => loadRow(fs, state, row, () => "load"), warn);
	}
}

/**
 * Write a row and remember its version; see {@link applyPath} for the result.
 * `decide` sees the hash of the live file (undefined when there is none) in the
 * same synchronous step as the write. A kept file leaves the row to be tried again.
 */
async function loadRow(
	fs: MountableFs,
	state: HydrationState,
	row: Parameters<typeof writeFileRow>[1],
	decide: (live: string | undefined) => "load" | "keep",
): Promise<boolean | string> {
	// Expected until the removal is stored, so there is nothing to report.
	if (captureAccess.get(fs)?.removed.has(row.path)) return false;
	let kept = false;
	let remembered = false;
	const remember = () => {
		setVersion(state, row.path, hashFileRow(row));
		remembered = true;
	};
	const guard: WriteGuard = {
		accepts: (bytes) => {
			kept = decide(bytes && sha256(bytes)) === "keep";
			return !kept;
		},
		written: remember,
	};
	let skipped: string | null;
	try {
		skipped = await writeFileRow(fs, row, guard);
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code !== "EISDIR") throw err;
		if (!(await removeEmptyDirectory(fs, row.path))) throw err;
		skipped = await writeFileRow(fs, row, guard);
	}
	if (skipped !== null) return skipped;
	if (kept) return false;
	// A capture is seeded without the guard.
	if (!remembered) remember();
	return true;
}

/**
 * Make room for a file where a directory was. Only empty directories go, one by
 * one, so a file created meanwhile makes the removal fail instead of being lost.
 */
async function removeEmptyDirectory(fs: MountableFs, path: string): Promise<boolean> {
	if (USER_OWNED_DIRECTORIES.some(({ mounted }) => mounted.startsWith(`${path}/`))) return false;
	if (!(await fs.lstat(path)).isDirectory) return false;
	const inside = fs.getAllPaths().filter((candidate) => candidate.startsWith(`${path}/`));
	for (const candidate of inside) {
		if (!(await fs.lstat(candidate)).isDirectory) return false;
	}
	for (const directory of [path, ...inside].sort((a, b) => b.length - a.length)) {
		await fs.rm(directory);
	}
	return true;
}

/**
 * Remove the live copies of redacted tool results (#909). Hydration only loads
 * active rows, so without this a redacted file stays readable until a restart.
 * An unsaved edit of such a file goes too: it may hold the redacted text.
 *
 * A path that cannot be cleared, such as one that is now a directory with files
 * in it, is logged once and stops neither the other paths nor the caller. Every
 * later pass over all redacted paths tries it again.
 */
export async function removeRedactedFiles(
	fs: IFileSystem,
	db: Database,
	options: { eventBus?: TypedEventEmitter; warn?: Warn; paths?: Iterable<string> } = {},
): Promise<void> {
	const { eventBus, warn, paths = listRedactedFilePaths(db) } = options;
	const state = hydrationStateOf(fs, db);
	for (const path of paths) {
		const key = `redacted:${path}`;
		try {
			if (await removeRedactedFile(fs, db, path)) {
				// Open terminals hold their own copy and drop it on this event.
				eventBus?.emit("file:changed", { path, operation: "deleted" });
			}
			state.warned.delete(key);
		} catch (err: unknown) {
			const message = "Redacted file not removed from the workspace; it will be retried";
			warnOnce(state, key, warn, message, { path, error: errorText(err) });
		}
	}
}

async function removeRedactedFile(fs: IFileSystem, db: Database, path: string): Promise<boolean> {
	if (!(await fs.exists(path)) || !isRedactedFilePath(db, path)) return false;
	// Through a linked directory this path is some other file, perhaps another user's (#865).
	const directory = path.slice(0, path.lastIndexOf("/"));
	if ((await fs.realpath(directory)) !== directory) return false;
	const { edits, refetch } = unsavedEditsOf(fs);
	edits.delete(path);
	refetch.delete(path);
	await fs.rm(path, { force: true });
	return true;
}

/**
 * Bring the live VFS up to date with `files` rows stored since the last pass,
 * whoever stored them and whatever their `modified_at` says: a peer's row can
 * arrive long after it was written (#922). `file_arrivals` lists the paths in
 * the order this host stored them.
 *
 * Called from the agent loop's HYDRATE_FS stage, BEFORE `capturePreSnapshot`,
 * so the OCC baseline includes the re-hydrated content and FS_PERSIST does not
 * mistake a re-pull for an agent edit (Invariant #5).
 *
 * - A row whose content this host already loaded or saved is not applied again,
 *   so a later live edit survives.
 * - A row is not loaded over a live edit that an open run or terminal flush will
 *   save (#929). That save then meets the row as a conflict. Once nobody is left
 *   to save the edit, or it is undone, the row is loaded.
 * - A row is not loaded over an edit the last save could not store: that edit
 *   exists nowhere else. It is loaded once the edit is resolved without replacing
 *   it. A postponed deletion holds no content, so a newer row ends it.
 * - A deleted row removes the live file only while the file still holds the
 *   version last stored. Otherwise the file is an unsaved edit and stays.
 * - Deletions come first, so a file and a directory can take each other's place.
 * - A row that fails or is skipped stays pending, is logged once with its reason,
 *   and is tried on every pass. It stops neither later rows nor the caller.
 *
 * `eventBus` announces removed files, so that open terminals drop their copy.
 * Passes over one filesystem run one after another.
 */
export function rehydrateWorkspaceIncremental(
	fs: MountableFs,
	db: Database,
	warn?: Warn,
	eventBus?: TypedEventEmitter,
): Promise<void> {
	const state = hydrationStateOf(fs, db);
	const pass = state.queue.then(() => rehydratePass(fs, state, warn, eventBus));
	state.queue = pass.catch(() => {});
	return pass;
}

async function rehydratePass(
	fs: MountableFs,
	state: HydrationState,
	warn?: Warn,
	eventBus?: TypedEventEmitter,
): Promise<void> {
	const { db, pending } = state;
	settleRemovedCaptures(fs, db);
	await removeRedactedFiles(fs, db, { warn, eventBus });
	for (const { seq, path } of listFileArrivals(db, state.cursor)) {
		pending.add(path);
		state.cursor = seq;
	}
	const { edits, refetch } = unsavedEditsOf(fs);
	for (const path of refetch) {
		if (edits.has(path)) refetch.delete(path);
		else pending.add(path);
	}
	if (pending.size === 0) return;

	const stored: string[] = [];
	for (const path of [...pending].sort()) {
		if (findFileIdByPathActive(db, path)) stored.push(path);
		else {
			const remove = () => applyDeletion(fs, state, path, eventBus);
			if (await applyPath(state, path, remove, warn)) refetch.delete(path);
		}
	}
	const replaced: string[] = [];
	for (const path of stored) {
		if (await applyPath(state, path, () => applyStoredRow(fs, state, path, replaced), warn)) {
			refetch.delete(path);
		}
	}
	if (replaced.length > 0) {
		warn?.("Stored versions replaced live edits that no open run or terminal was going to save", {
			count: replaced.length,
			paths: replaced.slice(0, MAX_LOGGED_PATHS),
		});
	}
}

const MAX_LOGGED_PATHS = 10;

/** Load the row at `path` unless a live edit keeps it out; an edit nobody will save goes to `replaced`. */
async function applyStoredRow(
	fs: MountableFs,
	state: HydrationState,
	path: string,
	replaced: string[],
): Promise<boolean | string> {
	const row = findFileByPathActive(state.db, path);
	// Deleted since the pass began; the next one applies that.
	if (!row) return false;
	const { edits, refetch, abandoned } = unsavedEditsOf(fs);
	const hash = hashFileRow(row);
	if (state.versions.get(path) === hash && !refetch.has(path)) return true;
	const edit = edits.get(path);
	if (edit) {
		if (hash === edit.savedHash) return true;
		if (edit.hash !== undefined || (await fs.exists(path))) {
			edit.peerChanged = true;
			return true;
		}
		// A save may have settled the record during the await.
		if (edits.get(path) === edit) {
			edits.delete(path);
			addNews(abandoned, edit, path);
		}
	}
	let discarded = false;
	const result = await loadRow(fs, state, row, (live) => {
		// A live deletion holds no content, so it gives way like a postponed one.
		discarded = live !== undefined && live !== hash && live !== state.versions.get(path);
		if (!discarded) return "load";
		return willBeSaved(fs, workspaceLocation(path) ?? path, live) ? "keep" : "load";
	});
	if (discarded && result === true) replaced.push(path);
	return result;
}

/** Remove the live file of a deleted row unless it holds an edit. False while an edit keeps it. */
async function applyDeletion(
	fs: MountableFs,
	state: HydrationState,
	path: string,
	eventBus?: TypedEventEmitter,
): Promise<boolean> {
	const { versions } = state;
	const location = workspaceLocation(path);
	if (location === null) return true;
	const version = versions.get(path);
	const { edits } = unsavedEditsOf(fs);
	const found = await fs.lstat(location).catch((err: unknown) => {
		if (isExpectedFsError(err)) return null;
		throw err;
	});
	if (!found || found.isDirectory) {
		setVersion(state, path, null);
		// A deletion postponed here is now stored. Kept, its record would delete the
		// file again if a peer restored it.
		const edit = edits.get(path);
		if (edit && edit.hash === undefined) edits.delete(path);
		return true;
	}
	// Never stored or loaded here: the file is not this row's.
	if (!version) return true;
	// Through a linked directory this path is some other file, perhaps another user's (#865).
	const directory = location.slice(0, location.lastIndexOf("/")) || "/";
	if ((await fs.realpath(directory)) !== directory) return true;
	const edit = edits.get(path);
	if (edit && edit.hash !== undefined) {
		edit.peerChanged = true;
		return true;
	}
	if (found.isSymbolicLink) {
		// Only the link goes, so no content is lost.
		const live = await snapshotWorkspace(fs, { paths: [location] });
		if (live.get(location) !== version) return false;
		await fs.rm(location, { force: true });
		setVersion(state, path, null);
	} else {
		const removed = await fs.removeFileIf(location, (bytes) => {
			if (sha256(bytes) !== version) return false;
			// In the same step as the removal, for a snapshot taken meanwhile.
			setVersion(state, path, null);
			return true;
		});
		if (!removed) return false;
	}
	// The row is gone already, so a capture's removal needs no saving.
	if (!findFileIdByPathActive(state.db, path)) captureAccess.get(fs)?.removed.delete(path);
	eventBus?.emit("file:changed", { path: location, operation: "deleted" });
	return true;
}

/** The agent loop's HYDRATE_FS step for one filesystem; see {@link rehydrateWorkspaceIncremental}. */
export function createVfsRehydrator(
	fs: MountableFs,
	db: Database,
	warn?: Warn,
	eventBus?: TypedEventEmitter,
): () => Promise<void> {
	return () => rehydrateWorkspaceIncremental(fs, db, warn, eventBus);
}

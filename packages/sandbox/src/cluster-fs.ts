import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	findFileByPathActive,
	findFileIdByPathActive,
	isRedactedFilePath,
	listRedactedFilePaths,
	listWorkspaceFiles,
	listWorkspaceFilesModifiedSince,
} from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { USER_OWNED_DIRECTORIES, workspaceLocation } from "@bound/shared/file-ownership";
import { addNews, unsavedEditsOf } from "./unsaved-edits";
import { type IFileSystem, InMemoryFs, MountableFs } from "./vfs";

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

		const copyOf = (version: number, hashes: Map<string, string>): WorkspaceSnapshot => {
			const copy = new Map(hashes);
			wholeSnapshots.add(copy);
			// A removed capture may still be stored although nothing changes from here
			// on. A version that never matches makes the caller compare and save it.
			return { version: removed.size > 0 ? -1 : version, hashes: copy };
		};
		let cached: WorkspaceSnapshot | null = null;
		const snapshot = async (): Promise<WorkspaceSnapshot> => {
			const version = mutationVersion;
			if (cached && cached.version === version) {
				return copyOf(version, cached.hashes);
			}
			const hashes = await snapshotWorkspace(fs, { paths: getInMemoryPaths() });
			if (mutationVersion === version) {
				cached = { version, hashes };
			}
			return copyOf(version, hashes);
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

	for (const path of toSnapshot) {
		try {
			const content = await fs.readFileBuffer(path);
			const hash = createHash("sha256").update(content).digest("hex");
			snapshot.set(path, hash);
		} catch (err: unknown) {
			if (!isExpectedFsError(err)) throw err;
		}
	}

	if (options?.paths === undefined) wholeSnapshots.add(snapshot);
	return snapshot;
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
 * Returns whether the row was written.
 */
export async function writeFileRow(
	fs: IFileSystem,
	row: { path: string; content: string | null; is_binary: number; modified_at: string },
): Promise<boolean> {
	const location = workspaceLocation(row.path);
	if (location === null) return false;
	const content = decodeFileContent(row.content, row.is_binary);
	const parsed = new Date(row.modified_at);
	const mtime = Number.isFinite(parsed.getTime()) ? parsed : undefined;
	const captures = captureAccess.get(fs);
	if (captures && isCapturePath(row.path)) {
		const parts = row.path.slice(REFUSAL_CAPTURE_ROOT.length + 1).split("/");
		if (parts.length !== 2 || !parts.every(isPlainName) || captures.removed.has(row.path)) {
			return false;
		}
		captures.seed(row.path, content, mtime);
		return true;
	}
	try {
		const target = await fs.resolveLinks(location);
		if (target !== location && (isUserOwned(target) || isUserOwned(location))) return false;
		await fs.writeFile(target, content);
		if (mtime) await fs.utimes(target, mtime, mtime);
		return true;
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code !== "EROFS") throw err;
		return false;
	}
}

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

export async function hydrateWorkspace(fs: MountableFs, db: Database): Promise<void> {
	settleRemovedCaptures(fs, db);
	for (const row of listWorkspaceFiles(db)) {
		await writeFileRow(fs, row);
	}
}

/**
 * Remove the live copies of redacted tool results (#909). Hydration only loads
 * active rows, so without this a redacted file stays readable until a restart.
 * An unsaved edit of such a file goes too: it may hold the redacted text.
 */
export async function removeRedactedFiles(
	fs: IFileSystem,
	db: Database,
	eventBus?: TypedEventEmitter,
	paths: Iterable<string> = listRedactedFilePaths(db),
): Promise<void> {
	for (const path of paths) {
		if (!(await fs.exists(path)) || !isRedactedFilePath(db, path)) continue;
		// Through a linked directory this path is some other file, perhaps another user's (#865).
		const directory = path.slice(0, path.lastIndexOf("/"));
		if ((await fs.realpath(directory)) !== directory) continue;
		const { edits, refetch } = unsavedEditsOf(fs);
		edits.delete(path);
		refetch.delete(path);
		await fs.rm(path, { force: true });
		// Open terminals hold their own copy and drop it on this event.
		eventBus?.emit("file:changed", { path, operation: "deleted" });
	}
}

// Fingerprints, not file contents, of loaded rows the next scan will return again.
// An inclusive cursor must not reapply an unchanged row over a later live edit.
const hydrationBoundaries = new WeakMap<
	MountableFs,
	{ db: Database; cursor: string; rows: Map<string, string> }
>();

/**
 * Incrementally re-hydrate the live VFS from `files` rows modified since a
 * cursor. `hydrateWorkspace` runs exactly once at startup, so files written to
 * the `files` table *after* boot (e.g. an upload through the web Files tab, or a
 * peer's change syncing in) never reach the live sandbox until this runs.
 *
 * Called from the agent loop's HYDRATE_FS stage, BEFORE `capturePreSnapshot`,
 * so the OCC baseline includes the re-hydrated content and FS_PERSIST does not
 * mistake a re-pull for an agent edit (Invariant #5).
 *
 * Binary rows are decoded via {@link decodeFileContent}.
 *
 * A row is not loaded over an edit the last save could not store: that edit
 * exists nowhere else. The row is loaded once the edit is resolved without
 * replacing it. A postponed deletion holds no content, so a newer row ends it
 * and is loaded at once.
 *
 * Returns the new cursor: the wall-clock time captured BEFORE the SELECT. Rows
 * at that millisecond are included on the next pass, since a write can happen
 * after the scan without advancing the clock. Already-loaded boundary versions
 * are skipped so this overlap does not overwrite later live edits.
 *
 * When a pass throws, the caller's cursor stays put and the retry scans the same
 * rows again, so the versions already loaded are remembered for that cursor.
 * Passes over one filesystem must not overlap; {@link createVfsRehydrator}
 * queues them.
 */
export async function rehydrateWorkspaceIncremental(
	fs: MountableFs,
	db: Database,
	sinceIso: string,
): Promise<string> {
	const cursor = new Date().toISOString();
	const previous = hydrationBoundaries.get(fs);
	const loaded = new Map(
		previous?.db === db && previous.cursor === sinceIso ? previous.rows : undefined,
	);
	settleRemovedCaptures(fs, db);
	await removeRedactedFiles(fs, db);
	const { edits, refetch, abandoned } = unsavedEditsOf(fs);
	try {
		for (const path of refetch) {
			if (!edits.has(path)) {
				loaded.delete(path);
				const row = findFileByPathActive(db, path);
				if (row && (await writeFileRow(fs, row))) loaded.set(path, rowFingerprint(row));
			}
			refetch.delete(path);
		}
		const rows = listWorkspaceFilesModifiedSince(db, sinceIso);
		const listed = new Set(rows.map((row) => row.path));
		for (const path of loaded.keys()) {
			if (!listed.has(path)) loaded.delete(path);
		}
		for (const row of rows) {
			const fingerprint = rowFingerprint(row);
			if (loaded.get(row.path) === fingerprint) continue;
			// A skipped row must stay eligible: what kept it out can be removed.
			loaded.delete(row.path);
			const edit = edits.get(row.path);
			if (edit) {
				const bytes = decodeFileContent(row.content, row.is_binary);
				const hash = createHash("sha256").update(bytes).digest("hex");
				if (hash === edit.savedHash) continue;
				if (edit.hash !== undefined || (await fs.exists(row.path))) {
					edit.peerChanged = true;
					continue;
				}
				// A save may have settled the record during the await.
				if (edits.get(row.path) === edit) {
					edits.delete(row.path);
					addNews(abandoned, edit, row.path);
				}
			}
			if (await writeFileRow(fs, row)) loaded.set(row.path, fingerprint);
		}
		for (const row of rows) {
			if (row.modified_at < cursor) loaded.delete(row.path);
		}
	} catch (err: unknown) {
		hydrationBoundaries.set(fs, { db, cursor: sinceIso, rows: loaded });
		throw err;
	}

	hydrationBoundaries.set(fs, { db, cursor, rows: loaded });
	return cursor;
}

function rowFingerprint(row: {
	content: string | null;
	is_binary: number | null;
	modified_at: string;
}): string {
	return createHash("sha256")
		.update(JSON.stringify([row.content, row.is_binary, row.modified_at]))
		.digest("hex");
}

/**
 * Build a cursor-managing re-hydration closure for the agent loop's HYDRATE_FS
 * stage. The returned function pulls `files` rows written since the previous
 * call into the live VFS and advances its own cursor, so each turn picks up
 * only what arrived since the last one.
 *
 * The cursor lives in this closure for the lifetime of the process, NOT per
 * agent-loop invocation: the VFS (`fs`) is a per-host singleton shared by every
 * thread, so "what has already been pulled" is host-global state. A per-loop
 * cursor would re-scan from scratch on every new conversation. It seeds to
 * `sinceIso` (defaulting to construction time, ~boot, just after the one-shot
 * `hydrateWorkspace`); the first turn then pulls anything written post-boot.
 *
 * Concurrent calls run one after another. Overlapping passes would each reload
 * rows the other had loaded, and the last to finish would replace the other's
 * record of them. A failed pass rejects only its own caller.
 */
export function createVfsRehydrator(
	fs: MountableFs,
	db: Database,
	sinceIso: string = new Date().toISOString(),
): () => Promise<void> {
	let cursor = sinceIso;
	let queue: Promise<void> = Promise.resolve();
	return (): Promise<void> => {
		const pass = queue.then(async () => {
			cursor = await rehydrateWorkspaceIncremental(fs, db, cursor);
		});
		queue = pass.catch(() => {});
		return pass;
	};
}

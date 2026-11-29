import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { listWorkspaceFiles, listWorkspaceFilesModifiedSince } from "@bound/core";
import { type IFileSystem, InMemoryFs, MountableFs } from "just-bash";

/**
 * Check whether an error is an expected filesystem error (ENOENT or EISDIR).
 * just-bash's VFS throws Error objects without the Node.js `.code` property,
 * so we also inspect `.message` for the error code strings.
 */
function isExpectedFsError(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException)?.code;
	if (code === "ENOENT" || code === "EISDIR") return true;
	const msg = err instanceof Error ? err.message : "";
	return msg.startsWith("ENOENT:") || msg.startsWith("EISDIR:");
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
 * Every InMemoryFs method that can change stored entries (just-bash 3.6.x).
 * `materializeLazy` also writes the backing map, but only to cache bytes a
 * lazy entry already denotes, so it is not a content mutation. The
 * cluster-fs test pins this list against InMemoryFs.prototype so a just-bash
 * upgrade that adds a method fails loudly instead of slipping past the cache.
 */
const IN_MEMORY_FS_MUTATORS = [
	"writeFile",
	"writeFileSync",
	"writeFileLazy",
	"appendFile",
	"createExclusive",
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
 * `this.method()` calls inside just-bash hit the wrapper too, so they bump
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

export interface FileChange {
	path: string;
	operation: "created" | "modified" | "deleted";
	content?: string;
	sizeBytes?: number;
}

export function createClusterFs(config: ClusterFsConfig): MountableFs;
export function createClusterFs(
	config: ClusterFsConfig & { db: Database; siteId: string },
): ClusterFsResult;
export function createClusterFs(config: ClusterFsConfig): MountableFs | ClusterFsResult {
	const baseFs = new InMemoryFs();
	const fs = new MountableFs({ base: baseFs });

	const homeUserFs = new InMemoryFs();
	fs.mount("/home/user", homeUserFs);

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

		let cached: WorkspaceSnapshot | null = null;
		const snapshot = async (): Promise<WorkspaceSnapshot> => {
			const version = mutationVersion;
			if (cached && cached.version === version) {
				return { version, hashes: new Map(cached.hashes) };
			}
			const hashes = await snapshotWorkspace(fs, { paths: getInMemoryPaths() });
			if (mutationVersion === version) {
				cached = { version, hashes: new Map(hashes) };
			}
			return { version, hashes };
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
			const content = await fs.readFile(path);
			const hash = createHash("sha256").update(content).digest("hex");
			snapshot.set(path, hash);
		} catch (err: unknown) {
			if (!isExpectedFsError(err)) throw err;
		}
	}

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

/** Like {@link diffWorkspace}, but also reads content for created/modified paths when `fs` is given. */
export async function diffWorkspaceAsync(
	before: Map<string, string>,
	after: Map<string, string>,
	fs?: IFileSystem,
): Promise<FileChange[]> {
	const changes = diffWorkspace(before, after);
	if (!fs) return changes;
	for (const change of changes) {
		if (change.operation === "deleted") continue;
		try {
			change.content = await fs.readFile(change.path);
			change.sizeBytes = Buffer.byteLength(change.content);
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
 * `Buffer.from(data).toString("base64")`); the VFS holds binary as a latin1
 * "binary string" (1 char = 1 byte), which the read tool re-encodes via
 * `Buffer.from(raw, "binary").toString("base64")`. So binary rows are decoded
 * base64 -> binary string here, the symmetric inverse. Text rows pass through.
 *
 * Shared by both hydration paths so boot-time and per-turn re-hydration cannot
 * drift on binary handling.
 */
function decodeFileContent(content: string | null, isBinary: number): string {
	const raw = content ?? "";
	return isBinary === 1 ? Buffer.from(raw, "base64").toString("binary") : raw;
}

export async function hydrateWorkspace(fs: MountableFs, db: Database): Promise<void> {
	for (const row of listWorkspaceFiles(db)) {
		await fs.writeFile(row.path, decodeFileContent(row.content, row.is_binary));
	}
}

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
 * Returns the new cursor: the wall-clock time captured BEFORE the SELECT. Any
 * row written during the scan is therefore re-pulled on the next pass rather
 * than skipped — re-pulls are idempotent (same bytes, before the OCC snapshot),
 * so the only cost of the overlap is a redundant write, never a lost update.
 */
export async function rehydrateWorkspaceIncremental(
	fs: MountableFs,
	db: Database,
	sinceIso: string,
): Promise<string> {
	const cursor = new Date().toISOString();
	for (const row of listWorkspaceFilesModifiedSince(db, sinceIso)) {
		await fs.writeFile(row.path, decodeFileContent(row.content, row.is_binary));
	}

	return cursor;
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
 */
export function createVfsRehydrator(
	fs: MountableFs,
	db: Database,
	sinceIso: string = new Date().toISOString(),
): () => Promise<void> {
	let cursor = sinceIso;
	return async (): Promise<void> => {
		cursor = await rehydrateWorkspaceIncremental(fs, db, cursor);
	};
}

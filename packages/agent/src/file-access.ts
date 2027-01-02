/**
 * Host-side file access for one caller (#865). Applies the ownership rule of
 * `@bound/shared/file-ownership` to `file_ref` ids and to the shared workspace.
 * A file the caller may not read looks exactly like a missing one.
 */
import type { Database } from "bun:sqlite";
import { posix } from "node:path";
import {
	findFileByIdForAccess,
	findFileIdByPathActive,
	findFileOwnerById,
	listFileOwnersByPathPrefix,
} from "@bound/core";
import { type IFileSystem, loopContextStorage } from "@bound/sandbox";
import {
	canUserReadFile,
	USER_OWNED_DIRECTORIES,
	workspaceLocation,
} from "@bound/shared/file-ownership";
import type { DocumentSource } from "./builtin-mcp/documents-server";
import { type ReadCaller, resolveReadScope } from "./task-ownership";

const NOBODY: ReadonlySet<string> = new Set();

/** Stable cache identity for exactly the scope the file reader uses. */
export function fileReadScopeKey(db: Database, caller: ReadCaller): string {
	const scope = resolveReadScope(db, caller);
	return JSON.stringify(scope === "all" || scope === null ? scope : [...scope].sort());
}

/** Whether the caller may read a stored file. A caller with no thread reads shared files only. */
export function callerCanReadFile(
	db: Database,
	caller: ReadCaller,
	file: { path: string; created_by: string | null },
): boolean {
	if (canUserReadFile(file, NOBODY)) return true;
	const scope = resolveReadScope(db, caller);
	return scope === "all" || (scope !== null && canUserReadFile(file, scope));
}

/** Stored content behind a `file_ref` id, or null when it is missing or not the caller's to read. */
export function readFileRef(db: Database, fileId: string, caller: ReadCaller): string | null {
	const file = findFileByIdForAccess(db, fileId);
	return file && callerCanReadFile(db, caller, file) ? file.content : null;
}

/** The workspace operations agent tools use. Anything added here needs a check in {@link createCallerFs}. */
export type ToolFileSystem = Pick<
	IFileSystem,
	| "readFile"
	| "readFileBuffer"
	| "writeFile"
	| "exists"
	| "stat"
	| "mkdir"
	| "getAllPaths"
	| "resolvePath"
> & {
	getMounts?: () => ReadonlyArray<{ mountPoint: string; filesystem: IFileSystem }>;
	/**
	 * The same view for one operation that reads many paths. It lists the workspace
	 * once, so do not keep it for a later operation.
	 */
	forOneOperation?: () => ToolFileSystem;
};

type OwnedDirectory = (typeof USER_OWNED_DIRECTORIES)[number];

/** Owner by workspace path. A location that rows of different owners claim belongs to nobody. */
function ownersByLocation(
	rows: ReadonlyArray<{ path: string; created_by: string | null }>,
): Map<string, string | null> {
	const owners = new Map<string, string | null>();
	for (const { path, created_by } of rows) {
		const location = workspaceLocation(path);
		if (location === null) continue;
		const agreed = !owners.has(location) || owners.get(location) === created_by;
		owners.set(location, agreed ? created_by : null);
	}
	return owners;
}

function fileError(code: string, reason: string, syscall: string, path: string): Error {
	return Object.assign(new Error(`${code}: ${reason}, ${syscall} '${path}'`), { code });
}

const notFound = (syscall: string, path: string) =>
	fileError("ENOENT", "no such file or directory", syscall, path);

/**
 * The shared workspace as one caller may see it. Links are resolved before the
 * check. The operator and system work use the workspace unchanged.
 *
 * Under a user-owned prefix, another caller may write only files it already
 * owns: a save cannot record who made a new one, so creating it is refused in
 * the same words as replacing someone else's.
 */
export function createCallerFs(
	fs: IFileSystem & Pick<ToolFileSystem, "getMounts">,
	db: Database,
	caller: ReadCaller,
	/**
	 * A scope fixed elsewhere, used instead of the caller's own: an external turn's
	 * wake carries the scope its starter resolved (#1085 R-ET76).
	 */
	options: { readScope?: "all" | readonly string[] | null } = {},
): ToolFileSystem {
	const fixed = options.readScope;
	const fixedSet = Array.isArray(fixed) ? new Set<string>(fixed) : null;
	/** User ids to check against, or null when the caller is unrestricted. */
	const restrictedTo = (): ReadonlySet<string> | null => {
		if (fixed !== undefined) return fixed === "all" ? null : (fixedSet ?? NOBODY);
		const scope = resolveReadScope(db, caller);
		return scope === "all" ? null : (scope ?? NOBODY);
	};

	const directoryOf = (path: string) =>
		USER_OWNED_DIRECTORIES.find(({ mounted }) => `${path}/`.startsWith(mounted));

	/** Stored owner of a link-free path in `directory`; null when none is recorded. */
	const ownerOf = (path: string, directory: OwnedDirectory): string | null => {
		if (directory.stored === directory.mounted) {
			// A deleted offload can still be in the workspace; its row is keyed by path.
			return (findFileIdByPathActive(db, path) ?? findFileOwnerById(db, path))?.created_by ?? null;
		}
		// These paths can embed a URL, whose `//` the workspace collapses.
		const entry = path.slice(directory.mounted.length).split("/", 1)[0];
		if (!entry) return null;
		const rows = listFileOwnersByPathPrefix(db, `${directory.stored}${entry}`);
		return ownersByLocation(rows).get(path) ?? null;
	};

	const visiblePaths = (users: ReadonlySet<string>): string[] => {
		const owners = ownersByLocation(
			USER_OWNED_DIRECTORIES.flatMap(({ stored }) => listFileOwnersByPathPrefix(db, stored)),
		);
		const all = fs.getAllPaths();
		const own = new Set<string>();
		for (const path of all) {
			const directory = directoryOf(path);
			if (!directory) continue;
			// Every stored media row is in the map already; only a workspace path can have a deleted row.
			const owner =
				owners.has(path) || directory.stored !== directory.mounted
					? owners.get(path)
					: ownerOf(path, directory);
			if (!owner || !users.has(owner)) continue;
			for (let at = path; directoryOf(at); at = posix.dirname(at)) own.add(at);
		}
		return all.filter((path) => !directoryOf(path) || own.has(path));
	};

	/** `listVisible` answers only for directories; a file is always checked by its own row. */
	const viewWith = (
		listVisible: (users: ReadonlySet<string>) => ReadonlySet<string>,
	): ToolFileSystem => {
		/** Run a read, reporting a hidden path and a missing one identically. */
		const read = async <T>(syscall: string, path: string, run: () => Promise<T>): Promise<T> => {
			const users = restrictedTo();
			if (!users) return run();
			try {
				const target = await fs.resolveLinks(path);
				const directory = directoryOf(target);
				if (directory) {
					const visible = (await fs.stat(target)).isDirectory
						? listVisible(users).has(target)
						: users.has(ownerOf(target, directory) ?? "");
					if (!visible) throw notFound(syscall, path);
				}
				return await run();
			} catch (error) {
				// The workspace names its own internal path in this error; name the caller's.
				throw (error as { code?: string }).code === "ENOENT" ? notFound(syscall, path) : error;
			}
		};

		return {
			readFile: (path, options) => read("open", path, () => fs.readFile(path, options)),
			readFileBuffer: (path) => read("open", path, () => fs.readFileBuffer(path)),
			stat: (path) => read("stat", path, () => fs.stat(path)),
			exists: (path) => read("access", path, () => fs.exists(path)).catch(() => false),
			writeFile: async (path, content, options) => {
				const users = restrictedTo();
				if (users) {
					const target = await fs.resolveLinks(path);
					const directory = directoryOf(target);
					if (directory && !users.has(ownerOf(target, directory) ?? "")) {
						throw fileError("EACCES", "permission denied", "open", path);
					}
				}
				return fs.writeFile(path, content, options);
			},
			mkdir: (path, options) => fs.mkdir(path, options),
			getAllPaths: () => {
				const users = restrictedTo();
				return users ? [...listVisible(users)] : fs.getAllPaths();
			},
			resolvePath: (base, path) => fs.resolvePath(base, path),
			...(fs.getMounts && { getMounts: () => fs.getMounts?.() ?? [] }),
		};
	};

	return {
		...viewWith((users) => new Set(visiblePaths(users))),
		forOneOperation: () => {
			let visible: ReadonlySet<string> | undefined;
			return viewWith((users) => {
				visible ??= new Set(visiblePaths(users));
				return visible;
			});
		},
	};
}

/**
 * The built-in document viewer's reader. Inside an agent loop it reads the
 * workspace as that loop's caller sees it, by the rule {@link createCallerFs}
 * applies to the bms file tools. Outside a loop (the viewer app paging through
 * the web API, which acts as the operator) it reads the workspace unchanged.
 */
export function createCallerDocumentSource(
	fs: IFileSystem & Pick<ToolFileSystem, "getMounts">,
	db: Database,
	operatorUserId: string | undefined,
): DocumentSource {
	return {
		readFile: (path) => {
			const store = loopContextStorage.getStore();
			if (!store) return fs.readFile(path);
			return createCallerFs(fs, db, {
				threadId: store.threadId,
				taskId: store.taskId,
				operatorUserId,
			}).readFile(path);
		},
	};
}

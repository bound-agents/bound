/**
 * Who last changed each workspace path (#907).
 *
 * Every agent run and terminal on a host shares one live workspace, so a run's
 * snapshots also show files that overlapping writers changed. Each write path
 * (file tools, `bms_bash` write-back, terminal flushes, tool offloads) runs inside
 * {@link asWorkspaceWriter}, and the filesystem records the writer as each
 * mutating call starts. A save then credits and reports an edit to the writer
 * that made it, not to whichever run happens to save first.
 *
 * A path changed outside any scope has no record and is saved as before. A path
 * changed in a scope with no author (`null`) is saved, but credited to and
 * reported to no one.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { posix } from "node:path";

export interface WorkspaceAuthor {
	/** A thread ID, or a terminal session. */
	writer: string;
	/** The thread that dispatched the writer, when it is an auxiliary agent. */
	dispatchedBy?: string;
}

const scope = new AsyncLocalStorage<{ author: WorkspaceAuthor | null }>();

/** Run `fn` as `author`; every workspace change it makes, now or in callbacks it schedules, is theirs. */
export function asWorkspaceWriter<T>(author: WorkspaceAuthor | null, fn: () => T): T {
	return scope.run({ author }, fn);
}

interface Change {
	author: WorkspaceAuthor | null;
	seq: number;
	/** The change may reach every path below this one (a removal, move or copy). */
	tree: boolean;
}

const byFilesystem = new WeakMap<object, Map<string, Change>>();
let seq = 0;

const normalize = (path: string) => posix.resolve("/", path);

function record(fs: object, path: unknown, tree: boolean): void {
	const store = scope.getStore();
	if (!store || typeof path !== "string") return;
	let changes = byFilesystem.get(fs);
	if (!changes) {
		changes = new Map();
		byFilesystem.set(fs, changes);
	}
	const at = normalize(path);
	// Re-inserting keeps the map ordered by age, so a removal finds its subtree's records cheaply enough.
	changes.delete(at);
	changes.set(at, { author: store.author, seq: ++seq, tree });
}

/**
 * The writer of `path`'s latest recorded change: undefined when none was
 * recorded, null when it was made with no known author.
 */
export function workspaceAuthorOf(fs: object, path: string): WorkspaceAuthor | null | undefined {
	const changes = byFilesystem.get(fs);
	if (!changes) return undefined;
	let best = changes.get(path);
	for (let at = posix.dirname(path); ; at = posix.dirname(at)) {
		const change = changes.get(at);
		if (change?.tree && (!best || change.seq > best.seq)) best = change;
		if (at === "/") break;
	}
	return best?.author;
}

/** Argument positions each mutating method changes, and whether the change covers a subtree. */
const MUTATORS: Record<string, Array<[index: number, tree: boolean]>> = {
	writeFile: [[0, false]],
	writeFileSync: [[0, false]],
	appendFile: [[0, false]],
	writeFileIf: [[0, false]],
	removeFileIf: [[0, false]],
	mkdir: [[0, false]],
	mkdirSync: [[0, false]],
	rm: [[0, true]],
	cp: [[1, true]],
	mv: [
		[0, true],
		[1, true],
	],
	symlink: [[1, false]],
	link: [[1, false]],
};

/** Record the writer of every change made through `fs`'s own mutating methods. */
export function recordWorkspaceWriters(fs: object): void {
	const target = fs as Record<string, unknown>;
	for (const [name, positions] of Object.entries(MUTATORS)) {
		const original = target[name];
		if (typeof original !== "function") continue;
		target[name] = function (this: unknown, ...args: unknown[]): unknown {
			for (const [index, tree] of positions) record(fs, args[index], tree);
			return (original as (...a: unknown[]) => unknown).apply(this, args);
		};
	}
}

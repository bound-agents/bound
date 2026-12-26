/**
 * Removing a refusal capture (#802) while other edits cannot be saved (#893).
 * A removal is in neither snapshot when the run's baseline predates the capture,
 * so it must not be mistaken for a retry, postponed, or given up.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { applySchema, findFileByPathActive, insertRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { MemoryFs } from "unkernel";
import {
	createClusterFs,
	hydrateWorkspace,
	REFUSAL_CAPTURE_ROOT,
	snapshotWorkspace,
} from "../cluster-fs";
import { persistWorkspaceChanges, saveWorkspaceEdits, type WorkspaceSave } from "../fs-persist";
import { createUnkernelPtySession, type PtyKernelModule } from "../unkernel/pty-session";
import { unsavedEditsOf } from "../unsaved-edits";

const CAPTURE = `${REFUSAL_CAPTURE_ROOT}/site/0000000000001-a.body`;
const LARGE = "/home/user/large.txt";
const big = "x".repeat(1024 * 1024 + 1);
const closers: Array<() => unknown> = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

type Report = Pick<WorkspaceSave, "conflictPaths" | "abandonedDeletions"> & {
	unsaved: string[];
	held: string[];
};

function workspace() {
	const db = new Database(":memory:");
	closers.push(() => db.close());
	applySchema(db);
	const cluster = createClusterFs({ db, siteId: "site", hostName: "test", syncEnabled: false });
	const put = (content = "private", modified = "2000-01-01T00:00:00.000Z") =>
		insertRow(
			db,
			"files",
			{
				id: CAPTURE,
				path: CAPTURE,
				content,
				size_bytes: content.length,
				created_at: modified,
				modified_at: modified,
			},
			"peer",
		);
	const stored = (path: string) => findFileByPathActive(db, path)?.content;
	const warnings: Array<{ message: string; context: Record<string, unknown> }> = [];
	const warn = (message: string, context: Record<string, unknown>) =>
		void warnings.push({ message, context });
	return {
		db,
		fs: cluster.fs,
		cluster,
		eventBus: new TypedEventEmitter(),
		put,
		stored,
		warn,
		warnings,
	};
}
type Workspace = ReturnType<typeof workspace>;

interface Writer {
	write(path: string, content: string): Promise<void>;
	remove(path: string): Promise<void>;
	save(): Promise<Report>;
}

/** An agent run, whose baseline is taken here and advances with each save. */
async function agentRun(w: Workspace): Promise<Writer> {
	let before = (await w.cluster.snapshot()).hashes;
	return {
		write: (path, content) => w.fs.writeFile(path, content),
		remove: (path) => w.fs.rm(path),
		save: async () => {
			const after = (await w.cluster.snapshot()).hashes;
			const saved = await saveWorkspaceEdits({
				db: w.db,
				siteId: "site",
				fs: w.fs,
				before,
				after,
				eventBus: w.eventBus,
				writer: "thread-a",
				warn: w.warn,
			});
			before = after;
			saved.markUnsavedReported(saved.unsaved.map(({ path }) => path));
			return {
				conflictPaths: saved.conflictPaths,
				abandonedDeletions: saved.abandonedDeletions,
				unsaved: saved.unsaved.map(({ path }) => path),
				held: saved.heldDeletions?.paths ?? [],
			};
		},
	};
}

/** A web terminal, staged from the workspace as it is now. */
async function terminal(w: Workspace): Promise<Writer> {
	let guest!: MemoryFs;
	const listeners = new Set<(change: { type: string; path: string }) => void>();
	class Guest extends MemoryFs {
		constructor() {
			super();
			guest = this;
		}
		override onChange(listener: (change: { type: string; path: string }) => void) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		}
	}
	const exited = Promise.withResolvers<void>();
	const ended = Promise.withResolvers<{ type: string }>();
	const module = {
		MemoryFs: Guest,
		createKernel: async () => ({
			spawn: async () => ({
				pid: 1,
				cols: 80,
				rows: 24,
				output: new ReadableStream(),
				write: async () => {},
				resize() {},
				kill() {},
				close: async () => ended.resolve({ type: "closed" }),
				ended: ended.promise,
			}),
			stop: () => exited.resolve(),
			exited: exited.promise,
		}),
	} as unknown as PtyKernelModule;
	let report: Report;
	const session = await createUnkernelPtySession({
		clusterFs: w.fs,
		persistence: { db: w.db, siteId: "site" },
		eventBus: w.eventBus,
		loadModule: async () => module,
		kernelPath: import.meta.path,
		flushDebounceMs: 60_000,
		warn: w.warn,
		onConflict: (paths) => report.conflictPaths.push(...paths),
		onSkippedConflict: (paths) => report.conflictPaths.push(...paths),
		onUnsaved: (files) => report.unsaved.push(...files.map(({ path }) => path)),
		onHeldDeletions: ({ paths }) => report.held.push(...paths),
		onAbandonedDeletions: (paths) => report.abandonedDeletions.push(...paths),
	});
	closers.push(() => session.close());
	const changed = (type: string, path: string) => {
		for (const listener of listeners) listener({ type, path });
	};
	const rel = (path: string) => path.slice("/home/user".length);
	return {
		write: async (path, content) => {
			guest.writeFile(rel(path), new TextEncoder().encode(content));
			changed("write", rel(path));
		},
		remove: async (path) => {
			guest.rm(rel(path), { force: true });
			changed("remove", rel(path));
		},
		save: async () => {
			report = { conflictPaths: [], abandonedDeletions: [], unsaved: [], held: [] };
			await session.flush();
			return report;
		},
	};
}

const nothing: Report = { conflictPaths: [], abandonedDeletions: [], unsaved: [], held: [] };

/** The removal left no trace in the records that serve ordinary edits. */
function expectUntracked(w: Workspace) {
	const { edits, refetch, abandoned, savedLater } = unsavedEditsOf(w.fs);
	expect(edits.has(CAPTURE)).toBe(false);
	expect(refetch.has(CAPTURE)).toBe(false);
	expect([...abandoned.values(), ...savedLater.values()].some((p) => p.has(CAPTURE))).toBe(false);
}

for (const [kind, open] of [
	["an agent run", agentRun],
	["a terminal", terminal],
] as const) {
	describe(`${kind} saves a capture removal`, () => {
		test("that is missing from its baseline", async () => {
			const w = workspace();
			const writer = await open(w);
			w.put();
			await hydrateWorkspace(w.fs, w.db);
			await w.fs.rm(CAPTURE);
			await writer.write("/home/user/note.txt", "n");
			expect(await writer.save()).toEqual(nothing);
			expect(w.stored(CAPTURE)).toBeUndefined();
			expectUntracked(w);
		});

		test("made alongside an oversized file", async () => {
			const w = workspace();
			w.put();
			await hydrateWorkspace(w.fs, w.db);
			const writer = await open(w);
			await writer.remove(CAPTURE);
			await writer.write(LARGE, big);
			expect(await writer.save()).toEqual({ ...nothing, unsaved: [LARGE] });
			expect(w.stored(CAPTURE)).toBeUndefined();
			expectUntracked(w);
		});

		test("missing from its baseline, alongside an oversized file", async () => {
			const w = workspace();
			const writer = await open(w);
			w.put();
			await hydrateWorkspace(w.fs, w.db);
			await w.fs.rm(CAPTURE);
			await writer.write(LARGE, big);
			expect(await writer.save()).toEqual({ ...nothing, unsaved: [LARGE] });
			expect(w.stored(CAPTURE)).toBeUndefined();
			expectUntracked(w);
		});

		test("made after an oversized copy of the capture", async () => {
			const w = workspace();
			w.put(big);
			await hydrateWorkspace(w.fs, w.db);
			const writer = await open(w);
			await writer.write(LARGE, big);
			expect((await writer.save()).unsaved).toEqual([LARGE]);
			await writer.remove(CAPTURE);
			expect(await writer.save()).toEqual(nothing);
			expect(w.stored(CAPTURE)).toBeUndefined();
			expect(await w.fs.exists(LARGE)).toBe(true);
			expectUntracked(w);
		});

		test("again after a failed transaction", async () => {
			const w = workspace();
			w.put();
			await hydrateWorkspace(w.fs, w.db);
			const writer = await open(w);
			w.db.run(
				"CREATE TRIGGER refuse BEFORE UPDATE ON files BEGIN SELECT RAISE(ABORT, 'disk trouble'); END",
			);
			await writer.remove(CAPTURE);
			expect(await writer.save()).toEqual(nothing);
			expect(w.stored(CAPTURE)).toBe("private");
			expectUntracked(w);
			// The failure itself must not pass silently.
			expect(w.warnings).toHaveLength(1);
			expect(w.warnings[0]?.context).toMatchObject({ error: "disk trouble" });
			w.db.run("DROP TRIGGER refuse");
			// Hydration must not bring it back while the removal is pending.
			await hydrateWorkspace(w.fs, w.db);
			expect(await w.fs.exists(CAPTURE)).toBe(false);
			await writer.write("/home/user/note.txt", "n");
			expect(await writer.save()).toEqual(nothing);
			expect(w.stored(CAPTURE)).toBeUndefined();
			expectUntracked(w);
		});

		test("whose stored row changed or is dated in the future", async () => {
			const w = workspace();
			w.put("private", "2099-01-01T00:00:00.000Z");
			await hydrateWorkspace(w.fs, w.db);
			const writer = await open(w);
			w.db.run("UPDATE files SET content = 'changed' WHERE path = ?", [CAPTURE]);
			await writer.remove(CAPTURE);
			expect(await writer.save()).toEqual(nothing);
			expect(w.stored(CAPTURE)).toBeUndefined();
			expectUntracked(w);
		});
	});
}

test("a terminal removing a capture an agent already removed reports no conflict", async () => {
	const w = workspace();
	w.put();
	await hydrateWorkspace(w.fs, w.db);
	const shell = await terminal(w);
	await w.fs.rm(CAPTURE);
	await shell.remove(CAPTURE);
	await shell.write("/home/user/note.txt", "n");
	expect(await shell.save()).toEqual(nothing);
	expect(w.stored(CAPTURE)).toBeUndefined();
});

test("persistWorkspaceChanges stores a removal alongside an oversized file", async () => {
	const w = workspace();
	const before = await snapshotWorkspace(w.fs);
	w.put();
	await hydrateWorkspace(w.fs, w.db);
	await w.fs.rm(CAPTURE);
	await w.fs.writeFile(LARGE, big);
	const after = await snapshotWorkspace(w.fs);
	const result = await persistWorkspaceChanges(
		w.db,
		"site",
		before,
		after,
		w.eventBus,
		undefined,
		w.fs,
	);
	expect(result).toMatchObject({ ok: true, value: { conflictPaths: [], changedPaths: [CAPTURE] } });
	expect(result.ok && result.value.unsaved?.map(({ path }) => path)).toEqual([LARGE]);
	expect(w.stored(CAPTURE)).toBeUndefined();
});

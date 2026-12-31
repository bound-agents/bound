/**
 * #907: overlapping runs share one live workspace. An edit is credited and
 * reported to the writer that made it, whichever run saves first.
 */

import Database from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { applySchema, findFileByPathActive } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { createClusterFs } from "../cluster-fs";
import { saveWorkspaceEdits } from "../fs-persist";
import { asWorkspaceWriter } from "../workspace-writers";

const LIMIT = 1024 * 1024;
const file = "/home/user/alice.txt";

const open: Database[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

function setup() {
	const db = new Database(":memory:");
	open.push(db);
	applySchema(db);
	const { fs, snapshot } = createClusterFs({
		db,
		siteId: "site",
		hostName: "test",
		syncEnabled: false,
	});
	const eventBus = new TypedEventEmitter();
	const credited: Array<[string, string]> = [];
	/** A run that has taken its starting snapshot and can write and save. */
	const start = async (writer: string) => {
		const before = (await snapshot()).hashes;
		return {
			write: <T>(edit: () => Promise<T>) => asWorkspaceWriter({ writer }, edit),
			save: async () => {
				const saved = await saveWorkspaceEdits({
					db,
					siteId: "site",
					fs,
					before,
					after: (await snapshot()).hashes,
					eventBus,
					writer,
					onStoredForOwner: (path, owner) => credited.push([path, owner]),
				});
				saved.markUnsavedReported(saved.unsaved.map(({ path }) => path));
				return saved;
			},
		};
	};
	const stored = (path: string) => findFileByPathActive(db, path)?.content;
	return { fs, start, stored, credited };
}

/** Paths a save credits or reports to its writer. */
const shown = (saved: { changedPaths: string[]; unsaved: Array<{ path: string }> }) => [
	...saved.changedPaths,
	...saved.unsaved.map(({ path }) => path),
];

describe("the run that saves first is not the author (#907)", () => {
	test("a small file is saved and credited to the run that wrote it", async () => {
		const t = setup();
		const alice = await t.start("thread-a");
		const bob = await t.start("thread-b");
		await alice.write(() => t.fs.writeFile(file, "hello"));
		const bobs = await bob.save();
		expect(t.stored(file)).toBe("hello");
		expect(bobs.changedPaths).toEqual([]);
		expect(t.credited).toEqual([[file, "thread-a"]]);
		expect(shown(await alice.save())).toEqual([]);
	});

	test("a file over 1 MiB is reported to the run that wrote it, not the one saving first", async () => {
		const t = setup();
		const alice = await t.start("thread-a");
		const bob = await t.start("thread-b");
		await alice.write(() => t.fs.writeFile(file, "x".repeat(LIMIT + 1)));
		const bobs = await bob.save();
		expect(JSON.stringify(bobs)).not.toContain(file);
		expect(t.stored(file)).toBeUndefined();
		const alices = await alice.save();
		expect(alices.unsaved.map(({ path }) => path)).toEqual([file]);
		expect(alices.unsaved[0]?.detail).toContain(String(LIMIT));
	});

	test("an edit by a run that ended without saving is reported on that thread's next save", async () => {
		const t = setup();
		const alice = await t.start("thread-a");
		const bob = await t.start("thread-b");
		await alice.write(() => t.fs.writeFile(file, "x".repeat(LIMIT + 1)));
		expect(JSON.stringify(await bob.save())).not.toContain(file);
		// Alice's run ended without saving; her next run is told.
		const next = await t.start("thread-a");
		expect((await next.save()).unsaved.map(({ path }) => path)).toEqual([file]);
	});

	test("when two runs edit one file, the last writer is credited", async () => {
		const t = setup();
		const alice = await t.start("thread-a");
		const bob = await t.start("thread-b");
		await bob.write(() => t.fs.writeFile(file, "bob"));
		await alice.write(() => t.fs.writeFile(file, "alice"));
		const bobs = await bob.save();
		expect(t.stored(file)).toBe("alice");
		expect(bobs.changedPaths).toEqual([]);
		expect(t.credited).toEqual([[file, "thread-a"]]);
	});

	test("a deletion and a rename are credited to the run that made them", async () => {
		const t = setup();
		const seed = await t.start("thread-a");
		await seed.write(async () => {
			await t.fs.writeFile(file, "gone");
			await t.fs.writeFile("/home/user/from.txt", "moved");
		});
		await seed.save();
		t.credited.length = 0;
		const alice = await t.start("thread-a");
		const bob = await t.start("thread-b");
		await alice.write(async () => {
			await t.fs.rm(file);
			await t.fs.mv("/home/user/from.txt", "/home/user/to.txt");
		});
		const bobs = await bob.save();
		expect(bobs.changedPaths).toEqual([]);
		expect(t.stored(file)).toBeUndefined();
		expect(t.stored("/home/user/from.txt")).toBeUndefined();
		expect(t.stored("/home/user/to.txt")).toBe("moved");
		expect(t.credited.map(([, owner]) => owner)).toEqual(["thread-a", "thread-a", "thread-a"]);
	});

	test("an edit made in a scope with no known writer is saved, but neither credited nor reported", async () => {
		const t = setup();
		const bob = await t.start("thread-b");
		await asWorkspaceWriter(null, async () => {
			await t.fs.writeFile(file, "anon");
			await t.fs.writeFile("/home/user/big.bin", "x".repeat(LIMIT + 1));
		});
		const bobs = await bob.save();
		expect(t.stored(file)).toBe("anon");
		expect(shown(bobs)).toEqual([]);
		expect(t.credited).toEqual([]);
	});
});

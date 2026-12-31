/**
 * #893: retrying an edit that could not be stored must not overwrite another
 * writer, credit the wrong thread, or delete the only stored copy of a file.
 */

import Database from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { applySchema, findFileByPathActive, insertRow, softDelete, updateRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { createClusterFs, rehydrateWorkspaceIncremental, snapshotWorkspace } from "../cluster-fs";
import { persistWorkspaceChanges, saveWorkspaceEdits } from "../fs-persist";
import { unsavedEditsOf } from "../unsaved-edits";
import { asWorkspaceWriter } from "../workspace-writers";

const LIMIT = 1024 * 1024;
const big = (fill = "x") => fill.repeat(LIMIT + 1);
const PAST = "2000-01-01T00:00:00.000Z";
const upload = "/home/user/upload.bin";
const dest = "/home/user/dest.bin";
const tmpDest = "/tmp/dest.bin";
const HOME = (path: string) => path.startsWith("/home/user/");

const open: Database[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

type Who = { writer: string; user?: string; dispatchedBy?: string; createdBy?: string | null };
const alice: Who = { writer: "thread-a", user: "alice" };
const bob: Who = { writer: "thread-b", user: "bob" };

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
	/** One run or terminal flush: snapshot, edit, save, and be told the result. */
	const run = async (
		who: Who,
		edit: () => Promise<unknown> = async () => {},
		covers?: (path: string) => boolean,
	) => {
		const view = async () =>
			new Map([...(await snapshot()).hashes].filter(([path]) => covers?.(path) ?? true));
		const before = await view();
		await asWorkspaceWriter(who, edit);
		const after = await view();
		const saved = await saveWorkspaceEdits({
			db,
			siteId: "site",
			fs,
			before,
			after,
			eventBus,
			covers,
			...who,
		});
		saved.markUnsavedReported(saved.unsaved.map(({ path }) => path));
		return saved;
	};
	/** A stored file too large for a workspace save, as a web upload leaves it. */
	const seedUpload = async (path = upload, content = big()) => {
		insertRow(
			db,
			"files",
			{
				id: `row:${path}`,
				path,
				content,
				size_bytes: content.length,
				created_at: PAST,
				modified_at: PAST,
			},
			"site",
		);
		await fs.writeFile(path, content);
	};
	const stored = (path: string) => findFileByPathActive(db, path)?.content;
	return { db, fs, eventBus, run, seedUpload, stored };
}

type Told = { unsaved: Array<{ path: string }>; heldDeletions?: { paths: string[] } };
const paths = (saved: Told) =>
	[...saved.unsaved.map(({ path }) => path), ...(saved.heldDeletions?.paths ?? [])].sort();

describe("retrying over another writer's version", () => {
	const pending = async () => {
		const t = setup();
		await t.run(alice, () => t.fs.writeFile(dest, "v1"));
		await t.run(alice, () => t.fs.writeFile(dest, big()));
		// Now small enough to save, without any run having touched it.
		await t.fs.writeFile(dest, "fits");
		return t;
	};

	test("a retry does not replace a version stored after the edit was made", async () => {
		const t = await pending();
		updateRow(t.db, "files", dest, { content: "peer", size_bytes: 4 }, "other");
		await t.run(bob);
		expect(t.stored(dest)).toBe("peer");
		const told = await t.run(alice);
		expect(t.stored(dest)).toBe("peer");
		expect(paths(told)).toEqual([dest]);
		expect(told.unsaved[0]?.detail).toContain("another writer");
		expect(await t.fs.readFile(dest)).toBe("fits");
		// Editing it again is a decision to replace the other version.
		const replaced = await t.run(alice, () => t.fs.writeFile(dest, "mine"));
		expect(t.stored(dest)).toBe("mine");
		expect(replaced.conflictPaths).toEqual([dest]);
	});

	test("a retry does not undo a deletion made after the edit", async () => {
		const t = await pending();
		softDelete(t.db, "files", dest, "other");
		const told = await t.run(alice);
		expect(t.stored(dest)).toBeUndefined();
		expect(paths(told)).toEqual([dest]);
	});

	test("a held deletion does not delete a version stored later", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(alice, () => t.fs.mv(upload, dest));
		updateRow(t.db, "files", `row:${upload}`, { content: "peer", size_bytes: 4 }, "other");
		await t.run(alice, () => t.fs.writeFile(dest, "trimmed"));
		await t.run(bob);
		expect(t.stored(upload)).toBe("peer");
	});
});

describe("who a retry belongs to", () => {
	test("the thread that made the edit is credited and told, not the one retrying it", async () => {
		const t = setup();
		await t.run(alice, () => t.fs.writeFile(dest, big()));
		await t.fs.writeFile(dest, "fits");
		const other = await t.run(bob);
		expect(t.stored(dest)).toBe("fits");
		expect(other.changes).toBe(0);
		expect(JSON.stringify(other)).not.toContain(dest);
		expect((await t.run(alice)).savedLater).toEqual([dest]);
		expect((await t.run(alice)).savedLater).toEqual([]);
	});

	test("a retry kept back by a conflict is reported only to its maker", async () => {
		const t = setup();
		await t.run(alice, () => t.fs.writeFile(dest, "v1"));
		await t.run(alice, () => t.fs.writeFile(dest, big()));
		await t.fs.writeFile(dest, "fits");
		updateRow(t.db, "files", dest, { content: "peer", size_bytes: 4 }, "other");
		expect(JSON.stringify(await t.run(bob))).not.toContain(dest);
		expect(paths(await t.run(alice))).toEqual([dest]);
	});

	test("an overlapping run of another user is not shown an edit already recorded", async () => {
		const t = setup();
		const other = await t.run(bob, () => t.run(alice, () => t.fs.writeFile(dest, big())));
		expect(JSON.stringify(other)).not.toContain(dest);
	});

	test("a later edit by another thread moves the file to that thread", async () => {
		const t = setup();
		await t.run(alice, () => t.fs.writeFile(dest, big()));
		expect(paths(await t.run(bob, () => t.fs.writeFile(dest, big("y"))))).toEqual([dest]);
		await t.fs.writeFile(dest, "fits");
		expect((await t.run(alice)).changedPaths).toEqual([]);
		expect((await t.run(bob)).savedLater).toEqual([dest]);
	});

	test("the row keeps the owner given when the edit was made", async () => {
		const t = setup();
		await t.run({ ...alice, createdBy: "alice" }, () => t.fs.writeFile(dest, big()));
		await t.fs.writeFile(dest, "fits");
		await t.run(bob);
		expect(findFileByPathActive(t.db, dest)?.created_by).toBe("alice");
	});
});

describe("retries and file ownership (#865)", () => {
	const aliceOwned: Who = { ...alice, createdBy: "alice" };
	const rowOf = (t: ReturnType<typeof setup>) =>
		t.db.query("SELECT * FROM files WHERE path = ?").get(dest);
	const seedBob = (t: ReturnType<typeof setup>, content: string, deleted = 0) =>
		insertRow(
			t.db,
			"files",
			{
				id: dest,
				path: dest,
				content,
				size_bytes: content.length,
				created_at: PAST,
				modified_at: PAST,
				created_by: "bob",
				deleted,
			},
			"other",
		);

	test.each([
		["live", "theirs", 0],
		["identical", "fits", 0],
		["deleted", "theirs", 1],
	] as const)("a retry cannot take over another user's %s row", async (_kind, content, deleted) => {
		const t = setup();
		await t.run(aliceOwned, () => t.fs.writeFile(dest, big()));
		seedBob(t, content, deleted);
		const stored = rowOf(t);
		await t.fs.writeFile(dest, "fits");
		const other = await t.run({ ...bob, createdBy: "bob" });
		expect(rowOf(t)).toEqual(stored);
		// The edit is gone, not kept for a retry that would be refused every time.
		expect(unsavedEditsOf(t.fs).edits.has(dest)).toBe(false);
		expect(JSON.stringify(other)).not.toContain(dest);
		if (deleted) expect(await t.fs.exists(dest)).toBe(false);
		else expect(await t.fs.readFile(dest)).toBe(content);
	});

	test("ownership is checked before the size limit", async () => {
		const t = setup();
		seedBob(t, "theirs");
		const saved = await t.run(aliceOwned, () => t.fs.writeFile(dest, big()));
		expect(saved.conflictPaths).toEqual([dest]);
		expect(saved.unsaved).toEqual([]);
		expect(unsavedEditsOf(t.fs).edits.has(dest)).toBe(false);
	});

	test("a retry does not claim an identical row without an owner", async () => {
		const t = setup();
		await t.run(aliceOwned, () => t.fs.writeFile(dest, big()));
		seedBob(t, "fits");
		updateRow(t.db, "files", dest, { created_by: null }, "other");
		await t.fs.writeFile(dest, "fits");
		await t.run(bob);
		expect(findFileByPathActive(t.db, dest)?.created_by).toBeNull();
	});
	test("an offload another run's save recorded first still gets its owner", async () => {
		const t = setup();
		// Alice's offload is written while Bob's run is open and saves first.
		const told = await t.run(aliceOwned, () =>
			t.run(bob, () => asWorkspaceWriter(aliceOwned, () => t.fs.writeFile(dest, big()))),
		);
		expect(paths(told)).toEqual([dest]);
		await t.fs.writeFile(dest, "fits");
		await t.run(bob);
		expect(findFileByPathActive(t.db, dest)).toMatchObject({
			content: "fits",
			created_by: "alice",
		});
	});

	test("a refused edit does not drop the record of the edit it replaced", async () => {
		const t = setup();
		await t.run(alice, () => t.fs.writeFile(dest, big()));
		const earlier = unsavedEditsOf(t.fs).edits.get(dest);
		seedBob(t, "theirs");
		await t.run(aliceOwned, () => t.fs.writeFile(dest, "new"));
		expect(unsavedEditsOf(t.fs).edits.get(dest)).toBe(earlier);
	});

	test("discarding a refused retry keeps the stored copy its content was moved from", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(aliceOwned, () => t.fs.mv(upload, dest));
		seedBob(t, "theirs");
		await t.fs.writeFile(dest, "trimmed");
		await t.run(bob);
		await t.run(alice, () => t.fs.writeFile(dest, "later"));
		expect(t.stored(upload)).toBe(big());
	});

	test("a refused offload does not release a deletion waiting for the file it replaced", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(alice, () => t.fs.mv(upload, dest));
		seedBob(t, "theirs");
		await t.run(
			aliceOwned,
			() => t.fs.writeFile(dest, "new"),
			(path) => path === dest,
		);
		expect([...(unsavedEditsOf(t.fs).edits.get(upload)?.waitsFor ?? [])]).toEqual([dest]);
	});
});

describe("deletions that could remove the only stored copy", () => {
	test("a save that cannot see the destination keeps the stored copy", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(alice, () => t.fs.mv(upload, tmpDest));
		await t.run({ writer: "terminal:1" }, () => t.fs.writeFile("/home/user/n.txt", "n"), HOME);
		expect(t.stored("/home/user/n.txt")).toBe("n");
		expect(t.stored(upload)).toBe(big());
	});

	test("moving and then editing in one run keeps the stored copy", async () => {
		const t = setup();
		await t.seedUpload();
		const saved = await t.run(alice, async () => {
			await t.fs.mv(upload, dest);
			await t.fs.writeFile(dest, `${big()}edited`);
		});
		expect(t.stored(upload)).toBe(big());
		expect(paths(saved)).toEqual([dest, upload]);
	});

	test("editing the destination in a later run keeps the stored copy until it is saved", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(alice, () => t.fs.mv(upload, dest));
		await t.run(alice, () => t.fs.writeFile(dest, `${big()}edited`));
		expect(t.stored(upload)).toBe(big());
		await t.run(alice, () => t.fs.writeFile(dest, "trimmed"));
		expect(t.stored(dest)).toBe("trimmed");
		expect(t.stored(upload)).toBeUndefined();
	});

	test("deleting the destination releases the deletion", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(alice, () => t.fs.mv(upload, dest));
		await t.run(bob, () => t.fs.rm(dest));
		expect(t.stored(upload)).toBeUndefined();
	});

	test("restoring a destination that replaced a stored file releases the deletion", async () => {
		const t = setup();
		await t.run(alice, () => t.fs.writeFile(dest, "v1"));
		await t.seedUpload();
		await t.run(alice, () => t.fs.mv(upload, dest));
		await t.run(alice, async () => {});
		expect(t.stored(upload)).toBe(big());
		await t.run(alice, () => t.fs.writeFile(dest, "v1"));
		expect(t.stored(dest)).toBe("v1");
		expect(t.stored(upload)).toBeUndefined();
	});

	test("moving the file back cancels the deletion", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(alice, () => t.fs.mv(upload, dest));
		expect(paths(await t.run(alice, () => t.fs.mv(dest, upload)))).toEqual([]);
		await t.run(alice);
		expect(t.stored(upload)).toBe(big());
	});

	test("moving the destination on, edited, keeps the stored copy", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(alice, () => t.fs.mv(upload, dest));
		await t.run(alice, async () => {
			await t.fs.mv(dest, tmpDest);
			// A terminal flush during the run sees the destination gone, not where it went.
			await t.run({ writer: "terminal:1" }, () => t.fs.writeFile("/home/user/n", "n"), HOME);
			await t.fs.writeFile(tmpDest, `${big()}edited`);
		});
		await t.run(alice);
		expect(t.stored(upload)).toBe(big());
		await t.run(alice, () => t.fs.rm(tmpDest));
		expect(t.stored(upload)).toBeUndefined();
	});

	test("a save that does not cover the deleted path still releases it", async () => {
		const t = setup();
		const source = "/tmp/source.bin";
		await t.seedUpload(source);
		await t.run(alice, () => t.fs.mv(source, dest));
		await t.run({ writer: "terminal:1" }, () => t.fs.writeFile(dest, "trimmed"), HOME);
		await t.run(alice);
		expect(t.stored(source)).toBeUndefined();
	});

	test("copying in one run and removing the original in the next keeps it", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(alice, () => t.fs.writeFile(tmpDest, big()));
		await t.run({ writer: "terminal:1" }, () => t.fs.rm(upload), HOME);
		expect(t.stored(upload)).toBe(big());
	});

	test("a failed transaction does not forget which file a deletion waits for", async () => {
		const t = setup();
		await t.seedUpload();
		t.db.run(
			"CREATE TRIGGER refuse BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'disk trouble'); END",
		);
		await t.run(alice, async () => {
			await t.fs.mv(upload, dest);
			await t.fs.writeFile(dest, `${big()}edited`);
			await t.fs.writeFile("/home/user/small.txt", "s");
		});
		t.db.run("DROP TRIGGER refuse");
		await t.run(alice);
		expect(t.stored("/home/user/small.txt")).toBe("s");
		expect(t.stored(upload)).toBe(big());
	});

	test("a move whose bytes were stored is not held by an unrelated large file", async () => {
		const t = setup();
		await t.run(alice, () => t.fs.writeFile("/home/user/a.txt", "a"));
		await t.run(alice, async () => {
			await t.fs.mv("/home/user/a.txt", "/home/user/b.txt");
			await t.fs.writeFile(dest, big());
		});
		expect(t.stored("/home/user/b.txt")).toBe("a");
		expect(t.stored("/home/user/a.txt")).toBeUndefined();
	});

	test("a destination skipped for a newer stored version keeps the source", async () => {
		const t = setup();
		await t.run(alice, () => t.fs.writeFile("/home/user/a.txt", "a"));
		insertRow(
			t.db,
			"files",
			{
				id: dest,
				path: dest,
				content: "peer",
				size_bytes: 4,
				created_at: PAST,
				modified_at: "2099-01-01T00:00:00.000Z",
			},
			"other",
		);
		await t.run(alice, () => t.fs.mv("/home/user/a.txt", dest));
		expect(t.stored(dest)).toBe("peer");
		expect(t.stored("/home/user/a.txt")).toBe("a");
	});

	describe("a file moved onto a redacted path (#909)", () => {
		const source = "/home/user/a.txt";
		const redacted = "/home/user/.tool-results/thread-a/call-1.txt";
		const seed = async () => {
			const t = setup();
			await t.run(alice, () => t.fs.writeFile(source, "a"));
			insertRow(
				t.db,
				"files",
				{
					id: redacted,
					path: redacted,
					content: "[redacted]",
					size_bytes: 10,
					created_at: PAST,
					modified_at: PAST,
					deleted: 1,
				},
				"other",
			);
			await t.fs.mkdir("/home/user/.tool-results/thread-a", { recursive: true });
			return t;
		};

		test("keeps its stored source until that path is changed again", async () => {
			const t = await seed();
			const saved = await t.run(alice, () => t.fs.mv(source, redacted));
			expect(t.stored(redacted)).toBeUndefined();
			expect(t.stored(source)).toBe("a");
			expect(saved.heldDeletions?.paths).toEqual([source]);
			await t.run(alice);
			expect(t.stored(source)).toBe("a");
			await t.run(alice, () => t.fs.writeFile(source, "b"));
			await t.run(alice, () => t.fs.rm(source));
			expect(t.stored(source)).toBeUndefined();
		});

		test("keeps its stored source in a one-off save", async () => {
			const t = await seed();
			const before = await snapshotWorkspace(t.fs);
			await t.fs.mv(source, redacted);
			const after = await snapshotWorkspace(t.fs);
			await persistWorkspaceChanges(t.db, "site", before, after, t.eventBus, undefined, t.fs);
			expect(t.stored(source)).toBe("a");
		});
	});

	test("a file that vanishes before it is read does not hold a deletion forever", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(alice, async () => {
			await t.fs.mv(upload, dest);
			onSecondRead(t.fs, dest, () => t.fs.rm(dest));
		});
		expect(t.stored(upload)).toBe(big());
		await t.run(alice);
		expect(t.stored(upload)).toBeUndefined();
	});

	test("a file that vanishes and comes back is saved by the next run", async () => {
		const t = setup();
		await t.run(alice, async () => {
			await t.fs.writeFile(dest, "v1");
			onSecondRead(t.fs, dest, () => t.fs.rm(dest));
		});
		await t.fs.writeFile(dest, "v1");
		const next = await t.run(alice);
		expect(t.stored(dest)).toBe("v1");
		expect(next.unsaved).toEqual([]);
	});
});

/** Run `act` just before the read that follows the snapshot's own read of `path`. */
function onSecondRead(
	fs: ReturnType<typeof setup>["fs"],
	path: string,
	act: () => Promise<unknown>,
): void {
	const read = fs.readFileBuffer.bind(fs);
	let reads = 0;
	fs.readFileBuffer = async (candidate) => {
		if (candidate === path && ++reads === 2) {
			fs.readFileBuffer = read;
			await act();
		}
		return read(candidate);
	};
}

describe("a stored version that changes while its deletion waits", () => {
	const held = async () => {
		const t = setup();
		await t.seedUpload();
		await t.run({ ...alice, dispatchedBy: "thread-parent" }, () => t.fs.mv(upload, dest));
		await t.run({ writer: "thread-parent" });
		updateRow(t.db, "files", `row:${upload}`, { content: "peer", size_bytes: 4 }, "other");
		return t;
	};

	test("hydration brings the newer file back and its owner is told once", async () => {
		const t = await held();
		await rehydrateWorkspaceIncremental(t.fs, t.db);
		expect(await t.fs.exists(upload)).toBe(true);
		expect(await t.fs.readFile(upload)).toBe("peer");
		expect(JSON.stringify(await t.run(bob))).not.toContain(upload);
		expect((await t.run(alice)).abandonedDeletions).toEqual([upload]);
		expect((await t.run(alice)).abandonedDeletions).toEqual([]);
		expect((await t.run({ writer: "thread-parent" })).abandonedDeletions).toEqual([upload]);
		await t.run(alice, () => t.fs.writeFile(dest, "trimmed"));
		expect(t.stored(upload)).toBe("peer");
		expect(await t.fs.readFile(upload)).toBe("peer");
	});

	test("a save that finds the newer version queues it for the next hydration", async () => {
		const t = await held();
		await t.run(bob);
		await rehydrateWorkspaceIncremental(t.fs, t.db);
		expect(await t.fs.exists(upload)).toBe(true);
		expect(await t.fs.readFile(upload)).toBe("peer");
		expect((await t.run(alice)).abandonedDeletions).toEqual([upload]);
	});

	test("hydration does not replace a file created again at the deleted path", async () => {
		const t = await held();
		await t.fs.writeFile(upload, "again");
		await rehydrateWorkspaceIncremental(t.fs, t.db);
		expect(await t.fs.readFile(upload)).toBe("again");
	});
});

describe("what a writer is told", () => {
	test("held deletions are one summary naming the file they wait for", async () => {
		const t = setup();
		const old = Array.from({ length: 12 }, (_, i) => `/home/user/old-${i}.txt`);
		await t.run(alice, async () => {
			for (const path of old) await t.fs.writeFile(path, path);
		});
		const saved = await t.run(alice, async () => {
			for (const path of old) await t.fs.rm(path);
			await t.fs.writeFile(dest, big());
		});
		expect(saved.unsaved.map(({ path }) => path)).toEqual([dest]);
		expect(saved.heldDeletions?.paths.toSorted()).toEqual(old.toSorted());
		expect(saved.heldDeletions).toMatchObject({ waitsFor: [dest], waitsForOthers: 0 });
		expect((await t.run(alice)).heldDeletions).toBeUndefined();
	});

	test("a deletion waiting for another writer's file does not name it", async () => {
		const t = setup();
		await t.seedUpload();
		await t.run(alice, () => t.fs.writeFile(tmpDest, big()));
		const saved = await t.run(bob, () => t.fs.rm(upload));
		expect(saved.heldDeletions).toEqual({ paths: [upload], waitsFor: [], waitsForOthers: 1 });
	});

	test("news for threads that never run again is bounded", async () => {
		const t = setup();
		t.db.run("CREATE TRIGGER refuse BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'no'); END");
		for (let i = 0; i < 120; i++) {
			await t.run({ writer: `thread-${i}` }, () => t.fs.writeFile(`/home/user/${i}`, "x"));
		}
		t.db.run("DROP TRIGGER refuse");
		await t.run(bob);
		expect(t.stored("/home/user/119")).toBe("x");
		const { savedLater } = unsavedEditsOf(t.fs);
		expect(savedLater.size).toBe(100);
		expect(savedLater.has("thread-119")).toBe(true);
	});
});

test("a failed BEGIN leaves the caller's open transaction alone", async () => {
	const t = setup();
	await t.fs.writeFile(dest, "x");
	t.db.exec("BEGIN");
	const result = await persistWorkspaceChanges(
		t.db,
		"site",
		new Map(),
		new Map([[dest, "hash"]]),
		t.eventBus,
		undefined,
		t.fs,
	);
	expect(result.ok).toBe(false);
	expect(t.db.inTransaction).toBe(true);
	t.db.exec("ROLLBACK");
});

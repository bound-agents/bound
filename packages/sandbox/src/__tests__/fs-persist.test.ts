import Database from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { applySchema, findFileByPathActive, insertRow, softDelete } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";

import { createClusterFs, hydrateWorkspace, snapshotWorkspace } from "../cluster-fs";
import { persistWorkspaceChanges } from "../fs-persist";

describe("Filesystem Persistence with OCC", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;

	beforeEach(() => {
		db = new Database(":memory:");
		eventBus = new TypedEventEmitter();

		applySchema(db);
	});

	test("persists file changes and writes to database", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await fs.writeFile("/home/user/test.txt", "initial");
		const before = await snapshotWorkspace(fs);

		await fs.writeFile("/home/user/test.txt", "modified content");
		const after = await snapshotWorkspace(fs);

		const result = await persistWorkspaceChanges(
			db,
			"test-site",
			before,
			after,
			eventBus,
			undefined,
			fs,
		);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.changes).toBeGreaterThan(0);
			expect(result.value.conflicts).toBe(0);

			// Verify data was actually written to database
			const dbFiles = db
				.query("SELECT * FROM files WHERE path = ?")
				.all("/home/user/test.txt") as Array<{
				path: string;
				content: string;
			}>;
			expect(dbFiles.length).toBeGreaterThan(0);
			expect(dbFiles[0].content).toBe("modified content");
		}
	});

	test("creates change_log entries for persisted changes", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await fs.writeFile("/home/user/file.txt", "content");
		const before = await snapshotWorkspace(fs);

		await fs.writeFile("/home/user/file.txt", "new content");
		const after = await snapshotWorkspace(fs);

		const result = await persistWorkspaceChanges(
			db,
			"test-site",
			before,
			after,
			eventBus,
			undefined,
			fs,
		);

		expect(result.ok).toBe(true);
		if (result.ok) {
			// Verify change_log entries were created
			const logs = db
				.query("SELECT * FROM change_log WHERE table_name = ?")
				.all("files") as Array<unknown>;
			expect(logs.length).toBeGreaterThan(0);
		}
	});

	test("leaves out a file over the individual limit and stores the rest", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await fs.writeFile("/home/user/large.txt", "12345");
		await fs.writeFile("/home/user/fits.txt", "1234");
		const result = await persistWorkspaceChanges(
			db,
			"test-site",
			new Map(),
			await snapshotWorkspace(fs),
			eventBus,
			{ maxFileSizeBytes: 4 },
			fs,
		);
		expect(result).toMatchObject({
			ok: true,
			value: {
				changedPaths: ["/home/user/fits.txt"],
				unsaved: [
					{
						path: "/home/user/large.txt",
						reason: "file-too-large",
						sizeBytes: 5,
						limitBytes: 4,
					},
				],
			},
		});
		expect(findFileByPathActive(db, "/home/user/fits.txt")?.content).toBe("1234");
		expect(findFileByPathActive(db, "/home/user/large.txt")).toBeNull();
	});

	test("the total limit leaves out the largest files, and deletions wait for them", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		const now = new Date().toISOString();
		const gone = "/home/user/gone.txt";
		insertRow(
			db,
			"files",
			{ id: gone, path: gone, content: "old", size_bytes: 3, created_at: now, modified_at: now },
			"test-site",
		);
		await fs.writeFile(gone, "old");
		const before = await snapshotWorkspace(fs);
		await fs.rm(gone);
		await fs.writeFile("/home/user/a.txt", "aaaaa");
		await fs.writeFile("/home/user/b.txt", "bb");
		await fs.writeFile("/home/user/c.txt", "ccc");
		const result = await persistWorkspaceChanges(
			db,
			"test-site",
			before,
			await snapshotWorkspace(fs),
			eventBus,
			{ maxTotalSizeBytes: 5 },
			fs,
		);
		if (!result.ok) throw result.error;
		expect(result.value.changedPaths).toEqual(["/home/user/b.txt", "/home/user/c.txt"]);
		// a.txt may be gone.txt, moved and edited, so the stored copy stays.
		expect(result.value.unsaved).toEqual([
			{ path: "/home/user/a.txt", reason: "save-too-large", sizeBytes: 5, limitBytes: 5 },
			{ path: gone, reason: "moved-file-unsaved" },
		]);
		expect(findFileByPathActive(db, gone)?.content).toBe("old");
	});

	test("allOrNothing stores nothing when one change is over a limit", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		const events: string[] = [];
		eventBus.on("file:changed", ({ path }) => events.push(path));
		await fs.writeFile("/home/user/large.txt", "12345");
		await fs.writeFile("/home/user/fits.txt", "1234");
		const result = await persistWorkspaceChanges(
			db,
			"test-site",
			new Map(),
			await snapshotWorkspace(fs),
			eventBus,
			{ maxFileSizeBytes: 4, allOrNothing: true },
			fs,
		);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.failedPaths).toEqual(["/home/user/large.txt"]);
		expect(findFileByPathActive(db, "/home/user/fits.txt")).toBeNull();
		expect(events).toEqual([]);
		expect(db.inTransaction).toBe(false);
	});

	test("a failed transaction rolls back and returns every change as unsaved", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		db.run(
			"CREATE TRIGGER refuse BEFORE INSERT ON files WHEN NEW.path LIKE '%/b.txt' BEGIN SELECT RAISE(ABORT, 'no'); END",
		);
		await fs.writeFile("/home/user/a.txt", "a");
		await fs.writeFile("/home/user/b.txt", "b");
		const result = await persistWorkspaceChanges(
			db,
			"test-site",
			new Map(),
			await snapshotWorkspace(fs),
			eventBus,
			undefined,
			fs,
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.failedPaths.sort()).toEqual(["/home/user/a.txt", "/home/user/b.txt"]);
		}
		expect(findFileByPathActive(db, "/home/user/a.txt")).toBeNull();
		expect(db.query("SELECT * FROM change_log WHERE table_name = 'files'").all()).toEqual([]);
		expect(db.inTransaction).toBe(false);
	});

	test("a symlink loop does not stop the rest of the workspace from being read", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await fs.symlink("/home/user/loop", "/home/user/loop");
		await fs.writeFile("/home/user/ok.txt", "ok");
		expect([...(await snapshotWorkspace(fs)).keys()]).toEqual(["/home/user/ok.txt"]);
	});

	test("returns early with zero changes", async () => {
		const snapshot = new Map<string, string>();
		snapshot.set("/home/user/file.txt", "hash123");

		const result = await persistWorkspaceChanges(db, "test-site", snapshot, snapshot, eventBus);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.changes).toBe(0);
		}
	});

	test("emits file:changed events for each modification", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await fs.writeFile("/home/user/file1.txt", "content1");
		await fs.writeFile("/home/user/file2.txt", "content2");
		const before = await snapshotWorkspace(fs);

		await fs.writeFile("/home/user/file3.txt", "content3");
		const after = await snapshotWorkspace(fs);

		let emittedCount = 0;
		eventBus.on("file:changed", () => {
			emittedCount++;
		});

		await persistWorkspaceChanges(db, "test-site", before, after, eventBus, undefined, fs);

		expect(emittedCount).toBeGreaterThan(0);
	});

	test("detects OCC conflicts and logs them", async () => {
		// Set up initial state
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await fs.writeFile("/home/user/contested.txt", "original");
		const before = await snapshotWorkspace(fs);

		// Simulate concurrent modification in DB
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO files (id, path, content, deleted, created_at, modified_at, size_bytes)
			 VALUES (?, ?, ?, 0, ?, ?, ?)`,
			[
				"/home/user/contested.txt",
				"/home/user/contested.txt",
				"concurrent change",
				now,
				now,
				18, // size of "concurrent change"
			],
		);

		// Modify locally
		await fs.writeFile("/home/user/contested.txt", "local change");
		const after = await snapshotWorkspace(fs);

		const result = await persistWorkspaceChanges(
			db,
			"test-site",
			before,
			after,
			eventBus,
			undefined,
			fs,
		);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.conflicts).toBeGreaterThan(0);
			expect(result.value.conflictPaths).toContain("/home/user/contested.txt");
			expect(result.value.changedPaths).toEqual(["/home/user/contested.txt"]);
		}
	});

	test("OCC compares hydrated bytes to decoded DB bytes and persists binary edits losslessly", async () => {
		const path = "/home/user/0";
		const old = "2000-01-01T00:00:00.000Z";
		insertRow(
			db,
			"files",
			{
				id: path,
				path,
				content: "/g==",
				is_binary: 1,
				size_bytes: 1,
				created_at: old,
				modified_at: old,
			},
			"test-site",
		);
		const fs = createClusterFs({ hostName: "test", syncEnabled: true });
		await hydrateWorkspace(fs, db);
		const before = await snapshotWorkspace(fs);
		await fs.writeFile(path, Uint8Array.of(0xff));
		expect(
			await persistWorkspaceChanges(
				db,
				"test-site",
				before,
				await snapshotWorkspace(fs),
				eventBus,
				{ maxFileSizeBytes: 1 },
				fs,
			),
		).toEqual({
			ok: true,
			value: { changes: 1, conflicts: 0, conflictPaths: [], changedPaths: [path] },
		});
		expect(findFileByPathActive(db, path)).toMatchObject({
			is_binary: 1,
			content: "/w==",
			size_bytes: 1,
		});
	});

	test("deletion addresses an uploaded file by its row ID", async () => {
		const path = "/home/user/0";
		const old = "2000-01-01T00:00:00.000Z";
		insertRow(
			db,
			"files",
			{ id: "upload-id", path, content: "x", size_bytes: 1, created_at: old, modified_at: old },
			"test-site",
		);
		const fs = createClusterFs({ hostName: "test", syncEnabled: true });
		await hydrateWorkspace(fs, db);
		const before = await snapshotWorkspace(fs);
		await fs.rm(path);
		expect(await persistWorkspaceChanges(db, "test-site", before, new Map(), eventBus)).toEqual({
			ok: true,
			value: { changes: 1, conflicts: 0, conflictPaths: [], changedPaths: [path] },
		});
		expect(findFileByPathActive(db, path)).toBeNull();
	});

	test("recreating a persisted path makes its tombstoned row visible again", async () => {
		const path = "/home/user/0";
		const old = "2000-01-01T00:00:00.000Z";
		insertRow(
			db,
			"files",
			{
				id: path,
				path,
				content: "x",
				size_bytes: 1,
				deleted: 1,
				created_at: old,
				modified_at: old,
			},
			"test-site",
		);
		const fs = createClusterFs({ hostName: "test", syncEnabled: true });
		// Matching bytes on a tombstone must not suppress recreation.
		await fs.writeFile(path, "x");
		expect(
			await persistWorkspaceChanges(
				db,
				"test-site",
				new Map(),
				await snapshotWorkspace(fs),
				eventBus,
				undefined,
				fs,
			),
		).toEqual({
			ok: true,
			value: { changes: 1, conflicts: 0, conflictPaths: [], changedPaths: [path] },
		});
		expect(findFileByPathActive(db, path)).toMatchObject({ id: path, content: "x", deleted: 0 });
	});

	test("does not write or report a conflict when another writer already deleted the file", async () => {
		const path = "/workspace/removed.txt";
		const fs = createClusterFs({ hostName: "test", syncEnabled: true });
		await fs.writeFile(path, "original");
		const before = await snapshotWorkspace(fs, { paths: [path] });
		const now = new Date().toISOString();
		insertRow(
			db,
			"files",
			{ id: path, path, content: "original", size_bytes: 8, created_at: now, modified_at: now },
			"test-site",
		);
		softDelete(db, "files", path, "other-site");
		const fileLog = db.query("SELECT * FROM change_log WHERE table_name = 'files'");
		const originalLog = fileLog.all();
		const events: string[] = [];
		eventBus.on("file:changed", ({ path }) => events.push(path));
		expect(await persistWorkspaceChanges(db, "test-site", before, new Map(), eventBus)).toEqual({
			ok: true,
			value: { changes: 0, conflicts: 0, conflictPaths: [], changedPaths: [] },
		});
		expect(findFileByPathActive(db, path)).toBeNull();
		expect(fileLog.all()).toEqual(originalLog);
		expect(events).toEqual([]);
	});

	test("a concurrently created path with a newer timestamp wins", async () => {
		const path = "/home/user/0";
		const future = "2099-01-01T00:00:00.000Z";
		insertRow(
			db,
			"files",
			{ id: path, path, content: "remote", size_bytes: 6, created_at: future, modified_at: future },
			"test-site",
		);
		const fs = createClusterFs({ hostName: "test", syncEnabled: true });
		await fs.writeFile(path, "local");
		expect(
			await persistWorkspaceChanges(
				db,
				"test-site",
				new Map(),
				await snapshotWorkspace(fs),
				eventBus,
				undefined,
				fs,
			),
		).toEqual({
			ok: true,
			value: { changes: 0, conflicts: 1, conflictPaths: [path], changedPaths: [] },
		});
		expect(findFileByPathActive(db, path)?.content).toBe("remote");
	});

	test("deleting a path with no backing row emits no change event", async () => {
		const fs = createClusterFs({ hostName: "test", syncEnabled: true });
		await fs.writeFile("/home/user/0", "x");
		let events = 0;
		eventBus.on("file:changed", () => {
			events++;
		});
		await persistWorkspaceChanges(
			db,
			"test-site",
			await snapshotWorkspace(fs),
			new Map(),
			eventBus,
		);
		expect(events).toBe(0);
	});

	test("records createdBy, claims an identical unowned row, and never drops an owner", async () => {
		const path = "/home/user/.tool-results/a.txt";
		const fs = createClusterFs({ hostName: "test", syncEnabled: true });
		const flush = async (before: Map<string, string>, createdBy?: string) =>
			persistWorkspaceChanges(
				db,
				"test-site",
				before,
				await snapshotWorkspace(fs),
				eventBus,
				{ createdBy },
				fs,
			);
		await fs.writeFile(path, "one");
		// Another loop's ordinary flush can commit the bytes first, without an owner.
		await flush(new Map());
		expect(findFileByPathActive(db, path)?.created_by).toBeNull();
		await flush(new Map(), "alice");
		expect(findFileByPathActive(db, path)?.created_by).toBe("alice");

		const before = await snapshotWorkspace(fs);
		await fs.writeFile(path, "two");
		await flush(before);
		expect(findFileByPathActive(db, path)).toMatchObject({ content: "two", created_by: "alice" });
	});

	test.each(["same bytes", "new bytes", "a delete", "a deleted row"])(
		"a named owner cannot take over another user's row: %s",
		async (kind) => {
			const path = "/home/user/.tool-results/a.txt";
			const fs = createClusterFs({ hostName: "test", syncEnabled: true });
			const flush = async (
				before: Map<string, string>,
				after: Map<string, string>,
				createdBy?: string | null,
			) => persistWorkspaceChanges(db, "test-site", before, after, eventBus, { createdBy }, fs);
			await fs.writeFile(path, "one");
			const first = await snapshotWorkspace(fs);
			await flush(new Map(), first, "alice");
			if (kind === "a deleted row") await flush(first, new Map(), "alice");
			const stored = db.query("SELECT * FROM files WHERE path = ?").get(path);

			if (kind !== "same bytes") await fs.writeFile(path, "two");
			const after = kind === "a delete" ? new Map() : await snapshotWorkspace(fs);
			const before = kind === "a delete" ? first : new Map();
			for (const other of ["bob", null]) {
				expect(await flush(before, after, other)).toEqual({
					ok: true,
					value: { changes: 0, conflicts: 1, conflictPaths: [path], changedPaths: [] },
				});
				expect(db.query("SELECT * FROM files WHERE path = ?").get(path)).toEqual(stored);
			}
		},
	);
});

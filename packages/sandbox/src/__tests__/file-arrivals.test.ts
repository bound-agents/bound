/** #922: stored files reach the live workspace whatever their timestamps say. */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { applySchema, findFileByPathActive, insertRow, softDelete, updateRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import {
	type ClusterFsResult,
	createClusterFs,
	createVfsRehydrator,
	hydrateWorkspace,
	removeRedactedFiles,
} from "../cluster-fs";
import { persistWorkspaceChanges, saveWorkspaceEdits } from "../fs-persist";
import { InMemoryFs } from "../vfs";

const OLD = "2001-01-01T00:00:00.000Z";
const PATH = "/home/user/doc.txt";

let db: Database;
let cluster: ClusterFsResult;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	cluster = createClusterFs({ db, siteId: "site", hostName: "test", syncEnabled: false });
});
afterEach(() => db.close());

function peerWrites(path: string, content: string, modifiedAt = OLD) {
	insertRow(
		db,
		"files",
		{
			id: path,
			path,
			content,
			is_binary: 0,
			deleted: 0,
			size_bytes: content.length,
			created_at: modifiedAt,
			modified_at: modifiedAt,
		},
		"peer",
	);
}
const peerDeletes = (path: string) => softDelete(db, "files", path, "peer");

async function boot() {
	await hydrateWorkspace(cluster.fs, db);
	return createVfsRehydrator(cluster.fs, db);
}
const live = async (path: string) =>
	(await cluster.fs.exists(path)) ? cluster.fs.readFile(path) : null;
const view = async () => (await cluster.snapshot()).hashes;
const save = (before: Map<string, string>, after: Map<string, string>) =>
	saveWorkspaceEdits({
		db,
		siteId: "site",
		fs: cluster.fs,
		before,
		after,
		eventBus: new TypedEventEmitter(),
		writer: "thread",
	});

describe("late rows", () => {
	test("a row older than the last pass loads", async () => {
		const rehydrate = await boot();
		await rehydrate();
		peerWrites(PATH, "late");
		await rehydrate();
		expect(await live(PATH)).toBe("late");
	});

	test("a row that arrives between the startup load and the first pass loads", async () => {
		await hydrateWorkspace(cluster.fs, db);
		peerWrites(PATH, "late");
		await createVfsRehydrator(cluster.fs, db)();
		expect(await live(PATH)).toBe("late");
	});

	test("the startup load is not repeated over a live edit", async () => {
		peerWrites(PATH, "v1", "2099-01-01T00:00:00.000Z");
		const rehydrate = await boot();
		await cluster.fs.writeFile(PATH, "edit");
		await rehydrate();
		expect(await live(PATH)).toBe("edit");
	});
});

describe("this host's own saves", () => {
	test("do not overwrite a later live edit", async () => {
		const rehydrate = await boot();
		const before = await view();
		await cluster.fs.writeFile(PATH, "v1");
		await save(before, await view());
		await cluster.fs.writeFile(PATH, "v2");
		await rehydrate();
		expect(await live(PATH)).toBe("v2");
	});

	test("do not hide a peer's version stored after them", async () => {
		const rehydrate = await boot();
		const before = await view();
		await cluster.fs.writeFile(PATH, "v1");
		await save(before, await view());
		updateRow(db, "files", PATH, { content: "peer" }, "peer");
		await rehydrate();
		expect(await live(PATH)).toBe("peer");
	});

	test("a run does not delete a file created again after hydration removed it", async () => {
		peerWrites(PATH, "v1");
		const rehydrate = await boot();
		const before = await view();
		peerDeletes(PATH);
		await rehydrate();
		const after = await view();
		updateRow(db, "files", PATH, { content: "again", deleted: 0 }, "peer");
		await save(before, after);
		expect(findFileByPathActive(db, PATH)?.content).toBe("again");
		await rehydrate();
		expect(await live(PATH)).toBe("again");
	});

	test("a run does not delete a file restored with the content it started from", async () => {
		peerWrites(PATH, "v1");
		const rehydrate = await boot();
		const before = await view();
		peerDeletes(PATH);
		await rehydrate();
		const after = await view();
		updateRow(db, "files", PATH, { content: "v1", deleted: 0 }, "peer");
		await save(before, after);
		expect(findFileByPathActive(db, PATH)?.content).toBe("v1");
		await rehydrate();
		expect(await live(PATH)).toBe("v1");
	});

	test("a run does not store again a file another run loaded and a peer deleted", async () => {
		const rehydrate = await boot();
		const before = await view();
		peerWrites(PATH, "v1");
		await rehydrate();
		const after = await view();
		peerDeletes(PATH);
		await save(before, after);
		expect(findFileByPathActive(db, PATH)).toBeNull();
		await rehydrate();
		expect(await live(PATH)).toBeNull();
	});

	test("a file changed while it is saved is remembered as the content stored", async () => {
		const rehydrate = await boot();
		const before = await view();
		await cluster.fs.writeFile(PATH, "v1");
		const after = await view();
		await cluster.fs.writeFile(PATH, "v2");
		await save(before, after);
		expect(findFileByPathActive(db, PATH)?.content).toBe("v2");
		await cluster.fs.writeFile(PATH, "v3");
		await rehydrate();
		expect(await live(PATH)).toBe("v3");
	});

	test("a file both sides deleted loads again when restored unchanged", async () => {
		peerWrites(PATH, "v1");
		const rehydrate = await boot();
		const before = await view();
		await cluster.fs.rm(PATH);
		peerDeletes(PATH);
		await save(before, await view());
		updateRow(db, "files", PATH, { content: "v1", deleted: 0 }, "peer");
		await rehydrate();
		expect(await live(PATH)).toBe("v1");
	});
});

describe("a peer's deletion", () => {
	test("removes the live file", async () => {
		peerWrites(PATH, "v1");
		const rehydrate = await boot();
		peerDeletes(PATH);
		await rehydrate();
		expect(await live(PATH)).toBeNull();
	});

	test("is announced once, so open terminals drop their copy", async () => {
		peerWrites(PATH, "v1");
		await hydrateWorkspace(cluster.fs, db);
		const eventBus = new TypedEventEmitter();
		const events: unknown[] = [];
		eventBus.on("file:changed", (event) => events.push(event));
		const rehydrate = createVfsRehydrator(cluster.fs, db, undefined, eventBus);
		peerDeletes(PATH);
		await rehydrate();
		await rehydrate();
		expect(events).toEqual([{ path: PATH, operation: "deleted" }]);
	});

	test("keeps an unsaved live edit, which is then saved", async () => {
		peerWrites(PATH, "v1");
		const rehydrate = await boot();
		const before = await view();
		await cluster.fs.writeFile(PATH, "edit");
		peerDeletes(PATH);
		await rehydrate();
		expect(await live(PATH)).toBe("edit");
		await save(before, await view());
		await rehydrate();
		expect(await live(PATH)).toBe("edit");
		expect(findFileByPathActive(db, PATH)?.content).toBe("edit");
	});

	test("removes the file once a kept edit is undone", async () => {
		peerWrites(PATH, "v1");
		const rehydrate = await boot();
		await cluster.fs.writeFile(PATH, "edit");
		peerDeletes(PATH);
		await rehydrate();
		await cluster.fs.writeFile(PATH, "v1");
		await rehydrate();
		expect(await live(PATH)).toBeNull();
	});

	test("keeps an edit recorded as unsaved", async () => {
		peerWrites(PATH, "v1");
		const rehydrate = await boot();
		const before = await view();
		const big = "x".repeat(1024 * 1024 + 1);
		await cluster.fs.writeFile(PATH, big);
		expect((await save(before, await view())).unsaved).toHaveLength(1);
		peerDeletes(PATH);
		await rehydrate();
		expect(await live(PATH)).toBe(big);
	});

	test("does not remove another file through a linked directory", async () => {
		const real = "/home/user/real/doc.txt";
		await cluster.fs.writeFile(real, "same");
		await cluster.fs.symlink("/home/user/real", "/home/user/dir");
		peerWrites("/home/user/dir/doc.txt", "same");
		const rehydrate = await boot();
		peerDeletes("/home/user/dir/doc.txt");
		await rehydrate();
		expect(await live(real)).toBe("same");
	});
});

describe("files and directories replacing each other", () => {
	const NESTED = `${PATH}/a/b.txt`;

	test("a file becomes a directory", async () => {
		peerWrites(PATH, "file");
		const rehydrate = await boot();
		// The new file arrives first; the deletion must still be applied before it.
		peerWrites(NESTED, "nested");
		peerDeletes(PATH);
		await rehydrate();
		expect(await live(NESTED)).toBe("nested");
	});

	test("a directory becomes a file", async () => {
		peerWrites(NESTED, "nested");
		const rehydrate = await boot();
		peerWrites(PATH, "file");
		peerDeletes(NESTED);
		await rehydrate();
		expect((await cluster.fs.stat(PATH)).isFile).toBe(true);
		expect(await live(PATH)).toBe("file");
	});

	test("a directory holding an unsaved file stays until that file is gone", async () => {
		const mine = `${PATH}/mine.txt`;
		peerWrites(NESTED, "nested");
		const rehydrate = await boot();
		await cluster.fs.writeFile(mine, "mine");
		peerWrites(PATH, "file");
		peerDeletes(NESTED);
		await rehydrate();
		expect(await live(mine)).toBe("mine");
		await cluster.fs.rm(mine);
		await rehydrate();
		expect(await live(PATH)).toBe("file");
	});

	test("an empty upload directory is not replaced by a file", async () => {
		await cluster.fs.mkdir("/home/user/uploads");
		peerWrites("/home/user/uploads", "file");
		await (
			await boot()
		)();
		expect((await cluster.fs.stat("/home/user/uploads")).isDirectory).toBe(true);
	});
});

describe("a row that cannot be written", () => {
	test("stops neither startup nor later rows, is logged once, and is retried", async () => {
		const blocked = "/home/user/a";
		const warnings: unknown[] = [];
		const warn = (_message: string, context: Record<string, unknown>) => warnings.push(context);
		await cluster.fs.writeFile(`${blocked}/mine.txt`, "mine");
		peerWrites(blocked, "stored");
		peerWrites(PATH, "one");
		await hydrateWorkspace(cluster.fs, db, warn);
		expect(await live(PATH)).toBe("one");

		const rehydrate = createVfsRehydrator(cluster.fs, db, warn);
		peerWrites("/home/user/z.txt", "two");
		await rehydrate();
		await rehydrate();
		expect(await live("/home/user/z.txt")).toBe("two");
		expect(warnings).toEqual([{ path: blocked, error: expect.stringContaining("EISDIR") }]);

		await cluster.fs.rm(blocked, { recursive: true });
		await rehydrate();
		expect(await live(blocked)).toBe("stored");
	});

	test("is reported once with its reason when it is skipped", async () => {
		const path = "/home/user/link/doc.txt";
		const readOnly = "/ro/x/doc.txt";
		const unloadable = "/home/user/a/../uploads/doc.txt";
		await cluster.fs.mkdir("/home/user/uploads");
		await cluster.fs.symlink("/home/user/uploads", "/home/user/link");
		cluster.fs.mount("/ro", new InMemoryFs({ deleteOnly: { root: "/x", onRemove: () => {} } }));
		const warnings: unknown[] = [];
		const warn = (_message: string, context: Record<string, unknown>) => warnings.push(context);
		for (const stored of [path, readOnly, unloadable]) peerWrites(stored, "stored");
		const rehydrate = createVfsRehydrator(cluster.fs, db, warn);
		await rehydrate();
		await rehydrate();
		expect(warnings).toHaveLength(3);
		expect(warnings).toContainEqual({ path, error: expect.stringContaining("symlink") });
		expect(warnings).toContainEqual({ path: readOnly, error: expect.stringContaining("EROFS") });
		expect(warnings).toContainEqual({ path: unloadable, error: expect.any(String) });

		await cluster.fs.rm("/home/user/link");
		await rehydrate();
		expect(await live(path)).toBe("stored");
	});
});

describe("a redacted path that cannot be cleared", () => {
	const BLOCKED = "/home/user/.tool-results/t/a.txt";
	const OTHER = "/home/user/.tool-results/t/b.txt";
	const redact = (path: string) =>
		updateRow(db, "files", path, { content: "[redacted]", deleted: 1 }, "peer");

	async function blocked() {
		await cluster.fs.writeFile(`${BLOCKED}/mine.txt`, "mine");
		peerWrites(BLOCKED, "secret");
		peerWrites(OTHER, "secret");
		await hydrateWorkspace(cluster.fs, db);
		redact(BLOCKED);
		redact(OTHER);
	}

	test("stops neither the run nor other removals, is logged once, and is retried", async () => {
		await blocked();
		peerWrites(PATH, "later");
		const warnings: unknown[] = [];
		const rehydrate = createVfsRehydrator(cluster.fs, db, (_message, context) =>
			warnings.push(context),
		);
		await rehydrate();
		await rehydrate();
		expect(await live(OTHER)).toBeNull();
		expect(await live(PATH)).toBe("later");
		expect(await live(`${BLOCKED}/mine.txt`)).toBe("mine");
		expect(warnings).toEqual([{ path: BLOCKED, error: expect.stringContaining("ENOTEMPTY") }]);

		await cluster.fs.rm(BLOCKED, { recursive: true });
		await cluster.fs.writeFile(BLOCKED, "secret");
		await rehydrate();
		expect(await live(BLOCKED)).toBeNull();
	});

	test("does not fail a direct removal", async () => {
		await blocked();
		await removeRedactedFiles(cluster.fs, db);
		expect(await live(OTHER)).toBeNull();
	});

	test.each(["saveWorkspaceEdits", "persistWorkspaceChanges"])("does not fail %s", async (name) => {
		peerWrites(BLOCKED, "secret");
		peerWrites(OTHER, "secret");
		await hydrateWorkspace(cluster.fs, db);
		const after = await view();
		redact(BLOCKED);
		redact(OTHER);
		await cluster.fs.rm(BLOCKED);
		await cluster.fs.writeFile(`${BLOCKED}/mine.txt`, "mine");
		// The run made its own edits to both, so each is refused as redacted.
		const before = new Map([...after.keys()].map((path) => [path, "0"]));
		if (name === "saveWorkspaceEdits") await save(before, after);
		else {
			const bus = new TypedEventEmitter();
			await persistWorkspaceChanges(db, "site", before, after, bus, undefined, cluster.fs);
		}
		expect(await live(OTHER)).toBeNull();
	});
});

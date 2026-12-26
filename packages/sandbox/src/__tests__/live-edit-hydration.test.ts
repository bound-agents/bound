/** #929: a stored version that arrives during a run does not replace the run's live edit. */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { applySchema, findFileByPathActive, insertRow, softDelete, updateRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import {
	type ClusterFsResult,
	createClusterFs,
	createVfsRehydrator,
	hydrateWorkspace,
} from "../cluster-fs";
import { saveWorkspaceEdits } from "../fs-persist";
import { openBaseline } from "../unsaved-edits";

const OLD = "2001-01-01T00:00:00.000Z";
const PATH = "/home/user/doc.txt";
const OTHER = "/home/user/z.txt";

let db: Database;
let cluster: ClusterFsResult;
let warnings: Array<Record<string, unknown>>;
let rehydrate: () => Promise<void>;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	cluster = createClusterFs({ db, siteId: "site", hostName: "test", syncEnabled: false });
	warnings = [];
});
afterEach(() => db.close());

function peerWrites(path: string, content: string, modifiedAt = OLD) {
	const row = { content, deleted: 0, size_bytes: content.length, modified_at: modifiedAt };
	if (db.query("SELECT 1 FROM files WHERE id = ?").get(path)) {
		updateRow(db, "files", path, row, "peer");
		// updateRow stamps its own time.
		db.run("UPDATE files SET modified_at = ? WHERE id = ?", [modifiedAt, path]);
	} else {
		insertRow(db, "files", { ...row, id: path, path, is_binary: 0, created_at: OLD }, "peer");
	}
}
const peerDeletes = (path: string) => softDelete(db, "files", path, "peer");
const live = async (path: string) =>
	(await cluster.fs.exists(path)) ? cluster.fs.readFile(path) : null;
const stored = (path: string) => findFileByPathActive(db, path)?.content ?? null;

async function boot() {
	await hydrateWorkspace(cluster.fs, db);
	rehydrate = createVfsRehydrator(cluster.fs, db, (_message, context) => warnings.push(context));
}

/** An agent run as the loop adapter drives it. */
async function startRun(writer = "thread") {
	await rehydrate();
	const before = (await cluster.snapshot()).hashes;
	const close = openBaseline(cluster.fs, before);
	return {
		abort: close,
		save: async (after?: Map<string, string>) => {
			const saved = await saveWorkspaceEdits({
				db,
				siteId: "site",
				fs: cluster.fs,
				before,
				after: after ?? (await cluster.snapshot()).hashes,
				eventBus: new TypedEventEmitter(),
				writer,
			});
			close();
			return saved;
		},
	};
}

describe("a live edit that a run will save", () => {
	test("survives another run's hydration, and its save reports the peer's version", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		await cluster.fs.writeFile(PATH, "edit");
		peerWrites(PATH, "peer");
		peerWrites(OTHER, "later");
		const b = await startRun("b");
		await rehydrate();
		expect(await live(PATH)).toBe("edit");
		expect(await live(OTHER)).toBe("later");
		expect(warnings).toEqual([]);
		expect((await b.save()).conflictPaths).toEqual([]);
		expect(stored(PATH)).toBe("peer");

		const saved = await a.save();
		expect(saved.conflictPaths).toEqual([PATH]);
		expect(saved.changedPaths).toEqual([PATH]);
		expect(stored(PATH)).toBe("edit");
		await rehydrate();
		expect(await live(PATH)).toBe("edit");
	});

	test("survives when both sides created the file", async () => {
		await boot();
		const a = await startRun();
		await cluster.fs.writeFile(PATH, "edit");
		peerWrites(PATH, "peer");
		await rehydrate();
		expect(await live(PATH)).toBe("edit");
		expect((await a.save()).conflictPaths).toEqual([PATH]);
	});

	test("gives way after a save that kept a peer's later-dated version", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun();
		await cluster.fs.writeFile(PATH, "edit");
		peerWrites(PATH, "peer", "2099-01-01T00:00:00.000Z");
		await rehydrate();
		const saved = await a.save();
		expect(saved.conflictPaths).toEqual([PATH]);
		expect(saved.changedPaths).toEqual([]);
		await rehydrate();
		expect(await live(PATH)).toBe("peer");
	});

	test("that could not be stored stays a recorded edit until it is undone", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun();
		const big = "x".repeat(1024 * 1024 + 1);
		await cluster.fs.writeFile(PATH, big);
		peerWrites(PATH, "peer");
		await rehydrate();
		expect((await a.save()).unsaved[0]?.detail).toContain("another writer has changed");
		await rehydrate();
		expect(await live(PATH)).toBe(big);
		const b = await startRun();
		await cluster.fs.writeFile(PATH, "v1");
		await b.save();
		await rehydrate();
		expect(await live(PATH)).toBe("peer");
	});

	test("made while the row is being loaded survives", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun();
		peerWrites(PATH, "peer");
		const resolveLinks = cluster.fs.resolveLinks.bind(cluster.fs);
		cluster.fs.resolveLinks = async (path) => {
			const target = await resolveLinks(path);
			await cluster.fs.writeFile(PATH, "edit");
			return target;
		};
		await rehydrate();
		expect(await live(PATH)).toBe("edit");
		expect((await a.save()).conflictPaths).toEqual([PATH]);
	});
});

describe("a held version is loaded", () => {
	test("once the edit is undone, although the run is still open", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun();
		await cluster.fs.writeFile(PATH, "edit");
		peerWrites(PATH, "peer");
		await rehydrate();
		expect(await live(PATH)).toBe("edit");
		await cluster.fs.writeFile(PATH, "v1");
		await rehydrate();
		expect(await live(PATH)).toBe("peer");
		const saved = await a.save();
		expect([saved.changes, saved.conflictPaths]).toEqual([0, []]);
	});

	test("once the run ends without a save, with one log line", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun();
		await cluster.fs.writeFile(PATH, "edit");
		peerWrites(PATH, "peer");
		await rehydrate();
		expect(await live(PATH)).toBe("edit");
		a.abort();
		await rehydrate();
		await rehydrate();
		expect(await live(PATH)).toBe("peer");
		expect(warnings).toEqual([{ count: 1, paths: [PATH] }]);
	});

	test("over an edit no run or terminal will save, even while a later run is open", async () => {
		peerWrites(PATH, "v1");
		await boot();
		await cluster.fs.writeFile(PATH, "edit");
		const later = await startRun();
		peerWrites(PATH, "peer");
		await rehydrate();
		expect(await live(PATH)).toBe("peer");
		expect(warnings).toEqual([{ count: 1, paths: [PATH] }]);
		expect((await later.save()).changes).toBe(0);
		expect(stored(PATH)).toBe("peer");
	});

	test("over an untouched file, which no open run then claims", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun();
		for (const content of ["v2", "v3"]) {
			peerWrites(PATH, content);
			await rehydrate();
			expect(await live(PATH)).toBe(content);
		}
		const saved = await a.save();
		expect([saved.changes, saved.conflictPaths]).toEqual([0, []]);
		expect(warnings).toEqual([]);
	});

	test("over a live deletion, which holds no content", async () => {
		peerWrites(PATH, "v1");
		await boot();
		await startRun();
		await cluster.fs.rm(PATH);
		peerWrites(PATH, "peer");
		await rehydrate();
		expect(await live(PATH)).toBe("peer");
	});
});

describe("a stored change applied between a save's snapshot and its commit", () => {
	test("a restored file is not deleted", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun();
		peerDeletes(PATH);
		await rehydrate();
		const after = (await cluster.snapshot()).hashes;
		peerWrites(PATH, "v1");
		await rehydrate();
		const saved = await a.save(after);
		expect(stored(PATH)).toBe("v1");
		expect(saved.conflictPaths).toEqual([]);
		await rehydrate();
		expect(await live(PATH)).toBe("v1");
	});

	test("a second new version is not replaced by the first", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun();
		peerWrites(PATH, "v2");
		await rehydrate();
		const after = (await cluster.snapshot()).hashes;
		peerWrites(PATH, "v3");
		await rehydrate();
		expect((await a.save(after)).conflictPaths).toEqual([]);
		expect(stored(PATH)).toBe("v3");
	});

	test("a file the run deleted does not stay behind when a peer's version was loaded", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun();
		await cluster.fs.rm(PATH);
		const after = (await cluster.snapshot()).hashes;
		peerWrites(PATH, "peer");
		await rehydrate();
		expect(await live(PATH)).toBe("peer");
		expect((await a.save(after)).conflictPaths).toEqual([PATH]);
		expect(stored(PATH)).toBeNull();
		await rehydrate();
		expect(await live(PATH)).toBeNull();
	});

	test("a file written again after its deletion was read is not removed", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		await cluster.fs.rm(PATH);
		const after = (await cluster.snapshot()).hashes;
		const b = await startRun("b");
		await cluster.fs.writeFile(PATH, "v1");
		await a.save(after);
		await rehydrate();
		expect(await live(PATH)).toBe("v1");
		await b.save();
		expect(stored(PATH)).toBe("v1");
	});

	test("a cached snapshot knows a version that was saved after it was taken", async () => {
		await boot();
		const a = await startRun("a");
		const b = await startRun("b");
		await cluster.fs.writeFile(PATH, "v1");
		await b.save();
		const after = (await cluster.snapshot()).hashes;
		peerWrites(PATH, "v2");
		await rehydrate();
		expect((await a.save(after)).conflictPaths).toEqual([]);
		expect(stored(PATH)).toBe("v2");
	});
});

describe("rows that cannot be written (#926)", () => {
	test("a self-link is reported once, stops no other row, and is retried", async () => {
		await boot();
		await cluster.fs.symlink(PATH, PATH);
		peerWrites(PATH, "stored");
		peerWrites(OTHER, "later");
		await rehydrate();
		await rehydrate();
		expect(await live(OTHER)).toBe("later");
		expect(warnings).toEqual([{ path: PATH, error: expect.stringContaining("ELOOP") }]);
		await cluster.fs.rm(PATH);
		await rehydrate();
		expect(await live(PATH)).toBe("stored");
	});

	test("an unsaved edit survives a peer turning its path into a directory", async () => {
		const nested = `${PATH}/a.txt`;
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun();
		await cluster.fs.writeFile(PATH, "edit");
		peerDeletes(PATH);
		peerWrites(nested, "nested");
		peerWrites(OTHER, "later");
		await rehydrate();
		await rehydrate();
		expect(await live(PATH)).toBe("edit");
		expect(await live(OTHER)).toBe("later");
		expect(warnings).toEqual([{ path: nested, error: expect.stringContaining("ENOTDIR") }]);

		expect((await a.save()).conflictPaths).toEqual([PATH]);
		expect(stored(PATH)).toBe("edit");
		expect(stored(nested)).toBe("nested");
		peerDeletes(PATH);
		await rehydrate();
		expect(await live(nested)).toBe("nested");
	});
});

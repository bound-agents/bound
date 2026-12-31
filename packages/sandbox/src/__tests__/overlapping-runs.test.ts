/**
 * #938: overlapping workspace runs. Each edit is made inside its writer's scope, as
 * file tools, `bms_bash` write-back and terminal flushes make them (#907).
 *
 * These pin what is stored, what is live and what each save reports today, including
 * the known limits in docs/design/sandbox.md.
 */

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
import { asWorkspaceWriter, recordWorkspaceWriters } from "../workspace-writers";

const OLD = "2001-01-01T00:00:00.000Z";
const PATH = "/home/user/doc.txt";
const SOURCE = "/home/user/source.txt";

let db: Database;
let cluster: ClusterFsResult;
let rehydrate: () => Promise<void>;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	cluster = createClusterFs({ db, siteId: "site", hostName: "test", syncEnabled: false });
});
afterEach(() => db.close());

function peerWrites(path: string, content: string) {
	const row = { content, deleted: 0, size_bytes: content.length, modified_at: OLD };
	if (db.query("SELECT 1 FROM files WHERE id = ?").get(path)) {
		updateRow(db, "files", path, row, "peer");
		db.run("UPDATE files SET modified_at = ? WHERE id = ?", [OLD, path]);
	} else {
		insertRow(db, "files", { ...row, id: path, path, is_binary: 0, created_at: OLD }, "peer");
	}
}
const peerDeletes = (path: string) => softDelete(db, "files", path, "peer");
const live = async (path: string) =>
	(await cluster.fs.exists(path)) ? cluster.fs.readFile(path) : null;
const stored = (path: string) => findFileByPathActive(db, path)?.content ?? null;
/** The bytes a soft-deleted row still holds. */
const deletedBytes = (path: string) =>
	(
		db.query("SELECT content FROM files WHERE id = ? AND deleted = 1").get(path) as {
			content: string;
		} | null
	)?.content ?? null;

async function boot() {
	await hydrateWorkspace(cluster.fs, db);
	rehydrate = createVfsRehydrator(cluster.fs, db);
}

/** An agent run as the loop adapter drives it; `edit` runs in the run's writer scope. */
async function startRun(writer: string) {
	await rehydrate();
	const before = (await cluster.snapshot()).hashes;
	const close = openBaseline(cluster.fs, before);
	return {
		edit: <T>(fn: () => Promise<T>) => asWorkspaceWriter({ writer }, fn),
		snapshot: async () => (await cluster.snapshot()).hashes,
		/** End the run without saving, as an aborted run does. */
		close,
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

/** What a save reports to its writer. */
const told = (saved: { changedPaths: string[]; conflictPaths: string[] }) => ({
	changed: saved.changedPaths,
	conflicts: saved.conflictPaths,
});

/** Replace `name` with calls that stay pending until rejected, under the writer record. */
function controllable(name: string) {
	const target = cluster.fs as unknown as Record<string, unknown>;
	const original = target[name];
	const fails: Array<(e: Error) => void> = [];
	target[name] = () =>
		new Promise((_, reject) => {
			fails.push(reject);
		});
	recordWorkspaceWriters(cluster.fs);
	return {
		fails,
		restore: () => {
			target[name] = original;
		},
	};
}

describe("overlapping runs", () => {
	test("a deletion gives way to a loaded version and no save reports a conflict", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		const untouched = await startRun("c");
		await a.edit(() => cluster.fs.rm(PATH));
		peerWrites(PATH, "v2");
		await rehydrate();
		expect(await live(PATH)).toBe("v2");
		expect(told(await untouched.save())).toEqual({ changed: [], conflicts: [] });
		expect(told(await a.save())).toEqual({ changed: [], conflicts: [] });
		expect(stored(PATH)).toBe("v2");
	});

	test("an edit matching the loaded version gives way to a peer's newer version (#928)", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		const untouched = await startRun("c");
		peerWrites(PATH, "v2");
		await rehydrate();
		await a.edit(() => cluster.fs.writeFile(PATH, "v2"));
		peerWrites(PATH, "v3");
		await rehydrate();
		expect(told(await untouched.save())).toEqual({ changed: [], conflicts: [] });
		expect(told(await a.save())).toEqual({ changed: [], conflicts: [] });
		// The edit cannot be told from hydration's, so the peer's version stays.
		expect([stored(PATH), await live(PATH)]).toEqual(["v3", "v3"]);
	});

	test("an edit another run's save stored over a peer version stays stored", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		const c = await startRun("c");
		await a.edit(() => cluster.fs.writeFile(PATH, "a-edit"));
		peerWrites(PATH, "v2");
		await rehydrate();
		expect(await live(PATH)).toBe("a-edit");
		expect(told(await c.save())).toEqual({ changed: [], conflicts: [] });
		expect(stored(PATH)).toBe("a-edit");
		expect(told(await a.save()).conflicts).toEqual([]);
		expect(stored(PATH)).toBe("a-edit");
	});

	test("a later run that makes no edit after an earlier no-op run reports no conflict", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const r1 = await startRun("a");
		await r1.edit(() => cluster.fs.writeFile(PATH, "v2"));
		await r1.edit(() => cluster.fs.writeFile(PATH, "v1"));
		await r1.save();
		const r2 = await startRun("a");
		expect(told(await r2.save())).toEqual({ changed: [], conflicts: [] });
		expect([stored(PATH), await live(PATH)]).toEqual(["v1", "v1"]);
	});

	test("a failed mkdir followed by hydration reports no conflict", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		let threw = false;
		await a
			.edit(() => cluster.fs.mkdir(PATH))
			.catch(() => {
				threw = true;
			});
		expect(threw).toBe(true);
		peerWrites(PATH, "v2");
		await rehydrate();
		expect(told(await a.save())).toEqual({ changed: [], conflicts: [] });
		expect([stored(PATH), await live(PATH)]).toEqual(["v2", "v2"]);
	});
});

describe("deletions keep main's behaviour", () => {
	// Known limit (#938): a stored row that differs from the run's baseline does not
	// prove another local writer saved newer content, so the deletion is stored. The
	// deleted row still holds the bytes.
	test("an edit another run saved after this run's snapshot is deleted (limit)", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		const b = await startRun("b");
		await a.edit(() => cluster.fs.rm(PATH));
		const after = await a.snapshot();
		await b.edit(() => cluster.fs.writeFile(PATH, "v2"));
		expect(told(await b.save())).toEqual({ changed: [PATH], conflicts: [] });
		expect(told(await a.save(after)).conflicts).toEqual([]);
		expect(stored(PATH)).toBeNull();
		expect(deletedBytes(PATH)).toBe("v2");
		await rehydrate();
		expect(await live(PATH)).toBeNull();
		// Neither writer is told.
		const nextB = await startRun("b");
		expect(told(await nextB.save()).conflicts).toEqual([]);
	});

	test("a deletion whose save snapshot predates a loaded version is stored", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		await a.edit(() => cluster.fs.rm(PATH));
		const after = await a.snapshot();
		peerWrites(PATH, "v2");
		await rehydrate();
		const saved = told(await a.save(after));
		await rehydrate();
		expect([saved, stored(PATH), await live(PATH)]).toEqual([
			{ changed: [PATH], conflicts: [PATH] },
			null,
			null,
		]);
	});

	test("an unchanged row is still deleted", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		await a.edit(() => cluster.fs.rm(PATH));
		expect(told(await a.save())).toEqual({ changed: [PATH], conflicts: [] });
		expect(stored(PATH)).toBeNull();
	});
	// A mkdir, or a cp of a tree without the path, landing between the run's
	// snapshot and its commit. The decision reads only the stored row inside the
	// transaction, so nothing that lands during the save's awaits can change it.
	for (const who of ["a", "b"]) {
		for (const how of ["mkdir", "cpTree"]) {
			test(`a ${how} by ${who} on the removed path before the commit leaves the deletion stored`, async () => {
				peerWrites(PATH, "v1");
				peerWrites("/home/user/t/x.txt", "x");
				await boot();
				const a = await startRun("a");
				await a.edit(() => cluster.fs.rm(PATH));
				const after = await a.snapshot();
				await asWorkspaceWriter({ writer: who }, async () => {
					if (how === "mkdir") await cluster.fs.mkdir(PATH);
					else await cluster.fs.cp("/home/user/t", "/home/user", { recursive: true });
				});
				await a.save(after);
				expect(stored(PATH)).toBeNull();
			});
		}
	}
});

describe("regressions from earlier reviews keep main's outcome", () => {
	test("RV1 a file replaced by a directory is deleted", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		await a.edit(async () => {
			await cluster.fs.rm(PATH);
			await cluster.fs.mkdir(PATH);
		});
		await a.save();
		expect(stored(PATH)).toBeNull();
	});

	test("RV2 a failed cp onto a removed path leaves the deletion to store", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		await a.edit(() => cluster.fs.rm(PATH));
		let threw = false;
		await a
			.edit(() => cluster.fs.cp("/home/user/missing", PATH))
			.catch(() => {
				threw = true;
			});
		expect(threw).toBe(true);
		await a.save();
		expect(stored(PATH)).toBeNull();
	});

	test("RV3 a failed mkdir does not overwrite an unhydrated peer version", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		let threw = false;
		await a
			.edit(() => cluster.fs.mkdir(PATH))
			.catch(() => {
				threw = true;
			});
		expect(threw).toBe(true);
		peerWrites(PATH, "v2");
		const saved = await a.save();
		expect([stored(PATH), saved.conflictPaths]).toEqual(["v2", []]);
	});

	for (const [name, ended] of [
		["RV4/RV5 a no-op edit in an earlier saved run", "save"],
		["P1/P2 a no-op edit in an aborted run", "abort"],
	] as const) {
		const earlierRun = async () => {
			const r1 = await startRun("a");
			await r1.edit(() => cluster.fs.writeFile(PATH, "v2"));
			await r1.edit(() => cluster.fs.writeFile(PATH, "v1"));
			if (ended === "save") await r1.save();
			else r1.close();
		};

		test(`${name} does not keep out or overwrite a later peer version`, async () => {
			peerWrites(PATH, "v1");
			await boot();
			await earlierRun();
			const r2 = await startRun("a");
			peerWrites(PATH, "v2");
			await rehydrate();
			const liveDuring = await live(PATH);
			await r2.save();
			expect([liveDuring, stored(PATH)]).toEqual(["v2", "v2"]);
		});

		test(`${name} does not bring back a peer deletion`, async () => {
			peerWrites(PATH, "v1");
			await boot();
			await earlierRun();
			const r2 = await startRun("a");
			peerDeletes(PATH);
			await rehydrate();
			await r2.save();
			await rehydrate();
			expect([stored(PATH), await live(PATH)]).toEqual([null, null]);
		});
	}

	test("RV6 control: a peer's version loads normally", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const r2 = await startRun("a");
		peerWrites(PATH, "v2");
		await rehydrate();
		const liveDuring = await live(PATH);
		await r2.save();
		expect([liveDuring, stored(PATH)]).toEqual(["v2", "v2"]);
	});

	test("P3 another writer's failed pending call does not keep a later peer version out", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const r1 = await startRun("a");
		await r1.edit(() => cluster.fs.writeFile(PATH, "v2"));
		await r1.edit(() => cluster.fs.writeFile(PATH, "v1"));
		const c = controllable("mkdir");
		const pending = asWorkspaceWriter({ writer: "b" }, () => cluster.fs.mkdir(PATH)).catch(
			() => "failed",
		);
		c.restore();
		await r1.save();
		c.fails[0]?.(new Error("EEXIST"));
		await pending;
		const r2 = await startRun("a");
		peerWrites(PATH, "v2");
		await rehydrate();
		const liveDuring = await live(PATH);
		await r2.save();
		expect([liveDuring, stored(PATH)]).toEqual(["v2", "v2"]);
	});
});

describe("stated limits: main's behaviour", () => {
	test("an exact revert over a version another run's hydration loaded is not saved", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		peerWrites(PATH, "v2");
		await rehydrate();
		await a.edit(() => cluster.fs.writeFile(PATH, "v1"));
		expect(told(await a.save()).changed).toEqual([]);
		expect(stored(PATH)).toBe("v2");
		await rehydrate();
		// The live revert stays but is never stored: live and stored differ until the next edit.
		expect(await live(PATH)).toBe("v1");
	});

	test("an exact revert over a version another run saved is not saved", async () => {
		peerWrites(PATH, "v1");
		await boot();
		const a = await startRun("a");
		const b = await startRun("b");
		await b.edit(() => cluster.fs.writeFile(PATH, "v2"));
		await b.save();
		await a.edit(() => cluster.fs.writeFile(PATH, "v1"));
		expect(told(await a.save()).changed).toEqual([]);
		expect(stored(PATH)).toBe("v2");
		await rehydrate();
		expect(await live(PATH)).toBe("v1");
	});

	test("a move onto a path a peer deletes, with the moved bytes as last loaded, keeps no copy (#931)", async () => {
		peerWrites(PATH, "old");
		peerWrites(SOURCE, "moved");
		await boot();
		const a = await startRun("a");
		peerWrites(PATH, "moved");
		await rehydrate();
		await a.edit(() => cluster.fs.mv(SOURCE, PATH));
		peerDeletes(PATH);
		await a.save();
		await rehydrate();
		expect([stored(PATH), stored(SOURCE), await live(PATH), await live(SOURCE)]).toEqual([
			null,
			null,
			null,
			null,
		]);
	});

	test("a move onto a path that held those bytes and a peer deletes keeps no copy (#931)", async () => {
		peerWrites(PATH, "moved");
		peerWrites(SOURCE, "moved");
		await boot();
		const a = await startRun("a");
		await a.edit(() => cluster.fs.mv(SOURCE, PATH));
		peerDeletes(PATH);
		await a.save();
		await rehydrate();
		expect([stored(PATH), stored(SOURCE), await live(PATH), await live(SOURCE)]).toEqual([
			null,
			null,
			null,
			null,
		]);
	});
});

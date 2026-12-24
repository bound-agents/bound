import Database from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { applySchema, findFileByPathActive, insertRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import fc from "fast-check";
import { createClusterFs, hydrateWorkspace, snapshotWorkspace } from "../cluster-fs";
import { persistWorkspaceChanges } from "../fs-persist";

const paths = ["/home/user/0", "/home/user/1", "/-1", "/__proto__", "/a?#"] as const;
const path = fc.constantFrom(...paths);
const bytes = fc.array(fc.constantFrom(0, 1, 127, 128, 255), { maxLength: 8 });
const sha = (input: number[]) => createHash("sha256").update(Buffer.from(input)).digest("hex");
const hashes = (model: Map<string, number[]>) =>
	new Map([...model].map(([key, value]) => [key, sha(value)]));
const config = { hostName: "test", syncEnabled: true };
const site = "test-site";
const old = "2000-01-01T00:00:00.000Z";
const future = "2099-01-01T00:00:00.000Z";

// Includes pairs of byte strings that decode to the very same UTF-8 replacement text.
test("workspace snapshots hash raw bytes after surviving writes, appends and deletes", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(
				fc.record({
					path,
					bytes,
					op: fc.constantFrom("write", "append", "delete", "observe"),
				}),
				{ minLength: 3, maxLength: 12 },
			),
			async (trace) => {
				using db = new Database(":memory:");
				const cluster = createClusterFs({ ...config, db, siteId: site });
				const model = new Map<string, number[]>();
				const observe = async () => {
					const snapshot = await cluster.snapshot();
					expect(snapshot.version).toBe(cluster.getMutationVersion());
					expect(snapshot.hashes).toEqual(hashes(model));
					snapshot.hashes.clear();
					expect((await cluster.snapshot()).hashes).toEqual(hashes(model));
				};
				await observe();
				for (const step of trace) {
					if (step.op === "delete") {
						await cluster.fs.rm(step.path, { force: true });
						model.delete(step.path);
					} else if (step.op === "observe") {
						await observe();
					} else {
						const input = Uint8Array.from(step.bytes);
						if (step.op === "append") await cluster.fs.appendFile(step.path, input);
						else await cluster.fs.writeFile(step.path, input);
						model.set(step.path, [
							...(step.op === "append" ? (model.get(step.path) ?? []) : []),
							...step.bytes,
						]);
					}
				}
				await observe();
				expect(await snapshotWorkspace(cluster.fs, { paths: [] })).toEqual(new Map());
			},
		),
		{ numRuns: 90 },
	);
});

const cases = fc.uniqueArray(
	fc.record({
		path,
		before: bytes,
		local: fc.option(bytes, { nil: undefined }),
		remote: fc.option(bytes, { nil: undefined }),
		concurrent: fc.boolean(),
		remoteWins: fc.boolean(),
	}),
	{ minLength: 1, maxLength: paths.length, selector: (row) => row.path },
);

test("persistence refines byte-level LWW and emits only committed row changes", async () => {
	await fc.assert(
		fc.asyncProperty(cases, async (rows) => {
			using db = new Database(":memory:");
			applySchema(db);
			const fs = createClusterFs(config);
			const events = new TypedEventEmitter();
			const expected = new Map<string, number[]>();
			const changed = new Map<string, "modified" | "deleted">();
			const conflicts: string[] = [];
			for (const row of rows) {
				const { path, before, local, concurrent, remoteWins } = row;
				const id = `upload:${path}`;
				const remote = concurrent ? row.remote : before;
				// Seed the DB state at persistence time; updateRow assigns its own clock.
				insertRow(
					db,
					"files",
					{
						id,
						path,
						content: Buffer.from(remote ?? before).toString("base64"),
						is_binary: 1,
						deleted: remote === undefined ? 1 : 0,
						size_bytes: (remote ?? before).length,
						created_at: old,
						modified_at: concurrent && remoteWins ? future : old,
					},
					site,
				);
				if (local !== undefined) await fs.writeFile(path, Uint8Array.from(local));
				const equal = (a: number[] | undefined, b: number[] | undefined) =>
					a === undefined || b === undefined ? a === b : Buffer.from(a).equals(Buffer.from(b));
				const needsWrite = !equal(local, before) && !equal(local, remote);
				const conflict = needsWrite && !equal(remote, before);
				if (conflict) conflicts.push(path);
				const applied = needsWrite && !(conflict && remoteWins);
				const value = applied ? local : remote;
				if (value !== undefined) expected.set(path, value);
				if (applied) changed.set(path, local === undefined ? "deleted" : "modified");
			}
			const observed = new Map<string, string>();
			events.on("file:changed", ({ path, operation }) => {
				expect(db.inTransaction).toBe(false);
				expect(observed.has(path)).toBe(false);
				observed.set(path, operation);
				expect(findFileByPathActive(db, path) !== null).toBe(expected.has(path));
			});
			const result = await persistWorkspaceChanges(
				db,
				site,
				hashes(new Map(rows.map((r) => [r.path, r.before]))),
				await snapshotWorkspace(fs, { paths: rows.map((r) => r.path) }),
				events,
				undefined,
				fs,
			);
			if (!result.ok) throw result.error;
			expect(result.value.changes).toBe(changed.size);
			expect(result.value.conflicts).toBe(conflicts.length);
			expect(result.value.changedPaths.sort()).toEqual([...changed.keys()].sort());
			expect(result.value.conflictPaths.sort()).toEqual(conflicts.sort());
			expect(observed).toEqual(changed);
			const reloaded = createClusterFs(config);
			await hydrateWorkspace(reloaded, db);
			for (const key of paths) {
				const value = expected.get(key);
				if (value === undefined) expect(await reloaded.exists(key)).toBe(false);
				else expect([...(await reloaded.readFileBuffer(key))]).toEqual(value);
			}
		}),
		{ numRuns: 40 },
	);
});

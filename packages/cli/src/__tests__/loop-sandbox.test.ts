/**
 * LoopSandbox integration tests.
 *
 * Tests the full snapshot → persist pipeline wired through loopSandbox:
 * - AC5.3: Files written by agent bash commands appear in files table
 * - AC5.4: No-change loops return changes: 0
 * - AC3.4: Files survive restart via hydrateWorkspace
 * - AC4.1: Files under 1MB persist normally
 * - AC4.2: Files over 1MB trigger size limit
 * - AC3.1-AC3.3: File tree structure (root nodes, /tmp, /workspace paths)
 */

import type Database from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import {
	type ClusterFsResult,
	checkUnkernelSupport,
	createClusterFs,
	createSandbox,
	createVfsRehydrator,
	diffWorkspace,
	hydrateWorkspace,
	persistWorkspaceChanges,
} from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";

/**
 * Build a loopSandbox wrapper from ClusterFsResult + dependencies.
 * This mirrors the pattern that agentLoopFactory creates.
 */
function makeLoopSandbox(
	clusterFsObj: ClusterFsResult,
	db: Database,
	siteId: string,
	eventBus: TypedEventEmitter,
) {
	let preSnapshot: Map<string, string> | null = null;
	let preVersion = -1;
	return {
		capturePreSnapshot: async (): Promise<void> => {
			const snap = await clusterFsObj.snapshot();
			preSnapshot = snap.hashes;
			preVersion = snap.version;
		},
		persistFs: async (): Promise<{ changes: number; changedPaths?: string[] }> => {
			if (!preSnapshot) return { changes: 0 };
			if (preVersion === clusterFsObj.getMutationVersion()) {
				return { changes: 0, changedPaths: [] };
			}
			const post = await clusterFsObj.snapshot();
			const postSnapshot = post.hashes;
			const changedPaths = diffWorkspace(preSnapshot, postSnapshot).map((c) => c.path);
			const result = await persistWorkspaceChanges(
				db,
				siteId,
				preSnapshot,
				postSnapshot,
				eventBus,
				undefined,
				clusterFsObj.fs,
			);
			preSnapshot = postSnapshot;
			preVersion = post.version;
			if (!result.ok) return { changes: 0 };
			return { changes: result.value.changes, changedPaths };
		},
	};
}

/** Count readFile / readFileBuffer calls that reach the VFS (the snapshot's content-read paths). */
function countReads(clusterFsObj: ClusterFsResult): { count: number } {
	const counter = { count: 0 };
	const originalReadFile = clusterFsObj.fs.readFile.bind(clusterFsObj.fs);
	clusterFsObj.fs.readFile = async (...args: Parameters<typeof originalReadFile>) => {
		counter.count++;
		return originalReadFile(...args);
	};
	const originalReadFileBuffer = clusterFsObj.fs.readFileBuffer.bind(clusterFsObj.fs);
	clusterFsObj.fs.readFileBuffer = async (...args: Parameters<typeof originalReadFileBuffer>) => {
		counter.count++;
		return originalReadFileBuffer(...args);
	};
	return counter;
}

describe("LoopSandbox", () => {
	let tmpDir: string;
	let dbPath: string;
	let db: Database;
	let siteId: string;
	let eventBus: TypedEventEmitter;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `loop-sandbox-${randomBytes(4).toString("hex")}-`));
		dbPath = join(tmpDir, "test.db");
		db = createDatabase(dbPath);
		applySchema(db);
		applyMetricsSchema(db);
	});

	beforeEach(() => {
		siteId = randomUUID();
		eventBus = new TypedEventEmitter();

		// Seed host_meta
		db.run("DELETE FROM host_meta");
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);

		// Clear files table before each test
		db.run("DELETE FROM files");
		db.run("DELETE FROM change_log");
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	describe("AC5.3: Files written to /tmp appear in files table", () => {
		it("persists a file written to /tmp", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);

			// Capture pre-state before any writes
			await loopSandbox.capturePreSnapshot();

			// Write file to /tmp
			await clusterFsResult.fs.writeFile("/tmp/scratch.txt", "test content");

			// Persist changes
			const result = await loopSandbox.persistFs();

			expect(result.changes).toBe(1);

			// Query files table
			const row = db
				.query("SELECT path, content FROM files WHERE path = ? AND deleted = 0")
				.get("/tmp/scratch.txt") as { path: string; content: string } | null;

			expect(row).not.toBeNull();
			expect(row?.path).toBe("/tmp/scratch.txt");
			expect(row?.content).toBe("test content");
		});

		it("persists a file written to /workspace", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);

			await loopSandbox.capturePreSnapshot();
			await clusterFsResult.fs.writeFile("/workspace/project.ts", "const x = 1;");
			const result = await loopSandbox.persistFs();

			expect(result.changes).toBe(1);

			const row = db
				.query("SELECT path, content FROM files WHERE path = ? AND deleted = 0")
				.get("/workspace/project.ts") as { path: string; content: string } | null;

			expect(row?.path).toBe("/workspace/project.ts");
			expect(row?.content).toBe("const x = 1;");
		});
	});

	describe("AC5.4: No-change loop returns changes: 0", () => {
		it("returns 0 when capturePreSnapshot but no writes occur", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);

			// Capture, write nothing, persist
			await loopSandbox.capturePreSnapshot();
			const result = await loopSandbox.persistFs();

			expect(result.changes).toBe(0);
		});

		it("returns 0 when persistFs called without capturePreSnapshot", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);

			// Skip capturePreSnapshot
			const result = await loopSandbox.persistFs();

			expect(result.changes).toBe(0);
		});
	});

	describe("AC3.4: Files survive restart via hydrateWorkspace", () => {
		it("persists files and rehydrates them to a fresh ClusterFsResult", async () => {
			// First instance: create, write, persist
			const clusterFsResult1 = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox1 = makeLoopSandbox(clusterFsResult1, db, siteId, eventBus);

			await loopSandbox1.capturePreSnapshot();
			await clusterFsResult1.fs.writeFile("/tmp/restart.txt", "persistent content");
			await loopSandbox1.persistFs();

			// Verify it's in the DB
			const row = db
				.query("SELECT content FROM files WHERE path = ? AND deleted = 0")
				.get("/tmp/restart.txt") as { content: string } | null;
			expect(row?.content).toBe("persistent content");

			// Second instance: fresh ClusterFsResult, hydrate from DB
			const clusterFsResult2 = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			await hydrateWorkspace(clusterFsResult2.fs, db);

			// Read the file from the fresh instance
			const content = await clusterFsResult2.fs.readFile("/tmp/restart.txt");
			expect(content).toBe("persistent content");
		});
	});

	describe("AC4.1: Files under 1MB persist normally", () => {
		it("persists a 500KB file to /tmp", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);

			const smallContent = "x".repeat(500 * 1024); // 500KB
			await loopSandbox.capturePreSnapshot();
			await clusterFsResult.fs.writeFile("/tmp/small.txt", smallContent);
			const result = await loopSandbox.persistFs();

			expect(result.changes).toBe(1);

			const row = db
				.query("SELECT content FROM files WHERE path = ? AND deleted = 0")
				.get("/tmp/small.txt") as { content: string } | null;

			expect(row).not.toBeNull();
			expect(row?.content.length).toBe(500 * 1024);
		});
	});

	describe("AC4.2: Files over 1MB trigger size limit", () => {
		it("skips a 2MB file (exceeds per-file 1MB limit)", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);

			const bigContent = "x".repeat(2 * 1024 * 1024); // 2MB
			await loopSandbox.capturePreSnapshot();
			await clusterFsResult.fs.writeFile("/tmp/big.txt", bigContent);
			const result = await loopSandbox.persistFs();

			// persistWorkspaceChanges should skip files over 1MB per-file limit
			// The file should not be in the database (changes: 0)
			expect(result.changes).toBe(0);

			const row = db
				.query("SELECT content FROM files WHERE path = ? AND deleted = 0")
				.get("/tmp/big.txt") as { content: string } | null;

			expect(row).toBeNull();
		});
	});

	describe("Multi-turn FS persistence", () => {
		it("persists files written in the second turn of a multi-turn loop", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);

			// HYDRATE_FS: capture pre-snapshot once (like agent-loop.ts does)
			await loopSandbox.capturePreSnapshot();

			// --- Turn 1: write a file, persist ---
			await clusterFsResult.fs.writeFile("/home/user/turn1.txt", "first turn content");
			const turn1Result = await loopSandbox.persistFs();
			expect(turn1Result.changes).toBe(1);

			// --- Turn 2: write another file, persist ---
			// In the real agent loop, capturePreSnapshot is NOT called again.
			// persistFs must still detect changes from turn 2.
			await clusterFsResult.fs.writeFile(
				"/home/user/design-docs/cross-thread-prompt-caching.md",
				"# Cross-Thread Prompt Cache Reuse",
			);
			const turn2Result = await loopSandbox.persistFs();

			expect(turn2Result.changes).toBe(1);
			expect(turn2Result.changedPaths).toContain(
				"/home/user/design-docs/cross-thread-prompt-caching.md",
			);

			// Verify it's actually in the database
			const row = db
				.query("SELECT content FROM files WHERE path = ? AND deleted = 0")
				.get("/home/user/design-docs/cross-thread-prompt-caching.md") as {
				content: string;
			} | null;
			expect(row).not.toBeNull();
			expect(row?.content).toBe("# Cross-Thread Prompt Cache Reuse");
		});

		it("persists files across three turns without re-capturing snapshot", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);

			await loopSandbox.capturePreSnapshot();

			// Turn 1
			await clusterFsResult.fs.writeFile("/home/user/a.txt", "aaa");
			const r1 = await loopSandbox.persistFs();
			expect(r1.changes).toBe(1);

			// Turn 2
			await clusterFsResult.fs.writeFile("/home/user/b.txt", "bbb");
			const r2 = await loopSandbox.persistFs();
			expect(r2.changes).toBe(1);

			// Turn 3
			await clusterFsResult.fs.writeFile("/home/user/c.txt", "ccc");
			const r3 = await loopSandbox.persistFs();
			expect(r3.changes).toBe(1);

			// All three files should be in the database
			for (const [path, content] of [
				["/home/user/a.txt", "aaa"],
				["/home/user/b.txt", "bbb"],
				["/home/user/c.txt", "ccc"],
			]) {
				const row = db
					.query("SELECT content FROM files WHERE path = ? AND deleted = 0")
					.get(path) as { content: string } | null;
				expect(row).not.toBeNull();
				expect(row?.content).toBe(content);
			}
		});

		it("detects modifications in later turns to files written in earlier turns", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);

			await loopSandbox.capturePreSnapshot();

			// Turn 1: create file
			await clusterFsResult.fs.writeFile("/home/user/doc.md", "v1");
			await loopSandbox.persistFs();

			// Turn 2: modify same file
			await clusterFsResult.fs.writeFile("/home/user/doc.md", "v2 updated");
			const r2 = await loopSandbox.persistFs();
			expect(r2.changes).toBe(1);

			const row = db
				.query("SELECT content FROM files WHERE path = ? AND deleted = 0")
				.get("/home/user/doc.md") as { content: string } | null;
			expect(row?.content).toBe("v2 updated");
		});
	});

	describe("changedPaths populated correctly", () => {
		it("includes all modified paths in persistFs result", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);

			await loopSandbox.capturePreSnapshot();
			await clusterFsResult.fs.writeFile("/tmp/a.txt", "content a");
			await clusterFsResult.fs.writeFile("/home/user/b.txt", "content b");
			const result = await loopSandbox.persistFs();

			expect(result.changes).toBe(2);
			expect(result.changedPaths).toBeDefined();
			expect(result.changedPaths).toContain("/tmp/a.txt");
			expect(result.changedPaths).toContain("/home/user/b.txt");
		});
	});
	describe("VFS snapshot memoization", () => {
		it("repeated capture/persist cycles over an unchanged VFS never re-read files", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);
			await loopSandbox.capturePreSnapshot();
			for (let i = 0; i < 20; i++) {
				await clusterFsResult.fs.writeFile(`/home/user/f${i}.txt`, `content ${i}`);
			}
			expect((await loopSandbox.persistFs()).changes).toBe(20);
			// These rows predate every hydration below; no same-millisecond arrivals.
			db.run("UPDATE files SET modified_at = '2000-01-01T00:00:00.000Z'");

			const reads = countReads(clusterFsResult);
			const changeLogBefore = (
				db.query("SELECT COUNT(*) AS n FROM change_log").get() as { n: number }
			).n;
			const version = clusterFsResult.getMutationVersion();
			// Simulates client-tool round-trips: HYDRATE_FS (nothing new), pre-snapshot,
			// a host-side tool that never touches the VFS, FS_PERSIST.
			const rehydrate = createVfsRehydrator(clusterFsResult.fs, db, "2001-01-01T00:00:00.000Z");
			for (let turn = 0; turn < 5; turn++) {
				await rehydrate();
				await loopSandbox.capturePreSnapshot();
				expect(await loopSandbox.persistFs()).toEqual({ changes: 0, changedPaths: [] });
			}
			expect(reads.count).toBe(0);
			expect(clusterFsResult.getMutationVersion()).toBe(version);
			expect((db.query("SELECT COUNT(*) AS n FROM change_log").get() as { n: number }).n).toBe(
				changeLogBefore,
			);
		});

		it("a fresh loop sandbox reuses the cached snapshot from a previous loop", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			await clusterFsResult.fs.writeFile("/home/user/a.txt", "a");
			await makeLoopSandbox(clusterFsResult, db, siteId, eventBus).capturePreSnapshot();
			const reads = countReads(clusterFsResult);
			const second = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);
			await second.capturePreSnapshot();
			await clusterFsResult.fs.writeFile("/home/user/a.txt", "a2");
			expect(await second.persistFs()).toEqual({
				changes: 1,
				changedPaths: ["/home/user/a.txt"],
			});
			// Only the post-write recompute and the persist content read touched files.
			expect(reads.count).toBeGreaterThan(0);
			const row = db
				.query("SELECT content FROM files WHERE path = ? AND deleted = 0")
				.get("/home/user/a.txt") as { content: string } | null;
			expect(row?.content).toBe("a2");
		});

		it("a write after a memoized pre-snapshot invalidates the cache and persists", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);
			await loopSandbox.capturePreSnapshot();
			await loopSandbox.persistFs();
			await loopSandbox.capturePreSnapshot(); // cache hit
			await clusterFsResult.fs.writeFile("/home/user/late.txt", "late");
			const result = await loopSandbox.persistFs();
			expect(result).toEqual({ changes: 1, changedPaths: ["/home/user/late.txt"] });
			await clusterFsResult.fs.rm("/home/user/late.txt");
			await loopSandbox.capturePreSnapshot();
			// rm happened before this capture, so it is the baseline, not a change.
			expect((await loopSandbox.persistFs()).changes).toBe(0);
		});

		it("re-hydrated rows become the OCC baseline, not agent edits", async () => {
			const clusterFsResult = createClusterFs({
				hostName: "test-host",
				syncEnabled: false,
				db,
				siteId,
			});
			const rehydrate = createVfsRehydrator(clusterFsResult.fs, db, "2000-01-01T00:00:00.000Z");
			const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);
			await rehydrate();
			await loopSandbox.capturePreSnapshot();
			expect((await loopSandbox.persistFs()).changes).toBe(0);

			// Strictly after the rehydrator's cursor, which is wall-clock at its last scan.
			const now = "2099-01-01T00:00:00.000Z";
			db.run(
				"INSERT INTO files (id, path, content, is_binary, deleted, size_bytes, created_at, modified_at) VALUES (?, ?, ?, 0, 0, ?, ?, ?)",
				["/home/user/upload.txt", "/home/user/upload.txt", "uploaded", 8, now, now],
			);
			const version = clusterFsResult.getMutationVersion();
			await rehydrate();
			expect(clusterFsResult.getMutationVersion()).toBeGreaterThan(version);
			await loopSandbox.capturePreSnapshot();
			expect(await loopSandbox.persistFs()).toEqual({ changes: 0, changedPaths: [] });
			expect(await clusterFsResult.fs.readFile("/home/user/upload.txt")).toBe("uploaded");
		});

		it.skipIf(!checkUnkernelSupport().supported)(
			"sandbox shell file operations bump the version and persist to the files table",
			async () => {
				const clusterFsResult = createClusterFs({
					hostName: "test-host",
					syncEnabled: false,
					db,
					siteId,
				});
				const sandbox = await createSandbox({ clusterFs: clusterFsResult.fs });
				try {
					const loopSandbox = makeLoopSandbox(clusterFsResult, db, siteId, eventBus);
					const row = (path: string) =>
						db.query("SELECT content, deleted FROM files WHERE path = ?").get(path) as {
							content: string;
							deleted: number;
						} | null;
					const turn = async (cmd: string) => {
						await loopSandbox.capturePreSnapshot();
						const before = clusterFsResult.getMutationVersion();
						const out = await sandbox.executor.exec(cmd);
						expect(out.exitCode).toBe(0);
						expect(clusterFsResult.getMutationVersion()).toBeGreaterThan(before);
						return loopSandbox.persistFs();
					};

					expect(await turn("echo hello > /home/user/from-bash.txt")).toEqual({
						changes: 1,
						changedPaths: ["/home/user/from-bash.txt"],
					});
					expect(row("/home/user/from-bash.txt")).toEqual({ content: "hello\n", deleted: 0 });

					expect((await turn("echo again >> /home/user/from-bash.txt")).changes).toBe(1);
					expect(row("/home/user/from-bash.txt")?.content).toBe("hello\nagain\n");

					expect((await turn("cp /home/user/from-bash.txt /tmp/copy.txt")).changes).toBe(1);
					expect(row("/tmp/copy.txt")?.content).toBe("hello\nagain\n");

					expect((await turn("mv /tmp/copy.txt /home/user/moved.txt")).changes).toBe(2);
					expect(row("/tmp/copy.txt")?.deleted).toBe(1);
					expect(row("/home/user/moved.txt")?.content).toBe("hello\nagain\n");

					expect((await turn("rm /home/user/from-bash.txt")).changes).toBe(1);
					expect(row("/home/user/from-bash.txt")?.deleted).toBe(1);

					// Read-only command: version holds, persist takes the fast path.
					await loopSandbox.capturePreSnapshot();
					const reads = countReads(clusterFsResult);
					const v = clusterFsResult.getMutationVersion();
					expect((await sandbox.executor.exec("cat /home/user/moved.txt")).stdout).toBe(
						"hello\nagain\n",
					);
					expect(clusterFsResult.getMutationVersion()).toBe(v);
					const readsBeforePersist = reads.count;
					expect(await loopSandbox.persistFs()).toEqual({ changes: 0, changedPaths: [] });
					expect(reads.count).toBe(readsBeforePersist);
				} finally {
					await sandbox.dispose();
				}
			},
		);
	});
});

import Database from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import {
	createClusterFs,
	createVfsRehydrator,
	diffWorkspace,
	diffWorkspaceAsync,
	hydrateWorkspace,
	rehydrateWorkspaceIncremental,
	snapshotWorkspace,
} from "../cluster-fs";
import { persistWorkspaceChanges } from "../fs-persist";
import { createSandbox } from "../sandbox-factory";
import { checkUnkernelSupport } from "../unkernel/executor";
import { InMemoryFs, MountableFs } from "../vfs";

const hostSupported = checkUnkernelSupport().supported;

describe("ClusterFs", () => {
	test("allows writing and reading files from /home/user/", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		const testContent = "Hello, world!";
		await clusterFs.writeFile("/home/user/test.txt", testContent);
		const read = await clusterFs.readFile("/home/user/test.txt");
		expect(read).toBe(testContent);
	});

	test("snapshotWorkspace captures file hashes before execution", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await clusterFs.writeFile("/home/user/file1.txt", "content1");
		await clusterFs.writeFile("/home/user/file2.txt", "content2");

		const snapshot = await snapshotWorkspace(clusterFs);
		expect(snapshot.size).toBe(2);
		expect(snapshot.get("/home/user/file1.txt")).toBeDefined();
		expect(snapshot.get("/home/user/file2.txt")).toBeDefined();
	});

	test("diffWorkspace detects created files", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		const before = await snapshotWorkspace(clusterFs);

		await clusterFs.writeFile("/home/user/new.txt", "new content");

		const after = await snapshotWorkspace(clusterFs);
		const changes = await diffWorkspaceAsync(before, after, clusterFs);

		expect(changes.length).toBeGreaterThan(0);
		const created = changes.find((c) => c.path === "/home/user/new.txt");
		expect(created).toBeDefined();
		expect(created?.operation).toBe("created");
		expect(created?.content).toBe("new content");
	});

	test("diffWorkspace detects modified files", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await clusterFs.writeFile("/home/user/file.txt", "original");
		const before = await snapshotWorkspace(clusterFs);

		await clusterFs.writeFile("/home/user/file.txt", "modified");

		const after = await snapshotWorkspace(clusterFs);
		const changes = await diffWorkspaceAsync(before, after, clusterFs);

		const modified = changes.find((c) => c.path === "/home/user/file.txt");
		expect(modified).toBeDefined();
		expect(modified?.operation).toBe("modified");
		expect(modified?.content).toBe("modified");
	});

	test("diffWorkspace detects deleted files", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await clusterFs.writeFile("/home/user/file.txt", "content");
		const before = await snapshotWorkspace(clusterFs);

		await clusterFs.rm("/home/user/file.txt");

		const after = await snapshotWorkspace(clusterFs);
		const changes = await diffWorkspaceAsync(before, after, clusterFs);

		const deleted = changes.find((c) => c.path === "/home/user/file.txt");
		expect(deleted).toBeDefined();
		expect(deleted?.operation).toBe("deleted");
	});

	test("diffWorkspace returns empty array when no changes", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await clusterFs.writeFile("/home/user/file.txt", "content");
		const before = await snapshotWorkspace(clusterFs);
		const after = await snapshotWorkspace(clusterFs);

		const changes = await diffWorkspaceAsync(before, after);
		expect(changes.length).toBe(0);
	});

	test("includes file size in diff output", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await clusterFs.writeFile("/home/user/file.txt", "12345");
		const after = await snapshotWorkspace(clusterFs);

		const changes = await diffWorkspaceAsync(new Map(), after, clusterFs);
		const change = changes.find((c) => c.path === "/home/user/file.txt");

		expect(change?.sizeBytes).toBe(5);
	});

	test("snapshots distinguish different bytes that both decode to U+FFFD", async () => {
		const fs = createClusterFs({ hostName: "test", syncEnabled: true });
		await fs.writeFile("/home/user/0", Uint8Array.of(0xfe));
		const before = await snapshotWorkspace(fs);
		await fs.writeFile("/home/user/0", Uint8Array.of(0xff));
		expect(await snapshotWorkspace(fs)).not.toEqual(before);
	});
});

describe("getInMemoryPaths", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	test("AC1.1: includes files written to /tmp/", async () => {
		const result = createClusterFs({
			hostName: "localhost",
			syncEnabled: false,
			db,
			siteId: "test-site",
		});
		await result.fs.writeFile("/tmp/foo.txt", "content");

		const paths = result.getInMemoryPaths();

		expect(paths).toContain("/tmp/foo.txt");
	});

	test("AC1.2: includes files at arbitrary agent-created paths", async () => {
		const result = createClusterFs({
			hostName: "localhost",
			syncEnabled: false,
			db,
			siteId: "test-site",
		});
		await result.fs.writeFile("/workspace/project/main.py", "print('hello')");

		const paths = result.getInMemoryPaths();

		expect(paths).toContain("/workspace/project/main.py");
	});

	test("AC1.3: includes existing /home/user/ files (no regression)", async () => {
		const result = createClusterFs({
			hostName: "localhost",
			syncEnabled: false,
			db,
			siteId: "test-site",
		});
		await result.fs.writeFile("/home/user/notes.txt", "my notes");

		const paths = result.getInMemoryPaths();

		expect(paths).toContain("/home/user/notes.txt");
	});
});

describe("snapshotWorkspace with paths option", () => {
	test("snapshots only listed paths when paths option provided", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await clusterFs.writeFile("/tmp/foo.txt", "foo content");
		await clusterFs.writeFile("/home/user/bar.txt", "bar content");

		const snapshot = await snapshotWorkspace(clusterFs, { paths: ["/tmp/foo.txt"] });

		expect(snapshot.has("/tmp/foo.txt")).toBe(true);
		expect(snapshot.has("/home/user/bar.txt")).toBe(false);
		expect(snapshot.size).toBe(1);
	});

	test("backward compat: no options still filters to /home/user/", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await clusterFs.writeFile("/home/user/file.txt", "home content");
		await clusterFs.writeFile("/tmp/ignored.txt", "ignored content");

		const snapshot = await snapshotWorkspace(clusterFs);

		expect(snapshot.has("/home/user/file.txt")).toBe(true);
		expect(snapshot.has("/tmp/ignored.txt")).toBe(false);
	});

	test("empty paths array returns empty snapshot", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		await clusterFs.writeFile("/tmp/foo.txt", "foo content");

		const snapshot = await snapshotWorkspace(clusterFs, { paths: [] });

		expect(snapshot.size).toBe(0);
	});
});

describe("hydrateWorkspace", () => {
	let db: Database;
	let fs: MountableFs;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		fs = new MountableFs({ base: new InMemoryFs() });
	});

	function insertFile(database: Database, path: string, content: string, deleted = 0) {
		const now = new Date().toISOString();
		insertRow(
			database,
			"files",
			{
				id: path,
				path,
				content,
				deleted,
				size_bytes: Buffer.byteLength(content),
				created_at: now,
				modified_at: now,
			},
			"test-site",
		);
	}

	test("AC2.1: restores files from /tmp/ path", async () => {
		insertFile(db, "/tmp/scratch.txt", "hello");

		await hydrateWorkspace(fs, db);

		const read = await fs.readFile("/tmp/scratch.txt");
		expect(read).toBe("hello");
	});

	test("AC2.2: restores files from arbitrary paths like /workspace/", async () => {
		insertFile(db, "/workspace/foo.ts", "const x = 1;");

		await hydrateWorkspace(fs, db);

		const read = await fs.readFile("/workspace/foo.ts");
		expect(read).toBe("const x = 1;");
	});

	test("AC2.3: restores /home/user/ files (no regression)", async () => {
		insertFile(db, "/home/user/notes.txt", "my notes");

		await hydrateWorkspace(fs, db);

		const read = await fs.readFile("/home/user/notes.txt");
		expect(read).toBe("my notes");
	});

	test("AC2.4: does NOT restore /mnt/ paths", async () => {
		insertFile(db, "/mnt/host/file.txt", "should not restore");

		await hydrateWorkspace(fs, db);

		try {
			await fs.readFile("/mnt/host/file.txt");
			expect.unreachable("File should not have been restored");
		} catch (_error) {
			// Expected: file was not hydrated
		}
	});

	test("AC2.5: does NOT restore soft-deleted rows", async () => {
		insertFile(db, "/tmp/gone.txt", "deleted content", 1);

		await hydrateWorkspace(fs, db);

		try {
			await fs.readFile("/tmp/gone.txt");
			expect.unreachable("Deleted file should not have been restored");
		} catch (_error) {
			// Expected: soft-deleted file was not hydrated
		}
	});

	test("decodes is_binary=1 content from base64 into exact VFS bytes at boot", async () => {
		// A PNG magic-byte header plus high bytes: NOT valid UTF-8 text.
		const bytes = Buffer.from([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80,
		]);
		const base64 = bytes.toString("base64");
		const now = new Date().toISOString();
		insertRow(
			db,
			"files",
			{
				id: "/home/user/uploads/img.png",
				path: "/home/user/uploads/img.png",
				content: base64,
				is_binary: 1,
				deleted: 0,
				size_bytes: Buffer.byteLength(base64),
				created_at: now,
				modified_at: now,
			},
			"test-site",
		);

		await hydrateWorkspace(fs, db);

		// readFileBuffer (what workspace-bridge hands the unkernel guest) must be
		// byte-identical to the original upload, not a UTF-8 re-encoding of it.
		const buffer = await fs.readFileBuffer("/home/user/uploads/img.png");
		expect(Buffer.from(buffer).equals(bytes)).toBe(true);
		expect(buffer.byteLength).toBe(bytes.byteLength);
		expect(await fs.readFileBytes("/home/user/uploads/img.png")).toBe(bytes.toString("latin1"));
		expect((await fs.stat("/home/user/uploads/img.png")).size).toBe(bytes.byteLength);
	});

	test("text rows still hydrate as UTF-8", async () => {
		insertFile(db, "/home/user/utf8.txt", "héllo ✓");
		await hydrateWorkspace(fs, db);
		expect(await fs.readFile("/home/user/utf8.txt")).toBe("héllo ✓");
		expect(
			Buffer.from(await fs.readFileBuffer("/home/user/utf8.txt")).equals(Buffer.from("héllo ✓")),
		).toBe(true);
	});

	test("restores each file's mtime from files.modified_at (#675)", async () => {
		const modifiedAt = "2026-01-02T03:04:05.000Z";
		insertRow(
			db,
			"files",
			{
				id: "/home/user/old.txt",
				path: "/home/user/old.txt",
				content: "old",
				deleted: 0,
				size_bytes: 3,
				created_at: modifiedAt,
				modified_at: modifiedAt,
			},
			"test-site",
		);
		await hydrateWorkspace(fs, db);
		expect((await fs.stat("/home/user/old.txt")).mtime.toISOString()).toBe(modifiedAt);
	});

	// #865: a media row's path contains a URL its creator chose.
	const UPLOAD = "/home/user/uploads/alice.txt";
	const ESCAPING = `mcp-resource/bob#https://h/?q=/../../../../..${UPLOAD}`;

	test("#865: skips a row whose stored path leaves its own place", async () => {
		insertFile(db, UPLOAD, "alice's");
		insertFile(db, ESCAPING, "bob's");
		// This one would land on a directory and stop every later row from loading.
		insertFile(db, "shown-media/bob/../../home/user/uploads", "bob's");
		insertFile(db, "mcp-resource/ok#https://h/a.txt", "loaded");
		await hydrateWorkspace(fs, db);
		expect(await fs.readFile(UPLOAD)).toBe("alice's");
		expect(await fs.readFile("/mcp-resource/ok#https:/h/a.txt")).toBe("loaded");

		await rehydrateWorkspaceIncremental(fs, db, "2000-01-01T00:00:00.000Z");
		expect(await fs.readFile(UPLOAD)).toBe("alice's");
	});

	test("#865: an escaping row is not saved over the file it points at by an overlapping run", async () => {
		insertFile(db, UPLOAD, "alice's");
		await hydrateWorkspace(fs, db);
		const before = await snapshotWorkspace(fs);
		// Another run hydrates the new row while this one is under way.
		insertFile(db, ESCAPING, "bob's");
		await rehydrateWorkspaceIncremental(fs, db, "2000-01-01T00:00:00.000Z");
		const after = await snapshotWorkspace(fs);
		const bus = new TypedEventEmitter();
		await persistWorkspaceChanges(db, "test-site", before, after, bus, undefined, fs);
		expect(db.query("SELECT content FROM files WHERE path = ?").get(UPLOAD)).toEqual({
			content: "alice's",
		});
	});

	// #865: each link leads from a shared path to Alice's upload, or to a place an upload could go.
	const LINKED: Array<[string, string, string, string]> = [
		["a linked file", UPLOAD, "/home/user/latest", "/home/user/latest"],
		["a linked directory", "/home/user/uploads", "/home/user/dir", "/home/user/dir/alice.txt"],
		["a link from one upload to another", UPLOAD, "/home/user/uploads/b", "/home/user/uploads/b"],
		["a link to the directory itself", "/home/user/uploads", "/home/user/dir", "/home/user/dir"],
	];
	test.each(LINKED)(
		"#865: a newer row is not saved over an upload through %s",
		async (_name, target, link, path) => {
			insertFile(db, UPLOAD, "alice's");
			// Older than the cursor below, so her row is not loaded again after the newer one.
			db.run("UPDATE files SET modified_at = '2000-01-01T00:00:00.000Z'");
			await hydrateWorkspace(fs, db);
			await fs.symlink(target, link);
			const before = await snapshotWorkspace(fs);
			// The row syncs in and another run hydrates it while this one is under way.
			insertFile(db, path, "bob's");
			insertFile(db, "/home/user/zz-after.txt", "still loads");
			await rehydrateWorkspaceIncremental(fs, db, "2001-01-01T00:00:00.000Z");
			const after = await snapshotWorkspace(fs);
			const bus = new TypedEventEmitter();
			await persistWorkspaceChanges(db, "test-site", before, after, bus, undefined, fs);
			const stored = db.query("SELECT content FROM files WHERE path = ?");
			expect(stored.get(UPLOAD)).toEqual({ content: "alice's" });
			expect(stored.get(path)).toEqual({ content: "bob's" });
			expect(await fs.readFile(UPLOAD)).toBe("alice's");
			expect(await fs.readFile("/home/user/zz-after.txt")).toBe("still loads");
		},
	);

	test("#865: a row does not create a file through a dangling link into uploads", async () => {
		await fs.symlink("/home/user/uploads/new.txt", "/home/user/latest");
		insertFile(db, "/home/user/latest", "bob's");
		await hydrateWorkspace(fs, db);
		expect(await fs.exists("/home/user/uploads/new.txt")).toBe(false);
	});

	test("#865: an upload is not written into a shared file its path links to", async () => {
		await fs.writeFile("/home/user/shared.txt", "shared");
		await fs.symlink("/home/user/shared.txt", UPLOAD);
		insertFile(db, UPLOAD, "alice's");
		await hydrateWorkspace(fs, db);
		expect(await fs.readFile("/home/user/shared.txt")).toBe("shared");
	});

	test("a row still loads through a link to a shared file", async () => {
		await fs.writeFile("/home/user/v1.txt", "old");
		await fs.symlink("v1.txt", "/home/user/current");
		insertFile(db, "/home/user/current", "new");
		await hydrateWorkspace(fs, db);
		expect(await fs.readFile("/home/user/v1.txt")).toBe("new");
		expect((await fs.lstat("/home/user/current")).isSymbolicLink).toBe(true);
	});
});

describe("rehydrateWorkspaceIncremental", () => {
	let db: Database;
	let fs: MountableFs;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		fs = new MountableFs({ base: new InMemoryFs() });
	});

	function insertFileAt(
		database: Database,
		path: string,
		content: string,
		modifiedAt: string,
		opts: { deleted?: number; isBinary?: number } = {},
	) {
		insertRow(
			database,
			"files",
			{
				id: path,
				path,
				content,
				deleted: opts.deleted ?? 0,
				is_binary: opts.isBinary ?? 0,
				size_bytes: Buffer.byteLength(content),
				created_at: modifiedAt,
				modified_at: modifiedAt,
			},
			"test-site",
		);
	}

	test("restores a text file whose modified_at is past the cursor", async () => {
		const cursor = "2026-06-14T00:00:00.000Z";
		insertFileAt(
			db,
			"/home/user/uploads/notes.txt",
			"hello after boot",
			"2026-06-14T01:00:00.000Z",
		);

		await rehydrateWorkspaceIncremental(fs, db, cursor);

		expect(await fs.readFile("/home/user/uploads/notes.txt")).toBe("hello after boot");
		expect((await fs.stat("/home/user/uploads/notes.txt")).mtime.toISOString()).toBe(
			"2026-06-14T01:00:00.000Z",
		);
	});

	test("does NOT restore a file modified at or before the cursor", async () => {
		const cursor = "2026-06-14T02:00:00.000Z";
		// Modified strictly before the cursor — already loaded by the prior hydration.
		insertFileAt(db, "/home/user/uploads/old.txt", "stale", "2026-06-14T01:00:00.000Z");

		await rehydrateWorkspaceIncremental(fs, db, cursor);

		try {
			await fs.readFile("/home/user/uploads/old.txt");
			expect.unreachable("File at/below cursor should not be re-hydrated");
		} catch (_error) {
			// Expected: below the cursor, not pulled
		}
	});

	test("decodes is_binary=1 content from base64 into exact VFS bytes", async () => {
		const cursor = "2026-06-14T00:00:00.000Z";
		// A PNG magic-byte header: bytes that are NOT valid UTF-8 text.
		const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
		const base64 = bytes.toString("base64");
		insertFileAt(db, "/home/user/uploads/img.png", base64, "2026-06-14T01:00:00.000Z", {
			isBinary: 1,
		});

		await rehydrateWorkspaceIncremental(fs, db, cursor);

		// The VFS holds the raw bytes as a latin1 binary string — round-tripping
		// it back through Buffer must reproduce the original bytes, NOT the base64.
		const buffer = await fs.readFileBuffer("/home/user/uploads/img.png");
		expect(Buffer.from(buffer).equals(bytes)).toBe(true);
		expect(await fs.readFileBytes("/home/user/uploads/img.png")).toBe(bytes.toString("latin1"));
	});

	test("excludes /mnt/ overlay paths and soft-deleted rows", async () => {
		const cursor = "2026-06-14T00:00:00.000Z";
		insertFileAt(db, "/mnt/peer/file.txt", "remote", "2026-06-14T01:00:00.000Z");
		insertFileAt(db, "/home/user/uploads/gone.txt", "deleted", "2026-06-14T01:00:00.000Z", {
			deleted: 1,
		});

		await rehydrateWorkspaceIncremental(fs, db, cursor);

		for (const path of ["/mnt/peer/file.txt", "/home/user/uploads/gone.txt"]) {
			try {
				await fs.readFile(path);
				expect.unreachable(`${path} should not be re-hydrated`);
			} catch (_error) {
				// Expected
			}
		}
	});

	test("returns a cursor that suppresses re-pulling already-hydrated files", async () => {
		insertFileAt(db, "/home/user/uploads/once.txt", "first", "2026-06-14T01:00:00.000Z");

		const nextCursor = await rehydrateWorkspaceIncremental(fs, db, "");
		expect(typeof nextCursor).toBe("string");
		expect(nextCursor > "2026-06-14T01:00:00.000Z").toBe(true);

		// Overwrite the VFS copy with a sentinel, then re-run with the returned
		// cursor. The row's modified_at is below the advanced cursor, so it must
		// NOT be re-pulled — the sentinel survives.
		await fs.writeFile("/home/user/uploads/once.txt", "edited-in-vfs");
		await rehydrateWorkspaceIncremental(fs, db, nextCursor);

		expect(await fs.readFile("/home/user/uploads/once.txt")).toBe("edited-in-vfs");
	});
});

describe("createVfsRehydrator", () => {
	let db: Database;
	let fs: MountableFs;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		fs = new MountableFs({ base: new InMemoryFs() });
	});

	function insertFileAt(path: string, content: string, modifiedAt: string) {
		insertRow(
			db,
			"files",
			{
				id: path,
				path,
				content,
				deleted: 0,
				is_binary: 0,
				size_bytes: Buffer.byteLength(content),
				created_at: modifiedAt,
				modified_at: modifiedAt,
			},
			"test-site",
		);
	}

	test("pulls a row written after the seed cursor, then advances so it is not re-pulled", async () => {
		// Seed cursor in the past so the post-boot upload is past it.
		const rehydrate = createVfsRehydrator(fs, db, "2026-06-14T00:00:00.000Z");
		insertFileAt("/home/user/uploads/upload.txt", "post-boot content", "2026-06-14T01:00:00.000Z");

		await rehydrate();
		expect(await fs.readFile("/home/user/uploads/upload.txt")).toBe("post-boot content");

		// The closure must have advanced its own cursor past the row's modified_at:
		// a local VFS edit survives the next pass instead of being clobbered by a re-pull.
		await fs.writeFile("/home/user/uploads/upload.txt", "edited-in-vfs");
		await rehydrate();
		expect(await fs.readFile("/home/user/uploads/upload.txt")).toBe("edited-in-vfs");
	});

	test("pulls a row that arrives between calls", async () => {
		const rehydrate = createVfsRehydrator(fs, db, "2026-06-14T00:00:00.000Z");

		// First pass: nothing newer than the seed.
		await rehydrate();

		// A row arrives after the first pass advanced the cursor to wall-clock now.
		// A far-future modified_at is unambiguously past that cursor under the
		// strict-`>` semantics, so it must reach the VFS on the next pass without
		// depending on sub-millisecond timing between the call and the insert.
		insertFileAt("/home/user/uploads/late.txt", "arrived later", "2099-01-01T00:00:00.000Z");
		await rehydrate();
		expect(await fs.readFile("/home/user/uploads/late.txt")).toBe("arrived later");
	});
});

describe("ClusterFsResult mutation version + memoized snapshot", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	function makeResult() {
		return createClusterFs({ hostName: "localhost", syncEnabled: false, db, siteId: "test-site" });
	}

	/** Count raw reads that reach the MountableFs (the snapshot's only read path). */
	function countReads(result: ReturnType<typeof makeResult>): { count: number } {
		const counter = { count: 0 };
		const original = result.fs.readFileBuffer.bind(result.fs);
		result.fs.readFileBuffer = async (...args: Parameters<typeof original>) => {
			counter.count++;
			return original(...args);
		};
		return counter;
	}

	function homeUserFs(result: ReturnType<typeof makeResult>): InMemoryFs {
		const mount = result.fs.getMounts().find((m) => m.mountPoint === "/home/user");
		return mount?.filesystem as InMemoryFs;
	}

	test("the instrumented mutator list covers every InMemoryFs prototype method", () => {
		// A new InMemoryFs method must be classified here AND (if it can change
		// stored entries) added to IN_MEMORY_FS_MUTATORS in cluster-fs.ts.
		const readOnly = [
			"readFile",
			"readFileBytes",
			"readFileBuffer",
			"exists",
			"stat",
			"lstat",
			"readdir",
			"readdirWithFileTypes",
			"readlink",
			"realpath",
			"resolveLinks",
			"getAllPaths",
			"resolvePath",
			"assertChangeable", // private delete-only check
			"assertTreeFits", // private delete-only check
			"resolve", // private symlink resolution
			"existing", // private lookup
			"fileNode", // private lookup
			"listDir", // private directory listing
			"newDir", // private node constructor
			"subtree", // private traversal
			// Private helpers below write the node map, but are only reached
			// through the wrapped mutators.
			"putFile",
			"ensureParentDirs",
			"setNode",
			"unlinkNode",
			"deleteTree",
			"clearDestination",
			"copyTree",
		];
		const mutators = [
			"writeFile",
			"writeFileSync",
			"seedFileSync",
			"appendFile",
			"mkdir",
			"mkdirSync",
			"rm",
			"cp",
			"mv",
			"chmod",
			"symlink",
			"link",
			"utimes",
		];
		const methods = Object.getOwnPropertyNames(InMemoryFs.prototype).filter(
			(n) => n !== "constructor",
		);
		expect([...methods].sort()).toEqual([...readOnly, ...mutators].sort());

		// Every mutator is shadowed by an own-property wrapper on both instances.
		const result = makeResult();
		const base = (result.fs as unknown as { base: InMemoryFs }).base;
		for (const fsInstance of [base, homeUserFs(result)]) {
			for (const name of mutators) {
				expect(Object.hasOwn(fsInstance, name)).toBe(true);
			}
			for (const name of readOnly) {
				expect(Object.hasOwn(fsInstance, name)).toBe(false);
			}
		}
	});

	test("reads never advance the version", async () => {
		const result = makeResult();
		await result.fs.writeFile("/home/user/a.txt", "a");
		const v = result.getMutationVersion();
		await result.fs.readFile("/home/user/a.txt");
		await result.fs.stat("/home/user/a.txt");
		await result.fs.exists("/home/user/a.txt");
		await result.fs.readdir("/home/user");
		result.getInMemoryPaths();
		await result.snapshot();
		await result.snapshot();
		expect(result.getMutationVersion()).toBe(v);
	});

	test("repeat snapshots at an unchanged version skip every read", async () => {
		const result = makeResult();
		await result.fs.writeFile("/home/user/a.txt", "a");
		await result.fs.writeFile("/tmp/b.txt", "b");
		const reads = countReads(result);

		const first = await result.snapshot();
		const readsAfterFirst = reads.count;
		expect(readsAfterFirst).toBeGreaterThan(0);
		expect(first.version).toBe(result.getMutationVersion());

		for (let i = 0; i < 5; i++) {
			const again = await result.snapshot();
			expect(again.version).toBe(first.version);
			expect(again.hashes).toEqual(first.hashes);
		}
		expect(reads.count).toBe(readsAfterFirst);
	});

	test("snapshot returns a defensive copy of the cached map", async () => {
		const result = makeResult();
		await result.fs.writeFile("/home/user/a.txt", "a");
		const first = await result.snapshot();
		const expected = new Map(first.hashes);
		first.hashes.set("/home/user/a.txt", "tampered");
		first.hashes.set("/home/user/ghost.txt", "ghost");
		const second = await result.snapshot();
		expect(second.hashes).toEqual(expected);
		second.hashes.clear();
		expect((await result.snapshot()).hashes).toEqual(expected);
	});

	test("cached snapshot matches a from-scratch snapshotWorkspace", async () => {
		const result = makeResult();
		await result.fs.writeFile("/home/user/a.txt", "a");
		await result.fs.writeFile("/workspace/x.ts", "x");
		await result.snapshot();
		const cached = await result.snapshot();
		const fresh = await snapshotWorkspace(result.fs, { paths: result.getInMemoryPaths() });
		expect(cached.hashes).toEqual(fresh);
	});

	test("every async mutator through the MountableFs advances the version", async () => {
		const result = makeResult();
		await result.fs.writeFile("/home/user/seed.txt", "seed");
		const ops: Array<[string, () => Promise<unknown>]> = [
			["writeFile", () => result.fs.writeFile("/home/user/w.txt", "w")],
			["appendFile", () => result.fs.appendFile("/home/user/w.txt", "+")],
			["mkdir", () => result.fs.mkdir("/home/user/dir", { recursive: true })],
			["cp", () => result.fs.cp("/home/user/w.txt", "/home/user/dir/c.txt")],
			["mv", () => result.fs.mv("/home/user/dir/c.txt", "/home/user/dir/m.txt")],
			["chmod", () => result.fs.chmod("/home/user/w.txt", 0o600)],
			["symlink", () => result.fs.symlink("/home/user/w.txt", "/home/user/s")],
			["link", () => result.fs.link("/home/user/w.txt", "/home/user/h.txt")],
			["utimes", () => result.fs.utimes("/home/user/w.txt", new Date(0), new Date(0))],
			["rm", () => result.fs.rm("/home/user/dir", { recursive: true })],
			["base writeFile", () => result.fs.writeFile("/tmp/t.txt", "t")],
			["base rm", () => result.fs.rm("/tmp/t.txt")],
			["cross-mount cp", () => result.fs.cp("/home/user/seed.txt", "/tmp/seed.txt")],
			["cross-mount mv", () => result.fs.mv("/tmp/seed.txt", "/home/user/back.txt")],
		];
		for (const [name, op] of ops) {
			const before = result.getMutationVersion();
			await op();
			expect({ name, advanced: result.getMutationVersion() > before }).toEqual({
				name,
				advanced: true,
			});
		}
	});

	test("synchronous InMemoryFs mutators advance the version", () => {
		const result = makeResult();
		const home = homeUserFs(result);
		let v = result.getMutationVersion();
		home.writeFileSync("/sync.txt", "s");
		expect(result.getMutationVersion()).toBeGreaterThan(v);
		v = result.getMutationVersion();
		home.mkdirSync("/sync-dir");
		expect(result.getMutationVersion()).toBeGreaterThan(v);
	});

	test("a failing mutation still advances the version", async () => {
		const result = makeResult();
		const v = result.getMutationVersion();
		await expect(result.fs.rm("/home/user/missing.txt")).rejects.toThrow();
		expect(result.getMutationVersion()).toBeGreaterThan(v);
	});

	test("mount and unmount advance the version", () => {
		const result = makeResult();
		let v = result.getMutationVersion();
		result.fs.mount("/mnt/extra", new InMemoryFs());
		expect(result.getMutationVersion()).toBeGreaterThan(v);
		v = result.getMutationVersion();
		result.fs.unmount("/mnt/extra");
		expect(result.getMutationVersion()).toBeGreaterThan(v);
	});

	test("a write invalidates the cache and the next snapshot carries the new hash", async () => {
		const result = makeResult();
		await result.fs.writeFile("/home/user/a.txt", "one");
		const first = await result.snapshot();
		const reads = countReads(result);
		await result.fs.writeFile("/home/user/a.txt", "two");
		const second = await result.snapshot();
		expect(reads.count).toBeGreaterThan(0);
		expect(second.version).toBeGreaterThan(first.version);
		expect(second.hashes.get("/home/user/a.txt")).not.toBe(first.hashes.get("/home/user/a.txt"));
		expect(diffWorkspace(first.hashes, second.hashes)).toEqual([
			{ path: "/home/user/a.txt", operation: "modified" },
		]);
	});

	test("a snapshot that races a mutation is never cached", async () => {
		const result = makeResult();
		await result.fs.writeFile("/home/user/a.txt", "a");
		await result.fs.writeFile("/home/user/b.txt", "b");
		const original = result.fs.readFileBuffer.bind(result.fs);
		let injected = false;
		result.fs.readFileBuffer = async (...args: Parameters<typeof original>) => {
			if (!injected) {
				injected = true;
				await result.fs.writeFile("/home/user/b.txt", "raced");
			}
			return original(...args);
		};
		const torn = await result.snapshot();
		expect(torn.version).toBeLessThan(result.getMutationVersion());

		const reads = countReads(result);
		const next = await result.snapshot();
		expect(reads.count).toBeGreaterThan(0);
		expect(next.version).toBe(result.getMutationVersion());
		const fresh = await snapshotWorkspace(result.fs, { paths: result.getInMemoryPaths() });
		expect(next.hashes).toEqual(fresh);
	});

	test("rehydrateWorkspaceIncremental advances the version only when rows arrive", async () => {
		const result = makeResult();
		await result.snapshot();
		const v = result.getMutationVersion();
		await rehydrateWorkspaceIncremental(result.fs, db, "2000-01-01T00:00:00.000Z");
		expect(result.getMutationVersion()).toBe(v);

		insertRow(
			db,
			"files",
			{
				id: "/home/user/upload.txt",
				path: "/home/user/upload.txt",
				content: "uploaded",
				deleted: 0,
				is_binary: 0,
				size_bytes: 8,
				created_at: "2001-01-01T00:00:00.000Z",
				modified_at: "2001-01-01T00:00:00.000Z",
			},
			"test-site",
		);
		await rehydrateWorkspaceIncremental(result.fs, db, "2000-01-01T00:00:00.000Z");
		expect(result.getMutationVersion()).toBeGreaterThan(v);
		const snap = await result.snapshot();
		expect(snap.hashes.has("/home/user/upload.txt")).toBe(true);
	});

	test("hydrateWorkspace advances the version", async () => {
		const result = makeResult();
		insertRow(
			db,
			"files",
			{
				id: "/home/user/h.txt",
				path: "/home/user/h.txt",
				content: "h",
				deleted: 0,
				is_binary: 0,
				size_bytes: 1,
				created_at: "2001-01-01T00:00:00.000Z",
				modified_at: "2001-01-01T00:00:00.000Z",
			},
			"test-site",
		);
		const v = result.getMutationVersion();
		await hydrateWorkspace(result.fs, db);
		expect(result.getMutationVersion()).toBeGreaterThan(v);
	});
});

describe.skipIf(!hostSupported)("ClusterFsResult mutation version under the unkernel shell", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	test("shell redirections and file commands advance the version and persist exactly", async () => {
		const result = createClusterFs({
			hostName: "localhost",
			syncEnabled: false,
			db,
			siteId: "test-site",
		});
		const sandbox = await createSandbox({ clusterFs: result.fs });
		const eventBus = new TypedEventEmitter();

		let pre = await result.snapshot();
		const step = async (cmd: string) => {
			const before = result.getMutationVersion();
			const out = await sandbox.executor.exec(cmd);
			expect({ cmd, exitCode: out.exitCode, stderr: out.stderr }).toEqual({
				cmd,
				exitCode: 0,
				stderr: "",
			});
			expect({ cmd, advanced: result.getMutationVersion() > before }).toEqual({
				cmd,
				advanced: true,
			});
			const post = await result.snapshot();
			expect(post.hashes).toEqual(
				await snapshotWorkspace(result.fs, { paths: result.getInMemoryPaths() }),
			);
			const persisted = await persistWorkspaceChanges(
				db,
				"test-site",
				pre.hashes,
				post.hashes,
				eventBus,
				undefined,
				result.fs,
			);
			expect(persisted.ok).toBe(true);
			pre = post;
		};
		const row = (path: string) =>
			db.query("SELECT content, deleted FROM files WHERE path = ?").get(path) as {
				content: string;
				deleted: number;
			} | null;

		await step("echo hello > /home/user/from-bash.txt");
		expect(row("/home/user/from-bash.txt")).toEqual({ content: "hello\n", deleted: 0 });

		await step("echo more >> /home/user/from-bash.txt");
		expect(row("/home/user/from-bash.txt")?.content).toBe("hello\nmore\n");

		await step("cp /home/user/from-bash.txt /home/user/copy.txt");
		expect(row("/home/user/copy.txt")?.content).toBe("hello\nmore\n");

		await step("mv /home/user/copy.txt /home/user/moved.txt");
		expect(row("/home/user/moved.txt")?.content).toBe("hello\nmore\n");
		expect(row("/home/user/copy.txt")?.deleted).toBe(1);

		await step("sed -i 's/hello/bye/' /home/user/moved.txt");
		expect(row("/home/user/moved.txt")?.content).toBe("bye\nmore\n");

		await step("mkdir -p /home/user/d && touch /home/user/d/t.txt");
		expect(row("/home/user/d/t.txt")).toEqual({ content: "", deleted: 0 });

		await step("rm /home/user/from-bash.txt");
		expect(row("/home/user/from-bash.txt")?.deleted).toBe(1);

		// A read-only command leaves the version (and therefore the cache) alone.
		const v = result.getMutationVersion();
		const cat = await sandbox.executor.exec("cat /home/user/moved.txt && ls /home/user");
		expect(cat.exitCode).toBe(0);
		expect(result.getMutationVersion()).toBe(v);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
	applySchema,
	findFileByPathActive,
	insertRow,
	listWorkspaceFiles,
	softDelete,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { MemoryFs } from "unkernel";
import {
	createClusterFs,
	diffWorkspace,
	hydrateWorkspace,
	rehydrateWorkspaceIncremental,
	snapshotWorkspace,
} from "../cluster-fs";
import { persistWorkspaceChanges } from "../fs-persist";
import { checkUnkernelSupport, createUnkernelExecutor } from "../unkernel/executor";
import { createUnkernelPtySession, type PtyKernelModule } from "../unkernel/pty-session";

const ROOT = "/home/user/.refusal-captures";
const CAPTURE = `${ROOT}/site/0000000000001-a.body`;
const hostSupported = checkUnkernelSupport().supported;
const dbs: Database[] = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.close();
});
function fixture() {
	const db = new Database(":memory:");
	applySchema(db);
	dbs.push(db);
	const fs = createClusterFs({ hostName: "test", syncEnabled: true });
	const events = new TypedEventEmitter();
	const put = (path: string, content: string) =>
		insertRow(
			db,
			"files",
			{
				id: path,
				path,
				content,
				size_bytes: Buffer.byteLength(content),
				is_binary: 0,
				created_at: "2000-01-01T00:00:00.000Z",
				modified_at: "2000-01-01T00:00:00.000Z",
			},
			"peer",
		);
	const loop = async () => {
		await hydrateWorkspace(fs, db);
		let baseline = await snapshotWorkspace(fs);
		return async () => {
			const after = await snapshotWorkspace(fs);
			const result = await persistWorkspaceChanges(
				db,
				"site",
				baseline,
				after,
				events,
				undefined,
				fs,
			);
			baseline = after;
			return result;
		};
	};
	const stored = (path: string) => findFileByPathActive(db, path)?.content ?? null;
	return { db, fs, put, loop, stored };
}

/** The errno code `operation` failed with, or `null` when it succeeded. */
async function failure(operation: () => unknown): Promise<string | null> {
	try {
		await operation();
		return null;
	} catch (error) {
		return (error as { code?: string }).code ?? String(error);
	}
}

test("a second loop hydrating over 50 MiB of captures cannot discard the first loop's edits", async () => {
	const { fs, put, loop, stored } = fixture();
	const saveA = await loop();
	const body = "x".repeat(1024 * 1024);
	// Multiple origins can exceed the per-origin retention count.
	for (let i = 0; i < 51; i++) put(`${ROOT}/site-${i}/0000000000001-a.body`, body);
	const saveB = await loop();
	await fs.writeFile("/home/user/own.txt", "keep me");
	await saveB();
	await fs.writeFile("/home/user/own.txt", "keep my next edit");
	const saved = await saveA();
	expect(stored("/home/user/own.txt")).toBe("keep my next edit");
	expect(saved.ok).toBe(true);
	expect((await saveA()).ok).toBe(true);
}, 30_000);

test("a late baseline cannot resurrect a capture tombstoned by a peer", async () => {
	const { db, fs, put, loop, stored } = fixture();
	const saveA = await loop();
	put(CAPTURE, "private");
	const saveB = await loop();
	softDelete(db, "files", CAPTURE, "peer");
	// The peer deletion has reached the DB but live cleanup has not run yet.
	await saveA();
	await saveB();
	expect(stored(CAPTURE)).toBeNull();
	expect(await fs.readFile(CAPTURE)).toBe("private");
});

test("capture creates and modifications are ignored, deletes retained, and sibling names ordinary", () => {
	expect(diffWorkspace(new Map(), new Map([[CAPTURE, "new"]]))).toEqual([]);
	expect(diffWorkspace(new Map([[CAPTURE, "old"]]), new Map([[CAPTURE, "new"]]))).toEqual([]);
	expect(diffWorkspace(new Map([[CAPTURE, "old"]]), new Map())).toEqual([
		{ path: CAPTURE, operation: "deleted" },
	]);
	expect(diffWorkspace(new Map(), new Map([[`${ROOT}-notes/a`, "new"]]))).toHaveLength(1);
});

describe("review scenarios", () => {
	test("editing a file and moving it into the capture root in one run keeps the stored copy", async () => {
		const { fs, put, loop, stored } = fixture();
		const source = "/home/user/notes.txt";
		put(source, "original");
		const save = await loop();
		await fs.writeFile(source, "edited");
		const code = await failure(() => fs.mv(source, `${ROOT}/site/notes.txt`));
		await save();
		expect(stored(source)).toBe("edited");
		expect(code).toBe("EROFS");
	});

	test("copying a file into the capture root, then moving it there in a later run, keeps the stored copy", async () => {
		const { fs, put, loop, stored } = fixture();
		const source = "/home/user/notes.txt";
		const dest = `${ROOT}/site/notes.txt`;
		put(source, "original");
		const save = await loop();
		const copied = await failure(() => fs.cp(source, dest));
		await save();
		const moved = await failure(() => fs.mv(source, dest));
		await save();
		expect(stored(source)).toBe("original");
		expect([copied, moved]).toEqual(["EROFS", "EROFS"]);
	});

	test("a capture cannot be renamed, so deleting what is listed deletes what is stored", async () => {
		const { fs, put, loop, stored } = fixture();
		put(CAPTURE, "private");
		const save = await loop();
		await failure(() => fs.mv(CAPTURE, `${ROOT}/site/renamed.body`));
		await save();
		for (const name of await fs.readdir(`${ROOT}/site`)) await fs.rm(`${ROOT}/site/${name}`);
		await save();
		expect(await fs.readdir(`${ROOT}/site`)).toEqual([]);
		expect(stored(CAPTURE)).toBeNull();
	});

	test("deleting a capture is stored while another loop hydrates one with identical bytes", async () => {
		const { fs, put, loop, stored } = fixture();
		const twin = `${ROOT}/peer/0000000000002-b.body`;
		put(CAPTURE, "same bytes");
		const save = await loop();
		await fs.rm(CAPTURE);
		put(twin, "same bytes");
		await loop();
		// The other loop's hydration must not bring the deleted capture back either.
		expect(await fs.exists(CAPTURE)).toBe(false);
		await save();
		expect(stored(CAPTURE)).toBeNull();
		expect(stored(twin)).toBe("same bytes");
	});
});

describe("the live VFS", () => {
	for (const populated of [false, true]) {
		test(`the root cannot be replaced by a file, symlink or directory (${populated ? "after removing captures" : "never created"})`, async () => {
			const { fs, put, loop } = fixture();
			if (populated) put(CAPTURE, "private");
			await loop();
			await fs.rm(ROOT, { recursive: true, force: true });
			await fs.writeFile("/home/user/file", "x");
			await fs.mkdir("/home/user/dir/site", { recursive: true });
			await fs.symlink("/tmp", "/home/user/link");
			await fs.writeFile("/tmp/file", "x");
			const attempts = {
				write: () => fs.writeFile(ROOT, "x"),
				writeSync: () => fs.writeFileSync(ROOT, "x"),
				append: () => fs.appendFile(ROOT, "x"),
				symlink: () => fs.symlink("/tmp", ROOT),
				link: () => fs.link("/home/user/file", ROOT),
				mkdir: () => fs.mkdir(ROOT),
				mkdirSync: () => fs.mkdirSync(ROOT, { recursive: true }),
				moveFile: () => fs.mv("/home/user/file", ROOT),
				moveLink: () => fs.mv("/home/user/link", ROOT),
				moveDirectory: () => fs.mv("/home/user/dir", ROOT),
				copyDirectory: () => fs.cp("/home/user/dir", ROOT, { recursive: true }),
				moveAcrossMounts: () => fs.mv("/tmp/file", ROOT),
			};
			for (const [name, attempt] of Object.entries(attempts)) {
				expect({ name, code: await failure(attempt) }).toEqual({ name, code: "EROFS" });
			}
			expect(await fs.exists(ROOT)).toBe(false);
		});
	}

	test("captures cannot be written, renamed, linked or replaced, by any path that reaches them", async () => {
		const { fs, put, loop } = fixture();
		put(CAPTURE, "private");
		await loop();
		await fs.writeFile("/home/user/file", "x");
		await fs.symlink(ROOT, "/home/user/alias");
		await fs.symlink("/nowhere", "/tmp/link");
		const aliased = CAPTURE.replace(ROOT, "/home/user/alias");
		const added = `${ROOT}/site/new`;
		const attempts = {
			write: () => fs.writeFile(CAPTURE, "x"),
			writeSync: () => fs.writeFileSync(CAPTURE, "x"),
			append: () => fs.appendFile(CAPTURE, "x"),
			create: () => fs.writeFile(added, "x"),
			writeThroughLink: () => fs.writeFile(aliased, "x"),
			createThroughLink: () => fs.writeFile("/home/user/alias/site/new", "x"),
			dotted: () => fs.writeFile(`/home/user/x/../.refusal-captures/site/new`, "x"),
			mkdir: () => fs.mkdir(`${ROOT}/other`),
			chmod: () => fs.chmod(CAPTURE, 0o777),
			utimes: () => fs.utimes(CAPTURE, new Date(0), new Date(0)),
			symlinkIn: () => fs.symlink("/tmp", added),
			linkIn: () => fs.link("/home/user/file", added),
			// A hard link outside the root would share the capture's bytes.
			linkOut: () => fs.link(CAPTURE, "/home/user/hardlink"),
			copyIn: () => fs.cp("/home/user/file", added),
			copyOver: () => fs.cp("/home/user/file", CAPTURE),
			moveIn: () => fs.mv("/home/user/file", added),
			moveOver: () => fs.mv("/home/user/file", CAPTURE),
			moveWithin: () => fs.mv(CAPTURE, added),
			moveOut: () => fs.mv(CAPTURE, "/home/user/moved"),
			moveRoot: () => fs.mv(ROOT, "/home/user/moved"),
			moveAcrossMounts: () => fs.mv("/tmp/link", CAPTURE),
		};
		for (const [name, attempt] of Object.entries(attempts)) {
			expect({ name, code: await failure(attempt) }).toEqual({ name, code: "EROFS" });
		}
		expect(await fs.readFile(CAPTURE)).toBe("private");
		expect(await fs.readdir(`${ROOT}/site`)).toEqual([CAPTURE.slice(`${ROOT}/site/`.length)]);
		expect(await fs.readFile("/home/user/file")).toBe("x");
		expect(await fs.readlink("/tmp/link")).toBe("/nowhere");
	});

	test("copying a tree that contains the root's name is refused before anything is copied", async () => {
		const { fs } = fixture();
		await fs.writeFile("/home/user/backup/a.txt", "a");
		await fs.writeFile("/home/user/backup/.refusal-captures/site/x", "x");
		expect(await failure(() => fs.cp("/home/user/backup", "/home/user", { recursive: true }))).toBe(
			"EROFS",
		);
		await fs.mkdir("/tmp", { recursive: true });
		await fs.cp("/home/user/backup", "/tmp/backup", { recursive: true });
		expect(await failure(() => fs.cp("/tmp/backup", "/home/user", { recursive: true }))).toBe(
			"EROFS",
		);
		expect(await fs.exists(ROOT)).toBe(false);
	});

	test("moving a capture to /tmp is refused before anything is copied", async () => {
		const { fs, put, loop, stored } = fixture();
		put(CAPTURE, "private");
		const save = await loop();
		await fs.mkdir("/tmp", { recursive: true });
		expect(await failure(() => fs.mv(CAPTURE, "/tmp/moved.body"))).toBe("EROFS");
		expect(await failure(() => fs.mv(ROOT, "/tmp/moved"))).toBe("EROFS");
		expect(await fs.readdir("/tmp")).toEqual([]);
		await save();
		expect(await fs.readFile(CAPTURE)).toBe("private");
		expect(stored(CAPTURE)).toBe("private");
	});

	test("a removal is forgotten once stored, so a later active row loads again", async () => {
		const { db, fs, put, loop, stored } = fixture();
		put(CAPTURE, "private");
		const save = await loop();
		await fs.rm(CAPTURE);
		// Not stored yet: hydration must keep the capture away.
		await loop();
		expect(await fs.exists(CAPTURE)).toBe(false);
		await save();
		expect(stored(CAPTURE)).toBeNull();
		await loop();
		db.run("UPDATE files SET deleted = 0, content = 'restored' WHERE path = ?", [CAPTURE]);
		const saveRestored = await loop();
		expect(await fs.readFile(CAPTURE)).toBe("restored");
		await saveRestored();
		expect(stored(CAPTURE)).toBe("restored");
	});

	test("reading, copying out and deleting work, and the copy is saved as an ordinary file", async () => {
		const { fs, put, loop, stored } = fixture();
		put(CAPTURE, "private");
		const save = await loop();
		await fs.cp(CAPTURE, "/home/user/export");
		await fs.cp(ROOT, "/tmp/all", { recursive: true });
		await fs.writeFile("/home/user/export", "edited copy");
		await fs.rm(CAPTURE);
		await save();
		expect(stored("/home/user/export")).toBe("edited copy");
		expect(await fs.readFile(CAPTURE.replace(ROOT, "/tmp/all"))).toBe("private");
		expect(stored(CAPTURE)).toBeNull();
		await fs.rm(ROOT, { recursive: true });
		expect(await fs.exists(ROOT)).toBe(false);
	});

	test("hydration writes captures at boot and later, with exact bytes and times", async () => {
		const { db, fs, put, loop } = fixture();
		put(CAPTURE, "at boot");
		await loop();
		expect(await fs.readFile(CAPTURE)).toBe("at boot");
		expect((await fs.stat(CAPTURE)).mtime.toISOString()).toBe("2000-01-01T00:00:00.000Z");
		const later = `${ROOT}/peer/0000000000002-b.body`;
		put(later, "later");
		db.run("UPDATE files SET content = 'replaced' WHERE path = ?", [CAPTURE]);
		await rehydrateWorkspaceIncremental(fs, db, "1999-01-01T00:00:00.000Z");
		expect(await fs.readFile(later)).toBe("later");
		expect(await fs.readFile(CAPTURE)).toBe("replaced");
	});

	test("stored rows that are not captures cannot block hydration", async () => {
		const { db, fs, put } = fixture();
		// None of these can be written now; an older version could have stored them.
		put(ROOT, "a file where the root belongs");
		put(`${ROOT}/site`, "a file where a host directory belongs");
		put(CAPTURE, "private");
		put("/home/user/z.txt", "z");
		await hydrateWorkspace(fs, db);
		expect(await fs.readFile(CAPTURE)).toBe("private");
		expect(await fs.readFile("/home/user/z.txt")).toBe("z");
		// A symlink that now leads into the root must not stop other rows loading.
		await fs.symlink(ROOT, "/home/user/alias");
		put("/home/user/alias/a.txt", "peer edit");
		put("/home/user/zz.txt", "zz");
		await rehydrateWorkspaceIncremental(fs, db, "1999-01-01T00:00:00.000Z");
		expect(await fs.readFile("/home/user/zz.txt")).toBe("zz");
		expect(listWorkspaceFiles(db)).toHaveLength(6);
	});
});

describe("the web terminal's guest mount", () => {
	test("refuses writes in the guest, and stores deletions", async () => {
		const { db, fs, put, stored } = fixture();
		put(CAPTURE, "private");
		put("/home/user/a.txt", "a");
		await hydrateWorkspace(fs, db);
		let guest!: MemoryFs;
		let exit!: () => void;
		const exited = new Promise<void>((resolve) => {
			exit = resolve;
		});
		const ended = Promise.withResolvers<{ type: string }>();
		const module = {
			MemoryFs,
			createKernel: async (options: { mounts: Record<string, { fs: MemoryFs }> }) => {
				guest = options.mounts["/home/user"].fs;
				return {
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
					stop: () => exit(),
					exited,
				};
			},
		} as unknown as PtyKernelModule;
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			persistence: { db, siteId: "site" },
			eventBus: new TypedEventEmitter(),
			loadModule: async () => module,
			kernelPath: import.meta.path,
			flushDebounceMs: 60_000,
		});
		const rel = CAPTURE.slice("/home/user".length);
		const write = { read: true, write: true, truncate: false, append: false };
		const read = { ...write, write: false };
		const attempts = {
			open: () => guest.open(rel, write),
			truncate: () => guest.open(rel, { ...read, truncate: true }),
			create: () => guest.create("/.refusal-captures/site/new", 0o644),
			mkdir: () => guest.mkdir("/.refusal-captures/new", 0o755),
			symlink: () => guest.symlink("/.refusal-captures/new", "/tmp"),
			setattr: () => guest.setattr(rel, { size: 0 }),
			handleSetattr: () => guest.open(rel, read).setattr?.({ size: 0 }),
			renameIn: () => guest.rename("/a.txt", "/.refusal-captures/site/new"),
			renameWithin: () => guest.rename(rel, "/.refusal-captures/site/new"),
			renameOut: () => guest.rename(rel, "/moved"),
			renameRoot: () => guest.rename("/.refusal-captures", "/moved"),
		};
		for (const [name, attempt] of Object.entries(attempts)) {
			expect({ name, code: await failure(attempt) }).toEqual({ name, code: "EROFS" });
		}
		expect(new TextDecoder().decode(await guest.open(rel, read).read(0, 100))).toBe("private");
		guest.remove(rel, false);
		await session.flush();
		expect(stored(CAPTURE)).toBeNull();
		expect(stored("/home/user/a.txt")).toBe("a");
		await session.close();
	});
});

describe.skipIf(!hostSupported)("a live guest", () => {
	const script = [
		"cat .refusal-captures/site/*.body > copied.txt",
		"echo changed > a.txt",
		"mv a.txt .refusal-captures/site/a.txt 2>>errors.txt; echo mv-in $? >> codes.txt",
		"echo x > .refusal-captures/site/new; echo create $? >> codes.txt",
		"echo x >> .refusal-captures/site/0000000000001-a.body; echo append $? >> codes.txt",
		"mv .refusal-captures/site/0000000000001-a.body .refusal-captures/site/b 2>>errors.txt; echo mv-within $? >> codes.txt",
		"rm .refusal-captures/site/0000000000001-a.body; echo rm $? >> codes.txt",
		"rm -r .refusal-captures; echo rm-root $? >> codes.txt",
		"ln -s /tmp .refusal-captures 2>>errors.txt; echo ln-root $? >> codes.txt",
		"echo x > .refusal-captures; echo file-root $? >> codes.txt",
	].join("\n");

	async function expectOutcome(fs: ReturnType<typeof fixture>["fs"]) {
		const codes = Object.fromEntries(
			(await fs.readFile("/home/user/codes.txt"))
				.trim()
				.split("\n")
				.map((line) => line.split(" ") as [string, string]),
		);
		for (const refused of ["mv-in", "create", "append", "mv-within", "ln-root", "file-root"]) {
			expect({ refused, code: codes[refused] }).not.toEqual({ refused, code: "0" });
		}
		expect(codes).toMatchObject({ rm: "0", "rm-root": "0" });
		expect(await fs.readFile("/home/user/errors.txt")).toContain("Read-only file system");
		expect(await fs.readFile("/home/user/copied.txt")).toBe("private");
		expect(await fs.readFile("/home/user/a.txt")).toBe("changed\n");
		expect(await fs.exists(ROOT)).toBe(false);
	}

	test("bms_bash sees the refusals and its other changes are saved", async () => {
		const { fs, put, loop, stored } = fixture();
		put(CAPTURE, "private");
		put("/home/user/a.txt", "a");
		const save = await loop();
		const executor = createUnkernelExecutor({ clusterFs: fs });
		try {
			const result = await executor.exec(script);
			expect(result.stderr).toContain("Read-only file system");
			await expectOutcome(fs);
			await save();
			expect(stored("/home/user/a.txt")).toBe("changed\n");
			expect(stored(CAPTURE)).toBeNull();
			// The warm VM keeps working and receives captures hydrated later.
			put(`${ROOT}/peer/0000000000002-b.body`, "second");
			await loop();
			const next = await executor.exec("cat .refusal-captures/peer/*; ls -A .refusal-captures");
			expect(next.stdout).toBe("secondpeer\n");
		} finally {
			await executor.dispose();
		}
	}, 60_000);

	test("a web terminal sees the refusals and its other changes are saved", async () => {
		const { db, fs, put, stored } = fixture();
		put(CAPTURE, "private");
		put("/home/user/a.txt", "a");
		put("/home/user/script.sh", script);
		await hydrateWorkspace(fs, db);
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			persistence: { db, siteId: "site" },
			eventBus: new TypedEventEmitter(),
			shell: "sh",
			args: ["script.sh"],
		});
		// An unread terminal never reports its end.
		await Promise.all([session.output.pipeTo(new WritableStream()), session.ended]);
		await expectOutcome(fs);
		expect(stored("/home/user/a.txt")).toBe("changed\n");
		expect(stored(CAPTURE)).toBeNull();
	}, 60_000);
});

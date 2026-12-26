import Database from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { MemoryFs } from "unkernel";
import { createClusterFs, createVfsRehydrator, snapshotWorkspace } from "../cluster-fs";
import { saveWorkspaceEdits } from "../fs-persist";
import { clampPtySize, spawnGuestPty, UNKERNEL_PTY_TERM } from "../unkernel/executor";
import { createUnkernelPtySession, type PtyKernelModule } from "../unkernel/pty-session";
import { unsavedEditsOf } from "../unsaved-edits";

// Any existing file: the kernel module is faked, so only readFileSync must succeed.
const FAKE_KERNEL_PATH = import.meta.path;

type End = { type: string; code?: number; signal?: number };
type Listener = (change: { type: string; path: string; to?: string }) => void;

/** A real MemoryFs whose guest-side writes are simulated and reported to onChange. */
class FakeGuestFs extends MemoryFs {
	private listeners = new Set<Listener>();
	override onChange(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	guestWrite(path: string, text: string): void {
		this.writeFile(path, new TextEncoder().encode(text));
		for (const l of this.listeners) l({ type: "write", path });
	}
	guestRemove(path: string): void {
		this.rm(path, { force: true });
		for (const l of this.listeners) l({ type: "remove", path });
	}
	get listenerCount(): number {
		return this.listeners.size;
	}
}

function fakePty() {
	let endIt!: (e: End) => void;
	const ended = new Promise<End>((r) => {
		endIt = r;
	});
	const writes: Array<string | Uint8Array> = [];
	const resizes: Array<[number, number]> = [];
	const kills: Array<string | undefined> = [];
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const output = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
		},
	});
	const pty = {
		pid: 42,
		cols: 80,
		rows: 24,
		output,
		write: async (d: string | Uint8Array) => {
			writes.push(d);
		},
		resize: (c: number, r: number) => {
			resizes.push([c, r]);
		},
		kill: (s?: string) => {
			kills.push(s);
			endIt({ type: "signal", signal: 1 });
		},
		close: async () => endIt({ type: "closed" }),
		ended,
	};
	return {
		pty,
		writes,
		resizes,
		kills,
		end: endIt,
		emit: (t: string) => controller.enqueue(new TextEncoder().encode(t)),
	};
}

function harness(opts: { bootError?: Error; spawnError?: Error } = {}) {
	const state = {
		guest: null as FakeGuestFs | null,
		bootOptions: null as Record<string, unknown> | null,
		spawnArgs: null as unknown,
		stops: 0,
		syncs: 0,
		execs: [] as unknown[],
	};
	const pty = fakePty();
	let exit!: () => void;
	const exited = new Promise<void>((r) => {
		exit = r;
	});
	const mod: PtyKernelModule = {
		MemoryFs: class extends FakeGuestFs {
			constructor() {
				super();
				state.guest = this;
			}
		},
		createKernel: async (o) => {
			state.bootOptions = o;
			if (opts.bootError) throw opts.bootError;
			return {
				spawn: async (file, args, so) => {
					state.spawnArgs = { file, args, so };
					if (opts.spawnError) throw opts.spawnError;
					return pty.pty;
				},
				stop: () => {
					state.stops++;
					exit();
				},
				sync: async () => {
					state.syncs++;
				},
				exited,
				exec: async (...a: unknown[]) => {
					state.execs.push(a);
					return {};
				},
			};
		},
	};
	return { state, pty, loadModule: async () => mod };
}

function makeDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

describe("clampPtySize", () => {
	test("clamps and truncates", () => {
		expect(clampPtySize(0, 0)).toEqual({ cols: 1, rows: 1 });
		expect(clampPtySize(5000, 9000)).toEqual({ cols: 1000, rows: 500 });
		expect(clampPtySize(100.7, 30.2)).toEqual({ cols: 100, rows: 30 });
		expect(clampPtySize(Number.NaN, Number.POSITIVE_INFINITY)).toEqual({ cols: 80, rows: 24 });
	});
});

describe("spawnGuestPty (#613)", () => {
	test("spawns on a pty with xterm-256color and maps the lifecycle", async () => {
		const fake = fakePty();
		let seen: unknown;
		const handle = await spawnGuestPty(
			{
				spawn: async (file, args, opts) => {
					seen = { file, args, opts };
					return fake.pty;
				},
			},
			undefined,
			undefined,
			{ cols: 120, rows: 40, env: { A: "1" } },
		);
		expect(seen).toEqual({
			file: undefined,
			args: undefined,
			opts: {
				pty: true,
				cols: 120,
				rows: 40,
				term: UNKERNEL_PTY_TERM,
				cwd: "/home/user",
				env: { A: "1" },
			},
		});
		await handle.write("ls\r");
		expect(fake.writes).toEqual(["ls\r"]);
		handle.resize(100, 30);
		handle.resize(100, 30);
		expect(fake.resizes).toEqual([[100, 30]]);
		expect(handle.cols).toBe(100);
		expect(handle.rows).toBe(30);
		fake.end({ type: "exit", code: 2 });
		expect(await handle.ended).toEqual({ kind: "exit", exitCode: 2 });
	});

	test("a rejected ended maps to lost", async () => {
		const fake = fakePty();
		const pty = { ...fake.pty, ended: Promise.reject(new Error("EPROTO")) };
		const handle = await spawnGuestPty({ spawn: async () => pty }, "sh", [], {});
		expect(await handle.ended).toEqual({ kind: "lost", exitCode: null, message: "EPROTO" });
	});
});

describe("createUnkernelPtySession (#613)", () => {
	test("boots its own VM with /home/user staged and starts a pty shell", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/a.txt", "hello");
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			cols: 90,
			rows: 20,
		});
		expect(h.state.bootOptions?.mounts).toBeDefined();
		expect(Object.keys(h.state.bootOptions?.mounts as object)).toEqual(["/home/user"]);
		expect(h.state.bootOptions?.net).toBeUndefined();
		expect(text(h.state.guest!.readFile("/a.txt"))).toBe("hello");
		expect((h.state.spawnArgs as { so: { term: string; cols: number } }).so).toMatchObject({
			term: "xterm-256color",
			cols: 90,
			rows: 20,
			cwd: "/home/user",
		});
		expect(session.pid).toBe(42);
		await session.close();
		expect(h.state.stops).toBe(1);
		expect(await session.ended).toEqual({ kind: "closed", exitCode: null });
	});

	test("flushes guest writes back to the ClusterFs and persists them through the outbox", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/keep.txt", "k");
		const db = makeDb();
		const eventBus = new TypedEventEmitter();
		const events: string[] = [];
		eventBus.on("file:changed", (e) => events.push(`${e.operation}:${e.path}`));
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			persistence: { db, siteId: "site-a" },
			eventBus,
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
		});
		h.state.guest!.guestWrite("/new.txt", "from shell");
		expect(session.dirtyPaths.has("/new.txt")).toBe(true);
		await session.flush();
		expect(session.dirtyPaths.size).toBe(0);
		expect(await fs.readFile("/home/user/new.txt")).toBe("from shell");
		const row = db.query("SELECT content FROM files WHERE path = ?").get("/home/user/new.txt") as {
			content: string;
		};
		expect(row.content).toBe("from shell");
		const log = db
			.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'files'")
			.get() as { n: number };
		expect(log.n).toBeGreaterThan(0);
		expect(events).toContain("created:/home/user/new.txt");
		await session.close();
	});

	test("debounces idle flushes and flushes once more when the shell exits", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 20,
		});
		h.state.guest!.guestWrite("/a.txt", "1");
		await Bun.sleep(60);
		expect(await fs.readFile("/home/user/a.txt")).toBe("1");
		h.state.guest!.guestWrite("/b.txt", "2");
		h.pty.end({ type: "exit", code: 0 });
		expect(await session.ended).toEqual({ kind: "exit", exitCode: 0 });
		expect(await fs.readFile("/home/user/b.txt")).toBe("2");
		expect(h.state.stops).toBe(1);
		expect(h.state.guest!.listenerCount).toBe(0);
	});

	test("applies host edits to the live guest, skipping guest-dirtied paths", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/shared.txt", "v1");
		const eventBus = new TypedEventEmitter();
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus,
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
			inboundDebounceMs: 5,
		});
		const guest = h.state.guest!;

		await fs.mkdir("/home/user/dir", { recursive: true });
		await fs.writeFile("/home/user/dir/agent.txt", "agent");
		eventBus.emit("file:changed", { path: "/home/user/dir/agent.txt", operation: "created" });
		await Bun.sleep(30);
		expect(text(guest.readFile("/dir/agent.txt"))).toBe("agent");
		expect(h.state.execs.length).toBe(1);

		// The guest edits mine.txt; a host edit to it must not clobber the guest copy.
		guest.guestWrite("/mine.txt", "guest");
		await fs.writeFile("/home/user/mine.txt", "host");
		eventBus.emit("file:changed", { path: "/home/user/mine.txt", operation: "created" });
		await Bun.sleep(30);
		expect(text(guest.readFile("/mine.txt"))).toBe("guest");

		// Deletes reach the guest; events outside /home/user are ignored.
		await fs.rm("/home/user/shared.txt");
		eventBus.emit("file:changed", { path: "/home/user/shared.txt", operation: "deleted" });
		eventBus.emit("file:changed", { path: "/tmp/x", operation: "created" });
		await Bun.sleep(30);
		expect(guest.exists("/shared.txt")).toBe(false);

		// Last writer wins at flush: the guest's mine.txt overwrites the host copy,
		// and an inbound-synced file is not written back as a guest change.
		await session.flush();
		expect(await fs.readFile("/home/user/mine.txt")).toBe("guest");
		expect(await fs.readFile("/home/user/dir/agent.txt")).toBe("agent");
		expect(await fs.exists("/home/user/shared.txt")).toBe(false);
		await session.close();
	});

	test("echoed events for the session's own writes do not rewrite the guest", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const eventBus = new TypedEventEmitter();
		const db = makeDb();
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus,
			persistence: { db, siteId: "s" },
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
			inboundDebounceMs: 5,
		});
		h.state.guest!.guestWrite("/echo.txt", "e");
		await session.flush();
		await Bun.sleep(30);
		expect(h.state.execs.length).toBe(0);
		await session.close();
	});

	test("reports an overwritten live-workspace edit and a winning delete once per flush", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const db = makeDb();
		const eventBus = new TypedEventEmitter();
		const h = harness();
		const seed = async (path: string, content: string) => {
			await fs.writeFile(path, content);
			const now = new Date().toISOString();
			db.query(
				"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted) VALUES (?, ?, ?, 0, ?, ?, ?, 0) ON CONFLICT(id) DO UPDATE SET content = excluded.content",
			).run(path, path, content, content.length, now, now);
		};
		const writePath = "/home/user/c.txt";
		const deletePath = "/home/user/d.txt";
		await seed(writePath, "base");
		await seed(deletePath, "base");
		const conflicts: string[][] = [];
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus,
			persistence: { db, siteId: "s" },
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
			onConflict: (paths) => conflicts.push(paths),
		});
		h.state.guest!.guestWrite("/c.txt", "mine");
		h.state.guest!.guestRemove("/d.txt");
		await seed(writePath, "other");
		await seed(deletePath, "other");
		await session.flush();
		await session.flush();
		await session.close();
		expect(conflicts.map((paths) => paths.sort())).toEqual([[writePath, deletePath]]);
		expect(await fs.readFile(writePath)).toBe("mine");
		expect(await fs.exists(deletePath)).toBe(false);
		db.close();
	});

	test("reports a future-dated conflict as skipped, not overwritten", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const db = makeDb();
		const eventBus = new TypedEventEmitter();
		const h = harness();
		const path = "/home/user/future.txt";
		await fs.writeFile(path, "base");
		db.query(
			"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted) VALUES (?, ?, 'other', 0, 5, ?, ?, 0)",
		).run(path, path, new Date().toISOString(), "9999-01-01T00:00:00.000Z");
		const overwritten: string[][] = [];
		const skipped: string[][] = [];
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus,
			persistence: { db, siteId: "s" },
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
			onConflict: (paths) => overwritten.push(paths),
			onSkippedConflict: (paths) => skipped.push(paths),
		});
		h.state.guest!.guestWrite("/future.txt", "mine");
		await session.flush();
		await session.close();
		expect(skipped).toEqual([[path]]);
		expect(overwritten).toEqual([]);
		expect(db.query("SELECT content FROM files WHERE id = ?").get(path)).toEqual({
			content: "other",
		});
		db.close();
	});

	test("records the files that fit, reports an oversized one once, and retries it (#893)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const db = makeDb();
		const h = harness();
		const reported: string[][] = [];
		const logged: unknown[] = [];
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus: new TypedEventEmitter(),
			persistence: { db, siteId: "s" },
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
			onUnsaved: (files) => reported.push(files.map(({ path }) => path)),
			warn: (_message, context) => logged.push(context.path),
		});
		const stored = () =>
			(db.query("SELECT path FROM files ORDER BY path").all() as Array<{ path: string }>).map(
				({ path }) => path,
			);
		h.state.guest!.guestWrite("/big.txt", "x".repeat(1024 * 1024 + 1));
		h.state.guest!.guestWrite("/small.txt", "s");
		await session.flush();
		expect(stored()).toEqual(["/home/user/small.txt"]);
		h.state.guest!.guestWrite("/other.txt", "o");
		await session.flush();
		expect(reported).toEqual([["/home/user/big.txt"]]);
		expect(logged).toEqual(["/home/user/big.txt"]);
		h.state.guest!.guestWrite("/big.txt", "fits");
		await session.flush();
		expect(stored()).toEqual([
			"/home/user/big.txt",
			"/home/user/other.txt",
			"/home/user/small.txt",
		]);
		await session.close();
		db.close();
	});

	test("a peer's version that arrives during a flush does not replace the shell's edit (#929)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const db = makeDb();
		const path = "/home/user/doc.txt";
		const now = "2001-01-01T00:00:00.000Z";
		db.query(
			"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted) VALUES (?, ?, 'v1', 0, 2, ?, ?, 0)",
		).run(path, path, now, now);
		const rehydrate = createVfsRehydrator(fs, db);
		await rehydrate();
		const conflicts: string[] = [];
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus: new TypedEventEmitter(),
			persistence: { db, siteId: "s" },
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
			onConflict: (paths) => conflicts.push(...paths),
		});
		const write = fs.writeFile.bind(fs);
		fs.writeFile = async (...args) => {
			fs.writeFile = write;
			await write(...args);
			db.run("UPDATE files SET content = 'peer' WHERE id = ?", [path]);
			await rehydrate();
		};
		h.state.guest!.guestWrite("/doc.txt", "shell");
		await session.flush();
		expect(await fs.readFile(path)).toBe("shell");
		expect(db.query("SELECT content FROM files").all()).toEqual([{ content: "shell" }]);
		expect(conflicts).toEqual([path]);
		await session.close();
		db.close();
	});

	test("a flush does not store a move an agent makes while it runs (#893)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const db = makeDb();
		const path = "/home/user/upload.bin";
		await fs.writeFile(path, "only stored copy");
		const now = new Date().toISOString();
		db.query(
			"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted) VALUES (?, ?, 'only stored copy', 0, 16, ?, ?, 0)",
		).run(path, path, now, now);
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus: new TypedEventEmitter(),
			persistence: { db, siteId: "s" },
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
		});
		const write = fs.writeFile.bind(fs);
		fs.writeFile = async (...args) => {
			fs.writeFile = write;
			await fs.mv(path, "/tmp/upload.bin");
			await write(...args);
		};
		h.state.guest!.guestWrite("/n.txt", "n");
		await session.flush();
		const rows = db.query("SELECT path FROM files WHERE deleted = 0 ORDER BY path").all();
		expect(rows).toEqual([{ path: "/home/user/n.txt" }, { path }]);
		await session.close();
		db.close();
	});

	for (const [name, link, target] of [
		["a link", "/home/user/config", "config.v1"],
		["a link through a linked directory", "/home/user/config", "current/config.v1"],
	] as const) {
		test(`a flush saves an edit and a deletion seen through ${name} (#893)`, async () => {
			const fs = createClusterFs({ hostName: "t", syncEnabled: false });
			const db = makeDb();
			const eventBus = new TypedEventEmitter();
			const nested = target.includes("/");
			if (nested) await fs.symlink("releases", "/home/user/current");
			const real = nested ? "/releases/config.v1" : "/config.v1";
			await fs.writeFile(`/home/user${real}`, "one");
			await fs.symlink(target, link);
			await saveWorkspaceEdits({
				db,
				siteId: "s",
				fs,
				before: new Map(),
				after: await snapshotWorkspace(fs),
				eventBus,
				writer: "thread-a",
			});
			const rows = () =>
				db.query("SELECT path, content FROM files WHERE deleted = 0 ORDER BY path").all();
			const h = harness();
			const session = await createUnkernelPtySession({
				clusterFs: fs,
				eventBus,
				persistence: { db, siteId: "s" },
				loadModule: h.loadModule,
				kernelPath: FAKE_KERNEL_PATH,
				flushDebounceMs: 10_000,
			});
			h.state.guest!.guestWrite(real, "two");
			await session.flush();
			expect(rows()).toEqual([
				{ path: link, content: "two" },
				{ path: `/home/user${real}`, content: "two" },
			]);
			h.state.guest!.guestRemove(real);
			await session.flush();
			expect(rows()).toEqual([]);
			await session.close();
			db.close();
		});
	}

	for (const change of ["an edit", "a deletion"] as const) {
		test(`a flush saves ${change} seen through a path that crosses one link twice (#893)`, async () => {
			const fs = createClusterFs({ hostName: "t", syncEnabled: false });
			const db = makeDb();
			const eventBus = new TypedEventEmitter();
			await fs.symlink("releases/v1", "/home/user/current");
			await fs.writeFile("/home/user/releases/v1/shared", "one");
			await fs.symlink("/home/user/current/shared", "/home/user/releases/v1/app");
			await fs.symlink("current/app", "/home/user/cfg");
			await saveWorkspaceEdits({
				db,
				siteId: "s",
				fs,
				before: new Map(),
				after: await snapshotWorkspace(fs),
				eventBus,
				writer: "thread-a",
			});
			const rows = () =>
				db.query("SELECT path, content FROM files WHERE deleted = 0 ORDER BY path").all();
			const paths = ["cfg", "releases/v1/app", "releases/v1/shared"].map((p) => `/home/user/${p}`);
			expect(rows()).toEqual(paths.map((path) => ({ path, content: "one" })));
			const h = harness();
			const session = await createUnkernelPtySession({
				clusterFs: fs,
				eventBus,
				persistence: { db, siteId: "s" },
				loadModule: h.loadModule,
				kernelPath: FAKE_KERNEL_PATH,
				flushDebounceMs: 10_000,
			});
			if (change === "an edit") h.state.guest!.guestWrite("/releases/v1/shared", "two");
			else h.state.guest!.guestRemove("/releases/v1/shared");
			await session.flush();
			expect(rows()).toEqual(
				change === "an edit" ? paths.map((path) => ({ path, content: "two" })) : [],
			);
			await session.close();
			db.close();
		});
	}

	test("a flush follows as many links as the filesystem does: 40, not 41 (#893)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const db = makeDb();
		const eventBus = new TypedEventEmitter();
		const link = (n: number) => `/home/user/link${String(n).padStart(2, "0")}`;
		await fs.writeFile("/home/user/file", "one");
		await fs.symlink("file", link(1));
		for (let n = 2; n <= 41; n++) await fs.symlink(link(n - 1), link(n));
		expect(await fs.readFile(link(40))).toBe("one");
		await expect(fs.readFile(link(41))).rejects.toMatchObject({ code: "ELOOP" });
		await saveWorkspaceEdits({
			db,
			siteId: "s",
			fs,
			before: new Map(),
			after: await snapshotWorkspace(fs),
			eventBus,
			writer: "thread-a",
		});
		const rows = () =>
			db.query("SELECT path, content FROM files WHERE deleted = 0 ORDER BY path").all();
		const readable = ["/home/user/file", ...Array.from({ length: 40 }, (_, i) => link(i + 1))];
		expect(rows()).toEqual(readable.map((path) => ({ path, content: "one" })));
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus,
			persistence: { db, siteId: "s" },
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
		});
		h.state.guest!.guestWrite("/file", "two");
		await session.flush();
		expect(rows()).toEqual(readable.map((path) => ({ path, content: "two" })));
		h.state.guest!.guestRemove("/file");
		await session.flush();
		expect(rows()).toEqual([]);
		await session.close();
		db.close();
	});

	test("a flush finishes when a file becomes a link loop while it runs (#893)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const db = makeDb();
		const path = "/home/user/looping";
		await fs.writeFile(path, "file");
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus: new TypedEventEmitter(),
			persistence: { db, siteId: "s" },
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
		});
		const write = fs.writeFile.bind(fs);
		let looped = false;
		fs.writeFile = async (...args) => {
			fs.writeFile = write;
			await fs.rm(path);
			await fs.symlink("back", path);
			await fs.symlink("looping", "/home/user/back");
			looped = true;
			await write(...args);
		};
		h.state.guest!.guestWrite("/n.txt", "n");
		await session.flush();
		expect(looped).toBe(true);
		expect(db.query("SELECT path FROM files WHERE deleted = 0").all()).toEqual([
			{ path: "/home/user/n.txt" },
		]);
		await session.close();
		db.close();
	});

	test("a closed terminal leaves nothing waiting to be told (#893)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const db = makeDb();
		const eventBus = new TypedEventEmitter();
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus,
			persistence: { db, siteId: "s" },
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
		});
		const agentSave = async (path: string) => {
			const before = await snapshotWorkspace(fs);
			await fs.writeFile(path, "fits");
			await saveWorkspaceEdits({
				db,
				siteId: "s",
				fs,
				// The edit happened between runs, so this save is only a retry.
				before: new Map([...before, [path, (await snapshotWorkspace(fs)).get(path) ?? ""]]),
				after: await snapshotWorkspace(fs),
				eventBus,
				writer: "thread-a",
			});
		};
		const big = "x".repeat(1024 * 1024 + 1);
		h.state.guest!.guestWrite("/one.txt", big);
		h.state.guest!.guestWrite("/two.txt", big);
		await session.flush();
		await agentSave("/home/user/one.txt");
		const { savedLater } = unsavedEditsOf(fs);
		expect(savedLater.size).toBe(1);
		await session.close();
		expect(savedLater.size).toBe(0);
		await agentSave("/home/user/two.txt");
		expect(savedLater.size).toBe(0);
		db.close();
	});

	test("a flush that stores an agent's earlier edit reports its owner (#893)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const db = makeDb();
		const eventBus = new TypedEventEmitter();
		const path = "/home/user/agent.txt";
		await fs.writeFile(path, "x".repeat(1024 * 1024 + 1));
		await saveWorkspaceEdits({
			db,
			siteId: "s",
			fs,
			before: new Map(),
			after: await snapshotWorkspace(fs),
			eventBus,
			writer: "thread-a",
		});
		await fs.writeFile(path, "fits");
		const h = harness();
		const credited: string[][] = [];
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			eventBus,
			persistence: { db, siteId: "s" },
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			flushDebounceMs: 10_000,
			onStoredForOwner: (stored, owner) => credited.push([stored, owner]),
		});
		h.state.guest!.guestWrite("/n.txt", "n");
		await session.flush();
		expect(credited).toEqual([[path, "thread-a"]]);
		await session.close();
		db.close();
	});

	test("boot and shell failures reject and stop the VM", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const boot = harness({ bootError: new Error("no jspi") });
		await expect(
			createUnkernelPtySession({
				clusterFs: fs,
				loadModule: boot.loadModule,
				kernelPath: FAKE_KERNEL_PATH,
			}),
		).rejects.toThrow("terminal boot failed: no jspi");
		const spawn = harness({ spawnError: new Error("ENOENT") });
		await expect(
			createUnkernelPtySession({
				clusterFs: fs,
				loadModule: spawn.loadModule,
				kernelPath: FAKE_KERNEL_PATH,
			}),
		).rejects.toThrow("terminal shell failed to start: ENOENT");
		expect(spawn.state.stops).toBe(1);
	});

	test("passes writes, resizes, and kills through, and runs distro shells as root", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const h = harness();
		const session = await createUnkernelPtySession({
			clusterFs: fs,
			loadModule: h.loadModule,
			kernelPath: FAKE_KERNEL_PATH,
			distroPath: "/images/alpine.kwroot",
		});
		expect(h.state.bootOptions?.distro).toBe("/images/alpine.kwroot");
		expect((h.state.spawnArgs as { so: { user?: string } }).so.user).toBe("root");
		await session.write("echo hi\r");
		session.resize(132, 50);
		expect(h.pty.writes).toEqual(["echo hi\r"]);
		expect(h.pty.resizes).toEqual([[132, 50]]);
		h.pty.emit("hi\r\n");
		const reader = session.output.getReader();
		expect(text((await reader.read()).value!)).toBe("hi\r\n");
		reader.releaseLock();
		session.kill("SIGHUP");
		expect(await session.ended).toEqual({ kind: "signal", exitCode: null, signal: 1 });
		expect(h.state.stops).toBe(1);
	});

	test("distro terminals share one data disk: one holder at a time, synced before stop (#828)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pty-data-disk-"));
		try {
			const fs = createClusterFs({ hostName: "t", syncEnabled: false });
			const created: string[] = [];
			const dataDisk = {
				path: join(dir, "terminal.kwdata"),
				create: async (p: string) => {
					created.push(p);
					writeFileSync(p, new Uint8Array(4096));
				},
			};
			const open = (h: ReturnType<typeof harness>) =>
				createUnkernelPtySession({
					clusterFs: fs,
					loadModule: h.loadModule,
					kernelPath: FAKE_KERNEL_PATH,
					distroPath: "/images/alpine.kwroot",
					dataDisk,
				});
			const first = harness();
			const a = await open(first);
			expect(first.state.bootOptions?.disks).toEqual([{ kind: "file", path: dataDisk.path }]);
			expect(a.dataDisk?.path).toBe(dataDisk.path);

			// A second terminal while the first is open never mounts the same image.
			const second = harness();
			const b = await open(second);
			expect(second.state.bootOptions?.disks).toBeUndefined();
			expect(b.dataDisk).toBeNull();
			await b.close();
			expect(second.state.syncs).toBe(0);

			await a.close();
			expect(first.state.syncs).toBe(1);
			expect(first.state.stops).toBe(1);

			// Reopening after close reuses the same image.
			const third = harness();
			const c = await open(third);
			expect(third.state.bootOptions?.disks).toEqual([{ kind: "file", path: dataDisk.path }]);
			await c.close();
			expect(created).toEqual([dataDisk.path]);
		} finally {
			cleanupTmpDirSync(dir);
		}
	});

	test("a failed boot releases the data disk; base-system terminals never claim it (#828)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pty-data-disk-"));
		try {
			const fs = createClusterFs({ hostName: "t", syncEnabled: false });
			const dataDisk = {
				path: join(dir, "terminal.kwdata"),
				create: async (p: string) => writeFileSync(p, new Uint8Array(4096)),
			};
			const bad = harness({ bootError: new Error("boom") });
			await expect(
				createUnkernelPtySession({
					clusterFs: fs,
					loadModule: bad.loadModule,
					kernelPath: FAKE_KERNEL_PATH,
					distroPath: "/images/alpine.kwroot",
					dataDisk,
				}),
			).rejects.toThrow("terminal boot failed: boom");

			const base = harness();
			const s = await createUnkernelPtySession({
				clusterFs: fs,
				loadModule: base.loadModule,
				kernelPath: FAKE_KERNEL_PATH,
				dataDisk,
			});
			expect(base.state.bootOptions?.disks).toBeUndefined();
			expect(s.dataDisk).toBeNull();
			await s.close();

			const ok = harness();
			const t = await createUnkernelPtySession({
				clusterFs: fs,
				loadModule: ok.loadModule,
				kernelPath: FAKE_KERNEL_PATH,
				distroPath: "/images/alpine.kwroot",
				dataDisk,
			});
			expect(t.dataDisk?.path).toBe(dataDisk.path);
			await t.close();
		} finally {
			cleanupTmpDirSync(dir);
		}
	});
});

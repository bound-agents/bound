import { describe, expect, test } from "bun:test";
import { InMemoryFs, MountableFs } from "../vfs";

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
	try {
		await promise;
	} catch (error) {
		const e = error as NodeJS.ErrnoException;
		expect(e.message.startsWith(`${e.code}:`)).toBe(true);
		return e.code;
	}
	return undefined;
}

describe("InMemoryFs", () => {
	test("writes and reads text, creating parent directories", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/a/b/c.txt", "héllo");
		expect(await fs.readFile("/a/b/c.txt")).toBe("héllo");
		expect((await fs.stat("/a/b")).isDirectory).toBe(true);
		expect((await fs.stat("/a/b/c.txt")).size).toBe(Buffer.byteLength("héllo"));
		expect(await fs.readdir("/a")).toEqual(["b"]);
	});

	test("normalizes paths", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("x//y/../z.txt", "z");
		expect(await fs.readFile("/x/z.txt/")).toBe("z");
		expect(fs.resolvePath("/x/y", "../z.txt")).toBe("/x/z.txt");
		expect(fs.resolvePath("/x", "/abs")).toBe("/abs");
		expect(fs.getAllPaths().sort()).toEqual(["/", "/x", "/x/z.txt"]);
	});

	test("a latin1 binary string round-trips through the default encoding", async () => {
		const fs = new InMemoryFs();
		const binary = Buffer.from([0, 0x89, 0xff, 0x50]).toString("binary");
		await fs.writeFile("/bin.dat", binary);
		expect(await fs.readFile("/bin.dat")).toBe(binary);
	});

	test("encodings: bytes, binary, base64, hex", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/b", new Uint8Array([1, 2, 255]));
		expect([...(await fs.readFileBuffer("/b"))]).toEqual([1, 2, 255]);
		expect(await fs.readFile("/b", "hex")).toBe("0102ff");
		expect(await fs.readFile("/b", { encoding: "base64" })).toBe("AQL/");
		expect(await fs.readFile("/b", "binary")).toBe("\x01\x02\xff");
		expect(await fs.readFileBytes("/b")).toBe("\x01\x02\xff");
		await fs.writeFile("/h", "6869", "hex");
		expect(await fs.readFile("/h")).toBe("hi");
		await fs.writeFile("/l", "\xff", { encoding: "latin1" });
		expect([...(await fs.readFileBuffer("/l"))]).toEqual([255]);
	});

	test("readFileBuffer returns a copy", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/f", "abc");
		const buf = await fs.readFileBuffer("/f");
		buf[0] = 0x7a;
		expect(await fs.readFile("/f")).toBe("abc");
	});

	test("appendFile appends or creates", async () => {
		const fs = new InMemoryFs();
		await fs.appendFile("/log", "a");
		await fs.appendFile("/log", new Uint8Array([0x62]));
		expect(await fs.readFile("/log")).toBe("ab");
	});

	test("errors carry Node-style codes", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/f", "x");
		await fs.mkdir("/d");
		expect(await codeOf(fs.readFile("/missing"))).toBe("ENOENT");
		expect(await codeOf(fs.readFile("/d"))).toBe("EISDIR");
		expect(await codeOf(fs.writeFile("/d", "x"))).toBe("EISDIR");
		expect(await codeOf(fs.readdir("/f"))).toBe("ENOTDIR");
		expect(await codeOf(fs.readdir("/nope"))).toBe("ENOENT");
		expect(await codeOf(fs.writeFile("/f/child", "x"))).toBe("ENOTDIR");
		expect(await codeOf(fs.mkdir("/d"))).toBe("EEXIST");
		expect(await codeOf(fs.mkdir("/f", { recursive: true }))).toBe("EEXIST");
		expect(await codeOf(fs.mkdir("/x/y"))).toBe("ENOENT");
		expect(await codeOf(fs.mkdir("/f/y"))).toBe("ENOTDIR");
		expect(await codeOf(fs.stat("/nope"))).toBe("ENOENT");
		expect(await codeOf(fs.lstat("/nope"))).toBe("ENOENT");
		expect(await codeOf(fs.readFile("/a\0b"))).toBe("EINVAL");
		expect(await fs.exists("/a\0b")).toBe(false);
	});

	test("mkdir recursive and sync variants", async () => {
		const fs = new InMemoryFs();
		await fs.mkdir("/a/b/c", { recursive: true });
		await fs.mkdir("/a/b/c", { recursive: true });
		fs.mkdirSync("/s");
		fs.writeFileSync("/s/t", "t");
		expect(await fs.readdirWithFileTypes("/")).toEqual([
			{ name: "a", isFile: false, isDirectory: true, isSymbolicLink: false },
			{ name: "s", isFile: false, isDirectory: true, isSymbolicLink: false },
		]);
		expect((await fs.stat("/a")).mode).toBe(0o755);
		expect((await fs.stat("/s/t")).mode).toBe(0o644);
	});

	test("rm: force, ENOTEMPTY, recursive, root", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/d/a/b.txt", "b");
		await fs.rm("/nope", { force: true });
		expect(await codeOf(fs.rm("/nope"))).toBe("ENOENT");
		expect(await codeOf(fs.rm("/d"))).toBe("ENOTEMPTY");
		await fs.rm("/d", { recursive: true });
		expect(await fs.exists("/d")).toBe(false);
		expect(fs.getAllPaths()).toEqual(["/"]);
		await fs.writeFile("/x", "x");
		await fs.rm("/", { recursive: true });
		expect(await fs.readdir("/")).toEqual([]);
		expect(await fs.exists("/")).toBe(true);
	});

	test("cp files and directories", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/src/a.txt", "a");
		await fs.writeFile("/src/sub/b.txt", "b");
		await fs.symlink("a.txt", "/src/link");
		expect(await codeOf(fs.cp("/src", "/dst"))).toBe("EISDIR");
		expect(await codeOf(fs.cp("/src", "/src/inner", { recursive: true }))).toBe("EINVAL");
		expect(await codeOf(fs.cp("/missing", "/x"))).toBe("ENOENT");
		await fs.cp("/src", "/dst", { recursive: true });
		expect(await fs.readFile("/dst/sub/b.txt")).toBe("b");
		expect(await fs.readlink("/dst/link")).toBe("a.txt");
		await fs.writeFile("/dst/a.txt", "changed");
		expect(await fs.readFile("/src/a.txt")).toBe("a");
		await fs.cp("/src/a.txt", "/dst/a.txt");
		expect(await fs.readFile("/dst/a.txt")).toBe("a");
		expect(await codeOf(fs.cp("/src/a.txt", "/dst/sub"))).toBe("EISDIR");
		expect(await codeOf(fs.cp("/src", "/dst/a.txt", { recursive: true }))).toBe("ENOTDIR");
	});

	test("mv files and directories", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/d/a.txt", "a");
		await fs.writeFile("/d/e/f.txt", "f");
		await fs.mv("/d", "/d");
		await fs.mv("/d", "/m/n");
		expect(await fs.exists("/d")).toBe(false);
		expect(await fs.readFile("/m/n/e/f.txt")).toBe("f");
		expect(await fs.readdir("/m/n")).toEqual(["a.txt", "e"]);
		await fs.writeFile("/other.txt", "o");
		await fs.mv("/other.txt", "/m/n/a.txt");
		expect(await fs.readFile("/m/n/a.txt")).toBe("o");
		expect(await codeOf(fs.mv("/missing", "/x"))).toBe("ENOENT");
		expect(await codeOf(fs.mv("/m", "/m/n/inside"))).toBe("EINVAL");
		expect(await codeOf(fs.mv("/m/n/a.txt", "/m/n/e"))).toBe("EISDIR");
		await fs.mkdir("/empty");
		expect(await codeOf(fs.mv("/empty", "/m/n/a.txt"))).toBe("ENOTDIR");
		expect(await codeOf(fs.mv("/empty", "/m/n"))).toBe("ENOTEMPTY");
		expect(await codeOf(fs.mv("/", "/r"))).toBe("EBUSY");
		await fs.mkdir("/target");
		await fs.mv("/empty", "/target");
		expect(await fs.exists("/empty")).toBe(false);
	});

	test("symlinks resolve for reads, stat, readdir and writes", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/real/f.txt", "f");
		await fs.symlink("/real", "/alias");
		await fs.symlink("f.txt", "/real/rel");
		expect(await fs.readFile("/alias/f.txt")).toBe("f");
		expect(await fs.readFile("/alias/rel")).toBe("f");
		expect(await fs.readdir("/alias")).toEqual(["f.txt", "rel"]);
		expect((await fs.lstat("/alias")).isSymbolicLink).toBe(true);
		expect((await fs.lstat("/alias")).size).toBe(5);
		expect((await fs.stat("/alias")).isDirectory).toBe(true);
		expect(await fs.realpath("/alias/rel")).toBe("/real/f.txt");
		await fs.writeFile("/alias/new.txt", "n");
		expect(await fs.readFile("/real/new.txt")).toBe("n");
		expect(await codeOf(fs.symlink("/x", "/alias"))).toBe("EEXIST");
		expect(await codeOf(fs.readlink("/real/f.txt"))).toBe("EINVAL");
		expect(await codeOf(fs.realpath("/alias/missing"))).toBe("ENOENT");
		await fs.rm("/alias");
		expect(await fs.exists("/real/f.txt")).toBe(true);
		await fs.symlink("/dangling", "/d");
		expect(await fs.exists("/d")).toBe(false);
	});

	test("symlink loops raise ELOOP", async () => {
		const fs = new InMemoryFs();
		await fs.symlink("/b", "/a");
		await fs.symlink("/a", "/b");
		expect(await codeOf(fs.readFile("/a"))).toBe("ELOOP");
		expect(await fs.exists("/a")).toBe(false);
	});

	test("hard links share content and identity", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/a", "one");
		await fs.link("/a", "/b");
		await fs.writeFile("/b", "two");
		expect(await fs.readFile("/a")).toBe("two");
		expect((await fs.stat("/a")).ino).toBe((await fs.stat("/b")).ino);
		await fs.rm("/a");
		expect(await fs.readFile("/b")).toBe("two");
		await fs.mkdir("/dir");
		expect(await codeOf(fs.link("/dir", "/c"))).toBe("EPERM");
		expect(await codeOf(fs.link("/b", "/dir"))).toBe("EEXIST");
		expect(await codeOf(fs.link("/missing", "/c"))).toBe("ENOENT");
	});

	test("chmod and utimes", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/f", "x");
		await fs.chmod("/f", 0o100600);
		expect((await fs.stat("/f")).mode).toBe(0o600);
		await fs.utimes("/f", new Date(0), new Date(1000));
		expect((await fs.stat("/f")).mtime.getTime()).toBe(1000);
		expect(await codeOf(fs.chmod("/nope", 0o600))).toBe("ENOENT");
		expect(await codeOf(fs.utimes("/nope", new Date(), new Date()))).toBe("ENOENT");
	});

	test("renaming a missing path to itself still reports ENOENT", async () => {
		const fs = new InMemoryFs();
		expect(await codeOf(fs.mv("/0", "/0"))).toBe("ENOENT");
	});

	test("a file cannot move beneath itself", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/0", "x");
		expect(await codeOf(fs.mv("/0", "/0/1"))).toBe("ENOTDIR");
		expect(await fs.readFile("/0")).toBe("x");
	});
});

describe("MountableFs", () => {
	function setup() {
		const base = new InMemoryFs();
		const home = new InMemoryFs();
		const fs = new MountableFs({ base, mounts: [{ mountPoint: "/home/user", filesystem: home }] });
		return { base, home, fs };
	}

	test("routes paths to the longest mount and strips the prefix", async () => {
		const { base, home, fs } = setup();
		await fs.writeFile("/home/user/a.txt", "a");
		await fs.writeFile("/tmp/t.txt", "t");
		expect(await home.readFile("/a.txt")).toBe("a");
		expect(await base.readFile("/tmp/t.txt")).toBe("t");
		expect(await fs.readFile("/home/user/a.txt")).toBe("a");
		expect(fs.isMountPoint("/home/user/")).toBe(true);
		expect(fs.getMounts().map((m) => m.mountPoint)).toEqual(["/home/user"]);
	});

	test("mount validation", () => {
		const { fs } = setup();
		expect(() => fs.mount("/", new InMemoryFs())).toThrow("root");
		expect(() => fs.mount("/home/user/sub", new InMemoryFs())).toThrow("inside existing mount");
		expect(() => fs.mount("/home", new InMemoryFs())).toThrow("would contain existing mount");
		expect(() => fs.mount("/a/../b", new InMemoryFs())).toThrow("'.' or '..'");
		expect(() => fs.unmount("/nope")).toThrow("No filesystem mounted");
		fs.mount("/mnt", new InMemoryFs());
		fs.unmount("/mnt");
		expect(fs.isMountPoint("/mnt")).toBe(false);
	});

	test("mount points and their ancestors read as directories", async () => {
		const { fs } = setup();
		expect(await fs.exists("/home")).toBe(true);
		expect(await fs.exists("/home/user")).toBe(true);
		expect((await fs.stat("/home")).isDirectory).toBe(true);
		expect((await fs.lstat("/home/user")).isDirectory).toBe(true);
		expect(await fs.readdir("/")).toEqual(["home"]);
		expect(await fs.readdir("/home")).toEqual(["user"]);
		expect(await fs.readdir("/home/user")).toEqual([]);
		expect(await fs.realpath("/home/user")).toBe("/home/user");
		await fs.mkdir("/home/user", { recursive: true });
		await fs.mkdir("/home", { recursive: true });
		expect(await codeOf(fs.mkdir("/home/user"))).toBe("EEXIST");
		expect(await codeOf(fs.readdir("/nope"))).toBe("ENOENT");
	});

	test("rm and mv refuse mount points", async () => {
		const { fs } = setup();
		expect(await codeOf(fs.rm("/home/user", { recursive: true }))).toBe("EBUSY");
		expect(await codeOf(fs.rm("/home", { recursive: true }))).toBe("EBUSY");
		expect(await codeOf(fs.mv("/home/user", "/x"))).toBe("EBUSY");
	});

	test("cross-mount cp and mv copy bytes, modes and symlinks", async () => {
		const { fs } = setup();
		await fs.writeFile("/home/user/d/f.bin", new Uint8Array([0, 255]));
		await fs.chmod("/home/user/d/f.bin", 0o600);
		await fs.symlink("f.bin", "/home/user/d/l");
		expect(await codeOf(fs.cp("/home/user/d", "/tmp/d"))).toBe("EISDIR");
		await fs.cp("/home/user/d", "/tmp/d", { recursive: true });
		expect([...(await fs.readFileBuffer("/tmp/d/f.bin"))]).toEqual([0, 255]);
		expect((await fs.stat("/tmp/d/f.bin")).mode).toBe(0o600);
		expect(await fs.readlink("/tmp/d/l")).toBe("f.bin");
		await fs.mv("/tmp/d", "/home/user/moved");
		expect(await fs.exists("/tmp/d")).toBe(false);
		expect(await fs.readFile("/home/user/moved/f.bin", "hex")).toBe("00ff");
		await fs.cp("/home/user/moved/f.bin", "/deep/new/f.bin");
		expect(await fs.exists("/deep/new/f.bin")).toBe(true);
	});

	test("same-filesystem operations delegate", async () => {
		const { fs } = setup();
		await fs.writeFile("/home/user/a", "a");
		await fs.appendFile("/home/user/a", "b");
		await fs.cp("/home/user/a", "/home/user/b");
		await fs.mv("/home/user/b", "/home/user/c");
		await fs.link("/home/user/a", "/home/user/h");
		await fs.utimes("/home/user/a", new Date(0), new Date(5));
		expect(await fs.readFile("/home/user/c")).toBe("ab");
		expect(await fs.readFileBytes("/home/user/h")).toBe("ab");
		expect((await fs.stat("/home/user/a")).mtime.getTime()).toBe(5);
		expect(await fs.realpath("/home/user/c")).toBe("/home/user/c");
		expect(await fs.realpath("/home/user")).toBe("/home/user");
		await fs.writeFile("/base.txt", "x");
		expect(await fs.realpath("/base.txt")).toBe("/base.txt");
		expect(await codeOf(fs.link("/home/user/a", "/x"))).toBe("EXDEV");
		fs.writeFileSync("/home/user/sync", "s");
		fs.mkdirSync("/home/user/sd");
		expect(await fs.readdir("/home/user")).toEqual(["a", "c", "h", "sd", "sync"]);
		expect(fs.resolvePath("/home/user", "x")).toBe("/home/user/x");
	});

	test("getAllPaths merges base and mounts with mount ancestors", async () => {
		const { fs } = setup();
		await fs.writeFile("/home/user/a", "a");
		await fs.writeFile("/tmp/t", "t");
		expect(fs.getAllPaths()).toEqual([
			"/",
			"/home",
			"/home/user",
			"/home/user/a",
			"/tmp",
			"/tmp/t",
		]);
	});

	test("readdir falls back to readdir + lstat for filesystems without file types", async () => {
		const inner = new InMemoryFs();
		await inner.writeFile("/f", "f");
		await inner.mkdir("/d");
		const plain = Object.assign(Object.create(inner), { readdirWithFileTypes: undefined });
		const fs = new MountableFs();
		fs.mount("/p", plain);
		expect(await fs.readdirWithFileTypes("/p")).toEqual([
			{ name: "d", isFile: false, isDirectory: true, isSymbolicLink: false },
			{ name: "f", isFile: true, isDirectory: false, isSymbolicLink: false },
		]);
	});

	test("readFileBytes falls back to readFileBuffer", async () => {
		const inner = new InMemoryFs();
		await inner.writeFile("/f", new Uint8Array([0xff]));
		const plain = Object.assign(Object.create(inner), { readFileBytes: undefined });
		const fs = new MountableFs();
		fs.mount("/p", plain);
		expect(await fs.readFileBytes("/p/f")).toBe("\xff");
	});

	test("sync operations require a sync-capable filesystem", () => {
		const fs = new MountableFs();
		fs.mount("/p", { ...new InMemoryFs(), writeFileSync: undefined } as never);
		expect(() => fs.writeFileSync("/p/x", "x")).toThrow("ENOSYS");
		expect(() => fs.mkdirSync("/p/x")).toThrow("ENOSYS");
	});

	test("ENOSYS errors carry a real errno", () => {
		const fs = new MountableFs();
		fs.mount("/p", { ...new InMemoryFs(), writeFileSync: undefined } as never);
		let caught: NodeJS.ErrnoException | undefined;
		try {
			fs.writeFileSync("/p/x", "x");
		} catch (error) {
			caught = error as NodeJS.ErrnoException;
		}
		expect(caught?.code).toBe("ENOSYS");
		expect(caught?.errno).toBe(-38);
	});

	test("writeFileSync forwards the encoding to the routed filesystem", async () => {
		const { fs, base } = setup();
		fs.writeFileSync("/home/user/h.bin", "00ff7f", "hex");
		fs.writeFileSync("/home/user/l.bin", "\x89\xff", { encoding: "binary" });
		fs.writeFileSync("/base.bin", "AAE=", { encoding: "base64" });
		expect([...(await fs.readFileBuffer("/home/user/h.bin"))]).toEqual([0x00, 0xff, 0x7f]);
		expect([...(await fs.readFileBuffer("/home/user/l.bin"))]).toEqual([0x89, 0xff]);
		expect([...(await base.readFileBuffer("/base.bin"))]).toEqual([0x00, 0x01]);
	});

	test("non-recursive mkdir succeeds beneath a synthesized mount ancestor", async () => {
		const fs = new MountableFs({ mounts: [{ mountPoint: "/a/b", filesystem: new InMemoryFs() }] });
		expect((await fs.stat("/a")).isDirectory).toBe(true);
		await fs.mkdir("/a/c");
		expect((await fs.stat("/a/c")).isDirectory).toBe(true);
		expect(await fs.readdir("/a")).toEqual(["b", "c"]);
		expect(await codeOf(fs.mkdir("/a/c"))).toBe("EEXIST");
		expect(await codeOf(fs.mkdir("/a"))).toBe("EEXIST");
		await fs.mkdir("/a", { recursive: true });
		fs.mkdirSync("/a/d");
		expect(await fs.readdir("/a")).toEqual(["b", "c", "d"]);
		expect(() => fs.mkdirSync("/a")).toThrow("EEXIST");
		// A genuinely missing parent still fails.
		expect(await codeOf(fs.mkdir("/a/missing/x"))).toBe("ENOENT");
		expect(await codeOf(fs.mkdir("/nope/x"))).toBe("ENOENT");
	});

	test("absolute symlink targets inside a mount resolve in the global namespace", async () => {
		const { fs, home } = setup();
		await fs.writeFile("/tmp/target.txt", "T");
		await fs.writeFile("/home/user/real.txt", "R");
		await fs.symlink("/tmp/target.txt", "/home/user/out");
		await fs.symlink("/home/user/real.txt", "/home/user/self");
		await fs.symlink("../../tmp/target.txt", "/home/user/rel");
		expect(await fs.readFile("/home/user/out")).toBe("T");
		expect(await fs.readFile("/home/user/self")).toBe("R");
		expect(await fs.readFile("/home/user/rel")).toBe("T");
		expect(await fs.realpath("/home/user/out")).toBe("/tmp/target.txt");
		expect(await fs.realpath("/home/user/self")).toBe("/home/user/real.txt");
		expect((await fs.stat("/home/user/out")).isFile).toBe(true);
		expect((await fs.lstat("/home/user/out")).isSymbolicLink).toBe(true);
		expect(await fs.readlink("/home/user/out")).toBe("/tmp/target.txt");
		expect(await fs.exists("/home/user/out")).toBe(true);
		await fs.writeFile("/home/user/out", "T2");
		expect(await fs.readFile("/tmp/target.txt")).toBe("T2");
		// The link itself stays in the mount; removing it leaves the target.
		await fs.rm("/home/user/out");
		expect(await home.exists("/out")).toBe(false);
		expect(await fs.readFile("/tmp/target.txt")).toBe("T2");
	});

	test("base symlinks into a mount cross the mount boundary", async () => {
		const { fs, home } = setup();
		await fs.writeFile("/home/user/dir/f", "F");
		await fs.symlink("/home/user/dir", "/ln");
		await fs.symlink("/home/user", "/hu");
		expect(await fs.realpath("/ln")).toBe("/home/user/dir");
		expect(await fs.realpath("/ln/f")).toBe("/home/user/dir/f");
		expect(await fs.realpath("/hu")).toBe("/home/user");
		expect(await fs.readFile("/ln/f")).toBe("F");
		expect(await fs.readFile("/hu/dir/f")).toBe("F");
		expect(await fs.readdir("/ln")).toEqual(["f"]);
		expect((await fs.stat("/ln")).isDirectory).toBe(true);
		expect((await fs.lstat("/ln")).isSymbolicLink).toBe(true);
		await fs.writeFile("/ln/g", "G");
		expect(await home.readFile("/dir/g")).toBe("G");
		await fs.mkdir("/ln/sub");
		expect((await home.stat("/dir/sub")).isDirectory).toBe(true);
		expect(await codeOf(fs.realpath("/ln/missing"))).toBe("ENOENT");
	});

	test("cross-mount symlink loops fail with ELOOP", async () => {
		const { fs } = setup();
		await fs.symlink("/home/user/b", "/a");
		await fs.symlink("/a", "/home/user/b");
		expect(await codeOf(fs.readFile("/a"))).toBe("ELOOP");
		expect(await codeOf(fs.realpath("/home/user/b"))).toBe("ELOOP");
		expect(await fs.exists("/a")).toBe(false);
	});

	test("non-ENOENT readdir errors propagate; null bytes are rejected", async () => {
		const fs = new MountableFs();
		await fs.writeFile("/f", "f");
		expect(await codeOf(fs.readdir("/f"))).toBe("ENOTDIR");
		expect(await codeOf(fs.readFile("/a\0"))).toBe("EINVAL");
		expect(await fs.exists("/a\0")).toBe(false);
	});

	test("rename refuses a mount point as the destination", async () => {
		const { fs } = setup();
		await fs.mkdir("/0");
		expect(await codeOf(fs.mv("/0", "/home/user"))).toBe("EBUSY");
		expect(await fs.exists("/0")).toBe(true);
	});

	test("cross-mount rename does not merge into a nonempty directory", async () => {
		const { fs } = setup();
		await fs.mkdir("/0");
		await fs.writeFile("/home/user/0/1", "x");
		expect(await codeOf(fs.mv("/0", "/home/user/0"))).toBe("ENOTEMPTY");
		expect(await fs.exists("/0")).toBe(true);
	});

	test("cross-mount rename replaces a destination link, not its referent", async () => {
		const { fs } = setup();
		await fs.writeFile("/0", "source");
		await fs.symlink("/0", "/home/user/1");
		await fs.mv("/0", "/home/user/1");
		expect(await fs.readFile("/home/user/1")).toBe("source");
		expect((await fs.lstat("/home/user/1")).isFile).toBe(true);
	});
});

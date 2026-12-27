import { describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { cleanupTmpDir, cleanupTmpDirSync, isStrictlyInside } from "../test-utils.js";

const TEMP_KEYS = ["TMPDIR", "TEMP", "TMP"] as const;

/**
 * Runs with the temp directory set to `<own>/temp`, so paths "outside the temp
 * directory" are still inside a directory this test made.
 */
async function withOwnTemp(run: (own: string, temp: string) => Promise<void>): Promise<void> {
	const own = realpathSync(mkdtempSync(join(tmpdir(), "bound-test-utils-")));
	const temp = join(own, "temp");
	mkdirSync(temp);
	const saved = TEMP_KEYS.map((key) => [key, process.env[key]] as const);
	try {
		for (const key of TEMP_KEYS) process.env[key] = temp;
		expect(tmpdir()).toBe(temp);
		await run(own, temp);
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		cleanupTmpDirSync(own);
	}
}

describe.each([
	["cleanupTmpDir", cleanupTmpDir],
	["cleanupTmpDirSync", cleanupTmpDirSync],
] as const)("%s", (_name, cleanup) => {
	it("removes a database with its SQLite sidecar files and nothing else", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-test-utils-"));
		try {
			for (const name of [
				"a.db",
				"a.db-wal",
				"a.db-shm",
				"a.db-journal",
				"a.db-other",
				"b.db-wal",
			]) {
				writeFileSync(join(dir, name), "x");
			}
			await cleanup(join(dir, "a.db"));
			expect(readdirSync(dir).sort()).toEqual(["a.db-other", "b.db-wal"]);
		} finally {
			await cleanup(dir);
		}
	});

	it("removes sidecars left behind after the database itself is gone", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-test-utils-"));
		try {
			writeFileSync(join(dir, "a.db-wal"), "x");
			await cleanup(join(dir, "a.db"));
			expect(readdirSync(dir)).toEqual([]);
		} finally {
			await cleanup(dir);
		}
	});

	it("ignores an empty path instead of deleting sidecar names in the working directory", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-test-utils-"));
		const cwd = process.cwd();
		try {
			writeFileSync(join(dir, "-wal"), "x");
			process.chdir(dir);
			await cleanup("");
			expect(readdirSync(dir)).toEqual(["-wal"]);
		} finally {
			process.chdir(cwd);
			await cleanup(dir);
		}
	});

	const refuses = async (path: string) => {
		await expect((async () => cleanup(path))()).rejects.toThrow(/inside the temp directory/);
	};

	it("refuses a relative path", async () => {
		await withOwnTemp(async (_own, temp) => {
			const cwd = process.cwd();
			mkdirSync(join(temp, "kept"));
			try {
				process.chdir(temp);
				await refuses("kept");
			} finally {
				process.chdir(cwd);
			}
			expect(existsSync(join(temp, "kept"))).toBe(true);
		});
	});

	it("refuses the temp directory itself", async () => {
		await withOwnTemp(async (_own, temp) => {
			await refuses(temp);
			await refuses(join(temp, "a", ".."));
			expect(existsSync(temp)).toBe(true);
		});
	});

	it("refuses paths outside the temp directory, including a sibling with the same prefix", async () => {
		await withOwnTemp(async (own, temp) => {
			mkdirSync(join(own, "temp-sibling"));
			await refuses(join(own, "temp-sibling"));
			await refuses(`${temp}/../temp-sibling`);
			await refuses(join(own, "missing", "a.db"));
			expect(existsSync(join(own, "temp-sibling"))).toBe(true);
		});
	});

	it("refuses a path that leaves the temp directory through a symlink", async () => {
		await withOwnTemp(async (own, temp) => {
			mkdirSync(join(own, "outside", "kept"), { recursive: true });
			symlinkSync(join(own, "outside"), join(temp, "link"), "junction");
			await refuses(join(temp, "link", "kept"));
			expect(existsSync(join(own, "outside", "kept"))).toBe(true);
		});
	});

	it("removes a symlink without touching what it points to", async () => {
		await withOwnTemp(async (own, temp) => {
			mkdirSync(join(own, "outside", "kept"), { recursive: true });
			symlinkSync(join(own, "outside"), join(temp, "link"), "junction");
			await cleanup(`${join(temp, "link")}/`);
			expect(readdirSync(temp)).toEqual([]);
			expect(existsSync(join(own, "outside", "kept"))).toBe(true);
		});
	});

	it("accepts both spellings of a temp directory that is a symlink", async () => {
		await withOwnTemp(async (own, temp) => {
			const link = join(own, "temp-link");
			symlinkSync(temp, link, "junction");
			for (const key of TEMP_KEYS) process.env[key] = link;
			mkdirSync(join(temp, "a"));
			mkdirSync(join(temp, "b"));
			await cleanup(join(link, "a"));
			await cleanup(join(temp, "b"));
			await cleanup(join(link, "gone", "a.db"));
			expect(readdirSync(temp)).toEqual([]);
			await refuses(temp);
			await refuses(link);
			expect(existsSync(temp)).toBe(true);
		});
	});
});

describe("isStrictlyInside", () => {
	it.each([
		["C:\\Users\\a\\Temp", "c:\\users\\A\\TEMP\\x", true],
		["C:\\Users\\a\\Temp", "C:/Users/a/Temp/x/y.db", true],
		["C:\\Users\\a\\Temp\\", "C:\\Users\\a\\Temp\\..x", true],
		["C:\\Users\\a\\Temp", "c:/users/a/temp/", false],
		["C:\\Users\\a\\Temp", "C:\\Users\\a\\Temp2\\x", false],
		["C:\\Users\\a\\Temp", "C:\\Users\\a", false],
		["C:\\Users\\a\\Temp", "D:\\Users\\a\\Temp\\x", false],
	])("on Windows, %s contains %s: %p", (root, path, expected) => {
		expect(isStrictlyInside(root, path, win32)).toBe(expected);
	});

	it.each([
		["/tmp", "/tmp/x", true],
		["/tmp", "/tmp/..x", true],
		["/tmp", "/tmp/", false],
		["/tmp", "/tmp2/x", false],
		["/tmp", "/", false],
	])("on POSIX, %s contains %s: %p", (root, path, expected) => {
		expect(isStrictlyInside(root, path, posix)).toBe(expected);
	});
});

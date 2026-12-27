import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir, cleanupTmpDirSync } from "../test-utils.js";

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
});

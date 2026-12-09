import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { loadDotenvIfReadable, parseDotenv } from "../lib/dotenv";

describe("dotenv", () => {
	it("parses KEY=VALUE, quotes, comments, and export prefixes", () => {
		const parsed = parseDotenv(
			[
				"# comment",
				"",
				"PLAIN=abc",
				'DOUBLE="hello world"',
				"SINGLE='keep $literal'",
				"export EXPORTED=yes",
				"BAD-KEY=ignored",
				"NO_EQUALS",
			].join("\n"),
		);
		expect([...parsed.entries()]).toEqual([
			["PLAIN", "abc"],
			["DOUBLE", "hello world"],
			["SINGLE", "keep $literal"],
			["EXPORTED", "yes"],
		]);
	});

	it("loads .env for manual runs without overwriting existing env vars", () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-dotenv-"));
		try {
			writeFileSync(join(dir, ".env"), "EXISTING=from-file\nFRESH=loaded\n");
			const env: NodeJS.ProcessEnv = { EXISTING: "from-shell" };
			loadDotenvIfReadable(dir, ["start"], env);
			expect(env.EXISTING).toBe("from-shell");
			expect(env.FRESH).toBe("loaded");
		} finally {
			cleanupTmpDirSync(dir);
		}
	});

	it("skips .env for supervise and BOUND_SUPERVISED=1 runs", () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-dotenv-skip-"));
		try {
			writeFileSync(join(dir, ".env"), "SECRET=should-not-load\n");
			const supEnv: NodeJS.ProcessEnv = {};
			loadDotenvIfReadable(dir, ["supervise", "--config-dir", dir], supEnv);
			expect(supEnv.SECRET).toBeUndefined();

			const childEnv: NodeJS.ProcessEnv = { BOUND_SUPERVISED: "1" };
			loadDotenvIfReadable(dir, ["start"], childEnv);
			expect(childEnv.SECRET).toBeUndefined();
		} finally {
			cleanupTmpDirSync(dir);
		}
	});

	it("silently ignores missing .env files", () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-dotenv-missing-"));
		try {
			const env: NodeJS.ProcessEnv = {};
			expect(() => loadDotenvIfReadable(dir, ["start"], env)).not.toThrow();
			expect(Object.keys(env)).toEqual([]);
		} finally {
			cleanupTmpDirSync(dir);
		}
	});
});

it("loads a valid __proto__ variable as an own string in an environment record", () => {
	const dir = mkdtempSync(join(tmpdir(), "bound-dotenv-own-key-"));
	try {
		writeFileSync(join(dir, ".env"), "__proto__=\n");
		const env: NodeJS.ProcessEnv = {};
		loadDotenvIfReadable(dir, ["start"], env);
		expect(Object.getOwnPropertyDescriptor(env, "__proto__")?.value).toBe("");
	} finally {
		cleanupTmpDirSync(dir);
	}
});

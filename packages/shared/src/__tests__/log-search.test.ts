import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	describeFsError,
	LOG_SEARCH_MAX_LINE_CHARS,
	LOG_SEARCH_MAX_OUTPUT_CHARS,
	logSearchRequestPayloadSchema,
	searchLogDir,
} from "../log-search.js";
import { cleanupTmpDirSync } from "../test-utils.js";

function rec(timeMs: number, msg: string): string {
	return JSON.stringify({ level: 30, time: timeMs, msg });
}

const T0 = Date.parse("2026-12-15T07:00:00.000Z");

describe("searchLogDir", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "bound-log-search-"));
	});
	afterEach(() => cleanupTmpDirSync(dir));

	it("searches current and rotated files oldest generation first with timestamps", async () => {
		writeFileSync(
			join(dir, "bound.log.2"),
			`${rec(T0, "stream abc start")}\n${rec(T0 + 1, "other")}\n`,
		);
		writeFileSync(join(dir, "bound.log.1"), `${rec(T0 + 2, "stream abc chunk")}\n`);
		writeFileSync(join(dir, "bound.log"), `${rec(T0 + 3, "stream abc end")}\nplain abc line\n`);
		writeFileSync(join(dir, "unrelated.log"), `${rec(T0, "abc")}\n`);

		const r = await searchLogDir(dir, { pattern: "abc" });
		expect(r.files.map((f) => f.name)).toEqual(["bound.log.2", "bound.log.1", "bound.log"]);
		expect(r.matches.map((m) => [m.file, m.line, m.time])).toEqual([
			["bound.log.2", 1, new Date(T0).toISOString()],
			["bound.log.1", 1, new Date(T0 + 2).toISOString()],
			["bound.log", 1, new Date(T0 + 3).toISOString()],
			["bound.log", 2, null],
		]);
		expect(r.total_matches).toBe(4);
		expect(r.truncated).toBe(false);
	});

	it("applies the time window and skips lines without a time", async () => {
		writeFileSync(
			join(dir, "bound.log"),
			[
				rec(T0, "x early"),
				rec(T0 + 60_000, "x mid"),
				rec(T0 + 120_000, "x late"),
				"x untimed",
			].join("\n"),
		);
		const r = await searchLogDir(dir, {
			pattern: "x",
			since: new Date(T0 + 30_000).toISOString(),
			until: new Date(T0 + 90_000).toISOString(),
		});
		expect(r.matches.map((m) => m.text)).toEqual([rec(T0 + 60_000, "x mid")]);
	});

	it("supports regex and ignore_case", async () => {
		writeFileSync(
			join(dir, "bound.log"),
			`${rec(T0, "Relay TIMEOUT 22026b6b")}\n${rec(T0, "ok")}\n`,
		);
		expect((await searchLogDir(dir, { pattern: "timeout", ignore_case: true })).total_matches).toBe(
			1,
		);
		expect((await searchLogDir(dir, { pattern: "timeout" })).total_matches).toBe(0);
		expect(
			(await searchLogDir(dir, { pattern: "TIME\\w+ [0-9a-f]{8}", regex: true })).total_matches,
		).toBe(1);
	});

	it("keeps the most recent max_lines matches and counts the rest as truncated", async () => {
		writeFileSync(
			join(dir, "bound.log"),
			Array.from({ length: 10 }, (_, i) => rec(T0 + i, `hit ${i}`)).join("\n"),
		);
		const r = await searchLogDir(dir, { pattern: "hit", max_lines: 3 });
		expect(r.matches.map((m) => m.text)).toEqual([7, 8, 9].map((i) => rec(T0 + i, `hit ${i}`)));
		expect(r.total_matches).toBe(10);
		expect(r.omitted_matches).toBe(7);
		expect(r.truncated).toBe(true);
		expect(r.truncated_reason).toBe("max_lines");
	});

	it("cuts long lines and caps total output size, recording both", async () => {
		const long = `hit ${"y".repeat(LOG_SEARCH_MAX_LINE_CHARS * 2)}`;
		const count = Math.ceil(LOG_SEARCH_MAX_OUTPUT_CHARS / LOG_SEARCH_MAX_LINE_CHARS) + 10;
		writeFileSync(join(dir, "bound.log"), Array.from({ length: count }, () => long).join("\n"));
		const r = await searchLogDir(dir, { pattern: "hit", max_lines: 2000 });
		expect(r.matches[0]?.text.length).toBe(LOG_SEARCH_MAX_LINE_CHARS);
		expect(r.matches[0]?.line_chars).toBe(long.length);
		expect(r.matches.length).toBeLessThan(count);
		expect(r.total_matches).toBe(count);
		expect(r.omitted_matches).toBe(count - r.matches.length);
		expect(r.truncated_reason).toBe("output_size");
		expect(r.matches.at(-1)?.line).toBe(count);
	});

	it("reports a missing directory as not found and an empty one explicitly", async () => {
		const missing = await searchLogDir(join(dir, "nope"), { pattern: "x" });
		expect(missing.error).toStartWith("not found:");
		const empty = await searchLogDir(dir, { pattern: "x" });
		expect(empty.error).toContain("no bound.log files");
	});

	it("names permission failures as access denied, not missing", () => {
		expect(describeFsError({ code: "EACCES" }, "/x")).toBe("access denied: /x");
		expect(describeFsError({ code: "EPERM" }, "/x")).toBe("access denied: /x");
		expect(describeFsError({ code: "ENOENT" }, "/x")).toBe("not found: /x");
	});
});

describe("logSearchRequestPayloadSchema", () => {
	it("rejects unknown fields, invalid regexes, bad timestamps, and oversized max_lines", () => {
		expect(logSearchRequestPayloadSchema.safeParse({ pattern: "x", extra: 1 }).success).toBe(false);
		expect(logSearchRequestPayloadSchema.safeParse({ pattern: "(", regex: true }).success).toBe(
			false,
		);
		expect(logSearchRequestPayloadSchema.safeParse({ pattern: "(" }).success).toBe(true);
		expect(
			logSearchRequestPayloadSchema.safeParse({ pattern: "x", since: "yesterday" }).success,
		).toBe(false);
		expect(logSearchRequestPayloadSchema.safeParse({ pattern: "x", max_lines: 5000 }).success).toBe(
			false,
		);
		expect(logSearchRequestPayloadSchema.safeParse({ pattern: "" }).success).toBe(false);
	});
});

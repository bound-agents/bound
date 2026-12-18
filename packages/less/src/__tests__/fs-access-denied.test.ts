/**
 * #738: file tools must report an operating-system read denial as "access
 * denied", never as a missing path or an empty search. On Windows the
 * AppContainer lowbox shell is denied reads outside the worktree and explicit
 * grants because nothing grants its capability SID access there; before this,
 * the file tools rendered OS denials as missing paths, and boundless_search
 * answered "No matches found (0 files searched)", so the agent concluded the
 * path did not exist.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAstQueryTool, createFindSymbolTool } from "../tools/code-intel";
import { classifyFsError, describeReadFailure } from "../tools/fs-errors";
import { readTool } from "../tools/read";
import { collectPaths, createSearchTool, type SearchDiagnostics } from "../tools/search";

function errno(code: string): NodeJS.ErrnoException {
	const err = new Error(`${code}: synthetic`) as NodeJS.ErrnoException;
	err.code = code;
	return err;
}

describe("classifyFsError", () => {
	it("separates missing paths from denied ones on every platform's codes", () => {
		expect(classifyFsError(errno("ENOENT"))).toBe("not_found");
		expect(classifyFsError(errno("ENOTDIR"))).toBe("not_found");
		// POSIX permission bits and Windows ERROR_ACCESS_DENIED (libuv maps it to EPERM).
		expect(classifyFsError(errno("EACCES"))).toBe("access_denied");
		expect(classifyFsError(errno("EPERM"))).toBe("access_denied");
		expect(classifyFsError(errno("EISDIR"))).toBe("other");
		expect(classifyFsError("not an error")).toBe("other");
		expect(classifyFsError(undefined)).toBe("other");
	});

	it("renders a denial as access denied, not as a missing file", () => {
		const denied = describeReadFailure(errno("EPERM"), "C:/svc/logs/bound.log");
		expect(denied).toContain("access denied");
		expect(denied).toContain("C:/svc/logs/bound.log");
		expect(denied).not.toMatch(/no such file|not found|\bexists?\b/i);
		expect(describeReadFailure(errno("ENOENT"), "x.txt")).toBe(
			"Error: ENOENT: no such file or directory: x.txt",
		);
		expect(describeReadFailure(errno("ENOTDIR"), "a/b")).toBe(
			"Error: ENOTDIR: no such file or directory: a/b",
		);
	});
});

describe("search diagnostics for missing roots", () => {
	let dir: string;
	beforeEach(() => {
		dir = join(tmpdir(), `boundless-denied-${randomBytes(4).toString("hex")}`);
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "a.txt"), "needle\n");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("records a missing root instead of silently returning nothing", () => {
		const diag: SearchDiagnostics = { rootFailures: [], deniedEntries: [] };
		expect(collectPaths(join(dir, "nope"), dir, undefined, diag)).toEqual([]);
		expect(diag.rootFailures).toEqual([{ root: join(dir, "nope"), kind: "not_found" }]);
	});

	it("fails the search when its only root is missing", async () => {
		const result = await createSearchTool("h")(
			{ pattern: "needle", path: "nope" },
			new AbortController().signal,
			dir,
		);
		expect(result.isError).toBe(true);
		expect(result.content[1]?.text).toBe("Error: path not found: nope");
	});

	it("notes a missing root alongside matches from the others", async () => {
		const result = await createSearchTool("h")(
			{ pattern: "needle", paths: ["src", "nope"] },
			new AbortController().signal,
			dir,
		);
		expect(result.isError).toBeUndefined();
		const text = result.content[1]?.text ?? "";
		expect(text).toContain("src/a.txt:1:");
		expect(text).toContain("Note: path not found: nope");
	});
});

// POSIX permission bits stand in for an OS read denial (on Windows, the lowbox shell's missing
// AppContainer grant or the user's own NTFS permissions); root ignores them.
const canDeny =
	process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;

describe.skipIf(!canDeny)("access-denied reporting (POSIX permission bits)", () => {
	let dir: string;
	const locked: string[] = [];
	const lock = (path: string) => {
		chmodSync(path, 0);
		locked.push(path);
	};
	beforeEach(() => {
		dir = join(tmpdir(), `boundless-denied-${randomBytes(4).toString("hex")}`);
		mkdirSync(join(dir, "open"), { recursive: true });
		mkdirSync(join(dir, "logs"), { recursive: true });
		writeFileSync(join(dir, "open", "a.log"), "needle open\n");
		writeFileSync(join(dir, "logs", "bound.log"), "needle hidden\n");
		writeFileSync(join(dir, "secret.log"), "needle secret\n");
	});
	afterEach(() => {
		for (const path of locked.splice(0)) chmodSync(path, 0o755);
		rmSync(dir, { recursive: true, force: true });
	});

	it("boundless_read reports an unreadable file as access denied", async () => {
		lock(join(dir, "secret.log"));
		const result = await readTool({ file_path: "secret.log" }, new AbortController().signal, dir);
		expect(result.isError).toBe(true);
		const text = result.content[1]?.text ?? "";
		expect(text).toContain("access denied");
		expect(text).not.toContain("no such file");
	});

	it("boundless_search fails a denied-only root as access denied", async () => {
		lock(join(dir, "logs"));
		const result = await createSearchTool("h")(
			{ pattern: "needle", path: "logs" },
			new AbortController().signal,
			dir,
		);
		expect(result.isError).toBe(true);
		const text = result.content[1]?.text ?? "";
		expect(text).toContain("Error: access denied: logs");
		expect(text).not.toContain("No matches found");
	});

	it("boundless_search notes denied directories and files skipped by a walk", async () => {
		lock(join(dir, "logs"));
		lock(join(dir, "secret.log"));
		const result = await createSearchTool("h")(
			{ pattern: "needle" },
			new AbortController().signal,
			dir,
		);
		expect(result.isError).toBeUndefined();
		const text = result.content[1]?.text ?? "";
		expect(text).toContain("open/a.log:1:");
		expect(text).toContain("Note: skipped 2 unreadable entries (access denied): logs, secret.log");
	});

	for (const [name, make, args] of [
		["boundless_find_symbol", createFindSymbolTool, { symbol: "needle" }],
		["boundless_ast_query", createAstQueryTool, { query: "functions" }],
	] as const) {
		it(`${name} fails a denied-only root as access denied (#742)`, async () => {
			lock(join(dir, "logs"));
			const result = await make("h")({ ...args, path: "logs" }, new AbortController().signal, dir);
			expect(result.isError).toBe(true);
			const text = result.content[1]?.text ?? "";
			expect(text).toBe("Error: access denied: logs");
		});

		it(`${name} keeps matches and notes denied entries in a mixed walk (#742)`, async () => {
			writeFileSync(join(dir, "open", "a.ts"), "function needle() {}\n");
			lock(join(dir, "logs"));
			lock(join(dir, "secret.log"));
			const result = await make("h")({ ...args }, new AbortController().signal, dir);
			expect(result.isError).toBeUndefined();
			const text = result.content[1]?.text ?? "";
			expect(text).toContain("open/a.ts:1:");
			expect(text).toContain(
				"Note: skipped 2 unreadable entries (access denied): logs, secret.log",
			);
		});
	}
});

describe("code-intel tools on missing roots (#742)", () => {
	let dir: string;
	beforeEach(() => {
		dir = join(tmpdir(), `boundless-ci-missing-${randomBytes(4).toString("hex")}`);
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "a.ts"), "function needle() {}\n");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	for (const [name, make, args] of [
		["boundless_find_symbol", createFindSymbolTool, { symbol: "needle" }],
		["boundless_ast_query", createAstQueryTool, { query: "functions" }],
	] as const) {
		it(`${name} fails a missing-only root as not found, not access denied`, async () => {
			const result = await make("h")({ ...args, path: "nope" }, new AbortController().signal, dir);
			expect(result.isError).toBe(true);
			expect(result.content[1]?.text).toBe("Error: path not found: nope");
		});

		it(`${name} notes a missing root alongside matches from the others`, async () => {
			const result = await make("h")(
				{ ...args, paths: ["src", "nope"] },
				new AbortController().signal,
				dir,
			);
			expect(result.isError).toBeUndefined();
			const text = result.content[1]?.text ?? "";
			expect(text).toContain("src/a.ts:1:");
			expect(text).toContain("Note: path not found: nope");
			expect(text).not.toContain("access denied");
		});
	}
});

it.skipIf(process.platform !== "win32")(
	"code-intel distinguishes NTFS denial, absence, and readable matches (#742)",
	async () => {
		const dir = join(tmpdir(), `boundless-ntfs-${randomBytes(4).toString("hex")}`);
		const denied = join(dir, "locked");
		const readable = join(dir, "src");
		// On a directory RD is List Directory. Deny only that right, on this fixture only.
		// Do not grant access or modify the DACL on any real workspace or profile path.
		const acl = (...args: string[]) =>
			spawnSync("icacls.exe", [denied, ...args], {
				encoding: "utf8",
				windowsHide: true,
			});
		mkdirSync(denied, { recursive: true });
		try {
			mkdirSync(readable);
			writeFileSync(join(readable, "a.ts"), "function needle() {}\n");
			writeFileSync(join(denied, "hidden.ts"), "function needle() {}\n");
			const lock = acl("/deny", "*S-1-1-0:(RD)");
			expect(lock.status, `${lock.stdout}\n${lock.stderr}`).toBe(0);
			const signal = new AbortController().signal;
			for (const [make, args] of [
				[createFindSymbolTool, { symbol: "needle" }],
				[createAstQueryTool, { query: "functions" }],
			] as const) {
				const run = make("h");
				const locked = await run({ ...args, path: "locked" }, signal, dir);
				expect(locked.isError).toBe(true);
				expect(locked.content[1]?.text).toBe("Error: access denied: locked");
				const missing = await run({ ...args, path: "nope" }, signal, dir);
				expect(missing.isError).toBe(true);
				expect(missing.content[1]?.text).toBe("Error: path not found: nope");
				const mixed = await run({ ...args, paths: [".", "nope"] }, signal, dir);
				expect(mixed.isError).toBeUndefined();
				const text = mixed.content[1]?.text ?? "";
				expect(text).toContain("src/a.ts:1:");
				expect(text).toContain("Note: skipped 1 unreadable entry (access denied): locked");
				expect(text).toContain("Note: path not found: nope");
				expect(text).not.toContain("hidden.ts");
			}
		} finally {
			acl("/remove:d", "*S-1-1-0");
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

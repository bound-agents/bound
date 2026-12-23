/**
 * #738: file tools must report an operating-system read denial as "access
 * denied", never as a missing path or an empty search. On Windows the
 * AppContainer lowbox shell is denied reads outside the worktree and explicit
 * grants because nothing grants its capability SID access there; before this,
 * the file tools rendered OS denials as missing paths, and boundless_search
 * answered "No matches found (0 files searched)", so the agent concluded the
 * path did not exist.
 */

import { dlopen, FFIType, ptr } from "bun:ffi";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

	it("boundless_read keeps readable files in a batch beside denied and missing ones (#742)", async () => {
		lock(join(dir, "secret.log"));
		const result = await readTool(
			{ paths: ["open/a.log", "secret.log", "nope.log"] },
			new AbortController().signal,
			dir,
		);
		expect(result.isError).toBeUndefined();
		const text = result.content[1]?.text ?? "";
		expect(text).toContain("needle open");
		expect(text).toContain("access denied: secret.log");
		expect(text).toContain("Error: ENOENT: no such file or directory: nope.log");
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

	it("boundless_search fails a denied file root as access denied, not an empty search (#742)", async () => {
		lock(join(dir, "secret.log"));
		const result = await createSearchTool("h")(
			{ pattern: "needle", path: "secret.log" },
			new AbortController().signal,
			dir,
		);
		expect(result.isError).toBe(true);
		expect(result.content[1]?.text).toBe("Error: access denied: secret.log");
	});

	it("boundless_search keeps matches beside a denied file root (#742)", async () => {
		lock(join(dir, "secret.log"));
		const result = await createSearchTool("h")(
			{ pattern: "needle", paths: ["open", "secret.log", "nope"] },
			new AbortController().signal,
			dir,
		);
		expect(result.isError).toBeUndefined();
		const text = result.content[1]?.text ?? "";
		expect(text).toContain("open/a.log:1:");
		expect(text).toContain("Note: access denied: secret.log");
		expect(text).toContain("Note: path not found: nope");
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

		it(`${name} fails a denied file root as access denied (#742)`, async () => {
			writeFileSync(join(dir, "locked.ts"), "function needle() {}\n");
			lock(join(dir, "locked.ts"));
			const result = await make("h")(
				{ ...args, path: "locked.ts" },
				new AbortController().signal,
				dir,
			);
			expect(result.isError).toBe(true);
			expect(result.content[1]?.text).toBe("Error: access denied: locked.ts");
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

// Bun opens Windows directories with FILE_OPEN_FOR_BACKUP_INTENT. An elevated
// CI token can therefore list a directory despite the fixture's NTFS deny ACE.
// Disable only SeBackupPrivilege, and restore the token after the test.
async function withoutBackupPrivilege(run: () => Promise<void>): Promise<void> {
	const { i32, i64, ptr: pointer, u32 } = FFIType;
	const kernel = dlopen("kernel32.dll", {
		// Keep HANDLEs opaque: GetCurrentProcess returns the -1 pseudo-handle.
		GetCurrentProcess: { args: [], returns: i64 },
		GetLastError: { args: [], returns: u32 },
		CloseHandle: { args: [i64], returns: i32 },
	});
	try {
		const advapi = dlopen("advapi32.dll", {
			OpenProcessToken: { args: [i64, u32, pointer], returns: i32 },
			LookupPrivilegeValueW: { args: [pointer, pointer, pointer], returns: i32 },
			AdjustTokenPrivileges: {
				args: [i64, i32, pointer, u32, pointer, pointer],
				returns: i32,
			},
		});
		try {
			const tokenOut = new BigInt64Array(1);
			// TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY
			const opened = advapi.symbols.OpenProcessToken(
				kernel.symbols.GetCurrentProcess(),
				0x28,
				ptr(tokenOut),
			);
			if (!opened) throw new Error(`OpenProcessToken: ${kernel.symbols.GetLastError()}`);
			const token = tokenOut[0]!;
			try {
				// TOKEN_PRIVILEGES: count, LUID low/high, attributes (0 = disabled).
				const requested = new Uint32Array([1, 0, 0, 0]);
				const name = Buffer.from("SeBackupPrivilege\0", "utf16le");
				const found = advapi.symbols.LookupPrivilegeValueW(
					null,
					ptr(name),
					ptr(requested.subarray(1, 3)),
				);
				if (!found) throw new Error(`LookupPrivilegeValueW: ${kernel.symbols.GetLastError()}`);
				const previous = new Uint32Array(4);
				const returned = new Uint32Array(1);
				const adjusted = advapi.symbols.AdjustTokenPrivileges(
					token,
					0,
					ptr(requested),
					previous.byteLength,
					ptr(previous),
					ptr(returned),
				);
				const status = kernel.symbols.GetLastError();
				// ERROR_NOT_ALL_ASSIGNED: the token didn't have SeBackupPrivilege.
				if (!adjusted || (status !== 0 && status !== 1300)) {
					throw new Error(`AdjustTokenPrivileges: ${status}`);
				}
				const failures: unknown[] = [];
				try {
					await run();
				} catch (error) {
					failures.push(error);
				}
				if (previous[0] !== 0) {
					const restored = advapi.symbols.AdjustTokenPrivileges(
						token,
						0,
						ptr(previous),
						0,
						null,
						null,
					);
					const restoreStatus = kernel.symbols.GetLastError();
					if (!restored || restoreStatus !== 0) {
						failures.push(new Error(`Restore SeBackupPrivilege: ${restoreStatus}`));
					}
				}
				if (failures.length === 1) throw failures[0];
				if (failures.length > 1) throw new AggregateError(failures, "NTFS fixture failed");
			} finally {
				kernel.symbols.CloseHandle(token);
			}
		} finally {
			advapi.close();
		}
	} finally {
		kernel.close();
	}
}

it.skipIf(process.platform !== "win32")(
	"file tools distinguish NTFS denial, absence, and readable matches (#742)",
	() =>
		withoutBackupPrivilege(async () => {
			const dir = join(tmpdir(), `boundless-ntfs-${randomBytes(4).toString("hex")}`);
			const denied = join(dir, "locked");
			const deniedFile = join(dir, "secret.ts");
			const readable = join(dir, "src");
			// RD is List Directory on a directory and Read Data on a file. Deny only that right,
			// on these fixtures only. Do not grant access or modify the DACL on any real
			// workspace or profile path.
			const acl = (target: string, ...args: string[]) =>
				spawnSync("icacls.exe", [target, ...args], {
					encoding: "utf8",
					windowsHide: true,
				});
			mkdirSync(denied, { recursive: true });
			try {
				mkdirSync(readable);
				writeFileSync(join(readable, "a.ts"), "function needle() {}\n");
				writeFileSync(join(denied, "hidden.ts"), "function needle() {}\n");
				writeFileSync(deniedFile, "function needle() {}\n");
				for (const target of [denied, deniedFile]) {
					const lock = acl(target, "/deny", "*S-1-1-0:(RD)");
					expect(lock.status, `${lock.stdout}\n${lock.stderr}`).toBe(0);
				}
				// Verify the fixtures through the same OS calls the tools use.
				expect(() => readdirSync(denied, { withFileTypes: true })).toThrow(/\b(?:EACCES|EPERM)\b/);
				expect(() => readFileSync(deniedFile)).toThrow(/\b(?:EACCES|EPERM)\b/);
				const signal = new AbortController().signal;

				const read = await readTool({ file_path: "secret.ts" }, signal, dir);
				expect(read.isError).toBe(true);
				const readText = read.content[1]?.text ?? "";
				expect(readText).toContain("access denied: secret.ts");
				expect(readText).not.toContain("no such file");
				const readMissing = await readTool({ file_path: "nope.ts" }, signal, dir);
				expect(readMissing.content[1]?.text).toBe(
					"Error: ENOENT: no such file or directory: nope.ts",
				);
				const readMixed = await readTool({ paths: ["src/a.ts", "secret.ts"] }, signal, dir);
				expect(readMixed.isError).toBeUndefined();
				const readMixedText = readMixed.content[1]?.text ?? "";
				expect(readMixedText).toContain("function needle");
				expect(readMixedText).toContain("access denied: secret.ts");

				for (const [make, args, hit] of [
					[createSearchTool, { pattern: "needle" }, "src/a.ts:1:"],
					[createFindSymbolTool, { symbol: "needle" }, "src/a.ts:1:"],
					[createAstQueryTool, { query: "functions" }, "src/a.ts:1:"],
				] as const) {
					const run = make("h");
					const locked = await run({ ...args, path: "locked" }, signal, dir);
					expect(locked.isError).toBe(true);
					expect(locked.content[1]?.text).toBe("Error: access denied: locked");
					const lockedFile = await run({ ...args, path: "secret.ts" }, signal, dir);
					expect(lockedFile.isError).toBe(true);
					expect(lockedFile.content[1]?.text).toBe("Error: access denied: secret.ts");
					const missing = await run({ ...args, path: "nope" }, signal, dir);
					expect(missing.isError).toBe(true);
					expect(missing.content[1]?.text).toBe("Error: path not found: nope");
					const mixed = await run({ ...args, paths: [".", "nope"] }, signal, dir);
					expect(mixed.isError).toBeUndefined();
					const text = mixed.content[1]?.text ?? "";
					expect(text).toContain(hit);
					expect(text).toContain(
						"Note: skipped 2 unreadable entries (access denied): locked, secret.ts",
					);
					expect(text).toContain("Note: path not found: nope");
					expect(text).not.toContain("hidden.ts");
				}
			} finally {
				acl(denied, "/remove:d", "*S-1-1-0");
				acl(deniedFile, "/remove:d", "*S-1-1-0");
				rmSync(dir, { recursive: true, force: true });
			}
		}),
);

import { describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeStagedFile, writeEmbeddedLowboxModule } from "../build-lowbox-helper";

function errno(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: simulated`), { code });
}

describe("writeEmbeddedLowboxModule", () => {
	it("writes a null importer when no helper is staged (non-Windows hosts)", () => {
		const stageDir = join(mkdtempSync(join(tmpdir(), "lowbox-stage-")), "_lowbox");
		try {
			writeEmbeddedLowboxModule(null, stageDir);
			const generated = readFileSync(join(stageDir, "embedded.ts"), "utf8");
			expect(generated).toContain("LOWBOX_EMBEDDED_HELPER: { path: string } | null = null");
			expect(generated).toContain('LOWBOX_HELPER_HASH = "none"');
			expect(generated).not.toContain("lowboxbin");
		} finally {
			rmSync(join(stageDir, ".."), { recursive: true, force: true });
		}
	});

	it("stages the helper and emits a file-embedding importer when one is built", () => {
		const work = mkdtempSync(join(tmpdir(), "lowbox-stage-"));
		try {
			const exe = join(work, "bound-lowbox.exe");
			writeFileSync(exe, "MZ-fake-helper");
			const stageDir = join(work, "_lowbox");
			writeEmbeddedLowboxModule(exe, stageDir);
			expect(existsSync(join(stageDir, "bound-lowbox.exe.lowboxbin"))).toBe(true);
			const generated = readFileSync(join(stageDir, "embedded.ts"), "utf8");
			expect(generated).toContain('import bin0 from "./bound-lowbox.exe.lowboxbin"');
			expect(generated).not.toContain('LOWBOX_HELPER_HASH = "none"');

			// Re-running with null clears the previously staged binary in place without
			// calling recursive rmSync on stageDir itself (avoids Bun Windows EFAULT).
			writeEmbeddedLowboxModule(null, stageDir);
			expect(existsSync(join(stageDir, "bound-lowbox.exe.lowboxbin"))).toBe(false);
			expect(readFileSync(join(stageDir, "embedded.ts"), "utf8")).toContain(
				'LOWBOX_HELPER_HASH = "none"',
			);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});

	it("replaces a stale staged helper and clears stray stage entries on repeated staging", () => {
		const work = mkdtempSync(join(tmpdir(), "lowbox-stage-"));
		try {
			const exe = join(work, "bound-lowbox.exe");
			const stageDir = join(work, "_lowbox");
			writeFileSync(exe, "MZ-first-build");
			writeEmbeddedLowboxModule(exe, stageDir);
			const firstHash = readFileSync(join(stageDir, "embedded.ts"), "utf8").match(
				/LOWBOX_HELPER_HASH = "([0-9a-f]+)"/,
			)?.[1];

			writeFileSync(join(stageDir, "stale-artifact.lowboxbin"), "old");
			mkdirSync(join(stageDir, "stale-dir"));
			writeFileSync(join(stageDir, "stale-dir", "nested"), "old");
			writeFileSync(exe, "MZ-second-build");
			writeEmbeddedLowboxModule(exe, stageDir);

			expect(readFileSync(join(stageDir, "bound-lowbox.exe.lowboxbin"), "utf8")).toBe(
				"MZ-second-build",
			);
			expect(existsSync(join(stageDir, "stale-artifact.lowboxbin"))).toBe(false);
			expect(existsSync(join(stageDir, "stale-dir"))).toBe(false);
			const secondHash = readFileSync(join(stageDir, "embedded.ts"), "utf8").match(
				/LOWBOX_HELPER_HASH = "([0-9a-f]+)"/,
			)?.[1];
			expect(firstHash).toBeDefined();
			expect(secondHash).toBeDefined();
			expect(secondHash).not.toBe(firstHash);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});

	it("retries a contended staged-helper removal and then restages it", () => {
		const work = mkdtempSync(join(tmpdir(), "lowbox-stage-"));
		try {
			const exe = join(work, "bound-lowbox.exe");
			const stageDir = join(work, "_lowbox");
			writeFileSync(exe, "MZ-fake-helper");
			writeEmbeddedLowboxModule(exe, stageDir);

			// Windows CI observed EFAULT during staged-file removal (job 143241964290);
			// the cause was not established.
			let failures = 0;
			const sleeps: number[] = [];
			writeEmbeddedLowboxModule(exe, stageDir, {
				platform: "win32",
				sleep: (ms) => sleeps.push(ms),
				unlink: (path) => {
					if (path.endsWith(".lowboxbin") && failures < 2) {
						failures++;
						throw errno("EFAULT");
					}
					unlinkSync(path);
				},
			});
			expect(failures).toBe(2);
			expect(sleeps).toEqual([100, 200]);
			expect(readFileSync(join(stageDir, "bound-lowbox.exe.lowboxbin"), "utf8")).toBe(
				"MZ-fake-helper",
			);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});
});

describe("removeStagedFile", () => {
	it("rethrows a persistent contention error once the retry budget is spent", () => {
		let calls = 0;
		expect(() =>
			removeStagedFile("C:\\stage\\bound-lowbox.exe.lowboxbin", {
				platform: "win32",
				attempts: 3,
				sleep: () => {},
				unlink: () => {
					calls++;
					throw errno("EBUSY");
				},
			}),
		).toThrow("EBUSY");
		expect(calls).toBe(3);
	});

	it("rethrows non-contention errors immediately and treats ENOENT as already removed", () => {
		let calls = 0;
		expect(() =>
			removeStagedFile("/stage/x", {
				platform: "win32",
				sleep: () => {},
				unlink: () => {
					calls++;
					throw errno("EISDIR");
				},
			}),
		).toThrow("EISDIR");
		expect(calls).toBe(1);

		expect(() =>
			removeStagedFile("/stage/x", {
				unlink: () => {
					throw errno("ENOENT");
				},
			}),
		).not.toThrow();
	});

	it("does not retry EFAULT or EPERM off Windows", () => {
		for (const code of ["EFAULT", "EPERM"]) {
			let calls = 0;
			expect(() =>
				removeStagedFile("/stage/x", {
					platform: "linux",
					sleep: () => {},
					unlink: () => {
						calls++;
						throw errno(code);
					},
				}),
			).toThrow(code);
			expect(calls).toBe(1);
		}
	});
});

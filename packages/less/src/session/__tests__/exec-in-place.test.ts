import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { describeErrno, errnoAccessor, execInPlace, libcCandidates } from "../exec-in-place";

const fixture = join(import.meta.dir, "fixtures", "exec-in-place-entry.ts");
const posix = process.platform !== "win32";

describe("libcCandidates", () => {
	it("names libSystem on macOS and libc on Linux", () => {
		expect(libcCandidates("darwin")).toEqual(["libSystem.B.dylib"]);
		expect(libcCandidates("linux")[0]).toBe("libc.so.6");
		expect(libcCandidates("win32")).toEqual([]);
	});
});

describe("execInPlace", () => {
	it("reports unsupported on Windows without loading anything", () => {
		const result = execInPlace(["C:\\boundless.exe"], {}, "win32");
		expect(result.ok).toBe(false);
	});

	it("rejects an empty argv", () => {
		expect(execInPlace([], {}).ok).toBe(false);
	});

	it.skipIf(!posix)(
		"returns a failure carrying errno when execve cannot run the target (#565)",
		() => {
			const result = execInPlace(["/nonexistent/boundless-reexec-target"], { A: "1" });
			expect(result.ok).toBe(false);
			expect(result.reason).toContain("ENOENT (errno");
		},
	);

	it("names errno values and accessors", () => {
		expect(describeErrno(2)).toBe("ENOENT (errno 2)");
		expect(describeErrno(99999)).toBe("errno 99999");
		expect(errnoAccessor("darwin")).toBe("__error");
		expect(errnoAccessor("linux")).toBe("__errno_location");
		expect(errnoAccessor("win32")).toBeNull();
	});

	it.skipIf(!posix)("replaces the process image while preserving the PID and env", async () => {
		const proc = Bun.spawn({
			cmd: [process.execPath, fixture, "first"],
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(stderr).not.toContain("failed:");
		expect(code).toBe(0);
		const first = /first:(\d+)/.exec(stdout)?.[1];
		const second = /second:(\d+):(\S+)/.exec(stdout);
		expect(first).toBeDefined();
		expect(second?.[1]).toBe(first);
		expect(second?.[1]).toBe(String(proc.pid));
		expect(second?.[2]).toBe("carried");
	});
});

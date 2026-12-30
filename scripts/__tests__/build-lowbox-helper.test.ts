import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilerCandidates, compileWithCandidates } from "../build-lowbox-helper";

describe("Windows lowbox compiler discovery", () => {
	it("finds Visual Studio cl.exe ahead of clang-cl.exe off PATH", () => {
		const root = mkdtempSync(join(tmpdir(), "lowbox-visual-studio-"));
		const kits = mkdtempSync(join(tmpdir(), "lowbox-windows-kits-"));
		const msvcRoot = join(root, "VC", "Tools", "MSVC", "14.41.34120");
		const compiler = join(msvcRoot, "bin", "Hostx64", "x64", "cl.exe");
		const sdk = "10.0.26100.0";
		mkdirSync(join(compiler, ".."), { recursive: true });
		writeFileSync(compiler, "");
		mkdirSync(join(kits, "Include", sdk), { recursive: true });
		mkdirSync(join(kits, "Lib", sdk), { recursive: true });

		expect(
			compilerCandidates({
				platform: "win32",
				env: { PATH: "C:\\Windows\\System32" },
				visualStudioRoots: [root],
				windowsKitsRoot: kits,
			}),
		).toEqual([
			{ command: "cl.exe", argsPrefix: [] },
			{
				command: compiler,
				argsPrefix: [],
				env: {
					INCLUDE: [
						join(msvcRoot, "include"),
						join(kits, "Include", sdk, "ucrt"),
						join(kits, "Include", sdk, "um"),
						join(kits, "Include", sdk, "shared"),
					].join(";"),
					LIB: [
						join(msvcRoot, "lib", "x64"),
						join(kits, "Lib", sdk, "ucrt", "x64"),
						join(kits, "Lib", sdk, "um", "x64"),
					].join(";"),
				},
			},
			{ command: "clang-cl.exe", argsPrefix: [] },
		]);
	});

	it("does not add Visual Studio compilers on other platforms", () => {
		expect(
			compilerCandidates({ platform: "linux", env: {}, visualStudioRoots: ["ignored"] }),
		).toEqual([
			{ command: "cl.exe", argsPrefix: [] },
			{ command: "clang-cl.exe", argsPrefix: [] },
		]);
	});
});

describe("compileWithCandidates", () => {
	it("suppresses output from failed fallback candidates when a later candidate succeeds", () => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const attempted: string[] = [];

		compileWithCandidates({
			targetLabel: "bound-lowbox.exe",
			args: ["/nologo", "src.cpp"],
			cwd: "C:\\dist",
			candidates: [
				{ command: "clang-cl.exe", argsPrefix: [] },
				{ command: "C:\\VS\\cl.exe", argsPrefix: [] },
			],
			run: (command) => {
				attempted.push(command);
				if (command === "clang-cl.exe") {
					return { status: 1, stderr: "error STL1000: Unexpected compiler version\n" };
				}
				return { status: 0, stdout: "src.cpp\n" };
			},
			writeStdout: (text) => stdout.push(text),
			writeStderr: (text) => stderr.push(text),
		});

		expect(attempted).toEqual(["clang-cl.exe", "C:\\VS\\cl.exe"]);
		expect(stdout).toEqual(["src.cpp\n"]);
		expect(stderr).toEqual([]);
	});

	it("surfaces real compiler errors even if a later fallback candidate is ENOENT", () => {
		const enoent = Object.assign(new Error("spawn clang-cl.exe ENOENT"), { code: "ENOENT" });

		expect(() =>
			compileWithCandidates({
				targetLabel: "bound-service.exe",
				args: ["/nologo", "src.cpp"],
				cwd: "C:\\dist",
				candidates: [
					{ command: "cl.exe", argsPrefix: [] },
					{ command: "C:\\VS\\cl.exe", argsPrefix: [] },
					{ command: "clang-cl.exe", argsPrefix: [] },
				],
				run: (command) => {
					if (command === "C:\\VS\\cl.exe") {
						return { status: 2, stdout: "src.cpp(12): error C2065: undeclared identifier" };
					}
					return { status: null, error: enoent };
				},
			}),
		).toThrow("src.cpp(12): error C2065: undeclared identifier");
	});
});

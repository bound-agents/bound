import { describe, expect, it } from "bun:test";
import { findLocalPathsInLine, scanContent, shouldSkipFile } from "../validate-no-local-paths";

describe("validate-no-local-paths", () => {
	describe("findLocalPathsInLine", () => {
		it("flags macOS /Users/<name> paths with non-allowlisted usernames", () => {
			const sample = `const p = "${["", "Users", "jdoe", ".local", "bin", "go"].join("/")}";`;
			const hits = findLocalPathsInLine(sample);
			expect(hits).toHaveLength(1);
			expect(hits[0]?.username).toBe("jdoe");
		});

		it("flags Linux /home/<name> paths with non-allowlisted usernames", () => {
			const sample = `cwd=${["", "home", "realdev", "repo"].join("/")}`;
			const hits = findLocalPathsInLine(sample);
			expect(hits).toHaveLength(1);
			expect(hits[0]?.username).toBe("realdev");
		});

		it("flags Windows C:\\Users\\<name> paths, escaped backslashes, forward slashes, and 8.3 names", () => {
			const winBackslash = `// ${["C:", "Users", "JDOE~1", "repo"].join("\\")}`;
			const winEscaped = `const p = "${["C:", "Users", "jdoe", "file.ts"].join("\\\\")}";`;
			const winForward = `const p = "${["C:", "Users", "jdoe", "file.ts"].join("/")}";`;

			expect(findLocalPathsInLine(winBackslash).map((h) => h.username)).toEqual(["JDOE~1"]);
			expect(findLocalPathsInLine(winEscaped).map((h) => h.username)).toEqual(["jdoe"]);
			expect(findLocalPathsInLine(winForward).map((h) => h.username)).toEqual(["jdoe"]);
		});

		it("allows generic fixture and system names case-insensitively", () => {
			const allowed = [
				'const vfs = "/home/user/skills/test/SKILL.md";',
				'const mac = "/Users/alice/Documents/notes.md";',
				'const win = "C:\\\\Users\\\\Public\\\\file.txt";',
				"// Expands 8.3 short components (C:\\Users\\USER~1)",
				'const harness = "cwd=/Users/harness/bound";',
				'const uri = "file:///Users/me/x.ts";',
			];
			for (const line of allowed) {
				expect(findLocalPathsInLine(line)).toEqual([]);
			}
		});

		it("does not flag URL segments like https://example.com/home/docs", () => {
			expect(findLocalPathsInLine("See https://example.com/home/docs for details")).toEqual([]);
			expect(findLocalPathsInLine("api.example.org/Users/profile")).toEqual([]);
		});
	});

	describe("scanContent", () => {
		it("reports file and 1-based line numbers for violations", () => {
			const content = [
				"const ok = '/home/user/ok.txt';",
				`const bad = '${["", "Users", "myname", "secret"].join("/")}';`,
			].join("\n");
			const violations = scanContent("src/example.ts", content);
			expect(violations).toHaveLength(1);
			expect(violations[0]).toMatchObject({
				file: "src/example.ts",
				line: 2,
				username: "myname",
			});
		});
	});

	describe("shouldSkipFile", () => {
		it("skips lockfiles and binary assets but scans source and docs", () => {
			expect(shouldSkipFile("bun.lock")).toBe(true);
			expect(shouldSkipFile("docs/assets/promo_chat.png")).toBe(true);
			expect(shouldSkipFile("packages/less/src/native/bound-lowbox.cpp")).toBe(false);
			expect(shouldSkipFile("packages/less/src/__tests__/sandbox-go-tls.test.ts")).toBe(false);
		});
	});
});

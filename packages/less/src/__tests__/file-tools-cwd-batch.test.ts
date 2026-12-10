import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { computeLineHash } from "@bound/shared";
import { checkShellFileSubstitute, SHELL_FILE_SUBSTITUTE_HINT } from "../tools/db-guard";
import { createEditTool } from "../tools/edit";
import { resolveEffectiveCwd } from "../tools/provenance";
import { readTool } from "../tools/read";
import { readStructureTool } from "../tools/read-structure";
import type { ResolvedSandboxConfig } from "../tools/sandbox-policy";
import { createSearchTool } from "../tools/search";
import { createWriteTool } from "../tools/write";

const signal = () => new AbortController().signal;

function texts(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.slice(1)
		.map((b) => (b.type === "text" ? (b.text ?? "") : ""))
		.join("\n");
}

describe("resolveEffectiveCwd", () => {
	it("falls back to the session cwd for missing, empty, or non-string args", () => {
		for (const arg of [undefined, "", 42, null]) {
			expect(resolveEffectiveCwd("/session", arg)).toBe("/session");
		}
	});

	it("keeps absolute args and resolves relative args against the session cwd", () => {
		const abs = join(tmpdir(), "elsewhere");
		expect(resolveEffectiveCwd("/session", abs)).toBe(abs);
		expect(resolveEffectiveCwd(tmpdir(), "sub")).toBe(join(tmpdir(), "sub"));
	});
});

describe("file tools: cwd and batch paths", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `boundless-cwd-batch-${randomBytes(4).toString("hex")}`);
		mkdirSync(join(tempDir, "wt", "src"), { recursive: true });
		writeFileSync(join(tempDir, "wt", "src", "a.ts"), "export const alpha = 1;\n");
		writeFileSync(join(tempDir, "wt", "src", "b.ts"), "export const beta = 2;\n");
		writeFileSync(join(tempDir, "top.txt"), "top level\n");
	});

	afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

	describe("boundless_read", () => {
		it("resolves file_path against cwd and reports it in provenance", async () => {
			const result = await readTool({ file_path: "src/a.ts", cwd: "wt" }, signal(), tempDir);
			expect(result.isError).toBeUndefined();
			expect(result.content[0]?.text).toContain(`cwd=${join(tempDir, "wt")}`);
			expect(texts(result)).toContain(
				`1:${computeLineHash("export const alpha = 1;")}|export const alpha = 1;`,
			);
		});

		it("reads several files under headers in one text block", async () => {
			const result = await readTool(
				{ paths: ["src/a.ts", "src/b.ts"], cwd: join(tempDir, "wt") },
				signal(),
				tempDir,
			);
			expect(result.isError).toBeUndefined();
			expect(result.content).toHaveLength(2);
			const text = result.content[1]?.text ?? "";
			expect(text).toStartWith("=== src/a.ts ===\n1:");
			expect(text).toContain("\n\n=== src/b.ts ===\n1:");
			expect(text).toContain("beta");
		});

		it("reports a missing file inline without failing the batch", async () => {
			const result = await readTool({ paths: ["top.txt", "nope.txt"] }, signal(), tempDir);
			expect(result.isError).toBeUndefined();
			const text = texts(result);
			expect(text).toContain("=== top.txt ===");
			expect(text).toContain(
				"=== nope.txt ===\nError: ENOENT: no such file or directory: nope.txt",
			);
		});

		it("fails only when every path fails or paths is malformed", async () => {
			const allMissing = await readTool({ paths: ["x.txt", "y.txt"] }, signal(), tempDir);
			expect(allMissing.isError).toBe(true);
			for (const paths of [[], [1], "top.txt"]) {
				const bad = await readTool({ paths }, signal(), tempDir);
				expect(bad.isError).toBe(true);
				expect(texts(bad)).toContain("paths must be a non-empty array");
			}
			const neither = await readTool({}, signal(), tempDir);
			expect(neither.isError).toBe(true);
		});

		it("emits a header text block before an image in a batch", async () => {
			const png = Buffer.concat([
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
				Buffer.alloc(16, 0),
			]);
			writeFileSync(join(tempDir, "pic.png"), png);
			const result = await readTool({ paths: ["top.txt", "pic.png"] }, signal(), tempDir);
			expect(result.content.map((b) => b.type)).toEqual(["text", "text", "image"]);
			expect(result.content[1]?.text).toContain("=== top.txt ===");
			expect(result.content[1]?.text).toContain("\n\n=== pic.png ===");
		});
	});

	describe("boundless_read_structure", () => {
		it("inspects files inside a cwd outside the session directory", async () => {
			const session = join(tempDir, "session");
			mkdirSync(session);
			const result = await readStructureTool(
				{ path: "src/a.ts", cwd: join(tempDir, "wt") },
				signal(),
				session,
			);
			expect(result.isError).toBeUndefined();
			expect(result.content[1]?.text).toContain("alpha");
		});

		it("still rejects traversal out of the effective cwd", async () => {
			const result = await readStructureTool(
				{ path: "../top.txt", cwd: join(tempDir, "wt") },
				signal(),
				tempDir,
			);
			expect(result.isError).toBe(true);
			expect(result.content[1]?.text).toContain("outside the working directory");
		});
	});

	describe("boundless_search", () => {
		const search = createSearchTool("test-host");

		it("searches relative to cwd and accepts a single file path", async () => {
			const result = await search(
				{ pattern: "alpha", path: "src/a.ts", cwd: "wt" },
				signal(),
				tempDir,
			);
			expect(result.isError).toBeUndefined();
			expect(texts(result)).toContain("src/a.ts:1:");
		});

		it("unions paths[] roots and reports each file once", async () => {
			const result = await search(
				{ pattern: "export", paths: ["src", "src/a.ts", "src/b.ts"], cwd: "wt" },
				signal(),
				tempDir,
			);
			const text = texts(result);
			expect(text.match(/src\/a\.ts:1:/g)).toHaveLength(1);
			expect(text.match(/src\/b\.ts:1:/g)).toHaveLength(1);
		});

		it("rejects a malformed paths argument", async () => {
			const result = await search({ pattern: "x", paths: [3] }, signal(), tempDir);
			expect(result.isError).toBe(true);
		});
	});

	describe("write confinement stays on the session cwd", () => {
		const sandboxFor = (dir: string): ResolvedSandboxConfig => ({
			enabled: true,
			writablePaths: [dir],
			network: "open",
			onUnavailable: "error",
		});

		it("boundless_write resolves against cwd inside the session directory", async () => {
			const tool = createWriteTool("h", sandboxFor(tempDir));
			const result = await tool(
				{ file_path: "new.txt", content: "hi", cwd: "wt" },
				signal(),
				tempDir,
			);
			expect(result.isError).toBeUndefined();
			expect(readFileSync(join(tempDir, "wt", "new.txt"), "utf-8")).toBe("hi");
		});

		it("boundless_write cannot escape confinement by pointing cwd outside", async () => {
			const outsideDir = join(homedir(), `.boundless-cwd-deny-${randomBytes(4).toString("hex")}`);
			const tool = createWriteTool("h", sandboxFor(tempDir));
			const result = await tool(
				{ file_path: "x.txt", content: "x", cwd: outsideDir },
				signal(),
				tempDir,
			);
			expect(result.isError).toBe(true);
			expect(existsSync(join(outsideDir, "x.txt"))).toBe(false);
			rmSync(outsideDir, { recursive: true, force: true });
		});

		it("boundless_write still refuses the system DB reached through cwd", async () => {
			mkdirSync(join(tempDir, "data"));
			const tool = createWriteTool("h");
			const result = await tool(
				{ file_path: "bound.db", content: "x", cwd: "data" },
				signal(),
				tempDir,
			);
			expect(result.isError).toBe(true);
			expect(texts(result)).toContain("bound system database");
		});

		it("boundless_edit resolves against cwd and refuses the system DB through cwd", async () => {
			const tool = createEditTool("h", sandboxFor(tempDir));
			const anchor = `1:${computeLineHash("export const beta = 2;")}`;
			const ok = await tool(
				{
					file_path: "src/b.ts",
					cwd: "wt",
					edits: [{ start: anchor, end: anchor, content: "export const beta = 3;" }],
				},
				signal(),
				tempDir,
			);
			expect(ok.isError).toBeUndefined();
			expect(readFileSync(join(tempDir, "wt", "src", "b.ts"), "utf-8")).toContain("beta = 3");

			mkdirSync(join(tempDir, "data"));
			writeFileSync(join(tempDir, "data", "bound.db"), "x\n");
			const denied = await tool(
				{
					file_path: "bound.db",
					cwd: "data",
					edits: [{ start: "1:0000", end: "1:0000", content: "" }],
				},
				signal(),
				tempDir,
			);
			expect(denied.isError).toBe(true);
			expect(texts(denied)).toContain("bound system database");
		});

		it("boundless_edit cannot escape confinement by pointing cwd outside", async () => {
			const outsideDir = join(homedir(), `.boundless-cwd-deny-${randomBytes(4).toString("hex")}`);
			const tool = createEditTool("h", sandboxFor(tempDir));
			const result = await tool(
				{
					file_path: basename(tempDir),
					cwd: outsideDir,
					edits: [{ start: "1:0000", end: "1:0000", content: "" }],
				},
				signal(),
				tempDir,
			);
			expect(result.isError).toBe(true);
			expect(texts(result)).not.toContain("File not found");
		});
	});
});

describe("checkShellFileSubstitute", () => {
	it.each([
		"sed -n '1,40p' src/a.ts",
		"sed -i 's/a/b/' src/a.ts",
		"perl -0pi -i -e 's/a/b/' file.ts",
		"perl -pi -e 's/a/b/' file.ts",
		"perl -0pi -e 's/a/b/' file.ts",
		'perl -0777 -ne "print" a.ts',
		"perl -0777 -pe s/a/b/ a.ts",
		"python3 - <<'EOF'\nopen('x.ts','w').write('y')\nEOF",
		"python -c \"from pathlib import Path; Path('x').write_text('y')\"",
		"cat > src/new.ts <<'EOF'\nexport {}\nEOF",
		"cd pkg && cat >> notes.md <<EOF\nx\nEOF",
	])("hints on %p", (command) => {
		expect(checkShellFileSubstitute(command)).toBe(SHELL_FILE_SUBSTITUTE_HINT);
	});

	it.each([
		"echo hello",
		"seq 1 50000",
		"pwd",
		"ls -la",
		"git status && git diff --stat",
		"bun test packages/less",
		"bun check --no-script -p packages/less",
		"cat /tmp/commit.log",
		"cat > /tmp/msg.txt <<EOF\nx\nEOF",
		"cat >> /tmp/x.log",
		"cat >>/tmp/x",
		"cat >/tmp/x",
		"cat >> /private/tmp/x.log",
		"cat > $TMPDIR/x.txt",
		"cat >> ${TMPDIR}/x.log",
		"cat > /var/folders/ab/T/x.txt",
		"bun run build > /tmp/x.log 2>&1",
		"python3 -c 'print(1)'",
		"python3 -c \"import sys; sys.stdout.write('x')\"",
	])("stays quiet on %p", (command) => {
		expect(checkShellFileSubstitute(command)).toBeNull();
	});

	it("names the file tools and their batch/cwd params in one line", () => {
		expect(SHELL_FILE_SUBSTITUTE_HINT).toStartWith("[guard:shell-file-substitute] advisory: ");
		expect(SHELL_FILE_SUBSTITUTE_HINT).not.toContain("\n");
		expect(SHELL_FILE_SUBSTITUTE_HINT).toContain("paths[] + cwd");
	});
});

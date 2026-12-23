import { beforeEach, describe, expect, it } from "bun:test";
import { InMemoryFs, MountableFs } from "@bound/sandbox";
import { computeLineHash, MAX_SOURCE_STRUCTURE_INPUT_BYTES } from "@bound/shared";
import { type BuiltInTool, createBuiltInTools } from "../built-in-tools";

/** Expected hashline read rendering for a given line. */
function hl(n: number, text: string): string {
	return `${n}:${computeLineHash(text)}|${text}`;
}

/** Build a "LINE:HASH" edit anchor for a given line's content. */
function anchor(line: number, text: string): string {
	return `${line}:${computeLineHash(text)}`;
}

describe("built-in-tools", () => {
	let fs: InstanceType<typeof InMemoryFs>;
	let tools: Map<string, BuiltInTool>;

	beforeEach(() => {
		fs = new InMemoryFs();
		tools = createBuiltInTools(fs);
	});

	/** Helper to retrieve a tool by name, throwing if missing (avoids non-null assertions). */
	function tool(name: string): BuiltInTool {
		const t = tools.get(name);
		if (!t) throw new Error(`Tool "${name}" not found`);
		return t;
	}

	it("creates the built-in VFS tools without the retired retrieve_task stub", () => {
		expect(tools.size).toBe(7);
		expect(tools.has("bms_read")).toBe(true);
		expect(tools.has("bms_read_structure")).toBe(true);
		expect(tools.has("bms_write")).toBe(true);
		expect(tools.has("bms_edit")).toBe(true);
		expect(tools.has("bms_search")).toBe(true);
		expect(tools.has("bms_find_symbol")).toBe(true);
		expect(tools.has("bms_ast_query")).toBe(true);
		// #51: retrieve_task is retired; models must never see the no-op stub.
		expect(tools.has("retrieve_task")).toBe(false);
	});

	it("each tool has a valid toolDefinition", () => {
		for (const [name, tool] of tools) {
			expect(tool.toolDefinition.type).toBe("function");
			expect(tool.toolDefinition.function.name).toBe(name);
			expect(typeof tool.toolDefinition.function.description).toBe("string");
			expect(tool.toolDefinition.function.parameters).toBeDefined();
		}
	});

	describe("read structure", () => {
		it("reads through the VFS and returns anchored symbols without function bodies", async () => {
			fs.writeFileSync(
				"/home/user/sample.ts",
				"export function greeting(name: string) {\n  return `hello ${name}`;\n}\n",
			);
			const result = (await tool("bms_read_structure").execute({
				path: "/home/user/sample.ts",
			})) as string;
			expect(result).toContain("greeting");
			expect(result).toContain(
				`${1}:${computeLineHash("export function greeting(name: string) {")}`,
			);
			expect(result).not.toContain("return `hello ${name}`");
		});

		it("rejects invalid paths, missing files, directories, binary files, and host-shaped paths", async () => {
			fs.writeFileSync("/home/user/binary.bin", `${"a".repeat(8192)}\0content`);
			fs.mkdirSync("/home/user/folder");
			const cases = [
				{},
				{ path: 1 },
				{ path: "/home/user/missing.ts" },
				{ path: "/home/user/folder" },
				{ path: "/home/user/binary.bin" },
				{ path: "C:\\host.ts" },
			];
			for (const input of cases) {
				const result = await tool("bms_read_structure").execute(input as Record<string, unknown>);
				const text =
					typeof result === "string"
						? result
						: result.map((block) => (block.type === "text" ? block.text : "")).join("\n");
				expect(text, JSON.stringify(input)).toContain("Error");
			}
		});

		it("extracts Python, Go, and Rust declarations through the VFS and rejects oversized inputs", async () => {
			const fixtures = [
				[
					"python.py",
					"class Service:\n    pass\n\ndef greeting():\n    pass\n",
					"Service",
					"greeting",
				],
				[
					"go.go",
					"package example\n\ntype Service struct{}\nfunc Greeting() {}\n",
					"Service",
					"Greeting",
				],
				["rust.rs", "pub struct Service;\npub fn greeting() {}\n", "Service", "greeting"],
			] as const;
			for (const [path, source, ...names] of fixtures) {
				fs.writeFileSync(`/home/user/${path}`, source);
				const result = String(
					await tool("bms_read_structure").execute({ path: `/home/user/${path}` }),
				);
				for (const name of names) expect(result).toContain(name);
			}
			fs.writeFileSync("/home/user/too-large.ts", "a".repeat(MAX_SOURCE_STRUCTURE_INPUT_BYTES + 1));
			expect(await tool("bms_read_structure").execute({ path: "/home/user/too-large.ts" })).toBe(
				"Error: source file exceeds read_structure input limit",
			);
		});

		it("bounds large structure output", async () => {
			fs.writeFileSync(
				"/home/user/large.ts",
				Array.from({ length: 4000 }, (_, i) => `export const item${i} = ${i};`).join("\n"),
			);
			const result = String(
				await tool("bms_read_structure").execute({ path: "/home/user/large.ts" }),
			);
			expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(50_000);
			expect(result).toContain("[truncated;");
		});

		it("describes every registered source language", () => {
			const description = tool("bms_read_structure").toolDefinition.function.description;
			expect(description).toContain(".py");
			expect(description).toContain(".go");
			expect(description).toContain(".rs");
		});

		it("exposes path plus an optional cwd parameter", () => {
			const parameters = tool("bms_read_structure").toolDefinition.function.parameters as {
				required: string[];
				properties: Record<string, unknown>;
			};
			expect(parameters.required).toEqual(["path"]);
			expect(Object.keys(parameters.properties)).toEqual(["path", "cwd"]);
		});

		it("resolves a relative path against cwd", async () => {
			fs.writeFileSync("/home/user/proj/src/a.ts", "export const answer = 42;\n");
			const result = String(
				await tool("bms_read_structure").execute({ path: "src/a.ts", cwd: "/home/user/proj" }),
			);
			expect(result).toContain("answer");
		});
	});

	describe("read", () => {
		it("reads a file with line numbers", async () => {
			fs.writeFileSync("/home/user/hello.txt", "line one\nline two\nline three\n");
			const result = await tool("bms_read").execute({ path: "/home/user/hello.txt" });
			expect(result).toContain(hl(1, "line one"));
			expect(result).toContain(hl(2, "line two"));
			expect(result).toContain(hl(3, "line three"));
		});

		it("returns error on ENOENT", async () => {
			const result = await tool("bms_read").execute({ path: "/nope.txt" });
			expect(result).toStartWith("Error:");
			expect(result).toContain("/nope.txt");
		});

		it("returns error on EISDIR", async () => {
			fs.mkdirSync("/home/user/mydir", { recursive: true });
			const result = await tool("bms_read").execute({ path: "/home/user/mydir" });
			expect(result).toStartWith("Error:");
			expect(result).toContain("directory");
		});

		it("detects binary content (NUL byte in first 8KB)", async () => {
			const binary = "hello\0world";
			fs.writeFileSync("/home/user/bin.dat", binary);
			const result = await tool("bms_read").execute({ path: "/home/user/bin.dat" });
			expect(result).toStartWith("Error:");
			expect(result).toContain("binary");
		});

		it("renders exact paginated slices for generated newline-free inputs", async () => {
			const lineSets = [
				["a"],
				["alpha", "βeta", "gamma"],
				Array.from({ length: 7 }, (_, index) => `line-${index + 1}`),
			];

			for (const lines of lineSets) {
				fs.writeFileSync("/home/user/lines.txt", `${lines.join("\n")}\n`);
				for (let offset = 1; offset <= lines.length + 2; offset++) {
					for (let limit = 1; limit <= lines.length + 1; limit++) {
						const result = (await tool("bms_read").execute({
							path: "/home/user/lines.txt",
							offset,
							limit,
						})) as string;
						const expected = lines.slice(offset - 1, offset - 1 + limit);
						const rendered = expected.map((line, index) => hl(offset + index, line));
						const continuation =
							expected.length < lines.length - (offset - 1)
								? `[Use offset=${offset + expected.length} to continue]`
								: undefined;

						expect(result).toBe([...rendered, continuation].filter(Boolean).join("\n"));
					}
				}
			}
		});

		it("rejects invalid offset", async () => {
			fs.writeFileSync("/home/user/f.txt", "x\n");
			const result = await tool("bms_read").execute({ path: "/home/user/f.txt", offset: 0 });
			expect(result).toStartWith("Error:");
			expect(result).toContain("invalid");
		});

		it("rejects limit > 2000", async () => {
			fs.writeFileSync("/home/user/f.txt", "x\n");
			const result = await tool("bms_read").execute({ path: "/home/user/f.txt", limit: 2001 });
			expect(result).toStartWith("Error:");
			expect(result).toContain("invalid");
		});

		it("truncates output to 50,000 bytes without partial lines", async () => {
			// Each line is ~100 chars -> 600 lines ~ 60KB > 50KB
			const longLine = "x".repeat(99);
			const lines = Array.from({ length: 600 }, () => longLine).join("\n");
			fs.writeFileSync("/home/user/big.txt", lines);
			const result = await tool("bms_read").execute({ path: "/home/user/big.txt" });
			// Result must be <= 50,000 bytes
			expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(55_000); // some slack for line nums + hint
			// Must not contain partial lines — every content line should end with x's
			expect(result).toContain("[Use offset=");
		});

		it("renders lines in hashline format (LINE:HASH|content)", async () => {
			fs.writeFileSync("/home/user/f.txt", "hello\n");
			const result = await tool("bms_read").execute({ path: "/home/user/f.txt" });
			expect(result).toMatch(/^1:[0-9a-f]{4}\|hello/m);
		});

		it("documents whole-file default reads and parallel read batching", () => {
			const def = tool("bms_read").toolDefinition.function;
			expect(def.description).toContain("Omit offset and limit");
			expect(def.description).toContain("in parallel");
			expect(def.description).toContain("paths");
			const params = def.parameters as { required?: string[]; properties: Record<string, unknown> };
			expect(params.required ?? []).not.toContain("path");
			expect(Object.keys(params.properties)).toEqual(["path", "paths", "cwd", "offset", "limit"]);
		});

		it("resolves relative paths against /home/user by default and against cwd when given", async () => {
			fs.writeFileSync("/home/user/a.txt", "home\n");
			fs.writeFileSync("/tmp/proj/b.txt", "proj\n");
			expect(await tool("bms_read").execute({ path: "a.txt" })).toBe(hl(1, "home"));
			expect(await tool("bms_read").execute({ path: "b.txt", cwd: "/tmp/proj" })).toBe(
				hl(1, "proj"),
			);
			expect(await tool("bms_read").execute({ path: "../a.txt", cwd: "proj" })).toBe(hl(1, "home"));
			expect(await tool("bms_read").execute({ path: "missing.txt", cwd: "/tmp/proj" })).toBe(
				"Error: file not found: /tmp/proj/missing.txt",
			);
		});

		it("requires path or a non-empty paths array", async () => {
			expect(await tool("bms_read").execute({})).toStartWith("Error:");
			expect(await tool("bms_read").execute({ paths: [] })).toStartWith("Error:");
		});

		it("reads several files in one call as labeled sections with inline per-file errors", async () => {
			fs.writeFileSync("/home/user/proj/one.txt", "first\n");
			fs.writeFileSync("/home/user/proj/two.txt", "second\nthird\n");
			const result = await tool("bms_read").execute({
				paths: ["one.txt", "/home/user/proj/two.txt", "gone.txt"],
				cwd: "/home/user/proj",
			});
			expect(result).toBe(
				[
					`=== /home/user/proj/one.txt ===\n${hl(1, "first")}`,
					`=== /home/user/proj/two.txt ===\n${hl(1, "second")}\n${hl(2, "third")}`,
					"=== /home/user/proj/gone.txt ===\nError: file not found: /home/user/proj/gone.txt",
				].join("\n\n"),
			);
		});

		it("applies offset/limit per file and includes path alongside paths without duplicates", async () => {
			fs.writeFileSync("/home/user/a.txt", "a1\na2\na3\n");
			fs.writeFileSync("/home/user/b.txt", "b1\nb2\n");
			const result = await tool("bms_read").execute({
				path: "a.txt",
				paths: ["a.txt", "b.txt"],
				offset: 2,
				limit: 1,
			});
			expect(result).toBe(
				[
					`=== /home/user/a.txt ===\n${hl(2, "a2")}\n[Use offset=3 to continue]`,
					`=== /home/user/b.txt ===\n${hl(2, "b2")}`,
				].join("\n\n"),
			);
		});

		it("returns an error string when every requested file fails", async () => {
			const result = (await tool("bms_read").execute({
				paths: ["/nope1", "C:\\host.txt"],
			})) as string;
			expect(result).toStartWith("Error: all 2 paths failed to read");
			expect(result).toContain("=== /nope1 ===\nError: file not found: /nope1");
			expect(result).toContain("Error: not a sandbox VFS path: C:\\host.txt");
		});

		it("returns content blocks when a multi-file read includes an image", async () => {
			const png = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
				"base64",
			);
			await fs.writeFile("/home/user/pic.png", png.toString("binary"));
			fs.writeFileSync("/home/user/t.txt", "text\n");
			const result = await tool("bms_read").execute({ paths: ["t.txt", "pic.png"] });
			expect(Array.isArray(result)).toBe(true);
			const blocks = result as Array<{ type: string; text?: string }>;
			expect(blocks.map((b) => b.type)).toEqual(["text", "text", "text", "image"]);
			expect(blocks[0].text).toBe(`=== /home/user/t.txt ===\n${hl(1, "text")}`);
			expect(blocks[1].text).toBe("=== /home/user/pic.png ===");
			expect(blocks[2].text).toBe("Image file: /home/user/pic.png");
		});
	});

	describe("write", () => {
		it("writes a new file and returns byte count", async () => {
			const result = await tool("bms_write").execute({
				path: "/home/user/new.txt",
				content: "hello world",
			});
			expect(result).toContain("Wrote");
			expect(result).toContain("11 bytes");
			expect(result).toContain("/home/user/new.txt");
			// Verify content on disk
			const content = await fs.readFile("/home/user/new.txt");
			expect(content).toBe("hello world");
		});

		it("overwrites existing file", async () => {
			fs.writeFileSync("/home/user/exist.txt", "old");
			const result = await tool("bms_write").execute({
				path: "/home/user/exist.txt",
				content: "new content",
			});
			expect(result).toContain("Wrote");
			expect(await fs.readFile("/home/user/exist.txt")).toBe("new content");
		});

		it("creates parent directories automatically", async () => {
			const result = await tool("bms_write").execute({
				path: "/home/user/deep/nested/dir/file.txt",
				content: "deep",
			});
			expect(result).toContain("Wrote");
			expect(await fs.readFile("/home/user/deep/nested/dir/file.txt")).toBe("deep");
		});

		it("handles UTF-8 multibyte correctly", async () => {
			const content = "cafe\u0301 \u{1F600}"; // cafe + combining accent + emoji
			const result = await tool("bms_write").execute({
				path: "/home/user/utf8.txt",
				content,
			});
			const bytes = Buffer.byteLength(content, "utf8");
			expect(result).toContain(`${bytes} bytes`);
		});
	});

	describe("host path guard", () => {
		it("rejects Windows write paths without creating VFS files", async () => {
			for (const path of [
				"C:\\Users\\user\\Documents\\GitHub\\bound\\scripts\\x.ts",
				"/C:\\Users\\user\\x.ts",
				"C:/Users/user/x.ts",
			]) {
				const result = await tool("bms_write").execute({ path, content: "hi" });
				expect(result).toStartWith("Error:");
				expect(result).toContain("sandbox");
				expect(await fs.readdir("/")).not.toContain(path);
			}
		});

		it("rejects a host-absolute POSIX path on write and names the writable roots", async () => {
			const result = await tool("bms_write").execute({
				path: "/Users/user/Documents/notes.md",
				content: "hi",
			});
			expect(result).toStartWith("Error:");
			expect(result).toContain("/home/user");
			expect(result).toContain("/tmp");
		});

		it("rejects dot-dot traversal escaping a writable root", async () => {
			const result = await tool("bms_write").execute({
				path: "/tmp/../Users/user/escape.txt",
				content: "hi",
			});
			expect(result).toStartWith("Error:");
		});

		it("resolves a relative write path against /home/user", async () => {
			const result = await tool("bms_write").execute({ path: "notes.md", content: "hi" });
			expect(result).toBe("Wrote 2 bytes to /home/user/notes.md");
			expect(await fs.readFile("/home/user/notes.md")).toBe("hi");
		});

		it("resolves a relative write path against cwd and still enforces writable roots", async () => {
			const ok = await tool("bms_write").execute({ path: "x.txt", cwd: "/tmp/work", content: "y" });
			expect(ok).toBe("Wrote 1 bytes to /tmp/work/x.txt");

			const escaped = await tool("bms_write").execute({
				path: "../../etc/passwd",
				cwd: "/tmp/work",
				content: "nope",
			});
			expect(escaped).toStartWith("Error: not a writable sandbox VFS path: /etc/passwd");

			const outside = await tool("bms_write").execute({ path: "f", cwd: "/var", content: "n" });
			expect(outside).toStartWith("Error: not a writable");
		});

		it("rejects a host-shaped cwd on every file tool", async () => {
			const cwd = "C:\\Users\\user";
			const results = await Promise.all([
				tool("bms_read").execute({ path: "a.txt", cwd }),
				tool("bms_read_structure").execute({ path: "a.ts", cwd }),
				tool("bms_write").execute({ path: "a.txt", cwd, content: "x" }),
				tool("bms_edit").execute({ path: "a.txt", cwd, edits: [] }),
				tool("bms_search").execute({ pattern: "x", cwd }),
			]);
			for (const result of results) {
				expect(result).toStartWith("Error: not a sandbox VFS path");
			}
			expect(await fs.readdir("/")).not.toContain("C:\\Users\\user");
		});

		it("allows writes under /tmp", async () => {
			const result = await tool("bms_write").execute({
				path: "/tmp/scratch.txt",
				content: "hi",
			});
			expect(result).toContain("Wrote");
		});

		it("derives writable roots from mount points, covering overlay mounts", async () => {
			const base = new InMemoryFs();
			const mounted = new MountableFs({ base });
			mounted.mount("/home/user", new InMemoryFs());
			mounted.mount("/mnt/repo", new InMemoryFs());
			const mountedTools = createBuiltInTools(mounted);
			const writeTool = mountedTools.get("bms_write");
			if (!writeTool) throw new Error("write tool not found");

			const allowed = await writeTool.execute({
				path: "/mnt/repo/src/file.ts",
				content: "ok",
			});
			expect(allowed).toContain("Wrote");

			const denied = await writeTool.execute({
				path: "/etc/passwd",
				content: "nope",
			});
			expect(denied).toStartWith("Error:");
			expect(denied).toContain("/mnt/repo");
		});

		it("rejects a Windows path on edit with the guard message, not ENOENT", async () => {
			const result = await tool("bms_edit").execute({
				path: "C:\\Users\\user\\code.ts",
				edits: [{ start: "1:abcd", end: "1:abcd", content: "b" }],
			});
			expect(result).toStartWith("Error:");
			expect(result).toContain("sandbox");
		});

		it("rejects a Windows path on read with the guard message", async () => {
			const result = await tool("bms_read").execute({
				path: "C:\\Users\\user\\code.ts",
			});
			expect(result).toStartWith("Error:");
			expect(result).toContain("sandbox");
		});

		it("still reads POSIX paths outside writable roots (shape guard only)", async () => {
			fs.writeFileSync("/var/data.txt", "readable\n");
			const result = await tool("bms_read").execute({ path: "/var/data.txt" });
			expect(result).toContain("readable");
		});
	});

	describe("edit", () => {
		it("applies a single edit and returns unified diff", async () => {
			fs.writeFileSync("/home/user/code.ts", "const x = 1;\nconst y = 2;\n");
			const result = await tool("bms_edit").execute({
				path: "/home/user/code.ts",
				edits: [
					{
						start: anchor(1, "const x = 1;"),
						end: anchor(1, "const x = 1;"),
						content: "const x = 42;",
					},
				],
			});
			expect(result).toContain("-const x = 1;");
			expect(result).toContain("+const x = 42;");
			// Verify file was actually written
			expect(await fs.readFile("/home/user/code.ts")).toBe("const x = 42;\nconst y = 2;\n");
		});

		it("keeps three context lines and correct ranges across separated hunks", async () => {
			const path = "context.txt";
			const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
			fs.writeFileSync(`/home/user/${path}`, `${lines.join("\n")}\n`);
			const result = await tool("bms_edit").execute({
				path,
				edits: [
					{ start: anchor(5, "line 5"), end: anchor(5, "line 5"), content: "first\nextra" },
					{ start: anchor(15, "line 15"), end: anchor(15, "line 15"), content: "" },
				],
			});
			expect(result).toBe(
				[
					`--- /home/user/${path}`,
					`+++ /home/user/${path}`,
					"@@ -2,7 +2,8 @@",
					" line 2",
					" line 3",
					" line 4",
					"-line 5",
					"+first",
					"+extra",
					" line 6",
					" line 7",
					" line 8",
					"@@ -12,7 +13,6 @@",
					" line 12",
					" line 13",
					" line 14",
					"-line 15",
					" line 16",
					" line 17",
					" line 18",
					"",
				].join("\n"),
			);
		});

		it("marks unterminated lines on both sides of a patch", async () => {
			const path = "/home/user/unterminated.txt";
			fs.writeFileSync(path, "keep\nold");
			const result = await tool("bms_edit").execute({
				path,
				edits: [{ start: anchor(2, "old"), end: anchor(2, "old"), content: "new" }],
			});
			expect(result).toBe(
				`--- ${path}\n+++ ${path}\n@@ -1,2 +1,2 @@\n keep\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n`,
			);
			expect(await fs.readFile(path)).toBe("keep\nnew");
		});

		it("uses a zero-length new range when deleting the entire file", async () => {
			const path = "/home/user/empty.txt";
			fs.writeFileSync(path, "old\n");
			const result = await tool("bms_edit").execute({
				path,
				edits: [{ start: anchor(1, "old"), end: anchor(1, "old"), content: "" }],
			});
			expect(result).toBe(`--- ${path}\n+++ ${path}\n@@ -1 +0,0 @@\n-old\n`);
			expect(await fs.readFile(path)).toBe("");
		});

		it("keeps file headers for a no-op edit", async () => {
			const path = "/home/user/unchanged.txt";
			fs.writeFileSync(path, "same\n");
			const result = await tool("bms_edit").execute({
				path,
				edits: [{ start: anchor(1, "same"), end: anchor(1, "same"), content: "same" }],
			});
			expect(result).toBe(`--- ${path}\n+++ ${path}`);
		});

		it("returns error when an anchor's hash is not found", async () => {
			fs.writeFileSync("/home/user/code.ts", "const x = 1;\n");
			const result = await tool("bms_edit").execute({
				path: "/home/user/code.ts",
				edits: [{ start: "1:ffff", end: "1:ffff", content: "whatever" }],
			});
			expect(result).toStartWith("Error:");
			expect(result).toContain("not found");
		});

		it("disambiguates duplicate lines and keeps their order in the patch", async () => {
			const path = "/home/user/repeated.txt";
			fs.writeFileSync(path, "foo\nbar\nfoo\nbar\nfoo\n");
			const result = await tool("bms_edit").execute({
				path,
				edits: [{ start: anchor(3, "foo"), end: anchor(3, "foo"), content: "baz" }],
			});
			expect(result).toBe(
				`--- ${path}\n+++ ${path}\n@@ -1,5 +1,5 @@\n foo\n bar\n-foo\n+baz\n bar\n foo\n`,
			);
			expect(await fs.readFile(path)).toBe("foo\nbar\nbaz\nbar\nfoo\n");
		});

		it("applies multiple edits atomically", async () => {
			fs.writeFileSync("/home/user/code.ts", "aaa\nbbb\nccc\n");
			const result = await tool("bms_edit").execute({
				path: "/home/user/code.ts",
				edits: [
					{ start: anchor(1, "aaa"), end: anchor(1, "aaa"), content: "AAA" },
					{ start: anchor(3, "ccc"), end: anchor(3, "ccc"), content: "CCC" },
				],
			});
			expect(result).toContain("-aaa");
			expect(result).toContain("+AAA");
			expect(result).toContain("-ccc");
			expect(result).toContain("+CCC");
			expect(await fs.readFile("/home/user/code.ts")).toBe("AAA\nbbb\nCCC\n");
		});

		it("rejects all edits if one fails validation (atomic)", async () => {
			fs.writeFileSync("/home/user/code.ts", "aaa\nbbb\n");
			const result = await tool("bms_edit").execute({
				path: "/home/user/code.ts",
				edits: [
					{ start: anchor(1, "aaa"), end: anchor(1, "aaa"), content: "AAA" },
					{ start: "2:ffff", end: "2:ffff", content: "whatever" },
				],
			});
			expect(result).toStartWith("Error:");
			// File must be unchanged
			expect(await fs.readFile("/home/user/code.ts")).toBe("aaa\nbbb\n");
		});

		it("returns error on ENOENT", async () => {
			const result = await tool("bms_edit").execute({
				path: "/nope.txt",
				edits: [{ start: "1:abcd", end: "1:abcd", content: "y" }],
			});
			expect(result).toStartWith("Error:");
			expect(result).toContain("not found");
		});

		it("preserves CRLF on disk and reports a normalized patch without a phantom EOF line", async () => {
			const path = "/home/user/win.txt";
			fs.writeFileSync(path, "line1\r\nline2\r\nline3\r\n");
			const result = await tool("bms_edit").execute({
				path,
				edits: [{ start: anchor(2, "line2"), end: anchor(2, "line2"), content: "LINE2" }],
			});
			expect(result).toBe(
				`--- ${path}\n+++ ${path}\n@@ -1,3 +1,3 @@\n line1\n-line2\n+LINE2\n line3\n`,
			);
			expect(await fs.readFile(path)).toBe("line1\r\nLINE2\r\nline3\r\n");
		});

		it("edits file that originally had a BOM (InMemoryFs strips BOM on read)", async () => {
			// InMemoryFs strips BOM on readFile, so we verify the edit itself works.
			// BOM round-trip preservation is tested via integration with real FS.
			fs.writeFileSync("/home/user/bom.txt", "\uFEFFhello world\n");
			const result = await tool("bms_edit").execute({
				path: "/home/user/bom.txt",
				edits: [
					{
						start: anchor(1, "hello world"),
						end: anchor(1, "hello world"),
						content: "HELLO world",
					},
				],
			});
			const content = await fs.readFile("/home/user/bom.txt");
			expect(content).toContain("HELLO world");
			expect(result).toContain("-hello world");
			expect(result).toContain("+HELLO world");
		});

		it("detects overlapping edits", async () => {
			fs.writeFileSync("/home/user/code.ts", "aaa\nbbb\nccc\n");
			const result = await tool("bms_edit").execute({
				path: "/home/user/code.ts",
				edits: [
					{ start: anchor(1, "aaa"), end: anchor(2, "bbb"), content: "X" },
					{ start: anchor(2, "bbb"), end: anchor(3, "ccc"), content: "Y" },
				],
			});
			expect(result).toStartWith("Error:");
			expect(result).toContain("overlap");
			// File must be unchanged
			expect(await fs.readFile("/home/user/code.ts")).toBe("aaa\nbbb\nccc\n");
		});

		it("produces correct unified diff header", async () => {
			fs.writeFileSync("/home/user/code.ts", "const x = 1;\n");
			const result = await tool("bms_edit").execute({
				path: "/home/user/code.ts",
				edits: [
					{
						start: anchor(1, "const x = 1;"),
						end: anchor(1, "const x = 1;"),
						content: "const x = 2;",
					},
				],
			});
			expect(result).toContain("--- /home/user/code.ts");
			expect(result).toContain("+++ /home/user/code.ts");
			expect(result).toMatch(/@@ -\d/);
		});

		it("edits a relative path resolved against cwd", async () => {
			fs.writeFileSync("/tmp/repo/src/x.ts", "old\n");
			const result = await tool("bms_edit").execute({
				path: "src/x.ts",
				cwd: "/tmp/repo",
				edits: [{ start: anchor(1, "old"), end: anchor(1, "old"), content: "new" }],
			});
			expect(result).toContain("--- /tmp/repo/src/x.ts");
			expect(await fs.readFile("/tmp/repo/src/x.ts")).toBe("new\n");
		});

		it("documents multi-hunk edits[] batching and parallel file edits", () => {
			const def = tool("bms_edit").toolDefinition.function;
			expect(def.description).toContain("single edits array");
			expect(def.description).toContain("in parallel");
			const props = (def.parameters as { properties: Record<string, { description?: string }> })
				.properties;
			expect(props.edits?.description).toContain("single edits array");
		});
	});

	describe("read (image files)", () => {
		it("returns ContentBlock[] with image block for PNG files", async () => {
			// Write a minimal PNG's raw bytes as a string into the VFS
			const pngBuffer = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
				"base64",
			);
			await fs.writeFile("/image.png", pngBuffer.toString("binary"));

			const result = await tool("bms_read").execute({ path: "/image.png" });

			// Should return ContentBlock[] with an image block, not an error string
			expect(Array.isArray(result)).toBe(true);
			const blocks = result as Array<Record<string, unknown>>;
			const imageBlock = blocks.find((b) => b.type === "image");
			expect(imageBlock).toBeDefined();
			expect((imageBlock as Record<string, unknown>).source).toEqual({
				type: "base64",
				media_type: "image/png",
				data: expect.any(String),
			});
		});

		it("base64s the exact stored bytes for a PNG written as raw bytes", async () => {
			// Hydrated uploads and guest writes store true bytes; a UTF-8 decode of
			// them is lossy, so the image block must come from the raw bytes.
			const pngBuffer = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
				"base64",
			);
			await fs.writeFile("/raw.png", new Uint8Array(pngBuffer));

			const result = await tool("bms_read").execute({ path: "/raw.png" });

			expect(Array.isArray(result)).toBe(true);
			const blocks = result as Array<{
				type: string;
				source?: { media_type: string; data: string };
			}>;
			const imageBlock = blocks.find((b) => b.type === "image");
			expect(imageBlock?.source?.media_type).toBe("image/png");
			expect(imageBlock?.source?.data).toBe(pngBuffer.toString("base64"));
		});

		it("returns ContentBlock[] with image block for JPEG files", async () => {
			const jpegBuffer = Buffer.from([
				0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00,
				0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
			]);
			await fs.writeFile("/photo.jpg", jpegBuffer.toString("binary"));

			const result = await tool("bms_read").execute({ path: "/photo.jpg" });

			expect(Array.isArray(result)).toBe(true);
			const blocks = result as Array<Record<string, unknown>>;
			const imageBlock = blocks.find((b) => b.type === "image");
			expect(imageBlock).toBeDefined();
		});

		it("still returns error string for non-image binary files", async () => {
			const binaryContent = String.fromCharCode(0, 1, 2, 3, 4, 5);
			await fs.writeFile("/data.bin", binaryContent);

			const result = await tool("bms_read").execute({ path: "/data.bin" });

			expect(typeof result).toBe("string");
			expect(result as string).toContain("Error: binary content not supported");
		});
	});

	describe("search", () => {
		beforeEach(async () => {
			await fs.writeFile(
				"/src/alpha.ts",
				"const greeting = 'hello world';\nexport { greeting };\n",
			);
			await fs.writeFile("/src/beta.ts", "// HELLO from beta\nfunction f() { return 1; }\n");
			await fs.writeFile("/docs/readme.md", "Say hello to the docs.\n");
		});

		it("names files skipped for exceeding 2 MiB instead of omitting them silently", async () => {
			await fs.writeFile("/src/huge.ts", `const greeting = 1;\n${"x".repeat(2 * 1024 * 1024)}`);
			const search = (await tool("bms_search").execute({ pattern: "greeting" })) as string;
			expect(search).toContain("/src/alpha.ts:1:");
			expect(search).toContain("[skipped 1 file(s) > 2 MiB: /src/huge.ts]");
			const symbols = (await tool("bms_find_symbol").execute({ symbol: "greeting" })) as string;
			expect(symbols).toContain("[skipped 1 file(s) > 2 MiB: /src/huge.ts]");
			const ast = (await tool("bms_ast_query").execute({ query: "functions" })) as string;
			expect(ast).toContain("[skipped 1 file(s) > 2 MiB: /src/huge.ts]");
		});

		it("omits the oversize note when nothing was skipped", async () => {
			const result = (await tool("bms_search").execute({ pattern: "greeting" })) as string;
			expect(result).not.toContain("[skipped");
		});

		it("rejects max_results below 1 on the code-intel tools", async () => {
			const result = (await tool("bms_find_symbol").execute({
				symbol: "greeting",
				max_results: 0,
			})) as string;
			expect(result).toContain("Error");
		});

		it("returns grep-style path:line:hash:preview matches across files", async () => {
			const result = (await tool("bms_search").execute({ pattern: "greeting" })) as string;
			expect(result).toContain("/src/alpha.ts:1:");
			expect(result).toContain("greeting");
			// The match on line 2 should also surface.
			expect(result).toContain("/src/alpha.ts:2:");
		});

		it("is case-sensitive by default and case-insensitive on request", async () => {
			const sensitive = (await tool("bms_search").execute({ pattern: "HELLO" })) as string;
			// Only beta.ts has uppercase HELLO.
			expect(sensitive).toContain("/src/beta.ts:1:");
			expect(sensitive).not.toContain("/src/alpha.ts");

			const insensitive = (await tool("bms_search").execute({
				pattern: "hello",
				case_insensitive: true,
			})) as string;
			expect(insensitive).toContain("/src/alpha.ts:1:");
			expect(insensitive).toContain("/src/beta.ts:1:");
			expect(insensitive).toContain("/docs/readme.md:1:");
		});

		it("treats the pattern as a literal when fixed_strings is set", async () => {
			await fs.writeFile("/src/regex.ts", "a.b matches here\naxb should not\n");
			const result = (await tool("bms_search").execute({
				pattern: "a.b",
				fixed_strings: true,
			})) as string;
			expect(result).toContain("/src/regex.ts:1:");
			expect(result).not.toContain("/src/regex.ts:2:");
		});

		it("scopes to a path prefix when path is provided", async () => {
			const result = (await tool("bms_search").execute({
				pattern: "hello",
				case_insensitive: true,
				path: "/src",
			})) as string;
			expect(result).toContain("/src/alpha.ts");
			expect(result).not.toContain("/docs/readme.md");
		});

		it("skips excluded directories like node_modules", async () => {
			await fs.writeFile("/node_modules/pkg/index.js", "const greeting = 'vendored';\n");
			const result = (await tool("bms_search").execute({ pattern: "greeting" })) as string;
			expect(result).toContain("/src/alpha.ts");
			expect(result).not.toContain("node_modules");
		});

		it("matches the union of path and paths scopes", async () => {
			await fs.writeFile("/other/gamma.ts", "hello gamma\n");
			const result = (await tool("bms_search").execute({
				pattern: "hello",
				case_insensitive: true,
				path: "/docs",
				paths: ["/src/beta.ts"],
			})) as string;
			expect(result).toContain("/docs/readme.md");
			expect(result).toContain("/src/beta.ts");
			expect(result).not.toContain("/src/alpha.ts");
			expect(result).not.toContain("/other/gamma.ts");
		});

		it("resolves relative scopes against cwd and defaults the scope to cwd", async () => {
			await fs.writeFile("/home/user/proj/a.ts", "hello proj\n");
			await fs.writeFile("/home/user/proj/sub/b.ts", "hello sub\n");
			await fs.writeFile("/home/user/elsewhere.ts", "hello elsewhere\n");

			const scoped = (await tool("bms_search").execute({
				pattern: "hello",
				paths: ["sub"],
				cwd: "/home/user/proj",
			})) as string;
			expect(scoped).toContain("/home/user/proj/sub/b.ts");
			expect(scoped).not.toContain("/home/user/proj/a.ts");

			const cwdOnly = (await tool("bms_search").execute({
				pattern: "hello",
				cwd: "/home/user/proj",
			})) as string;
			expect(cwdOnly).toContain("/home/user/proj/a.ts");
			expect(cwdOnly).toContain("/home/user/proj/sub/b.ts");
			expect(cwdOnly).not.toContain("elsewhere");
			expect(cwdOnly).not.toContain("/src/alpha.ts");
		});

		it("returns an error string for an invalid regex", async () => {
			const result = (await tool("bms_search").execute({ pattern: "(" })) as string;
			expect(result.startsWith("Error:")).toBe(true);
		});
	});
});

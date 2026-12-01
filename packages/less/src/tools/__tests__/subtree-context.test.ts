import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { textContentLines, withoutBoundlessProvenance } from "../../tui/util/transcript";
import { createReadTool } from "../read";
import { buildToolSet } from "../registry";
import { SUBTREE_CONTEXT_PREFIX } from "../subtree-context";
import type { ToolHandler, ToolResult } from "../types";

let base: string;
let root: string;
const signal = new AbortController().signal;

function put(rel: string, text: string, under = root): void {
	const path = join(under, rel);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

function texts(result: ToolResult): string[] {
	return result.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text);
}

/** The trailing subtree-guidance block, or undefined when none was appended. */
function guidance(result: ToolResult): string | undefined {
	const last = texts(result).at(-1);
	return last?.startsWith(SUBTREE_CONTEXT_PREFIX) ? last : undefined;
}

function injectedPaths(result: ToolResult): string[] {
	const block = guidance(result) ?? "";
	return [...block.matchAll(/<subtree-context path="([^"]+)">/g)].map((m) => m[1]);
}

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "subtree-ctx-")));
	root = join(base, "repo");
	mkdirSync(root);
	put("AGENTS.md", "root guidance");
	put("src/index.ts", "export {};\n");
});

afterEach(() => {
	cleanupTmpDirSync(base);
});

describe("boundless_read subtree guidance", () => {
	it("appends nested guidance outermost-first after the file body, excluding the session root", async () => {
		put("packages/AGENTS.md", "packages guidance");
		put("packages/foo/AGENTS.md", "foo guidance");
		put("packages/foo/src/a.ts", "const a = 1;\n");
		const read = createReadTool("host");
		const result = await read({ file_path: "packages/foo/src/a.ts" }, signal, root);

		expect(result.isError).toBeUndefined();
		expect(injectedPaths(result)).toEqual(["packages/AGENTS.md", "packages/foo/AGENTS.md"]);
		const all = texts(result);
		// provenance, file body, trailing guidance — the body stays its own block.
		expect(all).toHaveLength(3);
		expect(all[1]).toContain("const a = 1;");
		expect(guidance(result)).toContain("packages guidance");
		expect(guidance(result)).not.toContain("root guidance");
		const block = guidance(result) ?? "";
		expect(block.indexOf("packages guidance")).toBeLessThan(block.indexOf("foo guidance"));
	});

	it("never re-injects the session root's own AGENTS.md", async () => {
		const read = createReadTool("host");
		const result = await read({ file_path: "src/index.ts" }, signal, root);
		expect(guidance(result)).toBeUndefined();
		const top = await read({ file_path: "AGENTS.md" }, signal, root);
		expect(guidance(top)).toBeUndefined();
	});

	it("prefers AGENTS.md over CLAUDE.md and AGENTS.local.md over CLAUDE.local.md", async () => {
		put("a/AGENTS.md", "agents");
		put("a/CLAUDE.md", "claude");
		put("a/AGENTS.local.md", "agents local");
		put("a/CLAUDE.local.md", "claude local");
		put("b/CLAUDE.md", "b claude");
		put("b/CLAUDE.local.md", "b claude local");
		put("a/x.txt", "x");
		put("b/y.txt", "y");
		const read = createReadTool("host");

		const a = await read({ file_path: "a/x.txt" }, signal, root);
		expect(injectedPaths(a)).toEqual(["a/AGENTS.md", "a/AGENTS.local.md"]);
		expect(guidance(a)).not.toContain("claude");

		const b = await read({ file_path: "b/y.txt" }, signal, root);
		expect(injectedPaths(b)).toEqual(["b/CLAUDE.md", "b/CLAUDE.local.md"]);
	});

	it("does not inject README.md, CONTRIBUTING.md, or empty instruction files", async () => {
		put("d/README.md", "readme");
		put("d/CONTRIBUTING.md", "contributing");
		put("d/AGENTS.md", "   \n");
		put("d/CLAUDE.md", "claude fallback");
		put("d/f.txt", "f");
		const read = createReadTool("host");
		const result = await read({ file_path: "d/f.txt" }, signal, root);
		// An empty AGENTS.md does not shadow its CLAUDE.md sibling.
		expect(injectedPaths(result)).toEqual(["d/CLAUDE.md"]);
		expect(guidance(result)).not.toContain("readme");
	});

	it("unions and dedups guidance across a paths[] batch", async () => {
		put("pkg/AGENTS.md", "pkg");
		put("pkg/one/AGENTS.md", "one");
		put("pkg/two/AGENTS.md", "two");
		put("pkg/one/a.ts", "a");
		put("pkg/two/b.ts", "b");
		const read = createReadTool("host");
		const result = await read(
			{ paths: ["pkg/one/a.ts", "pkg/two/b.ts", "missing.ts"] },
			signal,
			root,
		);
		expect(injectedPaths(result)).toEqual([
			"pkg/AGENTS.md",
			"pkg/one/AGENTS.md",
			"pkg/two/AGENTS.md",
		]);
	});

	it("does not re-inject on a second read in the same subtree", async () => {
		put("pkg/AGENTS.md", "pkg");
		put("pkg/a.ts", "a");
		put("pkg/b.ts", "b");
		const read = createReadTool("host");
		expect(injectedPaths(await read({ file_path: "pkg/a.ts" }, signal, root))).toEqual([
			"pkg/AGENTS.md",
		]);
		expect(guidance(await read({ file_path: "pkg/b.ts" }, signal, root))).toBeUndefined();
	});

	it("treats an explicit read of the instruction file as delivered", async () => {
		put("pkg/AGENTS.md", "pkg");
		put("pkg/a.ts", "a");
		const read = createReadTool("host");
		const direct = await read({ file_path: "pkg/AGENTS.md" }, signal, root);
		expect(guidance(direct)).toBeUndefined();
		expect(guidance(await read({ file_path: "pkg/a.ts" }, signal, root))).toBeUndefined();
	});

	it("keeps dedup per tool instance (one per session)", async () => {
		put("pkg/AGENTS.md", "pkg");
		put("pkg/a.ts", "a");
		await createReadTool("host")({ file_path: "pkg/a.ts" }, signal, root);
		const fresh = await createReadTool("host")({ file_path: "pkg/a.ts" }, signal, root);
		expect(injectedPaths(fresh)).toEqual(["pkg/AGENTS.md"]);
	});

	it("does not walk host ancestors for a read outside the session root", async () => {
		put("outside/AGENTS.md", "outside guidance", base);
		put("outside/deep/file.txt", "x", base);
		put("outside/deep/AGENTS.md", "deep guidance", base);
		const read = createReadTool("host");
		const result = await read({ file_path: join(base, "outside/deep/file.txt") }, signal, root);
		expect(result.isError).toBeUndefined();
		expect(guidance(result)).toBeUndefined();
	});

	it("bounds the walk by the session root, not the per-call cwd argument", async () => {
		put("pkg/AGENTS.md", "pkg");
		put("pkg/sub/AGENTS.md", "sub");
		put("pkg/sub/a.ts", "a");
		const read = createReadTool("host");
		const result = await read({ file_path: "sub/a.ts", cwd: "pkg" }, signal, root);
		expect(injectedPaths(result)).toEqual(["pkg/AGENTS.md", "pkg/sub/AGENTS.md"]);
	});

	it("does not inject for a failed read", async () => {
		put("pkg/AGENTS.md", "pkg");
		const read = createReadTool("host");
		const result = await read({ file_path: "pkg/missing.ts" }, signal, root);
		expect(result.isError).toBe(true);
		expect(guidance(result)).toBeUndefined();
	});

	it("is not triggered by search or read_structure", async () => {
		put("pkg/AGENTS.md", "pkg guidance");
		put("pkg/a.ts", "export const needle = 1;\n");
		const { handlers } = buildToolSet({ hostname: "host" });
		const call = (name: string, args: Record<string, unknown>) =>
			(handlers.get(name) as ToolHandler)(args, signal, root);

		const search = await call("boundless_search", { pattern: "needle" });
		const structure = await call("boundless_read_structure", { path: "pkg/a.ts" });
		for (const r of [search, structure]) {
			expect(texts(r).some((t) => t.includes("pkg guidance"))).toBe(false);
		}
		// The read handler from the same tool set still injects on first read.
		const read = await call("boundless_read", { file_path: "pkg/a.ts" });
		expect(injectedPaths(read)).toEqual(["pkg/AGENTS.md"]);
	});

	it("is hidden from the TUI transcript so line counts describe the read file", async () => {
		put("pkg/AGENTS.md", "one\ntwo\nthree");
		put("pkg/a.ts", "a\nb\n");
		const read = createReadTool("host");
		const result = await read({ file_path: "pkg/a.ts" }, signal, root);
		expect(guidance(result)).toBeDefined();
		const lines = textContentLines(withoutBoundlessProvenance(result.content));
		expect(lines).toHaveLength(2);
	});
});

/**
 * #426: the `/sandbox` override must reach the confined file tools, not just
 * the shell. Write/edit/copy capture the startup policy at construction; the
 * dispatcher hands them the thread's EFFECTIVE policy per call through
 * `context.sandbox`, resolved from the live override store.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeLineHash } from "@bound/shared";
import { createCopyTool } from "../copy";
import { createEditTool } from "../edit";
import { SandboxOverrideStore } from "../sandbox-override";
import type { ResolvedSandboxConfig } from "../sandbox-policy";
import type { ToolHandler, ToolResult } from "../types";
import { createWriteTool } from "../write";

const THREAD = "thread-426";
const signal = new AbortController().signal;

// The writable set always includes tmpdir and /tmp, so a path "outside cwd"
// must live somewhere else: a scratch root inside this package's directory.
let root: string;
let cwd: string;
let outside: string;

beforeEach(() => {
	root = join(import.meta.dir, `.live-sandbox-${randomBytes(4).toString("hex")}`);
	cwd = join(root, "work");
	outside = join(root, "elsewhere");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(outside, { recursive: true });
	root = realpathSync(root);
	cwd = realpathSync(cwd);
	outside = realpathSync(outside);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const CONFIGURED: ResolvedSandboxConfig = {
	enabled: true,
	writablePaths: [],
	network: "open",
	onUnavailable: "passthrough",
};

function text(result: ToolResult): string {
	return result.content.map((block) => ("text" in block ? block.text : "")).join("\n");
}

/** Mirror of the TUI dispatch: resolve the thread's override at call time. */
function dispatch(
	store: SandboxOverrideStore,
	handler: ToolHandler,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	const resolver = store.resolverFor(THREAD);
	return handler(args, signal, cwd, { sandbox: resolver(CONFIGURED) });
}

describe("live /sandbox policy reaches the file tools (#426)", () => {
	const write = () => createWriteTool("h", CONFIGURED);
	const edit = () => createEditTool("h", CONFIGURED);
	// main→satellite copies hit the network; satellite→satellite copies stay local.
	const copy = () =>
		createCopyTool({ hostname: "h", boundUrl: "http://127.0.0.1:1", sandbox: CONFIGURED });

	it("denies boundless_write outside cwd under the configured policy", async () => {
		const store = new SandboxOverrideStore();
		const target = join(outside, "w.txt");
		const result = await dispatch(store, write(), { file_path: target, content: "x" });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("outside the sandbox writable set");
		expect(existsSync(target)).toBe(false);
	});

	it("/sandbox off permits write, edit, and copy outside cwd; reset re-enforces", async () => {
		const store = new SandboxOverrideStore();
		store.set(THREAD, { mode: "off" });

		const wTarget = join(outside, "w.txt");
		const w = await dispatch(store, write(), { file_path: wTarget, content: "hello\n" });
		expect(w.isError).toBeFalsy();
		expect(readFileSync(wTarget, "utf8")).toBe("hello\n");

		const e = await dispatch(store, edit(), {
			file_path: wTarget,
			edits: [
				{
					start: `1:${computeLineHash("hello")}`,
					end: `1:${computeLineHash("hello")}`,
					content: "bye",
				},
			],
		});
		expect(e.isError).toBeFalsy();
		expect(readFileSync(wTarget, "utf8")).toBe("bye\n");

		const src = join(cwd, "src.txt");
		writeFileSync(src, "copied");
		const cTarget = join(outside, "c.txt");
		const c = await dispatch(store, copy(), {
			source: "satellite",
			source_path: src,
			target: "satellite",
			target_path: cTarget,
		});
		expect(c.isError).toBeFalsy();
		expect(readFileSync(cTarget, "utf8")).toBe("copied");

		// `/sandbox on` (reset) clears the override: confinement is back.
		store.clear(THREAD);
		const denied = await dispatch(store, write(), {
			file_path: join(outside, "again.txt"),
			content: "x",
		});
		expect(denied.isError).toBe(true);
		expect(text(denied)).toContain("outside the sandbox writable set");
		const deniedCopy = await dispatch(store, copy(), {
			source: "satellite",
			source_path: src,
			target: "satellite",
			target_path: join(outside, "c2.txt"),
		});
		expect(deniedCopy.isError).toBe(true);
		const deniedEdit = await dispatch(store, edit(), {
			file_path: wTarget,
			edits: [
				{ start: `1:${computeLineHash("bye")}`, end: `1:${computeLineHash("bye")}`, content: "no" },
			],
		});
		expect(deniedEdit.isError).toBe(true);
		expect(readFileSync(wTarget, "utf8")).toBe("bye\n");
	});

	it("/sandbox allow <path> permits write, edit, and copy into that path only", async () => {
		const store = new SandboxOverrideStore();
		const added = store.addWritablePath(THREAD, outside, cwd);
		expect(added.ok).toBe(true);

		const wTarget = join(outside, "w.txt");
		const w = await dispatch(store, write(), { file_path: wTarget, content: "one\n" });
		expect(w.isError).toBeFalsy();

		const e = await dispatch(store, edit(), {
			file_path: wTarget,
			edits: [
				{
					start: `1:${computeLineHash("one")}`,
					end: `1:${computeLineHash("one")}`,
					content: "two",
				},
			],
		});
		expect(e.isError).toBeFalsy();
		expect(readFileSync(wTarget, "utf8")).toBe("two\n");

		const src = join(cwd, "src.txt");
		writeFileSync(src, "copied");
		const c = await dispatch(store, copy(), {
			source: "satellite",
			source_path: src,
			target: "satellite",
			target_path: join(outside, "c.txt"),
		});
		expect(c.isError).toBeFalsy();

		// A sibling of the granted path is still confined.
		const other = join(root, "other.txt");
		const denied = await dispatch(store, write(), { file_path: other, content: "x" });
		expect(denied.isError).toBe(true);
		expect(existsSync(other)).toBe(false);

		store.clear(THREAD);
		const reset = await dispatch(store, write(), {
			file_path: join(outside, "r.txt"),
			content: "x",
		});
		expect(reset.isError).toBe(true);
	});

	it("without a per-call context the handler keeps its construction-time policy", async () => {
		const target = join(outside, "w.txt");
		const result = await write()({ file_path: target, content: "x" }, signal, cwd);
		expect(result.isError).toBe(true);
	});
});

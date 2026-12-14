import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { Message } from "@bound/shared";
import { historyNeedsHighlighting } from "../tui/util/history-highlight";

// #683: attach prewarms Shiki only when the loaded history renders code.

let seq = 0;
function msg(role: Message["role"], content: unknown): Message {
	seq++;
	return {
		id: `m${seq}`,
		thread_id: "t1",
		role,
		content: typeof content === "string" ? content : JSON.stringify(content),
		model_id: null,
		tool_name: null,
		created_at: "2026-12-14T00:00:00Z",
		modified_at: null,
		host_origin: "local",
	} as Message;
}

function toolCall(name: string, input: Record<string, unknown>): Message {
	return msg("tool_call", [{ type: "tool_use", id: "tu1", name, input }]);
}

describe("historyNeedsHighlighting (#683)", () => {
	it("is false for an empty or plain-text history", () => {
		expect(historyNeedsHighlighting([])).toBe(false);
		const plain = Array.from({ length: 200 }, (_, i) =>
			msg(i % 2 === 0 ? "user" : "assistant", `plain message ${i} with \`inline code\``),
		);
		expect(historyNeedsHighlighting(plain)).toBe(false);
	});

	it("ignores fences without a language and fences in plaintext-only languages", () => {
		expect(
			historyNeedsHighlighting([
				msg("assistant", "```\nno lang\n```"),
				msg("assistant", "```diff\n+ a\n```"),
				msg("assistant", [{ type: "text", text: "~~~text\nx\n~~~" }]),
			]),
		).toBe(false);
	});

	it("is true for a fenced block in a highlighted language, string or block content", () => {
		expect(historyNeedsHighlighting([msg("assistant", "see:\n```ts\nconst x = 1;\n```")])).toBe(
			true,
		);
		expect(
			historyNeedsHighlighting([
				msg("assistant", [
					{ type: "text", text: "  - item\n    ```python {1}\n    x = 1\n    ```" },
				]),
			]),
		).toBe(true);
		expect(historyNeedsHighlighting([msg("developer", "```json\n{}\n```")])).toBe(true);
	});

	it("is true for tool calls that render highlighted content", () => {
		expect(historyNeedsHighlighting([toolCall("boundless_bash", { command: "ls" })])).toBe(true);
		expect(historyNeedsHighlighting([toolCall("bms_bash", { command: "ls" })])).toBe(true);
		expect(historyNeedsHighlighting([toolCall("query", { sql: "SELECT 1" })])).toBe(true);
		expect(historyNeedsHighlighting([toolCall("yard", { program: "1" })])).toBe(true);
		expect(historyNeedsHighlighting([toolCall("boundless_read", { file_path: "src/a.ts" })])).toBe(
			true,
		);
		expect(historyNeedsHighlighting([toolCall("bms_edit", { path: "/x/run.py", edits: [] })])).toBe(
			true,
		);
		expect(
			historyNeedsHighlighting([toolCall("boundless_write", { file_path: "c.yml", content: "" })]),
		).toBe(true);
	});

	it("is false for tool calls whose content renders plain", () => {
		expect(
			historyNeedsHighlighting([
				toolCall("boundless_read", { file_path: "notes.md" }),
				toolCall("boundless_read", { file_path: "Makefile" }),
				toolCall("boundless_search", { pattern: "foo" }),
				toolCall("memory", { action: "search", key: "x" }),
				msg("tool_result", "plain output"),
			]),
		).toBe(false);
	});
});

// The highlighter is a process-wide singleton other test files warm, so the
// cold-start checks run in fresh Bun processes.
const LESS_ROOT = join(import.meta.dir, "..", "..");
const MODULE = join(import.meta.dir, "..", "tui", "util", "history-highlight.ts");

async function probe(content: string): Promise<Record<string, unknown>> {
	const script = `
import { getHighlighterSync } from "@bound/shared";
import { prewarmForHistory } from ${JSON.stringify(MODULE)};
const messages = [{ id: "m1", thread_id: "t", role: "assistant", content: ${JSON.stringify(content)}, model_id: null, tool_name: null, created_at: "", modified_at: null, host_origin: "local" }];
const ready = prewarmForHistory(messages);
const out = { started: ready !== null };
if (ready) await ready;
await new Promise((r) => setTimeout(r, 50));
out.warm = getHighlighterSync() !== null;
console.log(JSON.stringify(out));
process.exit(0);
`;
	const proc = Bun.spawn([process.execPath, "-e", script], {
		cwd: LESS_ROOT,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
	return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
}

describe("prewarmForHistory (#683)", () => {
	it("leaves Shiki unloaded for a plain-text history", async () => {
		expect(await probe("just words")).toEqual({ started: false, warm: false });
	}, 30000);

	it("warms Shiki before resolving for a history with code", async () => {
		expect(await probe("```ts\nconst x = 1;\n```")).toEqual({ started: true, warm: true });
	}, 30000);
});

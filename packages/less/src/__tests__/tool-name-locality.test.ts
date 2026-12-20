import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { formatStreamingToolInputHeader } from "../tui/components/StreamingToolInputCard";
import { formatToolCardHeader } from "../tui/components/ToolCallCard";
import { tokens } from "../tui/theme";
import { paint } from "../tui/util/fullscreen-layout";
import { isLocalToolCall, toolNameStyle } from "../tui/util/tool-target";

// Tool-name color tracks WHERE a call ran, not its state: bold accent for a
// call on this client's own host, muted for remote satellites, the bms
// sandbox, and server-native tools — pending and completed alike.

describe("isLocalToolCall", () => {
	it("matches a boundless tool whose satellite ref names the local host", () => {
		expect(
			isLocalToolCall("boundless_read", { targetHost: "bound@laptop", localHost: "laptop" }),
		).toBe(true);
		expect(isLocalToolCall("boundless_read", { targetHost: "laptop", localHost: "laptop" })).toBe(
			true,
		);
		expect(
			isLocalToolCall("boundless_shell", { targetHost: "bound@MSI", localHost: "laptop" }),
		).toBe(false);
		expect(isLocalToolCall("bms_bash", { targetHost: "bound@laptop", localHost: "laptop" })).toBe(
			false,
		);
		expect(isLocalToolCall("memory", { targetHost: "bound@laptop", localHost: "laptop" })).toBe(
			false,
		);
		expect(isLocalToolCall("boundless_read", { localHost: "laptop" })).toBe(false);
	});

	it("styles local names with the request accent and every other name muted", () => {
		expect(toolNameStyle(true)).toEqual({
			color: tokens.toolRequestMarker,
			bold: true,
			dim: false,
		});
		expect(toolNameStyle(false)).toEqual({ bold: false, dim: true });
	});
});

describe("live tool card name color", () => {
	const header = (toolName: string, local?: boolean) =>
		formatToolCardHeader({
			toolName,
			startTime: 0,
			terminalColumns: 80,
			frame: 0,
			now: 3_000,
			local,
		});
	const accent = (name: string) => paint(name, { color: tokens.toolRequestMarker, bold: true });
	const muted = (name: string) => paint(name, { dim: true });

	it("paints a running local client tool's name with the request accent", () => {
		for (const [tool, name] of [
			["boundless_read", "read"],
			["boundless_read_structure", "read_structure"],
			["boundless_search", "search"],
			["boundless_shell", "shell"],
		]) {
			expect(header(tool)).toContain(accent(name));
		}
		expect(header("boundless_shell", false)).toContain(muted("shell"));
	});

	it("mutes a streaming remote-satellite or bms call and accents a local one", () => {
		const streaming = (name: string, target?: string) =>
			formatStreamingToolInputHeader({
				input: {
					id: "s",
					name,
					partialArgs: JSON.stringify(target ? { target, command: "ls" } : { command: "ls" }),
					done: true,
				},
				frame: 0,
				startTime: 0,
				terminalColumns: 80,
				now: 1_000,
				localHost: "laptop",
			});
		expect(streaming("boundless_shell", "bound@laptop")).toContain(accent("shell"));
		expect(streaming("boundless_shell", "bound@MSI")).toContain(muted("shell"));
		expect(streaming("bms_bash")).toContain(muted("bash"));
	});
});

// Ink only emits SGR when chalk detects color support, so the committed
// transcript is rendered in a child process with FORCE_COLOR set.
const LESS_ROOT = join(import.meta.dir, "..", "..");
const BLOCK = join(import.meta.dir, "..", "tui", "components", "MessageBlock.tsx");

const PROBE = `
import React from "react";
import { renderToString } from "ink";
import { MessageBlock } from ${JSON.stringify(BLOCK)};
const ESC = String.fromCharCode(27);
const base = { thread_id: "t", model_id: null, created_at: "2026-12-20T00:00:00Z", modified_at: null, host_origin: "h", deleted: 0, exit_code: 0 };
const cases = [
	["local", "boundless_read", "read", "bound@laptop", { file_path: "/w/a.ts" }, "1\\tx"],
	["local", "boundless_read_structure", "read_structure", "bound@laptop", { path: "a.ts" }, "fn a"],
	["local", "boundless_search", "search", "bound@laptop", { pattern: "foo" }, "a.ts:1:x"],
	["local", "boundless_shell", "shell", "bound@laptop", { command: "ls" }, "Exit code: 0\\nstdout:\\nok\\nstderr:\\n"],
	["remote", "boundless_read_structure", "read_structure", "bound@MSI", { path: "a.ts" }, "fn a"],
	["remote", "boundless_shell", "shell", "bound@MSI", { command: "ls" }, "Exit code: 0\\nstdout:\\nok\\nstderr:\\n"],
	["bms", "bms_bash", "bash", null, { command: "ls" }, "Exit code: 0\\nstdout:\\nok\\nstderr:\\n"],
];
// Compact tools and shell suppress their committed call row (the live card is
// their pending state), so an empty row reports "none". Ink merges adjacent
// dim runs (the muted target badge and a muted name), so "muted" matches the
// name anywhere inside one dim run.
const inDimRun = (frame, name) =>
	frame.split(ESC + "[2m").slice(1).some((run) => run.split(ESC)[0].includes(name));
const style = (frame, name) =>
	frame.includes(ESC + "[1m" + ESC + "[36m" + name) ? "accent"
		: inDimRun(frame, name) ? "muted" : frame.includes(name) ? "other" : "none";
const out = [];
for (const [where, tool, name, ref, args, body] of cases) {
	const input = ref ? { ...args, target: ref } : args;
	const call = { ...base, id: "c", role: "tool_call", tool_name: null, metadata: null,
		content: JSON.stringify([{ type: "tool_use", id: "tu", name: tool, input }]) };
	const result = { ...base, id: "r", role: "tool_result", tool_name: "tu", content: body,
		metadata: ref ? JSON.stringify({ target_host: ref }) : null };
	const props = { terminalColumns: 100, cwd: "/w", localHostName: "laptop" };
	const pending = renderToString(React.createElement(MessageBlock, { message: call, ...props }), { columns: 100 });
	const done = renderToString(React.createElement(MessageBlock, {
		message: result, toolName: tool, toolInput: input, filePath: args.file_path, ...props,
	}), { columns: 100 });
	out.push({ where, tool, pending: style(pending, name), done: style(done, name) });
}
console.log(JSON.stringify(out));
process.exit(0);
`;

describe("committed tool name color", () => {
	it("tracks host locality in both pending and completed rows", async () => {
		const proc = Bun.spawn([process.execPath, "-e", PROBE], {
			cwd: LESS_ROOT,
			env: { ...process.env, FORCE_COLOR: "3" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
		const rows = JSON.parse(stdout.trim().split("\n").at(-1) ?? "[]") as Array<{
			where: string;
			tool: string;
			pending: string;
			done: string;
		}>;
		expect(rows).toEqual([
			{ where: "local", tool: "boundless_read", pending: "none", done: "accent" },
			{ where: "local", tool: "boundless_read_structure", pending: "accent", done: "accent" },
			{ where: "local", tool: "boundless_search", pending: "none", done: "accent" },
			{ where: "local", tool: "boundless_shell", pending: "none", done: "accent" },
			{ where: "remote", tool: "boundless_read_structure", pending: "muted", done: "muted" },
			{ where: "remote", tool: "boundless_shell", pending: "none", done: "muted" },
			{ where: "bms", tool: "bms_bash", pending: "none", done: "muted" },
		]);
	}, 30000);
});

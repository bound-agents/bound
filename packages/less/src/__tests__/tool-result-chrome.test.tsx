import { describe, expect, it } from "bun:test";
import { prewarmHighlighter } from "@bound/shared/syntax";
import { isJsonStructuralLine } from "../tui/components/MessageBlock";
import {
	formatProcessTable,
	parseProcessList,
	summarizeProcessList,
} from "../tui/util/process-list";
import { messageFixture, renderMessageBlock } from "./tui-message-fixtures";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const OFFLOAD =
	'[Tool result offloaded: 145445 characters from "boundless_bash"]\n' +
	"The full output was too large for the context window and has been saved to: /tmp/bound-tool-results/abc.txt\n" +
	"Use bash to read or filter it, e.g.:\n" +
	"  cat /tmp/bound-tool-results/abc.txt | head -100";

function result(
	content: string,
	toolName: string,
	toolInput: Record<string, unknown>,
	exit = 0,
): () => string {
	const { lastFrame } = renderMessageBlock(
		messageFixture({
			id: "r1",
			role: "tool_result",
			tool_name: "tu-1",
			content,
			exit_code: exit,
		}),
		{ toolName, toolInput, terminalColumns: 100 },
	);
	return () => lastFrame() ?? "";
}

describe("offloaded shell results (#579)", () => {
	it("keep the inline status, tool, and command header", async () => {
		await prewarmHighlighter();
		const frame = result(`${OFFLOAD}\n\n[duration: 0.400s]`, "boundless_bash", {
			command: "bun test",
		});
		await tick();
		const lines = frame().split("\n");
		expect(lines[0]).toContain("✓");
		expect(lines[0]).toContain("bash");
		expect(lines[0]).toContain("bun test");
		expect(frame()).toContain("output offloaded · 145,445 chars");
		expect(frame()).toContain("→ /tmp/bound-tool-results/abc.txt");
		expect(frame()).not.toContain("Use bash");
		expect(frame()).not.toContain("[duration");
	});

	it("carries a failing exit code on the header", async () => {
		const frame = result(OFFLOAD, "boundless_bash", { command: "make" }, 2);
		await tick();
		const first = frame().split("\n")[0];
		expect(first).toContain("✗");
		expect(first).toContain("exit 2");
	});
});

describe("muted chrome (#572)", () => {
	it("keeps the shell command on the header next to the muted tool name", async () => {
		const frame = result(
			JSON.stringify([{ type: "text", text: "Exit code: 0\nstdout:\nhi\nstderr:\n" }]),
			"boundless_bash",
			{ command: "echo hi" },
		);
		await tick();
		const first = frame().split("\n")[0];
		expect(first).toMatch(/✓ bash echo hi/);
	});

	it("classifies bare JSON punctuation lines as structural chrome", () => {
		for (const line of ["{", "  }", "],", "  ]", "},"]) {
			expect(isJsonStructuralLine(line)).toBe(true);
		}
		for (const line of ['  "a": 1', '  "b": {', "  1,", ""]) {
			expect(isJsonStructuralLine(line)).toBe(false);
		}
	});

	it("keeps the generic offload facts and drops the agent coaching", async () => {
		const frame = result(OFFLOAD.replace("boundless_bash", "github"), "github", {});
		await tick();
		expect(frame()).toContain("output offloaded · 145,445 chars");
		expect(frame()).toContain("→ /tmp/bound-tool-results/abc.txt");
		expect(frame()).not.toContain("Use bash");
	});
});

const PROCESSES = JSON.stringify({
	total: 3,
	truncated: false,
	session_roots: [300],
	processes: [
		{
			pid: 300,
			ppid: 1,
			pgid: 300,
			uid: 501,
			elapsed: "01:02",
			elapsed_seconds: 62,
			command: "sleep",
			args: "sleep 300",
			is_session_descendant: true,
		},
		{
			pid: 12,
			ppid: 1,
			pgid: 12,
			uid: 501,
			elapsed: "3-04:05:06",
			elapsed_seconds: 1,
			command: "zsh",
			args: "-zsh",
			is_session_descendant: false,
		},
		{
			pid: 4001,
			ppid: 1,
			pgid: 4001,
			uid: 501,
			elapsed: "00:01",
			elapsed_seconds: 1,
			command: "node",
			args: "node  server.js   --port 3000",
			is_session_descendant: false,
		},
	],
});

describe("boundless_processes list rendering (#571)", () => {
	it("parses the list body and rejects other shapes", () => {
		const list = parseProcessList(PROCESSES);
		expect(list?.rows.map((r) => r.pid)).toEqual([300, 12, 4001]);
		expect(list?.rows[0].descendant).toBe(true);
		expect(parseProcessList("Sent SIGTERM to pid 1 (x).")).toBeNull();
		expect(parseProcessList('{"processes": [{"pid": "x"}]}')).toBeNull();
	});

	it("aligns PID and ELAPSED columns and clips long commands", () => {
		const list = parseProcessList(PROCESSES);
		if (!list) throw new Error("unparsed");
		const table = formatProcessTable(list, 50);
		expect(table.lines.map((l) => l.pid)).toEqual([" 300", "  12", "4001"]);
		expect(new Set(table.lines.map((l) => l.elapsed.length)).size).toBe(1);
		expect(table.lines[2].command).toBe("node server.js --port 3000");
		expect(formatProcessTable(list, 30).lines[2].command.endsWith("…")).toBe(true);
	});
	it("summarizes totals, session descendants, and truncation", () => {
		const list = parseProcessList(PROCESSES);
		if (!list) throw new Error("unparsed");
		expect(summarizeProcessList(list)).toBe("3 processes · 1 session-owned");
		expect(summarizeProcessList({ ...list, total: 9, truncated: true })).toBe(
			"9 processes · 1 session-owned · showing 3",
		);
	});

	it("renders a table instead of the JSON body", async () => {
		const frame = result(`${PROCESSES}\n\n[duration: 0.050s]`, "boundless_processes", {
			action: "list",
		});
		await tick();
		const out = frame();
		expect(out).toContain("✓");
		expect(out).toContain("3 processes · 1 session-owned");
		expect(out).toMatch(/PID\s+ELAPSED\s+COMMAND/);
		expect(out).toMatch(/300\s+01:02\s+◆ sleep 300/);
		expect(out).toContain("node server.js --port 3000");
		expect(out).not.toContain("is_session_descendant");
		expect(out).not.toContain("JSON object");
	});

	it("keeps kill results on the generic path", async () => {
		const frame = result("Sent SIGTERM to pid 300 (sleep).", "boundless_processes", {
			action: "kill",
			pid: 300,
		});
		await tick();
		expect(frame()).toContain("Sent SIGTERM to pid 300");
	});
});

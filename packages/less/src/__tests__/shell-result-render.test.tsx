import { describe, expect, it } from "bun:test";
import { prewarmHighlighter } from "@bound/shared/syntax";
import { analyzeToolCallContent } from "../tui/util/transcript";
import { messageFixture, renderMessageBlock, toolCall } from "./tui-message-fixtures";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function shellResult(
	content: string,
	opts: { exit?: number; toolName?: string; command?: string; createdAt?: string } = {},
) {
	return renderMessageBlock(
		messageFixture({
			id: "r1",
			role: "tool_result",
			tool_name: "tu-1",
			content,
			exit_code: opts.exit ?? 0,
			created_at: opts.createdAt ?? "2026-05-22T00:00:00Z",
		}),
		{
			toolName: opts.toolName ?? "boundless_bash",
			toolInput: { command: opts.command ?? "ls -la" },
			callCreatedAt: "2026-05-22T00:00:00Z",
			terminalColumns: 100,
		},
	);
}

function blocks(text: string, duration = "0.380s"): string {
	return JSON.stringify([
		{ type: "text", text: "[boundless] host=h1 cwd=/repo tool=boundless_bash" },
		{ type: "text", text },
		{ type: "text", text: `[duration: ${duration}]` },
	]);
}

describe("shell tool results (#534)", () => {
	it("puts the status, tool, and command on the first line and drops stream chrome", async () => {
		await prewarmHighlighter();
		const { lastFrame } = shellResult(blocks("Exit code: 0\nstdout:\nhello\nworld\n\nstderr:\n"));
		await tick();
		const lines = (lastFrame() ?? "").split("\n");
		expect(lines[0]).toContain("✓");
		expect(lines[0]).toContain("bash");
		expect(lines[0]).toContain("ls -la");
		const frame = lastFrame() ?? "";
		expect(frame).toContain("hello");
		expect(frame).toContain("world");
		expect(frame).not.toContain("stdout:");
		expect(frame).not.toContain("stderr");
		expect(frame).not.toContain("Exit code");
		expect(frame).not.toContain("[duration");
		expect(frame).not.toContain("⏵");
	});

	it("labels stderr only when the command wrote to it", async () => {
		const { lastFrame } = shellResult(
			blocks("Exit code: 0\nstdout:\nbuilt\nstderr:\nwarning: x\n"),
		);
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toContain("built");
		expect(frame).toContain("stderr");
		expect(frame).toContain("warning: x");
		expect(frame).not.toContain("stdout:");
	});

	it("renders a silent successful run as a single line", async () => {
		const { lastFrame } = shellResult(blocks("Exit code: 0\nstdout:\n\nstderr:\n"));
		await tick();
		const frame = (lastFrame() ?? "").trimEnd();
		expect(frame.split("\n")).toHaveLength(1);
		expect(frame).toContain("✓");
	});

	it("carries the exit code and slow duration on the first line, once", async () => {
		const { lastFrame } = shellResult(
			blocks("Exit code: 127\nstdout:\n\nstderr:\nnope: command not found\n", "2.500s"),
			{ exit: 127, command: "nope" },
		);
		await tick();
		const frame = lastFrame() ?? "";
		const first = frame.split("\n")[0];
		expect(first).toContain("✗");
		expect(first).toContain("exit 127 (not found)");
		expect(first).toContain("2.5s");
		expect(frame.match(/2\.5s/g)).toHaveLength(1);
		expect(frame).toContain("nope: command not found");
	});

	it("projects bms_bash plain-string results and hides the silent placeholder", async () => {
		const { lastFrame } = shellResult("Command completed successfully\n\n[duration: 0.010s]", {
			toolName: "bms_bash",
			command: "true",
		});
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toContain("[remote]");
		expect(frame).toContain("true");
		expect(frame).not.toContain("Command completed successfully");
		expect(frame).not.toContain("[duration");
	});

	it("renders pwsh commands on the header line", async () => {
		const { lastFrame } = shellResult(blocks("Exit code: 0\nstdout:\nok\nstderr:\n"), {
			toolName: "boundless_pwsh",
			command: "Get-ChildItem -Force",
		});
		await tick();
		const first = (lastFrame() ?? "").split("\n")[0];
		expect(first).toContain("pwsh");
		expect(first).toContain("Get-ChildItem -Force");
	});

	it("keeps multi-line command continuations below the header", async () => {
		const { lastFrame } = shellResult(blocks("Exit code: 0\nstdout:\nout\nstderr:\n"), {
			command: "echo one\necho two",
		});
		await tick();
		const lines = (lastFrame() ?? "").split("\n");
		expect(lines[0]).toContain("echo one");
		expect(lines[1]).toContain("echo two");
		expect(lines.some((line) => line.includes("out"))).toBe(true);
	});
});

describe("tool result duration markers (#534)", () => {
	it("never renders the dispatch duration marker as a body line", async () => {
		const { lastFrame } = renderMessageBlock(
			messageFixture({
				id: "r2",
				role: "tool_result",
				tool_name: "tu-2",
				content: "first\nsecond\n\n[duration: 0.120s]",
			}),
			{ toolName: "github", toolInput: {}, terminalColumns: 100 },
		);
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toContain("second");
		expect(frame).not.toContain("[duration");
	});
});

describe("shell tool_call suppression (#534)", () => {
	it("suppresses a lone shell call row — the result line carries the command", () => {
		const call = toolCall("c1", [{ id: "tu-1", name: "boundless_bash", input: { command: "ls" } }]);
		expect(analyzeToolCallContent(call.content).suppressed).toBe(true);
	});

	it("keeps the row when the call carries inline assistant text", () => {
		const content = JSON.stringify([
			{ type: "text", text: "Checking the tree." },
			{ type: "tool_use", id: "tu-1", name: "boundless_bash", input: { command: "ls" } },
		]);
		const analyzed = analyzeToolCallContent(content);
		expect(analyzed.suppressed).toBe(false);
		expect(analyzed.inlineText).toBe("Checking the tree.");
	});
});

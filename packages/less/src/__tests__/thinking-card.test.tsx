import { describe, expect, it } from "bun:test";
import type { Message } from "@bound/shared";
import { render } from "ink-testing-library";
import { MessageBlock } from "../tui/components/MessageBlock";
import { StreamingOutputBlock } from "../tui/components/StreamingOutputBlock";
import { ToolResultInspectorOverlay } from "../tui/components/ToolResultInspectorOverlay";
import {
	formatThinkingHeader,
	segmentThinking,
	THINKING_TAIL_ROWS,
	thinkingCardView,
	thinkingRuns,
} from "../tui/util/thinking";
import { thinkingInspectTarget } from "../tui/util/tool-result-inspect";
import { analyzeToolCallContent } from "../tui/util/transcript";

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips SGR/OSC for plain-text assertions
const ANSI_RE = /\u001B\[[0-9;]*m|\u001B\][^\u0007]*\u0007/g;
const plain = (text: string | undefined) => (text ?? "").replace(ANSI_RE, "");
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function msg(overrides: Partial<Message> & Pick<Message, "id" | "role" | "content">): Message {
	return {
		thread_id: "t1",
		model_id: null,
		tool_name: null,
		created_at: "2026-12-24T00:00:00Z",
		modified_at: null,
		host_origin: "test",
		deleted: 0,
		exit_code: null,
		metadata: null,
		...overrides,
	};
}

const longThought = Array.from({ length: 12 }, (_, i) => `step ${i + 1}`).join("\n");

describe("thinking segmentation (#653)", () => {
	it("keeps one run per contiguous thinking stretch, in block order", () => {
		const segments = segmentThinking([
			{ type: "thinking", thinking: "a" },
			{ type: "thinking", thinking: "b" },
			{ type: "text", text: "reply 1" },
			{ type: "thinking", thinking: "c" },
			{ type: "text", text: "reply 2" },
		] as Array<{ type: string }>);
		expect(segments.map((s) => s.kind)).toEqual(["thinking", "block", "thinking", "block"]);
		expect(segments[0]).toEqual({ kind: "thinking", text: "a\nb" });
	});

	it("drops encrypted/redacted thinking without a card", () => {
		const content = JSON.stringify([
			{ type: "thinking", thinking: "", reasoning_encrypted_content: "opaque" },
			{ type: "text", text: "hi" },
		]);
		expect(thinkingRuns(content)).toEqual([]);
	});

	it("tail clamps to the shared row budget", () => {
		const view = thinkingCardView(longThought, 80);
		expect(view.rows).toBe(THINKING_TAIL_ROWS);
		expect(view.totalLines).toBe(12);
		expect(view.hiddenLines).toBe(8);
		expect(view.tail.split("\n")).toEqual(["step 9", "step 10", "step 11", "step 12"]);
	});

	it("keeps the trailing rows of one over-long line", () => {
		const view = thinkingCardView("x".repeat(100), 10, 2);
		expect(view.rows).toBe(2);
		expect(view.tail.length).toBe(20);
	});

	it("header counts lines and advertises inspect only when asked", () => {
		expect(formatThinkingHeader(1, false)).toBe("∴ thinking · 1 line");
		expect(formatThinkingHeader(12, true)).toBe("∴ thinking · 12 lines · inspect");
	});
});

describe("committed thinking cards (#653)", () => {
	it("assistant rows render cards between prose, and stored content is unchanged", () => {
		const content = JSON.stringify([
			{ type: "thinking", thinking: longThought },
			{ type: "text", text: "first answer" },
			{ type: "thinking", thinking: "short" },
			{ type: "text", text: "second answer" },
		]);
		const message = msg({ id: "a1", role: "assistant", content });
		const { lastFrame } = render(<MessageBlock message={message} terminalColumns={80} />);
		const frame = plain(lastFrame());
		expect(frame).toContain("∴ thinking · 12 lines · inspect");
		expect(frame).toContain("∴ thinking · 1 line");
		expect(frame).not.toContain("step 1\n");
		expect(frame).toContain("step 12");
		const order = ["12 lines", "first answer", "1 line", "second answer"].map((s) =>
			frame.indexOf(s),
		);
		expect([...order].sort((x, y) => x - y)).toEqual(order);
		expect(message.content).toBe(content);
	});

	it("reasoning on a tool_call row keeps the row and sits above the call", () => {
		const content = JSON.stringify([
			{ type: "thinking", thinking: "plan the command" },
			{ type: "tool_use", id: "u1", name: "bms_bash", input: { command: "ls" } },
			{ type: "tool_use", id: "u2", name: "bms_bash", input: { command: "pwd" } },
		]);
		const analyzed = analyzeToolCallContent(content);
		expect(analyzed.suppressed).toBe(false);
		expect(analyzed.thinking).toEqual(["plan the command"]);
		const { lastFrame } = render(
			<MessageBlock message={msg({ id: "c1", role: "tool_call", content })} terminalColumns={80} />,
		);
		expect(plain(lastFrame())).toContain("∴ thinking · 1 line");
	});

	it("a call row without reasoning stays suppressed as before", () => {
		const content = JSON.stringify([
			{ type: "tool_use", id: "u1", name: "bms_bash", input: { command: "ls" } },
		]);
		expect(analyzeToolCallContent(content).suppressed).toBe(true);
	});

	it("only clipped reasoning is inspectable", () => {
		const long = msg({
			id: "a2",
			role: "assistant",
			content: JSON.stringify([{ type: "thinking", thinking: longThought }]),
		});
		const short = msg({
			id: "a3",
			role: "assistant",
			content: JSON.stringify([{ type: "thinking", thinking: "brief" }]),
		});
		expect(thinkingInspectTarget(long, 80)).toEqual({ kind: "thinking", text: longThought });
		expect(thinkingInspectTarget(short, 80)).toBeNull();
		expect(thinkingInspectTarget({ ...long, role: "tool_result" }, 80)).toBeNull();
	});

	it("the inspector pane shows the full reasoning", async () => {
		const message = msg({
			id: "a4",
			role: "assistant",
			content: JSON.stringify([{ type: "thinking", thinking: longThought }]),
		});
		const { lastFrame } = render(
			<ToolResultInspectorOverlay
				message={message}
				target={{ kind: "thinking", text: longThought }}
				width={80}
				height={30}
				onClose={() => {}}
				loadOffload={async () => ({ status: "missing", reason: "none" })}
			/>,
		);
		const deadline = performance.now() + 2000;
		while (!plain(lastFrame()).includes("step 1\n") && performance.now() < deadline) await tick(5);
		const frame = plain(lastFrame());
		expect(frame).toContain("thinking · full reasoning");
		expect(frame).toContain("step 1");
		expect(frame).toContain("step 12");
	});
});

describe("live thinking card (#653)", () => {
	it("bounds reasoning that streams before any text", () => {
		const { lastFrame } = render(
			<StreamingOutputBlock
				output={{ text: "", reasoning: longThought }}
				threadId="t1"
				terminalColumns={80}
				cwd="."
			/>,
		);
		const frame = plain(lastFrame());
		expect(frame).toContain("∴ thinking · 12 lines");
		expect(frame).not.toContain("inspect");
		expect(frame).not.toContain("step 8");
		expect(frame).toContain("step 12");
	});

	it("matches the committed card's rows at the handoff", () => {
		const live = plain(
			render(
				<StreamingOutputBlock
					output={{ text: "", reasoning: longThought }}
					threadId="t1"
					terminalColumns={80}
					cwd="."
				/>,
			).lastFrame(),
		);
		const committed = plain(
			render(
				<MessageBlock
					message={msg({
						id: "a5",
						role: "assistant",
						content: JSON.stringify([{ type: "thinking", thinking: longThought }]),
					})}
					terminalColumns={80}
				/>,
			).lastFrame(),
		);
		const bodyRows = (frame: string) =>
			frame.split("\n").filter((line) => /step \d+/.test(line)).length;
		expect(bodyRows(live)).toBe(bodyRows(committed));
	});
});

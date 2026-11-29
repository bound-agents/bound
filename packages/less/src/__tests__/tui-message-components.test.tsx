import { describe, expect, it } from "bun:test";
import { render } from "ink-testing-library";
import { StatusBar } from "../tui/components/StatusBar";
import { ToolCallCard } from "../tui/components/ToolCallCard";
import { messageFixture, renderMessageBlock } from "./tui-message-fixtures";

const legacyMessageFixture = (overrides: Parameters<typeof messageFixture>[0]) =>
	messageFixture({
		thread_id: "thread-1",
		user_id: "user-1",
		created_at: "2024-01-01T00:00:00Z",
		...overrides,
	});

describe("Message rendering components", () => {
	describe("MessageBlock", () => {
		it("AC9.1: renders user messages with role header", async () => {
			const message = legacyMessageFixture({
				id: "msg-1",
				role: "user",
				content: "Hello there",
				tool_name: null,
			});

			const { lastFrame } = renderMessageBlock(message, { terminalColumns: 120 });
			const output = lastFrame();
			expect(output).toContain("you");
			expect(output).toContain("Hello there");
		});

		it("AC9.1: renders assistant messages with role header", async () => {
			const message = legacyMessageFixture({
				id: "msg-2",
				role: "assistant",
				content: "I can help",
				tool_name: null,
			});

			const { lastFrame } = renderMessageBlock(message, { terminalColumns: 120 });
			const output = lastFrame();
			expect(output).toContain("agent");
			expect(output).toContain("I can help");
		});

		it("AC9.1: renders tool_call messages with ⏵ glyph and tool name", async () => {
			const message = legacyMessageFixture({
				id: "msg-3",
				role: "tool_call",
				content: '{"path": "/etc/passwd"}',
				tool_name: "read",
			});

			const { lastFrame } = renderMessageBlock(message, { terminalColumns: 120 });
			const output = lastFrame();
			// Tool calls render as "⏵ <tool>: <content>" under the assistant stripe
			expect(output).toContain("⏵");
			expect(output).toContain("read");
		});

		it("AC9.1: renders tool_result with success indicator and content", async () => {
			const message = legacyMessageFixture({
				id: "msg-4",
				role: "tool_result",
				content: "file contents here",
				tool_name: "read",
			});

			const { lastFrame } = renderMessageBlock(message, { terminalColumns: 120 });
			const output = lastFrame();
			// Tool results render as indented output with ✓/✗ indicator
			expect(output).toContain("✓");
			expect(output).toContain("file contents here");
		});

		it("AC9.1: handles string content", async () => {
			const message = legacyMessageFixture({
				id: "msg-5",
				role: "assistant",
				content: "simple string",
				tool_name: null,
			});

			const { lastFrame } = renderMessageBlock(message, { terminalColumns: 120 });
			const output = lastFrame();
			expect(output).toContain("simple string");
		});

		it("AC9.1: handles ContentBlock[] content", async () => {
			const message = legacyMessageFixture({
				id: "msg-6",
				role: "assistant",
				content: JSON.stringify([{ type: "text", text: "block content" }]),
				tool_name: null,
			});

			const { lastFrame } = renderMessageBlock(message, { terminalColumns: 120 });
			const output = lastFrame();
			expect(output).toContain("block content");
		});
	});

	describe("ToolCallCard", () => {
		it("AC9.2: renders spinner with elapsed time", async () => {
			const now = Date.now();
			const { lastFrame } = render(
				<ToolCallCard toolName="read" startTime={now - 2000} terminalColumns={80} />,
			);
			const output = lastFrame();
			expect(output).toContain("read");
			// Should show elapsed time in seconds
			expect(output).toMatch(/\ds\b/);
		});

		it("renders the args summary so parallel invocations are distinguishable", async () => {
			// With parallel call rows suppressed in the committed transcript, the
			// in-flight card is the only surface saying WHAT a running invocation
			// is working on — without it, three parallel reads are three
			// identical anonymous spinners.
			const { lastFrame } = render(
				<ToolCallCard
					toolName="boundless_read"
					startTime={Date.now()}
					argsSummary="~/x/ChatView.tsx"
					terminalColumns={80}
				/>,
			);
			const output = lastFrame();
			expect(output).toContain("read");
			expect(output).toContain("~/x/ChatView.tsx");
		});

		it("bounds the spinner header to one physical row so it can't strand per 80ms tick", async () => {
			// A long bash command (the exact 2026-07-18 derailment: a
			// typecheck+test+lint chain ~160 chars). wrap="truncate-end" alone does
			// NOT cap width in an unconstrained flex row — Ink counts the line as 1
			// row while the terminal autowraps it to 2, so logUpdate under-erases
			// and strands a ghost header every spinner frame. The header MUST fit in
			// terminalColumns.
			const longCmd =
				"bunx tsc -p packages/less --noEmit && echo TYPECHECK-OK && bun test packages/less/src/__tests__ 2>&1 | tail -4 && bun run lint:fix 2>&1 | tail -2 && bun run lint 2>&1 | tail -2";
			const cols = 80;
			const { lastFrame } = render(
				<ToolCallCard
					toolName="bash"
					startTime={Date.now()}
					argsSummary={longCmd}
					terminalColumns={cols}
				/>,
			);
			const frame = lastFrame() ?? "";
			// Strip SGR escapes and measure each visible row.
			const sgr = new RegExp(`${String.fromCharCode(27)}\[[0-9;]*m`, "g");
			const rows = frame.split("\n").map((l) => l.replace(sgr, ""));
			for (const row of rows) {
				expect(row.length).toBeLessThanOrEqual(cols);
			}
			// The tail of the command must be dropped (truncated with an ellipsis),
			// not rendered in full.
			expect(frame).not.toContain("bun run lint 2>&1 | tail -2");
			expect(frame).toContain("…");
			// Identity is preserved: tool name + the head of the command survive.
			expect(frame).toContain("bash");
			expect(frame).toContain("bunx tsc");
		});

		it("AC9.2: renders badge with running status", async () => {
			const now = Date.now();
			const { lastFrame } = render(
				<ToolCallCard toolName="bash" startTime={now} terminalColumns={80} />,
			);
			const output = lastFrame();
			expect(output).toContain("bash");
			// While running, a spinner glyph appears alongside elapsed time (e.g. "⠋ 0s bash").
			// The Badge component renders "running" as a green ● with no text label.
			expect(output).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
		});

		it("AC9.3: renders stdout in collapsible when provided", async () => {
			const now = Date.now();
			const { lastFrame } = render(
				<ToolCallCard
					toolName="bash"
					startTime={now}
					stdout="$ echo hello\nhello"
					terminalColumns={80}
				/>,
			);
			const output = lastFrame();
			expect(output).toContain("Output");
			expect(output).toContain("hello");
		});

		it("AC9.3: auto-expands stdout collapsible", async () => {
			const now = Date.now();
			const { lastFrame } = render(
				<ToolCallCard
					toolName="bash"
					startTime={now}
					stdout="command output"
					terminalColumns={80}
				/>,
			);
			const output = lastFrame();
			// Auto-expanded means stdout content should be visible
			expect(output).toContain("command output");
		});
	});

	describe("StatusBar", () => {
		it("renders the full thread ID without truncation so operators can copy it", async () => {
			const fullId = "thread-12345678-very-long-id";
			const { lastFrame } = render(
				<StatusBar
					threadId={fullId}
					model="claude-opus"
					connectionState="connected"
					mcpServerCount={2}
					cwd="/tmp/work"
				/>,
			);
			const output = lastFrame() ?? "";
			expect(output).toContain(fullId);
			// The old truncation used "…" or "...". Neither should follow the id now.
			expect(output).not.toContain(`${fullId.slice(0, 12)}...`);
			expect(output).not.toMatch(/thread-12345678\s*\.{3}/);
		});

		it("AC9.4: renders model name", async () => {
			const { lastFrame } = render(
				<StatusBar
					threadId="thread-123"
					model="claude-opus"
					connectionState="connected"
					mcpServerCount={2}
					cwd="/tmp/work"
				/>,
			);
			const output = lastFrame();
			expect(output).toContain("claude-opus");
		});

		it("AC9.4: renders connection status badge", async () => {
			const { lastFrame } = render(
				<StatusBar
					threadId="thread-123"
					model="claude-opus"
					connectionState="connected"
					mcpServerCount={2}
					cwd="/tmp/work"
				/>,
			);
			const output = lastFrame();
			// StatusBar delegates to <Badge status="connected"/>, which renders a colored ●
			// glyph only — no text label. Presence of the glyph is the badge rendering.
			expect(output).toContain("●");
		});

		it("AC9.4: renders MCP server count", async () => {
			const { lastFrame } = render(
				<StatusBar
					threadId="thread-123"
					model="claude-opus"
					connectionState="connected"
					mcpServerCount={3}
					cwd="/tmp/work"
				/>,
			);
			const output = lastFrame();
			expect(output).toContain("3");
		});

		it("renders a short cwd label on the right", async () => {
			const { lastFrame } = render(
				<StatusBar
					threadId="thread-123"
					model="claude-opus"
					connectionState="connected"
					mcpServerCount={0}
					cwd="/Users/operator/Documents/GitHub/bound/packages/less"
				/>,
			);
			const output = lastFrame() ?? "";
			// Deep subdir collapses to last two segments — repo-leaf alone would be
			// ambiguous across repos, so "packages/less" is the high-signal form.
			expect(output).toContain("packages/less");
		});

		it("accepts and renders all three ConnectionState values", async () => {
			// Smoke test for the wire-through: prior to plumbing real ConnectionState,
			// only "connected" / "disconnected" were valid. "connecting" would have
			// been collapsed at the App boundary. We can't assert on the badge color
			// here because ink-testing-library's stdout isn't a TTY and chalk strips
			// ANSI codes — every state would render the same "●" glyph in plain text.
			// The visual mapping is covered by Badge's STATUS_COLORS table; the
			// transition behavior is covered by BoundClient's state-machine tests.
			const baseProps = {
				threadId: "thread-123",
				model: "claude-opus",
				mcpServerCount: 0,
				cwd: "/tmp/work",
			} as const;
			for (const state of ["connected", "connecting", "disconnected"] as const) {
				const { lastFrame } = render(<StatusBar {...baseProps} connectionState={state} />);
				const frame = lastFrame() ?? "";
				expect(frame).toContain("●");
				expect(frame).toContain("thread-123");
			}
		});
	});
});

describe("Session HUD", () => {
	describe("StatusBar hud segments", () => {
		const hud = {
			contextTokens: 87_000,
			contextWindow: 200_000,
			contextPct: 0.435,
			todayCostUsd: 12.34,
			threadCostUsd: 1.05,
		};

		it("renders the context gauge and spend when the hud carries data", async () => {
			const { lastFrame } = render(
				<StatusBar
					threadId="t1"
					model="opus"
					connectionState="connected"
					mcpServerCount={0}
					cwd="/tmp/work"
					hud={hud}
				/>,
			);
			const frame = lastFrame() ?? "";
			expect(frame).toContain("ctx 44%");
			expect(frame).toContain("(87k/200k)");
			expect(frame).toContain("$1.05");
			expect(frame).toContain("$12.34 today");
		});

		it("hides HUD segments entirely when absent — no zeros pretending to be data", async () => {
			const { lastFrame } = render(
				<StatusBar
					threadId="t1"
					model="opus"
					connectionState="connected"
					mcpServerCount={0}
					cwd="/tmp/work"
				/>,
			);
			const frame = lastFrame() ?? "";
			expect(frame).not.toContain("ctx ");
			expect(frame).not.toContain("today");
		});

		it("hides the cost segment until BOTH windows have resolved", async () => {
			const { lastFrame } = render(
				<StatusBar
					threadId="t1"
					model="opus"
					connectionState="connected"
					mcpServerCount={0}
					cwd="/tmp/work"
					hud={{ ...hud, todayCostUsd: null }}
				/>,
			);
			const frame = lastFrame() ?? "";
			expect(frame).toContain("ctx 44%");
			expect(frame).not.toContain("today");
		});

		// #76 — background-tool indicator. The count is server-recomputed state,
		// not a local tally, so the bar renders whatever number arrives.
		it("renders the background indicator when work is in flight", async () => {
			const { lastFrame } = render(
				<StatusBar
					threadId="t1"
					model="opus"
					connectionState="connected"
					mcpServerCount={0}
					cwd="/tmp/work"
					hud={{ ...hud, backgroundCount: 3 }}
				/>,
			);
			expect(lastFrame() ?? "").toContain("3 background");
		});

		// An idle thread must not carry a permanent "bg 0" — unlike ctx/cost there is
		// no "not yet measured" state worth distinguishing from "none running".
		it("hides the background indicator at zero", async () => {
			const { lastFrame } = render(
				<StatusBar
					threadId="t1"
					model="opus"
					connectionState="connected"
					mcpServerCount={0}
					cwd="/tmp/work"
					hud={{ ...hud, backgroundCount: 0 }}
				/>,
			);
			expect(lastFrame() ?? "").not.toContain("background");
		});

		// The HUD row must appear for background work alone: a thread can dispatch a
		// background tool before any turn has recorded context or cost.
		it("renders the HUD row for background work even with no ctx or cost signal", async () => {
			const { lastFrame } = render(
				<StatusBar
					threadId="t1"
					model="opus"
					connectionState="connected"
					mcpServerCount={0}
					cwd="/tmp/work"
					hud={{
						contextTokens: null,
						contextWindow: null,
						contextPct: null,
						todayCostUsd: null,
						threadCostUsd: null,
						backgroundCount: 1,
					}}
				/>,
			);
			const frame = lastFrame() ?? "";
			expect(frame).toContain("1 background");
			expect(frame).not.toContain("ctx ");
		});
	});
});

describe("ToolCallCard streamed-stdout sanitization (ghost-card class)", () => {
	it("strips ANSI color/cursor escapes from streamed stdout", async () => {
		// bun/biome progress output arrives with live escapes; raw escapes in
		// the live region desync log-update's erase math (2026-07-17
		// screenshot: one ghost spinner row stranded per 80ms tick).
		const { lastFrame } = render(
			<ToolCallCard
				toolName="boundless_bash"
				startTime={Date.now()}
				terminalColumns={80}
				stdout={"\u001b[32mChecked 1066 files\u001b[0m\r\u001b[2K$ bunx biome check ."}
			/>,
		);
		const frame = lastFrame() ?? "";
		expect(frame).toContain("Checked 1066 files");
		expect(frame).toContain("$ bunx biome check .");
		expect(frame).not.toContain("\u001b[32m");
		expect(frame).not.toContain("\u001b[2K");
	});

	it("expands tabs in streamed stdout so row accounting matches physical rows", async () => {
		const { lastFrame } = render(
			<ToolCallCard
				toolName="boundless_bash"
				startTime={Date.now()}
				terminalColumns={80}
				stdout={"a\tb"}
			/>,
		);
		const frame = lastFrame() ?? "";
		expect(frame).not.toContain("\t");
		expect(frame).toContain("a    b");
	});

	it("normalizes bare \\r to newline instead of leaking a live carriage return", async () => {
		const { lastFrame } = render(
			<ToolCallCard
				toolName="boundless_bash"
				startTime={Date.now()}
				terminalColumns={80}
				stdout={"25% done\r50% done\r75% done"}
			/>,
		);
		const frame = lastFrame() ?? "";
		expect(frame).not.toContain("\r");
		// Each progress snapshot lands on its own row.
		expect(frame).toContain("25% done");
		expect(frame).toContain("75% done");
	});

	it("sanitizes the args summary line too", async () => {
		const { lastFrame } = render(
			<ToolCallCard
				toolName="boundless_bash"
				startTime={Date.now()}
				terminalColumns={80}
				argsSummary={"bun\ttest \u001b[31mred\u001b[0m"}
			/>,
		);
		const frame = lastFrame() ?? "";
		expect(frame).not.toContain("\t");
		expect(frame).not.toContain("\u001b[31m");
		expect(frame).toContain("red");
	});
});

describe("MessageBlock user sender identity (#258)", () => {
	const header = (metadata: string | null, userDisplayName?: string) => {
		const message = messageFixture({ id: "u1", role: "user", content: "Hello there", metadata });
		const frame =
			renderMessageBlock(message, { terminalColumns: 80, userDisplayName }).lastFrame() ?? "";
		return frame.split("\n")[0] ?? "";
	};

	it("shows the user_name stamped on the message metadata", () => {
		const h = header(JSON.stringify({ user_name: "Kara" }), "Other");
		expect(h).toContain("Kara");
		expect(h).not.toContain("you");
	});

	it("falls back to the thread owner's display name", () => {
		expect(header(null, "Kara")).toContain("Kara");
	});

	it("keeps 'you' when no identity is known", () => {
		expect(header(null)).toContain("you");
	});

	it("labels a main-agent message as 'agent'", () => {
		const h = header(JSON.stringify({ sender_role: "main" }), "Kara");
		expect(h).toContain("agent");
		expect(h).not.toContain("Kara");
	});
});

describe("MessageBlock agent names (#339)", () => {
	const firstLine = (frame: string | undefined) => (frame ?? "").split("\n")[0] ?? "";
	const userHeader = (metadata: string | null, props: Record<string, string | null> = {}) =>
		firstLine(
			renderMessageBlock(messageFixture({ id: "u1", role: "user", content: "errand", metadata }), {
				terminalColumns: 80,
				...props,
			}).lastFrame(),
		);
	const assistantHeader = (props: Record<string, string | null> = {}) =>
		firstLine(
			renderMessageBlock(messageFixture({ id: "a1", role: "assistant", content: "reply" }), {
				terminalColumns: 80,
				...props,
			}).lastFrame(),
		);

	it("shows the stamped main-agent name on a main-agent row over the live name", () => {
		const h = userHeader(JSON.stringify({ sender_role: "main", user_name: "Polaris" }), {
			agentName: "Vega",
			userDisplayName: "Kara",
		});
		expect(h).toContain("Polaris");
		expect(h).not.toContain("Vega");
		expect(h).not.toContain("Kara");
	});

	it("falls back to the live main-agent name for an unstamped main-agent row", () => {
		expect(userHeader(JSON.stringify({ sender_role: "main" }), { agentName: "Vega" })).toContain(
			"Vega",
		);
	});

	it("labels assistant headers with the main-agent name in a main thread", () => {
		expect(assistantHeader({ agentName: "Polaris" })).toContain("Polaris");
	});

	it("labels assistant headers with the aux identity in an aux thread", () => {
		const h = assistantHeader({ agentName: "Polaris", auxAgentName: "reviewer" });
		expect(h).toContain("reviewer");
		expect(h).not.toContain("Polaris");
	});

	it("labels the inline-text header of a tool_call row with the resolved name", () => {
		const content = JSON.stringify([
			{ type: "text", text: "checking" },
			{ type: "tool_use", id: "t1", name: "bash", input: { command: "ls" } },
		]);
		const frame =
			renderMessageBlock(messageFixture({ id: "tc", role: "tool_call", content }), {
				terminalColumns: 80,
				auxAgentName: "scout",
			}).lastFrame() ?? "";
		expect(frame).toContain("scout");
	});

	it("keeps the 'agent' default when no name is configured", () => {
		expect(assistantHeader()).toContain("agent");
		expect(assistantHeader({ agentName: "  ", auxAgentName: null })).toContain("agent");
	});
});

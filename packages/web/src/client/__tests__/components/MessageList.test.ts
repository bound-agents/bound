import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { FakeResizeObserver, installDom } from "../harness/dom";

// MessageList is a props-driven transcript: it groups consecutive tool_call
// messages into cards, renders user/assistant/system/alert bubbles on a timed
// rail, shows a thinking/streaming row while the agent is active, dims rows
// outside a turn range, and re-pins the viewport via a ResizeObserver. It owns
// no API calls; every input arrives as a prop.

const dom = installDom({ url: "http://localhost/#/line/t1" });
afterAll(() => dom.teardown());

// MessageList always mounts McpChallengeCard, which fetches pending MCP OAuth
// challenges on mount. Route it so the child renders cleanly instead of
// injecting a "no fake route" error banner into the transcript's textContent.
beforeEach(() => {
	dom.route("GET", "/api/mcp-challenges", () => ({
		challenges: [],
		loopback: false,
		canResolve: false,
	}));
});

interface Message {
	role: string;
	content: string;
	tool_name?: string | null;
	model_id?: string | null;
	created_at?: string;
	id?: string;
	exit_code?: number | null;
	metadata?: string | Record<string, unknown> | null;
}

async function load() {
	return (await import("../../components/MessageList.svelte")).default;
}

function msg(over: Partial<Message>): Message {
	return {
		role: "user",
		content: "hello",
		created_at: "2026-01-01T09:30:00.000Z",
		id: "m1",
		...over,
	};
}

// A single tool_call message content is a JSON ContentBlock[] with a tool_use.
function toolCallContent(name: string, id: string, text?: string): string {
	const blocks: unknown[] = [];
	if (text) blocks.push({ type: "text", text });
	blocks.push({ type: "tool_use", id, name, input: {} });
	return JSON.stringify(blocks);
}

describe("MessageList", () => {
	it("renders the empty state when there are no messages and emptyText is set", async () => {
		// First mount in the file pays a one-time module-compilation cost through the
		// shared jsdom window (MessageList statically imports YardExecutionPanel →
		// YardCodeBlock → Shiki); under a loaded concurrent run that cold compile can
		// cross the 5000ms default, so this test takes a wider budget.
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [],
			emptyText: "No messages yet",
		});
		await dom.settle();
		const empty = target.querySelector(".empty-state");
		expect(empty).not.toBeNull();
		expect(empty?.textContent).toContain("No messages yet");
	}, 15000);

	it("renders a user and an assistant message as rows with time gutters", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "u1",
					role: "user",
					content: "what is 2+2",
					created_at: "2026-01-01T09:30:00.000Z",
				}),
				msg({
					id: "a1",
					role: "assistant",
					content: "four",
					created_at: "2026-01-01T09:31:00.000Z",
				}),
			],
		});
		await dom.settle();
		const rows = target.querySelectorAll(".turn-row");
		expect(rows.length).toBe(2);
		expect(target.textContent).toContain("what is 2+2");
		expect(target.textContent).toContain("four");
		// User row carries the user rail dot; the first row gets a rail cap.
		expect(target.querySelector(".rail-dot-user")).not.toBeNull();
		expect(target.querySelector(".rail-cap")).not.toBeNull();
		// Time gutter shows HH:MM (local, 24h).
		const gutter = target.querySelector(".time-gutter");
		expect(gutter?.textContent).toMatch(/\d{2}:\d{2}/);
	});

	it("tags rail dots by role for user, assistant, alert and system", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [
				msg({ id: "u", role: "user", content: "hi" }),
				msg({ id: "a", role: "assistant", content: "yo" }),
				msg({ id: "al", role: "alert", content: "heads up" }),
				msg({ id: "s", role: "system", content: "sys note" }),
			],
		});
		await dom.settle();
		expect(target.querySelector(".rail-dot-user")).not.toBeNull();
		expect(target.querySelector(".rail-dot-alert")).not.toBeNull();
		expect(target.querySelector(".rail-dot-system")).not.toBeNull();
		// assistant dots exist too (one per assistant row).
		expect(target.querySelector(".rail-dot-assistant")).not.toBeNull();
	});

	it("groups consecutive tool_call messages into a single tool card", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [
				msg({ id: "u", role: "user", content: "run it" }),
				msg({
					id: "tc1",
					role: "tool_call",
					tool_name: "bash",
					content: toolCallContent("bash", "call-1"),
					created_at: "2026-01-01T09:30:10.000Z",
				}),
				msg({
					id: "tc2",
					role: "tool_call",
					tool_name: "read",
					content: toolCallContent("read", "call-2"),
					created_at: "2026-01-01T09:30:11.000Z",
				}),
			],
		});
		await dom.settle();
		// user row + ONE grouped tool row = 2 rows (the two tool_calls collapse).
		const rows = target.querySelectorAll(".turn-row");
		expect(rows.length).toBe(2);
	});

	it("surfaces a tool_result inline under its tool_call (results keyed by tool_use id)", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "tc1",
					role: "tool_call",
					tool_name: "bash",
					content: toolCallContent("bash", "call-1"),
				}),
				msg({
					id: "tr1",
					role: "tool_result",
					// Production persists a tool_result's `tool_name` as the tool_use id
					// (bound-agent-loop sets toolName: toolCall.id), which is how
					// MessageList keys resultsByToolUseId and ToolCallCard looks it up.
					tool_name: "call-1",
					content: "command output here",
					exit_code: 0,
				}),
			],
		});
		await dom.settle();
		// tool_result rows do not produce their own turn-row; they fold into the card.
		const rows = target.querySelectorAll(".turn-row");
		expect(rows.length).toBe(1);
		// ToolCallCard shows result content only when the group AND the tool row are
		// expanded: open the group header, then the per-tool row.
		const groupHeader = target.querySelector(".tg-header") as HTMLButtonElement;
		expect(groupHeader).not.toBeNull();
		await dom.fire(groupHeader, "click");
		await dom.settle();
		const toolHeader = target.querySelector(".tool-row-header") as HTMLButtonElement;
		expect(toolHeader).not.toBeNull();
		await dom.fire(toolHeader, "click");
		await dom.settle();
		const output = target.querySelector(".tr-output");
		expect(output?.textContent).toContain("command output here");
	});

	it("shows a thinking row with animated dots while waiting with no streaming text", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "u", role: "user", content: "ping" })],
			waiting: true,
		});
		await dom.settle();
		const thinking = target.querySelector(".thinking-row");
		expect(thinking).not.toBeNull();
		expect(thinking?.textContent).toContain("Thinking");
		expect(target.querySelector(".rail-dot-pulsing")).not.toBeNull();
		expect(target.querySelectorAll(".dots .dot").length).toBe(3);
	});

	it("renders streaming assistant text in the thinking row when streaming", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "u", role: "user", content: "ping" })],
			isAgentActive: true,
			streamingText: "partial answer so far",
		});
		await dom.settle();
		expect(target.querySelector(".thinking-row")).not.toBeNull();
		expect(target.textContent).toContain("partial answer so far");
		// With streaming text present, the "Thinking" caption is replaced.
		expect(target.querySelector(".thinking-caption")).toBeNull();
	});

	it("renders a streaming reasoning block before the assistant text", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "u", role: "user", content: "ping" })],
			isAgentActive: true,
			streamingReasoning: "let me think step by step",
		});
		await dom.settle();
		expect(target.querySelector(".thinking-row")).not.toBeNull();
		// ReasoningBlock renders its text in a collapsed disclosure by default; the
		// summary shows a word count, the prose appears only when toggled open.
		const reasoningToggle = target.querySelector(".reasoning-toggle") as HTMLButtonElement;
		expect(reasoningToggle).not.toBeNull();
		await dom.fire(reasoningToggle, "click");
		await dom.settle();
		expect(target.querySelector(".reasoning-prose")?.textContent).toContain(
			"let me think step by step",
		);
	});

	it("renders streaming tool-call inputs as key/value previews in the live turn", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "u", role: "user", content: "ping" })],
			isAgentActive: true,
			streamingToolInputs: [
				{
					id: "call-1",
					name: "bash",
					partialArgs: '{"command":"echo \\"hi\\"\\nls',
					done: false,
				},
				{ id: "call-2", name: "read", partialArgs: "", done: true },
			],
		});
		await dom.settle();
		const first = target.querySelector('[data-streaming-tool-id="call-1"]');
		expect(first?.textContent).toContain("bash");
		expect(first?.textContent).toContain("writing arguments");
		expect(first?.querySelector("dt")?.textContent).toBe("command");
		expect(first?.querySelector("dd")?.textContent).toContain('echo "hi"\nls');
		expect(target.querySelector('[data-streaming-tool-id="call-2"]')?.textContent).toContain(
			"ready",
		);
		// A streaming tool row replaces the bare "Thinking" caption.
		expect(target.querySelector(".thinking-caption")).toBeNull();
	});

	it("shows the newest lines of a long multi-line streaming value, not the oldest", async () => {
		const Comp = await load();
		const body = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\\n");
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "u", role: "user", content: "ping" })],
			isAgentActive: true,
			streamingToolInputs: [
				{ id: "call-1", name: "write", partialArgs: `{"content":"${body}`, done: false },
			],
		});
		await dom.settle();
		const dd = target.querySelector('[data-streaming-tool-id="call-1"] dd');
		const text = dd?.textContent ?? "";
		expect(text).toContain("line 20");
		expect(text).toContain("line 13");
		expect(text).not.toContain("line 12");
		expect(text).not.toMatch(/line 1\n/);
		// The value sits in a bottom-anchored box so the height cap clips old lines.
		expect(dd?.querySelector(".streaming-tool-value")).not.toBeNull();
	});

	it("dims rows outside the active turn range and marks the active row", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "old",
					role: "user",
					content: "old turn",
					created_at: "2026-01-01T09:00:00.000Z",
				}),
				msg({
					id: "cur",
					role: "assistant",
					content: "current turn",
					created_at: "2026-01-01T10:00:00.000Z",
				}),
			],
			turnRange: { from: "2026-01-01T09:59:00.000Z", to: null },
		});
		await dom.settle();
		const dimmed = target.querySelectorAll(".turn-row.dimmed");
		// The older row (before the range) is dimmed; the current one is not.
		expect(dimmed.length).toBe(1);
		const active = target.querySelector("[data-turn-active]");
		expect(active).not.toBeNull();
	});

	it("tags message rows with data-message-id and data-message-role", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "msg-xyz", role: "assistant", content: "tagged" })],
		});
		await dom.settle();
		const row = target.querySelector('[data-message-id="msg-xyz"]');
		expect(row).not.toBeNull();
		expect(row?.getAttribute("data-message-role")).toBe("assistant");
	});

	it("re-pins the viewport to the bottom on ResizeObserver growth when at bottom", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "u", role: "user", content: "hi" })],
		});
		await dom.settle();
		const scroller = target.querySelector(".messages") as HTMLElement;
		// Simulate content taller than the viewport, scrolled to the bottom.
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1000 });
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 300 });
		scroller.scrollTop = 1000;
		// Fire the onscroll handler so isAtBottom latches true.
		scroller.dispatchEvent(new dom.window.Event("scroll", { bubbles: true }));
		await dom.settle();
		// The component created a ResizeObserver on the scroll container.
		const ro = FakeResizeObserver.instances.at(-1);
		expect(ro).toBeDefined();
		scroller.scrollTop = 0; // content grew, viewport drifted up
		ro?.callback([], ro);
		// Re-pin sets scrollTop back to scrollHeight.
		expect(scroller.scrollTop).toBe(1000);
	});

	it("reacts to a scroll request by targeting the requested message id", async () => {
		const Comp = await load();
		const { target, component } = await dom.mount(Comp, {
			messages: [
				msg({ id: "a", role: "user", content: "a" }),
				msg({ id: "b", role: "assistant", content: "b" }),
			],
			scrollRequest: { messageId: "b", nonce: 1 },
		});
		await dom.settle();
		// The targeted row exists and is addressable by the selector the effect uses.
		const targetRow = target.querySelector('[data-message-id="b"]');
		expect(targetRow).not.toBeNull();
		// Bumping the nonce re-fires the scroll effect without throwing.
		expect(() => {
			(component as { $set?: (p: Record<string, unknown>) => void }).$set?.({
				scrollRequest: { messageId: "b", nonce: 2 },
			});
		}).not.toThrow();
	});

	it("keeps a tool group active in a turn range when any of its timestamps falls inside", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "u-old",
					role: "user",
					content: "old",
					created_at: "2026-01-01T08:00:00.000Z",
				}),
				msg({
					id: "tc-in",
					role: "tool_call",
					tool_name: "bash",
					content: toolCallContent("bash", "call-in"),
					created_at: "2026-01-01T10:00:05.000Z",
				}),
			],
			// Range covers the tool group's timestamp but not the old user row.
			turnRange: { from: "2026-01-01T10:00:00.000Z", to: null },
		});
		await dom.settle();
		// The old user row is dimmed; the tool group row (timestamp in range) is not.
		const dimmed = target.querySelectorAll(".turn-row.dimmed");
		expect(dimmed.length).toBe(1);
		// The non-dimmed, in-range row is the tool group card.
		const active = target.querySelector(".turn-row:not(.dimmed) .tg-header");
		expect(active).not.toBeNull();
	});

	// --- Yard execution + MCP app panel rows ---
	// These rows mount YardExecutionPanel (stage timeline + Shiki code blocks)
	// and McpAppPanel under jsdom. Shiki highlighting resolves asynchronously, so
	// give these rows explicit long timeouts and read the DOM once it has rendered.
	const PANEL_TIMEOUT = 30000;

	function yardTree(over: Record<string, unknown> = {}) {
		return {
			traceId: "yardtrace0001",
			runId: "run0",
			phase: "completed",
			nodes: [
				{
					id: "run0",
					parentId: null,
					node: { kind: "run", depth: 0 },
					phase: "completed",
					seq: 0,
					startSeq: 0,
				},
			],
			...over,
		};
	}

	it(
		"anchors a yard panel beneath the tool_call row carrying its tool_use id",
		async () => {
			const Comp = await load();
			const { target } = await dom.mount(Comp, {
				messages: [
					msg({
						id: "tc",
						role: "tool_call",
						tool_name: "yard",
						content: toolCallContent("yard", "call-yard"),
						created_at: "2026-01-01T10:00:00.000Z",
					}),
				],
				yardTrees: [yardTree({ toolCallId: "call-yard" })],
			});
			// Let async highlighting settle before reading the DOM.
			await new Promise((resolve) => setTimeout(resolve, 1500));
			await dom.settle(4);
			// The yard panel renders inside a tool_call turn row, driven by the
			// yardPanelRow snippet, with the shared assistant rail dot.
			const panel = target.querySelector(".yard-execution-panel");
			expect(panel).not.toBeNull();
			expect(panel?.querySelector(".yard-timeline")).not.toBeNull();
			// It sits in a row that also holds the tool card for the same call.
			const panelRow = panel?.closest(".turn-row");
			expect(panelRow?.querySelector(".rail-dot-assistant")).not.toBeNull();
		},
		PANEL_TIMEOUT,
	);

	// #365: a Yard card renders at its run-start position, never bottom-pinned.
	function rowOrder(target: HTMLElement): string[] {
		return [...target.querySelectorAll(".turn-row")].map((row) => {
			const panel = row.querySelector(".yard-execution-panel");
			if (panel) return `yard:${row.getAttribute("data-yard-trace-id")}`;
			return row.getAttribute("data-message-id") ?? "?";
		});
	}

	it(
		"keeps a live Yard card at its run-start anchor when mid-run and persisted rows arrive",
		async () => {
			const Comp = await load();
			const { target } = await dom.mount(Comp, {
				messages: [
					msg({ id: "u1", role: "user", content: "go", created_at: "2026-01-01T10:00:00.000Z" }),
					msg({
						id: "u2",
						role: "user",
						content: "mid-run",
						created_at: "2026-01-01T10:02:00.000Z",
					}),
					msg({
						id: "tc",
						role: "tool_call",
						tool_name: "yard",
						content: toolCallContent("yard", "call-yard"),
						created_at: "2026-01-01T10:03:00.000Z",
					}),
					msg({
						id: "a1",
						role: "assistant",
						content: "done",
						created_at: "2026-01-01T10:04:00.000Z",
					}),
				],
				yardTrees: [
					yardTree({
						traceId: "live01",
						phase: "started",
						toolCallId: "call-yard",
						startedAt: "2026-01-01T10:01:00.000Z",
					}),
				],
			});
			await new Promise((resolve) => setTimeout(resolve, 1500));
			await dom.settle(4);
			expect(target.querySelectorAll(".yard-execution-panel")).toHaveLength(1);
			// Inline after the run-start row, ahead of the mid-run row and of its
			// own persisted tool_call group — and never the last row.
			expect(rowOrder(target)).toEqual(["u1", "yard:live01", "u2", "?", "a1"]);
		},
		PANEL_TIMEOUT,
	);

	it(
		"places concurrent runs at independent anchors with no bottom-pinned card",
		async () => {
			const Comp = await load();
			const { target } = await dom.mount(Comp, {
				messages: [
					msg({ id: "u1", role: "user", content: "a", created_at: "2026-01-01T10:00:00.000Z" }),
					msg({ id: "u2", role: "user", content: "b", created_at: "2026-01-01T10:02:00.000Z" }),
					msg({ id: "u3", role: "user", content: "c", created_at: "2026-01-01T10:04:00.000Z" }),
				],
				yardTrees: [
					yardTree({
						traceId: "runB",
						phase: "started",
						toolCallId: "absent-b",
						startedAt: "2026-01-01T10:03:00.000Z",
					}),
					yardTree({
						traceId: "runA",
						phase: "started",
						toolCallId: "absent-a",
						startedAt: "2026-01-01T10:01:00.000Z",
					}),
				],
			});
			await new Promise((resolve) => setTimeout(resolve, 1500));
			await dom.settle(4);
			expect(rowOrder(target)).toEqual(["u1", "yard:runA", "u2", "yard:runB", "u3"]);
		},
		PANEL_TIMEOUT,
	);

	it(
		"anchors a live Yard card beneath the tool group of a preceding tool_call + tool_result (#381)",
		async () => {
			const Comp = await load();
			const { target } = await dom.mount(Comp, {
				messages: [
					msg({ id: "u1", role: "user", content: "go", created_at: "2026-01-01T10:00:00.000Z" }),
					msg({
						id: "tc",
						role: "tool_call",
						tool_name: "bash",
						content: toolCallContent("bash", "call-bash"),
						created_at: "2026-01-01T10:01:00.000Z",
					}),
					msg({
						id: "tr",
						role: "tool_result",
						tool_name: "call-bash",
						content: "ok",
						created_at: "2026-01-01T10:02:00.000Z",
					}),
				],
				yardTrees: [
					yardTree({
						traceId: "live381",
						phase: "started",
						toolCallId: "absent-yard",
						startedAt: "2026-01-01T10:03:00.000Z",
					}),
				],
			});
			await new Promise((resolve) => setTimeout(resolve, 1500));
			await dom.settle(4);
			const order = rowOrder(target);
			expect(order.filter((row) => row.startsWith("yard:"))).toEqual(["yard:live381"]);
			// Never at the head: after the user row and the tool group, not before them.
			expect(order[0]).toBe("u1");
			expect(order.at(-1)).toBe("yard:live381");
			expect(order.indexOf("yard:live381")).toBeGreaterThan(1);
		},
		PANEL_TIMEOUT,
	);

	it(
		"anchors an MCP app panel beneath the tool_call row carrying its callId",
		async () => {
			const Comp = await load();
			// A minimal McpAppInstance. McpAppPanel.onMount reads the ui:// resource via
			// instance.client; a stub whose readResource rejects lands the panel in its
			// error state (it does not throw), which is all this test needs — the point
			// is that MessageList's anchoredInstances/panelRow placed the panel at all.
			const instance = {
				callId: "call-mcp",
				threadId: "t1",
				boundName: "srv__render",
				serverName: "srv",
				uiResourceUri: "ui://srv/app",
				input: {},
				client: { readResource: async () => Promise.reject(new Error("stub")) },
				resultPromise: Promise.resolve({ content: [] }),
				createdAt: Date.now(),
			};
			const { target } = await dom.mount(Comp, {
				messages: [
					msg({
						id: "tc",
						role: "tool_call",
						tool_name: "srv__render",
						content: toolCallContent("srv__render", "call-mcp"),
						created_at: "2026-01-01T10:00:00.000Z",
					}),
				],
				appInstances: [instance],
			});
			await dom.settle(6);
			// The panelRow snippet placed an McpAppPanel into a tool_call turn row.
			const mcpPanel = target.querySelector(".mcp-app");
			expect(mcpPanel).not.toBeNull();
			expect(mcpPanel?.closest(".turn-row")?.querySelector(".rail-dot-assistant")).not.toBeNull();
		},
		PANEL_TIMEOUT,
	);

	// --- #324: aux invoke cards anchor at the call and split tool groups ---
	function auxCallContent(id: string, agent = "scout"): string {
		return JSON.stringify([
			{ type: "tool_use", id, name: "aux", input: { action: "invoke", name: agent } },
		]);
	}
	const AUX_THREAD = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";

	it("renders a pending aux invoke with its open-line link before any tool_call row", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "u", role: "user", content: "go" })],
			pendingAuxInvokes: [
				{ callId: "call-aux", threadId: AUX_THREAD, agentName: "scout", status: "running" },
			],
		});
		await dom.settle();
		const rows = [...target.querySelectorAll("[data-aux-call-id]")];
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textContent).toContain("aux: scout");
		// The open-line action is live: the child thread is known at aux:started.
		expect(rows[0]?.querySelector(".tl-open")).not.toBeNull();
		// It trails the stream: the last turn row.
		expect([...target.querySelectorAll(".turn-row")].at(-1)?.hasAttribute("data-aux-call-id")).toBe(
			true,
		);
		expect(target.textContent).not.toContain("running · thread");
	});

	it("keeps a completed pending invoke on screen with a completed status until its row lands", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "u", role: "user", content: "go" })],
			pendingAuxInvokes: [
				{
					callId: "call-aux",
					threadId: AUX_THREAD,
					agentName: "scout",
					status: "completed",
					completedAt: Date.now(),
				},
			],
		});
		await dom.settle();
		const rows = [...target.querySelectorAll("[data-aux-call-id]")];
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textContent).not.toContain("Underway");
		expect(rows[0]?.querySelector(".tl-open")).not.toBeNull();
	});

	it("moves the pending card inline once the tool_call row lands, rendering exactly one", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "tc",
					role: "tool_call",
					content: auxCallContent("call-aux"),
					created_at: "2026-01-01T10:00:00.000Z",
				}),
				msg({
					id: "tr",
					role: "tool_result",
					tool_name: "call-aux",
					content: "done",
					metadata: JSON.stringify({ aux_thread: AUX_THREAD }),
					created_at: "2026-01-01T10:00:01.000Z",
				}),
				msg({ id: "u2", role: "user", content: "after", created_at: "2026-01-01T10:01:00.000Z" }),
			],
			pendingAuxInvokes: [
				{ callId: "call-aux", threadId: AUX_THREAD, agentName: "scout", status: "running" },
			],
		});
		await dom.settle();
		const cards = [...target.querySelectorAll("[data-aux-call-id]")];
		expect(cards).toHaveLength(1);
		// Inline: the card sits before the later user row, not trailing.
		const rows = [...target.querySelectorAll(".turn-row")];
		const cardIdx = rows.findIndex((r) => r.hasAttribute("data-aux-call-id"));
		const userIdx = rows.findIndex((r) => r.getAttribute("data-message-id") === "u2");
		expect(cardIdx).toBeGreaterThan(-1);
		expect(cardIdx).toBeLessThan(userIdx);
	});

	it("splits [bash, aux-invoke, read] into two tool groups with the aux card between", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [
				msg({ id: "a", role: "tool_call", content: toolCallContent("bash", "c-a") }),
				msg({ id: "b", role: "tool_call", content: auxCallContent("c-b") }),
				msg({ id: "c", role: "tool_call", content: toolCallContent("read", "c-c") }),
			],
		});
		await dom.settle();
		const rows = [...target.querySelectorAll(".turn-row")];
		const kinds = rows.map((r) =>
			r.hasAttribute("data-aux-call-id")
				? "aux"
				: r.querySelector(".tool-call-card")
					? "group"
					: "?",
		);
		expect(kinds).toEqual(["group", "aux", "group"]);
	});

	it("keeps parallel [bash, aux, bash] in one message as one group with the card after it", async () => {
		const Comp = await load();
		const content = JSON.stringify([
			{ type: "tool_use", id: "p1", name: "bash", input: {} },
			{ type: "tool_use", id: "p2", name: "aux", input: { action: "invoke", name: "scout" } },
			{ type: "tool_use", id: "p3", name: "bash", input: {} },
		]);
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "p", role: "tool_call", content })],
		});
		await dom.settle();
		const rows = [...target.querySelectorAll(".turn-row")];
		expect(rows).toHaveLength(2);
		expect(rows[0]?.querySelector(".tool-call-card")).not.toBeNull();
		expect(rows[1]?.hasAttribute("data-aux-call-id")).toBe(true);
	});

	it("splits a tool group after an MCP App call", async () => {
		const Comp = await load();
		const instance = {
			callId: "call-app",
			threadId: "t1",
			boundName: "srv__render",
			serverName: "srv",
			uiResourceUri: "ui://srv/app",
			input: {},
			client: { readResource: async () => Promise.reject(new Error("stub")) },
			resultPromise: Promise.resolve({ content: [] }),
			createdAt: Date.now(),
		};
		const { target } = await dom.mount(Comp, {
			messages: [
				msg({ id: "a", role: "tool_call", content: toolCallContent("srv__render", "call-app") }),
				msg({ id: "b", role: "tool_call", content: toolCallContent("bash", "c-b") }),
			],
			appInstances: [instance],
		});
		await dom.settle(6);
		expect(target.querySelectorAll(".tool-call-card")).toHaveLength(2);
		const rows = [...target.querySelectorAll(".turn-row")];
		const appIdx = rows.findIndex((r) => r.querySelector(".mcp-app"));
		expect(appIdx).toBe(1);
	});

	// --- Per-turn provenance footer + thread-level notices (§9.1, §9.2) ---
	// These wire the built-but-previously-unmounted components into the live
	// transcript: MessageProvenanceFooter under each assistant message (matched to
	// its turn), and RouteFailoverNotice / ModelSubstitutionNotice as thread-level
	// rows in the timeline.

	function turn(over: Record<string, unknown> = {}) {
		return {
			id: "turn-1",
			created_at: "2026-01-01T09:31:00.000Z",
			model_id: "gpt-5.6-sol",
			route_id: "site-hub:codex:sol",
			substituted_from: null,
			status: "ok",
			cost_usd: 0.5,
			attempts: null,
			...over,
		};
	}

	const assistantAt = (created_at: string) =>
		msg({ id: "a1", role: "assistant", content: "answer", model_id: "gpt-5.6-sol", created_at });
	const describeRoute = (routeId: string | null) => ({
		label: routeId === "site-hub:codex:sol" ? "codex:sol" : (routeId ?? ""),
		host: routeId?.startsWith("site-hub") ? "hub" : null,
	});

	it("renders no per-message provenance footer", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [assistantAt("2026-01-01T09:31:05.000Z")],
			turnProvenance: [turn()],
			describeRoute,
		});
		await dom.settle();
		expect(target.querySelector(".provenance")).toBeNull();
		// A plain served-on-first-route turn adds no annotation.
		expect(target.querySelector(".model-note")).toBeNull();
	});

	it("annotates a substitution fallback beside the model name", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [assistantAt("2026-01-01T09:31:05.000Z")],
			turnProvenance: [turn({ substituted_from: "opus-4.8" })],
			describeRoute,
			modelDisplay: (id: string | null) => (id === "opus-4.8" ? "Claude Opus 4.8" : (id ?? "")),
		});
		await dom.settle();
		const note = target.querySelector('[data-message-id="a1"] .model-note');
		expect(note?.textContent).toBe("· fallback from Claude Opus 4.8");
		expect(note?.getAttribute("title")).toContain("codex:sol on hub");
	});

	it("annotates a failover with the serving host and lists attempts in the tooltip", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [assistantAt("2026-01-01T09:31:05.000Z")],
			turnProvenance: [
				turn({
					attempts: [
						{
							model_id: "gpt-5.6-sol",
							route_id: "site-msi:codex:sol",
							outcome: "route-error",
							refusal_category: null,
							credit_redeemed: false,
							cost_usd: 0,
						},
						{
							model_id: "gpt-5.6-sol",
							route_id: "site-hub:codex:sol",
							outcome: "ok",
							refusal_category: null,
							credit_redeemed: false,
							cost_usd: 0.5,
						},
					],
				}),
			],
			describeRoute,
		});
		await dom.settle();
		const note = target.querySelector('[data-message-id="a1"] .model-note');
		expect(note?.textContent).toBe("· via hub");
		expect(note?.getAttribute("title")).toContain("failed");
	});

	it("mounts the route-failover notice at the thread level when provided", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "a1", role: "assistant", content: "answer" })],
			routeFailover: {
				failedRoute: "MSI / Codex",
				failedCount: 4,
				windowSize: 5,
				servingRoute: "hub / Bedrock",
			},
		});
		await dom.settle();
		const notice = target.querySelector(".failover-notice");
		expect(notice).not.toBeNull();
		expect(notice?.textContent).toContain("MSI / Codex failed 4 of the last 5 turns");
		expect(notice?.textContent).toContain("hub / Bedrock");
	});

	it("mounts the model-substitution notice at the thread level when provided", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "a1", role: "assistant", content: "answer" })],
			modelSubstitution: {
				original: "opus-4.8",
				substitute: "gpt-5.6-sol",
				category: "content_filter",
				explanation: null,
			},
		});
		await dom.settle();
		const notice = target.querySelector(".subst-notice");
		expect(notice).not.toBeNull();
		expect(notice?.textContent).toContain("opus-4.8");
		expect(notice?.textContent).toContain("gpt-5.6-sol");
	});

	it("renders neither notice when neither prop is supplied", async () => {
		const Comp = await load();
		const { target } = await dom.mount(Comp, {
			messages: [msg({ id: "a1", role: "assistant", content: "answer" })],
		});
		await dom.settle();
		expect(target.querySelector(".failover-notice")).toBeNull();
		expect(target.querySelector(".subst-notice")).toBeNull();
	});

	it(
		"renders an unanchored MCP app instance as a trailing panel row",
		async () => {
			const Comp = await load();
			const instance = {
				callId: "no-match",
				threadId: "t1",
				boundName: "srv__render",
				serverName: "srv",
				uiResourceUri: "ui://srv/app",
				input: {},
				client: { readResource: async () => Promise.reject(new Error("stub")) },
				resultPromise: Promise.resolve({ content: [] }),
				createdAt: Date.now(),
			};
			const { target } = await dom.mount(Comp, {
				messages: [msg({ id: "u", role: "user", content: "hi" })],
				appInstances: [instance],
			});
			await dom.settle(6);
			const panel = target.querySelector(".mcp-app");
			expect(panel).not.toBeNull();
			const rows = [...target.querySelectorAll(".turn-row")];
			expect(rows.at(-1)?.querySelector(".mcp-app")).not.toBeNull();
		},
		PANEL_TIMEOUT,
	);
});

describe("MessageList developer rows (#323)", () => {
	it("gives notification rows a notification dot and other developer rows the system dot", async () => {
		const Comp = await load();
		const { target, unmount } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "n",
					role: "developer",
					content: '[notification] Task "nightly" completed. Result: ok',
				}),
				msg({ id: "d", role: "developer", content: "New PR opened: #140" }),
			],
		});
		await dom.settle();
		const notifyRow = target.querySelector('[data-message-id="n"]');
		expect(notifyRow?.querySelector(".rail-dot-notification")).not.toBeNull();
		expect(notifyRow?.querySelector(".notification")).not.toBeNull();
		const devRow = target.querySelector('[data-message-id="d"]');
		expect(devRow?.querySelector(".rail-dot-system")).not.toBeNull();
		expect(devRow?.querySelector(".rail-dot-assistant")).toBeNull();
		expect(target.textContent).not.toContain("[notification]");
		unmount();
	});
});

describe("MessageList agent names (#339)", () => {
	it("labels a main-agent user row and assistant rows with the main-agent name", async () => {
		const Comp = await load();
		const { target, unmount } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "u",
					role: "user",
					content: "errand",
					metadata: JSON.stringify({ sender_role: "main", user_name: "Polaris" }),
				}),
				msg({
					id: "a",
					role: "assistant",
					content: "done",
					created_at: "2026-01-01T09:31:00.000Z",
				}),
			],
			agentName: "Vega",
			userDisplayName: "Kara",
		});
		await dom.settle();
		const roleOf = (id: string) =>
			target.querySelector(`[data-message-id="${id}"] .role`)?.textContent?.trim();
		expect(roleOf("u")).toBe("Polaris");
		expect(roleOf("a")).toBe("Vega");
		unmount();
	});

	it("labels tool groups, the thinking row, and streaming text with the aux identity", async () => {
		const Comp = await load();
		const { target, unmount } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "tc",
					role: "tool_call",
					tool_name: "bash",
					content: toolCallContent("bash", "call-1"),
				}),
			],
			agentName: "Polaris",
			auxAgentName: "reviewer",
			waiting: true,
		});
		await dom.settle();
		expect(target.querySelector(".tool-call-card .role")?.textContent?.trim()).toBe("reviewer");
		expect(target.querySelector(".thinking-row .role-label")?.textContent?.trim()).toBe("reviewer");
		unmount();

		const streaming = await dom.mount(Comp, {
			messages: [msg({ id: "u", role: "user", content: "ping" })],
			auxAgentName: "reviewer",
			isAgentActive: true,
			streamingText: "partial",
		});
		await dom.settle();
		expect(streaming.target.querySelector(".thinking-row .role")?.textContent?.trim()).toBe(
			"reviewer",
		);
		streaming.unmount();
	});

	it("keeps the 'Agent' default headers when no name is configured", async () => {
		const Comp = await load();
		const { target, unmount } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "tc",
					role: "tool_call",
					tool_name: "bash",
					content: toolCallContent("bash", "call-1"),
				}),
				msg({ id: "a", role: "assistant", content: "x", created_at: "2026-01-01T09:31:00.000Z" }),
			],
			waiting: true,
		});
		await dom.settle();
		expect(target.querySelector(".tool-call-card .role")?.textContent?.trim()).toBe("Agent");
		expect(target.querySelector('[data-message-id="a"] .role')?.textContent?.trim()).toBe("Agent");
		expect(target.querySelector(".thinking-row .role-label")?.textContent?.trim()).toBe("Agent");
		unmount();
	});
});

describe("MessageList MCP challenge card placement", () => {
	it("renders McpChallengeCard after the transcript messages rather than pinned at the top", async () => {
		dom.route("GET", "/api/mcp-challenges", () => ({
			challenges: [
				{
					challengeId: "chal-openrouter",
					serverName: "openrouter",
					scopeDemand: "",
					failureReason: null,
				},
			],
			loopback: true,
			canResolve: true,
		}));
		const Comp = await load();
		const { target, unmount } = await dom.mount(Comp, {
			messages: [
				msg({ id: "u1", role: "user", content: "hello" }),
				msg({
					id: "a1",
					role: "assistant",
					content: "world",
					created_at: "2026-01-01T09:31:00.000Z",
				}),
			],
		});
		await dom.settle();
		const lastRow = target.querySelector('[data-message-id="a1"]');
		const challenge = target.querySelector(".challenge-list");
		expect(lastRow).not.toBeNull();
		expect(challenge).not.toBeNull();
		// Node.DOCUMENT_POSITION_FOLLOWING === 4
		expect((lastRow?.compareDocumentPosition(challenge as Node) ?? 0) & 4).toBe(4);
		unmount();
	});
});

describe("MessageList provenance alignment + notice wiring (#390, #391)", () => {
	function turn(id: string, created_at: string, over: Record<string, unknown> = {}) {
		return {
			id,
			created_at,
			model_id: "gpt-6-sol",
			route_id: "site-hub:codex:sol",
			substituted_from: null,
			status: "ok",
			cost_usd: 0,
			attempts: null,
			...over,
		};
	}

	it("a failed turn never shifts later turns' provenance off by one", async () => {
		const Comp = await load();
		const { target, unmount } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "a1",
					role: "assistant",
					content: "one",
					model_id: "gpt-6-sol",
					created_at: "2026-01-01T09:31:05.000Z",
				}),
				msg({ id: "u2", role: "user", content: "again", created_at: "2026-01-01T09:32:00.000Z" }),
				msg({
					id: "a2",
					role: "assistant",
					content: "two",
					model_id: "gpt-6-sol",
					created_at: "2026-01-01T09:33:05.000Z",
				}),
			],
			turnProvenance: [
				turn("t1", "2026-01-01T09:31:00.000Z"),
				// Aborted turn between the two answers: produced no assistant message.
				turn("t-bad", "2026-01-01T09:32:30.000Z", {
					status: "error",
					substituted_from: "claude-opus-5-5",
				}),
				turn("t2", "2026-01-01T09:33:00.000Z", { substituted_from: "claude-opus-5-5" }),
			],
		});
		await dom.settle();
		expect(target.querySelector('[data-message-id="a1"] .model-note')).toBeNull();
		expect(target.querySelector('[data-message-id="a2"] .model-note')?.textContent).toBe(
			"· fallback from claude-opus-5-5",
		);
		unmount();
	});

	it("a tool-call turn inside the window loses to the turn that answered", async () => {
		const Comp = await load();
		const { target, unmount } = await dom.mount(Comp, {
			messages: [
				msg({
					id: "a1",
					role: "assistant",
					content: "done",
					model_id: "gpt-6-sol",
					created_at: "2026-01-01T09:31:05.000Z",
				}),
			],
			turnProvenance: [
				turn("t-tool", "2026-01-01T09:30:30.000Z"),
				turn("t-answer", "2026-01-01T09:31:00.000Z", { substituted_from: "opus-4.8" }),
			],
		});
		await dom.settle();
		expect(target.querySelector('[data-message-id="a1"] .model-note')?.textContent).toBe(
			"· fallback from opus-4.8",
		);
		unmount();
	});

	it("pairs a message placed after a future-dated row by when it was written (#917)", async () => {
		const Comp = await load();
		const answer = (id: string, created_at: string, modified_at: string) =>
			msg({ id, role: "assistant", content: id, model_id: "m", created_at, modified_at });
		const { target, unmount } = await dom.mount(Comp, {
			messages: [
				answer("a1", "2026-01-02T00:00:00.001Z", "2026-01-01T09:31:05.000Z"),
				answer("a2", "2026-01-02T00:00:00.002Z", "2026-01-01T09:33:05.000Z"),
			],
			turnProvenance: [
				turn("t1", "2026-01-01T09:31:00.000Z", { substituted_from: "first" }),
				turn("t2", "2026-01-01T09:33:00.000Z", { substituted_from: "second" }),
			],
		});
		await dom.settle();
		const note = (id: string) =>
			target.querySelector(`[data-message-id="${id}"] .model-note`)?.textContent;
		expect([note("a1"), note("a2")]).toEqual(["· fallback from first", "· fallback from second"]);
		unmount();
	});

	it("wires onRetrySubstitution to the notice's retry button with display names", async () => {
		const Comp = await load();
		let retried = 0;
		const { target, unmount } = await dom.mount(Comp, {
			messages: [msg({ id: "a1", role: "assistant", content: "answer" })],
			modelSubstitution: {
				original: "claude-opus-5-5",
				substitute: "zai-glm-5.4",
				category: null,
				explanation: null,
				noticeId: "substitution:t9",
			},
			modelDisplay: (id: string | null) =>
				id === "claude-opus-5-5"
					? "Claude Opus 5.5"
					: id === "zai-glm-5.4"
						? "GLM 5.4"
						: (id ?? ""),
			onRetrySubstitution: () => {
				retried++;
			},
			threadId: "t-retry",
		});
		await dom.settle();
		const notice = target.querySelector(".subst-notice");
		expect(notice?.textContent).toContain("GLM 5.4");
		const retry = [...target.querySelectorAll(".subst-notice button")].find((b) =>
			b.textContent?.includes("Try Claude Opus 5.5 again"),
		);
		expect(retry).toBeDefined();
		retry?.dispatchEvent(new (globalThis as typeof window).Event("click", { bubbles: true }));
		await dom.settle();
		expect(retried).toBe(1);
		expect(target.querySelector(".subst-notice .dismiss")).not.toBeNull();
		unmount();
	});

	it("renders a compact route-failover notice for a one-off failover", async () => {
		const Comp = await load();
		const { target, unmount } = await dom.mount(Comp, {
			messages: [msg({ id: "a1", role: "assistant", content: "answer" })],
			routeFailover: {
				failedRoute: "MSI / Codex",
				failedCount: 1,
				windowSize: 1,
				servingRoute: "hub / Bedrock",
				compact: true,
				noticeId: "failover:x:t1",
			},
			threadId: "t-fo",
		});
		await dom.settle();
		const notice = target.querySelector(".failover-notice");
		expect(notice?.className).toContain("compact");
		expect(notice?.textContent?.replace(/\s+/g, " ")).toContain(
			"MSI / Codex failed; using hub / Bedrock",
		);
		unmount();
	});
});

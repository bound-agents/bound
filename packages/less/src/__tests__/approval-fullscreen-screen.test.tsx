import { afterEach, describe, expect, it, vi } from "bun:test";
import { EventEmitter } from "node:events";
import type { BoundClient } from "@bound/client";
import React from "react";
import { ApprovalQueue } from "../mcp/approval";
import { ElicitationQueue } from "../mcp/elicitation";
import type { McpServerManager } from "../mcp/manager";
import { App } from "../tui/App";
import { mountTerminal, tick } from "./ink-terminal-harness";
import { VtScreen } from "./vt-screen";

/**
 * #839: the approval card renders above ChatView, whose frame fills the
 * terminal. These tests replay Ink's writes through a VT screen and check
 * what the operator actually sees, not the raw Ink frame.
 */

const THREAD = "thread-123";

function makeClient(events: EventEmitter): BoundClient {
	return {
		listThreads: vi.fn().mockResolvedValue([]),
		listModels: vi.fn().mockResolvedValue({ models: [], default: "" }),
		subscribe: vi.fn(),
		on: events.on.bind(events),
		off: events.off.bind(events),
		onToolCall: vi.fn(),
		getThread: vi.fn().mockResolvedValue({ id: THREAD, title: "T" }),
		sendMessage: vi.fn().mockReturnValue(true),
		connectionState: "connected",
	} as unknown as BoundClient;
}

const mounted: Array<() => void> = [];
afterEach(() => {
	for (const unmount of mounted.splice(0)) unmount();
});

function mountApp(
	rows: number,
	columns: number,
	queues: { approvals?: ApprovalQueue; elicitations?: ElicitationQueue },
) {
	const mcpManager = {
		getServerStates: vi.fn().mockReturnValue(new Map()),
		getRunningTools: vi.fn().mockReturnValue(new Map()),
		ensureAllEnabled: vi.fn(),
	} as unknown as McpServerManager;
	const events = new EventEmitter();
	const t = mountTerminal(
		React.createElement(App, {
			client: makeClient(events),
			threadId: THREAD,
			configDir: "/tmp",
			cwd: "/home/user",
			commitHash: "abc1234",
			hostname: "localhost",
			mcpManager,
			mcpConfigs: [],
			logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } as never,
			initialMessages: [],
			model: "gpt-4",
			toolHandlers: new Map(),
			shell: { kind: "bash", command: "/bin/bash" } as never,
			sandbox: { enabled: false, writablePaths: [], network: "open" } as never,
			...queues,
		}),
		{ rows, columns, debug: false, inkOptions: { interactive: true, incrementalRendering: true } },
	);
	mounted.push(t.unmount);
	const vt = new VtScreen(rows, columns);
	let seen = 0;
	const screen = () => {
		for (; seen < t.stdout.writes.length; seen++) vt.write(t.stdout.writes[seen]);
		return vt.lines();
	};
	const resize = (r: number, c = columns) => {
		t.stdout.resize(r, c);
		vt.resize(r, c);
	};
	return { ...t, screen, resize, events };
}

/** The card's text with its border and padding removed, rows joined. */
const cardText = (lines: string[]) =>
	lines
		.filter((l) => /^\s*│/.test(l))
		.map((l) => l.replace(/^\s*│ ?/, "").replace(/ *│$/, ""))
		.join("");

function longArgs(keys: number): Record<string, unknown> {
	return Object.fromEntries(Array.from({ length: keys }, (_, i) => [`key${i}`, `value${i}`]));
}

function ask(
	queue: ApprovalQueue,
	toolName = "write_file",
	args: Record<string, unknown> = longArgs(60),
	serverName = "fs",
	threadId = "abc-thread",
) {
	return queue.approve(
		{ serverName, toolName, arguments: args, requester: { threadId } },
		new AbortController().signal,
	);
}

const CTRL_Y = "\x19";
const ARMED = "Ctrl+Y: run this call once";

/** Card rows (border and padding removed), one entry per screen row. */
const cardRows = (lines: string[]) =>
	lines.filter((l) => /^\s*│/.test(l)).map((l) => l.replace(/^\s*│ ?/, "").replace(/ *│$/, ""));

/**
 * Scroll the argument window one line at a time from the top and return the
 * whole scrolling text, rows joined. `skip` is the header + requester rows.
 */
async function readScrolledBody(t: ReturnType<typeof mountApp>, skip: number): Promise<string> {
	const seen: string[] = [];
	const notice = () => {
		const rows = cardRows(t.screen());
		const at = rows.findIndex((r) => r.startsWith("Arguments truncated"));
		const m = /: (\d+)–(\d+) of (\d+)/.exec(rows[at] ?? "");
		if (!m) throw new Error(`no notice on screen:\n${t.screen().join("\n")}`);
		return {
			window: rows.slice(skip, at),
			from: Number(m[1]),
			to: Number(m[2]),
			total: Number(m[3]),
		};
	};
	for (let step = 0; step < 400; step++) {
		const { window, from, to, total } = notice();
		if (from - 1 !== seen.length)
			throw new Error(`window skipped: at ${from}, read ${seen.length}`);
		if (to === total) {
			seen.push(...window);
			return seen.join("");
		}
		seen.push(window[0] ?? "");
		t.stdin.write("\u001B[B");
		const deadline = Date.now() + 2000;
		while (notice().from === from && Date.now() < deadline) await tick(10);
	}
	throw new Error("argument window never reached the end");
}

async function waitForScreen(screen: () => string[], pred: (s: string) => boolean, ms = 4000) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (pred(screen().join("\n"))) return screen().join("\n");
		await tick(40);
	}
	return screen().join("\n");
}

function expectCardVisible(s: string, header = "Approve MCP tool call: fs/write_file") {
	expect(s).toContain(header);
	expect(s).toContain("Requested by thread abc-thread");
	expect(s).toContain("Arguments truncated");
	expect(s).toMatch(/Ctrl\+Y/);
}

describe("approval card on the visible screen (#839)", () => {
	for (const rows of [24, 12, 60]) {
		it(`shows header, requester, notice and controls at ${rows} rows`, async () => {
			const approvals = new ApprovalQueue();
			const t = mountApp(rows, 80, { approvals });
			await waitForScreen(t.screen, (s) => s.includes("/help"));
			const answer = ask(approvals);
			const s = await waitForScreen(t.screen, (x) => x.includes("Approve MCP tool call"));
			expectCardVisible(s);
			// The chat footer stays on screen below the card.
			expect(s).toContain("/help");
			expect(t.screen().length).toBe(rows);
			approvals.refuseAll();
			expect(await answer).toBe(false);
			const after = await waitForScreen(t.screen, (x) => !x.includes("Approve MCP"));
			expect(after).not.toContain("Approve MCP");
			expect(after).toContain("/help");
		}, 20_000);
	}

	it("keeps the card visible after a resize and restores the chat layout", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(24, 80, { approvals });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		void ask(approvals);
		await waitForScreen(t.screen, (x) => x.includes("Approve MCP tool call"));
		t.resize(14);
		await tick(600);
		expectCardVisible(t.screen().join("\n"));
		t.resize(30, 70);
		await tick(600);
		expectCardVisible(t.screen().join("\n"));
		approvals.refuseAll();
		const after = await waitForScreen(t.screen, (x) => !x.includes("Approve MCP"));
		expect(after).toContain("/help");
	}, 20_000);

	it("shows each queued card in turn", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(24, 80, { approvals });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		const first = ask(approvals, "first_tool");
		void ask(approvals, "second_tool");
		void ask(approvals, "third_tool");
		const s1 = await waitForScreen(t.screen, (x) => x.includes("fs/first_tool"));
		expectCardVisible(s1, "Approve MCP tool call: fs/first_tool");
		const head = approvals.current();
		if (head) approvals.respond(head.id, false);
		expect(await first).toBe(false);
		const s2 = await waitForScreen(t.screen, (x) => x.includes("fs/second_tool"));
		expectCardVisible(s2, "Approve MCP tool call: fs/second_tool");
		expect(s2).not.toContain("first_tool");
	}, 20_000);

	it("wraps long arguments and long names without hiding the controls", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(24, 60, { approvals });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		const server = `server-${"m".repeat(70)}-middle-${"n".repeat(30)}-end`;
		void ask(approvals, "tool", { content: "x".repeat(2000), more: longArgs(10) }, server);
		const s = await waitForScreen(t.screen, (x) => x.includes("Approve MCP tool call"));
		const lines = t.screen();
		expect(cardText(lines)).toContain(`Approve MCP tool call: ${server}/tool`);
		expect(s).toContain("Requested by thread abc-thread");
		expect(cardText(lines)).toContain("Arguments truncated");
		expect(cardText(lines)).toContain("Ctrl+Y");
		expect(s).toContain("/help");
	}, 20_000);

	it("keeps every card character inside the box below 24 columns", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(30, 18, { approvals });
		await tick(600);
		void ask(approvals, "tool", { a: "abcdefghijklmnopqrstuvwxyz0123456789" });
		await waitForScreen(t.screen, (x) => x.includes("Approve"));
		const text = cardText(t.screen());
		expect(text).toContain("Approve MCP tool call: fs/tool");
		expect(text).toContain("abcdefghijklmnopqrstuvwxyz0123456789");
	}, 20_000);

	it("refuses a Ctrl+Y sent in the same tick as a resize, then re-arms at the new size", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(24, 80, { approvals });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		const answer = ask(approvals);
		const armed = await waitForScreen(t.screen, (x) => x.includes(ARMED));
		expect(armed).toContain(ARMED);
		t.resize(14);
		t.stdin.write(CTRL_Y);
		await tick(100);
		expect(approvals.current()).not.toBeNull();
		// The wait restarts at the new size and still completes: approval stays possible.
		const rearmed = await waitForScreen(t.screen, (x) => x.includes(ARMED));
		expectCardVisible(rearmed);
		t.stdin.write(CTRL_Y);
		expect(await answer).toBe(true);
	}, 20_000);

	it("does not arm before the prompt area has been measured and drawn", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(24, 80, { approvals });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		const answer = ask(approvals);
		// Immediately after the card is queued nothing on screen is armed.
		t.stdin.write(CTRL_Y);
		await tick(20);
		expect(approvals.current()).not.toBeNull();
		await waitForScreen(t.screen, (x) => x.includes(ARMED));
		t.stdin.write(CTRL_Y);
		expect(await answer).toBe(true);
	}, 20_000);

	it("arms and approves while the spinner and chat stream are active", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(24, 80, { approvals });
		const stream = (content: string) =>
			t.events.emit("stream:chunk", { thread_id: THREAD, chunk: { type: "text", content } });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		t.events.emit("thread:status", { thread_id: THREAD, active: true });
		stream("Streaming ");
		const active = await waitForScreen(t.screen, (s) => s.includes("Streaming"));
		expect(active).toContain("Streaming");
		expect(active).toContain("Thinking");

		const answer = ask(approvals, "write_file", { a: 1 });
		const waiting = await waitForScreen(t.screen, (s) => s.includes("Approve MCP tool call"));
		expect(waiting).toContain("Approve MCP tool call");
		expect(waiting).not.toContain(ARMED);
		const interval = setInterval(() => stream("more "), 100);
		try {
			const armed = await waitForScreen(t.screen, (s) => s.includes(ARMED));
			expect(armed).toContain(ARMED);
			expect(armed).toContain("Thinking");
			expect(armed).toContain("more more more");
			t.stdin.write(CTRL_Y);
			await expect(answer).resolves.toBe(true);
		} finally {
			clearInterval(interval);
			approvals.refuseAll();
		}
	}, 10_000);

	const longServer = `srvstart-${"s".repeat(3000)}-srvend`;
	const longTool = `toolstart-${"t".repeat(3000)}-toolend`;
	const wide = `漢字サーバ${"漢".repeat(1500)}末尾`;
	const longThread = `thr-start-${"r".repeat(3000)}-thr-end`;
	const nameCases: Array<[string, string, string, string, string]> = [
		["a very long server name", longServer, "write_file", "srvstart-sss", "/write_file"],
		["a very long tool name", "fs", longTool, "fs/toolstart-ttt", "fs/toolstart"],
		["long server and tool names", longServer, longTool, "srvstart-sss", "/toolstart-tt"],
		["full-width names", wide, `ツール${"字".repeat(1500)}`, "漢字サーバ漢", "/ツール字"],
	];
	for (const rows of [12, 24, 60]) {
		for (const [label, server, tool, serverStart, toolStart] of nameCases) {
			it(`caps the header for ${label} at ${rows}x60`, async () => {
				const approvals = new ApprovalQueue();
				const t = mountApp(rows, 60, { approvals });
				await waitForScreen(t.screen, (s) => s.includes("/help"));
				const answer = ask(approvals, tool, { a: 1 }, server, longThread);
				const s = await waitForScreen(t.screen, (x) => x.includes("Ctrl+Y"));
				const card = cardRows(t.screen());
				// The header is one row that keeps the start of both names and marks the cut.
				expect(card[0]).toStartWith("Approve MCP tool call: ");
				expect(card[0]).toContain(serverStart);
				expect(card[0]).toContain(toolStart);
				expect(card[0]).toContain("…");
				// The requester is one row too, cut at its end.
				expect(card[1]).toStartWith("Requested by thread thr-start-rrr");
				expect(card[1]).toEndWith("…");
				expect(s).toContain("Arguments truncated");
				expect(s).toContain("/help");
				expect(t.screen().length).toBe(rows);
				approvals.refuseAll();
				expect(await answer).toBe(false);
			}, 20_000);
		}
	}

	it("lets the operator scroll to the full cut names before approving", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(24, 60, { approvals });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		const server = `srvstart-${"s".repeat(300)}-srvend`;
		const tool = `toolstart-${"t".repeat(300)}-toolend`;
		const thread = `thr-start-${"r".repeat(200)}-thr-end`;
		const answer = ask(approvals, tool, { a: 1 }, server, thread);
		await waitForScreen(t.screen, (x) => x.includes("Arguments truncated"));
		const body = await readScrolledBody(t, 2);
		expect(body).toContain(`Server: ${server}`);
		expect(body).toContain(`Tool: ${tool}`);
		expect(body).toContain(`Requested by thread ${thread}`);
		expect(body).toContain('"a": 1');
		approvals.refuseAll();
		expect(await answer).toBe(false);
	}, 30_000);

	it("approves after repeated resizes once the terminal is quiet", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(24, 80, { approvals });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		const answer = ask(approvals);
		await waitForScreen(t.screen, (x) => x.includes(ARMED));
		for (const [r, c] of [
			[20, 70],
			[30, 80],
			[16, 60],
			[24, 80],
		] as const) {
			t.resize(r, c);
			await tick(150);
			t.stdin.write(CTRL_Y);
			await tick(20);
			expect(approvals.current()).not.toBeNull();
		}
		const rearmed = await waitForScreen(t.screen, (x) => x.includes(ARMED));
		expectCardVisible(rearmed);
		t.stdin.write(CTRL_Y);
		expect(await answer).toBe(true);
	}, 20_000);

	it("restarts the wait when only the width changes, then approves", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(24, 80, { approvals });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		const answer = ask(approvals);
		await waitForScreen(t.screen, (x) => x.includes(ARMED));
		const before = cardRows(t.screen()).length;
		t.resize(24, 70);
		await tick(150);
		// Same card height, new width: the card is waiting again, not armed.
		expect(cardRows(t.screen()).length).toBe(before);
		expect(t.screen().join("\n")).not.toContain(ARMED);
		const rearmed = await waitForScreen(t.screen, (x) => x.includes(ARMED));
		expectCardVisible(rearmed);
		t.stdin.write(CTRL_Y);
		expect(await answer).toBe(true);
	}, 20_000);
});

describe("approval card on small terminals (#839)", () => {
	const sizes: Array<[number, number]> = [
		[12, 20],
		[24, 20],
		[12, 60],
	];
	for (const [rows, columns] of sizes) {
		it(`shows the border, server, tool and controls at ${rows}x${columns} and approves`, async () => {
			const approvals = new ApprovalQueue();
			const t = mountApp(rows, columns, { approvals });
			await waitForScreen(t.screen, (s) => s.includes("/help"));
			const answer = ask(approvals, "write_file", { a: 1 }, "fsserver");
			const s = await waitForScreen(t.screen, (x) => x.includes("Ctrl+Y"));
			const lines = t.screen();
			expect(lines.length).toBe(rows);
			// The top border and the header row are on screen.
			const topAt = lines.findIndex((l) => l.trimStart().startsWith("╭"));
			expect(topAt).toBeGreaterThanOrEqual(0);
			const card = cardRows(lines);
			expect(card[0]).toStartWith("Approve");
			const header = card.slice(0, 3).join("");
			// The start of both names: at 20 columns only a few characters of each fit.
			expect(header).toContain("fs");
			expect(header).toMatch(/\/wr/);
			expect(s).toContain("n / Esc: refuse");
			const armed = await waitForScreen(t.screen, (x) => x.includes("Ctrl+Y: run"));
			expect(armed).toContain("Ctrl+Y: run");
			t.stdin.write(CTRL_Y);
			expect(await answer).toBe(true);
		}, 20_000);
	}

	it("refuses to arm below the minimum size, and n still refuses", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(8, 20, { approvals });
		await tick(600);
		const answer = ask(approvals, "write_file", { a: 1 }, "fsserver");
		const s = await waitForScreen(t.screen, (x) => x.includes("Enlarge"));
		expect(cardText(t.screen())).toContain("Enlarge the terminal to approve");
		expect(s).not.toContain("Ctrl+Y");
		await tick(1500);
		t.stdin.write(CTRL_Y);
		await tick(100);
		expect(approvals.current()).not.toBeNull();
		t.stdin.write("n");
		expect(await answer).toBe(false);
	}, 20_000);

	it("refuses with Esc below the minimum size", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(8, 20, { approvals });
		await tick(600);
		const answer = ask(approvals, "write_file", { a: 1 }, "fsserver");
		await waitForScreen(t.screen, (x) => x.includes("Enlarge"));
		t.stdin.write("\u001B");
		expect(await answer).toBe(false);
	}, 20_000);
});

describe("approval fallback on very small terminals (#868)", () => {
	for (const [rows, columns, resizeMessage, refuseKey] of [
		[6, 14, "Enlarge", "n"],
		[6, 12, "Enlarge", "\u001B"],
		[6, 20, "Enlarge the terminal", "\u001B"],
	] as const) {
		it(`keeps the resize message and refusal hint visible at ${rows}x${columns}`, async () => {
			const approvals = new ApprovalQueue();
			const t = mountApp(rows, columns, { approvals });
			const answer = ask(approvals, "write_file", { a: 1 }, "fsserver");
			const s = await waitForScreen(
				t.screen,
				(x) => x.includes(resizeMessage) && x.includes("refuse"),
			);
			expect(s).toContain(resizeMessage);
			expect(s).toMatch(/n\s*\/\s*Esc:\s*refuse/);
			expect(s).not.toContain("Ctrl+Y");
			await tick(700);
			t.stdin.write(CTRL_Y);
			await tick(100);
			expect(approvals.current()).not.toBeNull();
			t.stdin.write(refuseKey);
			expect(await answer).toBe(false);
		}, 10_000);
	}

	it("blocks same-tick approval when shrinking to 6x14 and waits again at 24x80", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(24, 80, { approvals });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		const answer = ask(approvals);
		const armed = await waitForScreen(t.screen, (s) => s.includes(ARMED));
		expect(armed).toContain(ARMED);

		t.resize(6, 14);
		t.stdin.write(CTRL_Y);
		const fallback = await waitForScreen(t.screen, (s) => s.includes("Enlarge"));
		expect(fallback).toContain("Enlarge");
		expect(fallback).not.toContain("Ctrl+Y");
		expect(approvals.current()).not.toBeNull();

		t.resize(24, 80);
		const waiting = await waitForScreen(t.screen, (s) => s.includes("Wait for typing to stop"));
		expect(waiting).toContain("Wait for typing to stop");
		expect(waiting).not.toContain(ARMED);
		t.stdin.write(CTRL_Y);
		await tick(20);
		expect(approvals.current()).not.toBeNull();

		const rearmed = await waitForScreen(t.screen, (s) => s.includes(ARMED));
		expect(rearmed).toContain(ARMED);
		t.stdin.write(CTRL_Y);
		expect(await answer).toBe(true);
	}, 20_000);

	it("prioritizes the refusal hint when only one prompt row fits at 4x14", async () => {
		const approvals = new ApprovalQueue();
		const t = mountApp(4, 14, { approvals });
		const answer = ask(approvals);
		const s = await waitForScreen(t.screen, (x) => x.includes("refuse"));
		expect(s).toMatch(/n\s*\/\s*Esc:\s*refuse/);
		expect(s).not.toContain("Enlarge");
		t.stdin.write("n");
		expect(await answer).toBe(false);
	}, 10_000);
});

describe("elicitation card on the visible screen", () => {
	it("shows the prompt and its controls at 24 rows", async () => {
		const elicitations = new ElicitationQueue();
		const t = mountApp(24, 80, { elicitations });
		await waitForScreen(t.screen, (s) => s.includes("/help"));
		const answer = elicitations.handle({
			serverName: "srv",
			params: {
				mode: "form",
				message: "Configure the thing",
				requestedSchema: {
					type: "object",
					properties: { name: { type: "string", title: "Name" } },
					required: ["name"],
				},
			},
		});
		const s = await waitForScreen(t.screen, (x) => x.includes("Input requested"));
		expect(s).toContain("Input requested by srv");
		expect(s).toContain("Configure the thing");
		expect(s).toContain("Enter: next");
		expect(s).toContain("/help");
		t.stdin.write("\u001B");
		expect(await answer).toEqual({ action: "cancel" });
		const after = await waitForScreen(t.screen, (x) => !x.includes("Input requested"));
		expect(after).toContain("/help");
	}, 20_000);
});

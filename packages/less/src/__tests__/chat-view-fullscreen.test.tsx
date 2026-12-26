import { afterEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import { cleanup, render } from "ink-testing-library";
import React from "react";
import { emitFullscreenMouse, parseSgrMouse } from "../tui/util/fullscreen";
import { stripAnsi } from "../tui/util/fullscreen-selection";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";
import { messageFixture as msg, toolCall } from "./tui-message-fixtures";

const tick = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

setDefaultTimeout(15_000);

/** Retry `check` until it passes; past the deadline, its own failure is thrown. */
async function eventually(check: () => void): Promise<void> {
	const deadline = Date.now() + 5000;
	for (;;) {
		try {
			check();
			return;
		} catch (error) {
			if (Date.now() > deadline) throw error;
			await tick(10);
		}
	}
}

/**
 * The first frame that passes `check` and has stopped changing, for a baseline
 * that later frames are compared against.
 */
async function settled(
	lastFrame: () => string | undefined,
	check: (frame: string) => void,
): Promise<string> {
	let previous: string | undefined;
	await eventually(() => {
		const frame = lastFrame() ?? "";
		const unchanged = frame === previous;
		previous = frame;
		check(frame);
		expect(unchanged).toBe(true);
	});
	return previous ?? "";
}

/** The transcript is measured and pinned to its last message. */
const pinned = (lastFrame: () => string | undefined, last = 29) =>
	settled(lastFrame, (f) => expect(f).toContain(`message number ${last}`));

const MORE_BELOW = /more lines? · Ctrl\+G/;

/**
 * Wait until the rendered frame satisfies `ready`. React commits the state
 * update and Ink repaints on their own schedulers, so a fixed sleep races
 * both under a loaded full-suite run; the test's own timeout bounds this.
 */
async function waitForFrame(
	lastFrame: () => string | undefined,
	ready: (frame: string) => boolean,
): Promise<string> {
	for (;;) {
		const frame = lastFrame() ?? "";
		if (ready(frame)) return frame;
		await tick(10);
	}
}

// Unmount every rendered tree between tests, including after a failed
// assertion: a lingering view keeps its live-frame and input subscriptions
// running and starves the renders of later tests in the same process.
afterEach(() => {
	cleanup();
});

function makeProps(overrides: Partial<ChatViewProps> = {}): ChatViewProps {
	return {
		client: null,
		threadId: "thread-123",
		model: "gpt-4",
		connectionState: "connected",
		cwd: "/tmp/work",
		commitHash: "test-sha",
		messages: [],
		inFlightTools: new Map(),
		mcpServerCount: 0,
		bannerMessage: null,
		bannerType: null,
		ctrlCHint: null,
		isProcessing: false,
		onModelChange: vi.fn(),
		onModelPicker: vi.fn(),
		onAttachThread: vi.fn(),
		onMcpView: vi.fn(),
		onInspect: vi.fn(),
		onClear: vi.fn(),
		onBannerDismiss: vi.fn(),
		onSendMessage: vi.fn(),
		...overrides,
	};
}

function makeYardClient() {
	const listeners = new Set<(event: unknown) => void>();
	const client = {
		on: vi.fn((channel: string, fn: (event: unknown) => void) => {
			if (channel === "yard:execution") listeners.add(fn);
		}),
		off: vi.fn((channel: string, fn: (event: unknown) => void) => {
			if (channel === "yard:execution") listeners.delete(fn);
		}),
	} as unknown as ChatViewProps["client"];
	return {
		client,
		emit: (event: unknown) => {
			for (const fn of listeners) fn(event);
		},
	};
}

const manyMessages = Array.from({ length: 30 }, (_, i) =>
	msg({
		id: `m${i}`,
		role: i % 2 === 0 ? "user" : "assistant",
		content: `message number ${i}`,
		created_at: `2026-12-01T00:00:${String(i).padStart(2, "0")}Z`,
	}),
);

describe("ChatView fullscreen", () => {
	it.each(["click", "Alt+i"])("opens the full clipped thinking card via %s", async (trigger) => {
		const reasoning = Array.from({ length: 8 }, (_, i) => `Reasoning step ${i + 1}`);
		const { lastFrame, stdin } = render(
			<ChatView
				{...makeProps({
					messages: [
						msg({
							id: "think",
							role: "assistant",
							content: JSON.stringify([{ type: "thinking", thinking: reasoning.join("\n") }]),
						}),
					],
				})}
			/>,
		);
		const readFrame = () => stripAnsi(lastFrame() ?? "");
		await expect.poll(readFrame).toContain(reasoning[7]);
		const collapsed = readFrame();
		expect(collapsed).toContain("∴ thinking · 8 lines · inspect");
		expect(collapsed).not.toContain(reasoning[0]);
		if (trigger === "click") {
			const y = collapsed.split("\n").findIndex((row) => row.includes(reasoning[7])) + 1;
			emitFullscreenMouse(parseSgrMouse(`\u001B[<0;5;${y}M\u001B[<0;5;${y}m`) ?? []);
		} else {
			stdin.write("\u001Bi");
		}
		await expect.poll(readFrame, { timeout: 2000 }).toContain(reasoning[0]);
		const opened = readFrame();
		expect(opened).toContain("thinking · full reasoning");
		for (const line of reasoning) expect(opened).toContain(line);
	});

	it("follows the bottom of a long transcript inside the viewport", async () => {
		const { lastFrame, unmount } = render(
			React.createElement(ChatView, makeProps({ messages: manyMessages })),
		);
		// The viewport measures the transcript after the first commit and pins to
		// the bottom on a later repaint, so wait for the settled frame rather than
		// sampling after a fixed sleep (which a loaded macOS runner outlasts).
		const frame = await waitForFrame(
			lastFrame,
			(f) => f.includes("message number 29") && !/more lines? · Ctrl\+G/.test(f),
		);
		expect(frame).toContain("message number 29");
		expect(frame).not.toContain("message number 0\n");
		expect(frame).not.toMatch(/more lines? · Ctrl\+G/);
		unmount();
	});

	it("scrolls up on a wheel tick without leaking the report into the input", async () => {
		const { lastFrame, stdin, unmount } = render(
			React.createElement(ChatView, makeProps({ messages: manyMessages })),
		);
		await pinned(lastFrame);
		// Wheel reports reach ChatView through the stdin proxy's emitter; a raw
		// report on Ink's stdin must still never land in the draft.
		for (let i = 0; i < 3; i++) {
			emitFullscreenMouse(parseSgrMouse("\u001B[<64;5;5M") ?? []);
			stdin.write("\u001B[<64;5;5M");
			await tick(20);
		}
		stdin.write("hi");
		await eventually(() => {
			const frame = lastFrame() ?? "";
			expect(frame).toMatch(/↓ \d+ more lines? · Ctrl\+G or End to follow/);
			expect(frame).toContain("hi");
			expect(frame).not.toContain("[<64");
			expect(frame).not.toContain("5;5M");
		});
		// Ctrl+G re-follows the bottom.
		stdin.write("\u0007");
		await eventually(() => expect(lastFrame() ?? "").not.toMatch(MORE_BELOW));
		unmount();
	});

	it("PgUp scrolls and plain typing still edits the draft", async () => {
		const { lastFrame, stdin, unmount } = render(
			React.createElement(ChatView, makeProps({ messages: manyMessages })),
		);
		await pinned(lastFrame);
		stdin.write("\u001B[5~");
		await eventually(() => expect(lastFrame() ?? "").toMatch(MORE_BELOW));
		stdin.write("gG");
		await eventually(() => {
			const frame = lastFrame() ?? "";
			expect(frame).toMatch(MORE_BELOW);
			expect(frame).toContain("gG");
		});
		unmount();
	});

	it("renders a LIVE Yard card inline after its tool_call, above later messages", async () => {
		const { client, emit } = makeYardClient();
		const call = {
			...toolCall("c1", [{ id: "tu-yard", name: "yard", input: {} }]),
			created_at: "2026-12-01T00:00:01Z",
		};
		const later = msg({
			id: "a1",
			role: "assistant",
			content: "LATER-AGENT-TEXT",
			created_at: "2026-12-01T00:00:05Z",
		});
		const { lastFrame, unmount } = render(
			React.createElement(
				ChatView,
				makeProps({ client, messages: [call, later], isProcessing: true }),
			),
		);
		await eventually(() =>
			expect(client?.on).toHaveBeenCalledWith("yard:execution", expect.any(Function)),
		);
		emit({
			thread_id: "thread-123",
			trace_id: "trace-1",
			run_id: "run-1",
			node_id: "run-1",
			parent_id: null,
			seq: 1,
			phase: "started",
			node: { kind: "run", depth: 0 },
			input_preview: '{"inline":true}',
			tool_call_id: "tu-yard",
		});
		const frame = await waitForFrame(lastFrame, (f) => f.includes('{"inline":true}'));
		const card = frame.indexOf('{"inline":true}');
		const laterAt = frame.indexOf("LATER-AGENT-TEXT");
		expect(card).toBeGreaterThan(-1);
		expect(laterAt).toBeGreaterThan(card);
		unmount();
	});

	it("drag-to-select copies the covered text on release and confirms in the chrome", async () => {
		const clipboard = vi.fn(async () => ({ osc52: true, native: null }));
		const messages = manyMessages.slice(0, 4);
		const { lastFrame, unmount } = render(
			React.createElement(ChatView, makeProps({ messages, clipboard })),
		);
		const rows = (await pinned(lastFrame, 3)).split("\n");
		const y = rows.findIndex((row) => row.includes("message number 1")) + 1;
		expect(y).toBeGreaterThan(0);
		emitFullscreenMouse(parseSgrMouse(`\u001B[<0;1;${y}M`) ?? []);
		emitFullscreenMouse(parseSgrMouse(`\u001B[<32;30;${y + 3}M`) ?? []);
		emitFullscreenMouse(parseSgrMouse(`\u001B[<0;80;${y + 3}m`) ?? []);
		await eventually(() => expect(lastFrame() ?? "").toMatch(/Copied \d+ chars/));
		expect(clipboard).toHaveBeenCalledTimes(1);
		const copied = (clipboard.mock.calls[0] as unknown as [string])[0];
		expect(copied).toContain("message number 1");
		expect(copied).not.toContain("│");
		expect(copied).not.toContain("\u001B");
		unmount();
	});

	it("a plain click copies nothing", async () => {
		const clipboard = vi.fn(async () => ({ osc52: true, native: null }));
		const { lastFrame, unmount } = render(
			React.createElement(ChatView, makeProps({ messages: manyMessages.slice(0, 4), clipboard })),
		);
		await pinned(lastFrame, 3);
		emitFullscreenMouse(parseSgrMouse("\u001B[<0;3;3M\u001B[<0;3;3m") ?? []);
		await tick();
		expect(clipboard).not.toHaveBeenCalled();
		unmount();
	});

	it("draws a right-edge scrollbar only once the transcript outgrows the viewport", async () => {
		const short = render(
			React.createElement(ChatView, makeProps({ messages: manyMessages.slice(0, 2) })),
		);
		await pinned(short.lastFrame, 1);
		expect(stripAnsi(short.lastFrame() ?? "")).not.toContain("┃");
		short.unmount();

		const long = render(React.createElement(ChatView, makeProps({ messages: manyMessages })));
		// The scrollbar appears only after the viewport measures the transcript on
		// a later repaint; wait for that frame instead of a fixed sleep.
		const settled = await waitForFrame(long.lastFrame, (f) =>
			stripAnsi(f)
				.split("\n")
				.some((row) => row.endsWith("┃")),
		);
		const rows = stripAnsi(settled).split("\n");
		// Pinned to the bottom: the thumb sits on the viewport's last rows.
		const thumbRows = rows.filter((row) => row.endsWith("┃"));
		expect(thumbRows.length).toBeGreaterThan(0);
		expect(rows[0].endsWith("│")).toBe(true);
		// The transcript narrowed by one column, so no row overflows the terminal.
		for (const row of rows) expect([...row].length).toBeLessThanOrEqual(100);
		long.unmount();
	});

	it("clicking the ↓ more lines row jumps back to the bottom", async () => {
		const { lastFrame, unmount } = render(
			React.createElement(ChatView, makeProps({ messages: manyMessages })),
		);
		await pinned(lastFrame);
		emitFullscreenMouse(parseSgrMouse("\u001B[<64;5;5M") ?? []);
		const scrolled = await settled(lastFrame, (f) => expect(f).toMatch(MORE_BELOW));
		const rows = stripAnsi(scrolled).split("\n");
		const y = rows.findIndex((row) => MORE_BELOW.test(row)) + 1;
		expect(y).toBeGreaterThan(0);
		emitFullscreenMouse(parseSgrMouse(`\u001B[<0;4;${y}M\u001B[<0;4;${y}m`) ?? []);
		await eventually(() => {
			const frame = lastFrame() ?? "";
			expect(frame).not.toMatch(MORE_BELOW);
			expect(frame).toContain("message number 29");
		});
		unmount();
	});

	it("clicking a URL copies it and confirms in the activity row; a drag still selects", async () => {
		const clipboard = vi.fn(async () => ({ osc52: true, native: null }));
		const messages = [
			msg({ id: "u1", role: "user", content: "where are the docs" }),
			msg({ id: "a1", role: "assistant", content: "see https://example.com/docs now" }),
		];
		const { lastFrame, unmount } = render(
			React.createElement(ChatView, makeProps({ messages, clipboard })),
		);
		const drawn = await settled(lastFrame, (f) =>
			expect(stripAnsi(f)).toContain("https://example.com/docs"),
		);
		const rows = stripAnsi(drawn).split("\n");
		const y = rows.findIndex((row) => row.includes("https://example.com/docs")) + 1;
		expect(y).toBeGreaterThan(0);
		const x = rows[y - 1].indexOf("https") + 3;
		emitFullscreenMouse(parseSgrMouse(`\u001B[<0;${x};${y}M\u001B[<0;${x};${y}m`) ?? []);
		await eventually(() =>
			expect(lastFrame() ?? "").toContain("Copied link https://example.com/docs"),
		);
		expect(clipboard).toHaveBeenCalledTimes(1);
		expect((clipboard.mock.calls[0] as unknown as [string])[0]).toBe("https://example.com/docs");

		// Press on the URL, drag away: the drag-select path owns it, not the click.
		emitFullscreenMouse(parseSgrMouse(`\u001B[<0;${x};${y}M`) ?? []);
		emitFullscreenMouse(parseSgrMouse(`\u001B[<32;${x + 6};${y}M`) ?? []);
		emitFullscreenMouse(parseSgrMouse(`\u001B[<0;${x + 6};${y}m`) ?? []);
		await eventually(() => expect(clipboard).toHaveBeenCalledTimes(2));
		expect((clipboard.mock.calls[1] as unknown as [string])[0]).not.toBe(
			"https://example.com/docs",
		);
		unmount();
	});

	it("Alt+y yanks the last assistant message without touching the draft", async () => {
		const clipboard = vi.fn(async () => ({ osc52: false, native: "pbcopy" }));
		const { lastFrame, stdin, unmount } = render(
			React.createElement(ChatView, makeProps({ messages: manyMessages.slice(0, 4), clipboard })),
		);
		await pinned(lastFrame, 3);
		stdin.write("\u001By");
		await eventually(() => expect(lastFrame() ?? "").toContain("Copied 16 chars"));
		expect(clipboard).toHaveBeenCalledTimes(1);
		expect((clipboard.mock.calls[0] as unknown as [string])[0]).toBe("message number 3");
		expect(lastFrame() ?? "").not.toMatch(/❯ y/);
		unmount();
	});

	it("flows an in-flight tool through the viewport while pinned, keeping the chrome fixed", async () => {
		const props = makeProps({ messages: manyMessages, isProcessing: true });
		const { lastFrame, rerender, unmount } = render(React.createElement(ChatView, props));
		const promptRow = (frame: string) => frame.split("\n").findIndex((row) => row.includes("❯"));
		const before = await pinned(lastFrame);
		const inFlightTools = new Map([
			["call-1", { toolName: "bash", startTime: Date.now(), stdout: "LIVE-STDOUT-LINE" }],
		]);
		rerender(React.createElement(ChatView, { ...props, inFlightTools }));
		await eventually(() => {
			const after = lastFrame() ?? "";
			const liveAt = after.indexOf("LIVE-STDOUT-LINE");
			expect(liveAt).toBeGreaterThan(-1);
			expect(liveAt).toBeLessThan(after.indexOf("❯"));
			// Pinned: the newest transcript line is still on screen above the card.
			expect(after.indexOf("message number 29")).toBeGreaterThan(-1);
			expect(after.indexOf("message number 29")).toBeLessThan(liveAt);
			expect(promptRow(after)).toBe(promptRow(before));
			expect(after).not.toMatch(MORE_BELOW);
		});
		unmount();
	});

	it("keeps a detached reader's place while live output streams below", async () => {
		const props = makeProps({ messages: manyMessages, isProcessing: true });
		const { lastFrame, rerender, unmount } = render(React.createElement(ChatView, props));
		await pinned(lastFrame);
		for (let i = 0; i < 4; i++) {
			emitFullscreenMouse(parseSgrMouse("\u001B[<64;5;5M") ?? []);
			await tick(20);
		}
		const firstRow = (frame: string) => frame.split("\n")[0];
		const linesBelow = (frame: string) => Number(/↓ (\d+) more line/.exec(frame)?.[1] ?? -1);
		const before = await settled(lastFrame, (f) => expect(linesBelow(f)).toBeGreaterThan(0));
		const tool = { toolName: "bash", startTime: Date.now(), stdout: "out-1" };
		rerender(React.createElement(ChatView, { ...props, inFlightTools: new Map([["c1", tool]]) }));
		const mid = await settled(lastFrame, (f) =>
			expect(linesBelow(f)).toBeGreaterThan(linesBelow(before)),
		);
		rerender(
			React.createElement(ChatView, {
				...props,
				inFlightTools: new Map([["c1", { ...tool, stdout: "out-1\nout-2\nout-3" }]]),
			}),
		);
		const after = await settled(lastFrame, (f) =>
			expect(linesBelow(f)).toBeGreaterThan(linesBelow(mid)),
		);
		expect(firstRow(mid)).toBe(firstRow(before));
		expect(firstRow(after)).toBe(firstRow(before));
		expect(after).not.toContain("out-3");
		unmount();
	});

	it("Ctrl+F searches the transcript, jumps to the match, and Esc returns to the input", async () => {
		const { lastFrame, stdin, unmount } = render(
			React.createElement(ChatView, makeProps({ messages: manyMessages })),
		);
		await pinned(lastFrame);
		stdin.write("\u0006");
		await eventually(() => expect(lastFrame() ?? "").toContain("Find:"));
		stdin.write("NUMBER 3");
		await eventually(() => {
			const frame = lastFrame() ?? "";
			expect(frame).toContain("1/1");
			// The active match is highlighted in place, so compare the plain text.
			expect(frame).toContain("\u001B[30m\u001B[105mnumber 3");
			expect(stripAnsi(frame)).toContain("message number 3");
			expect(frame).toMatch(MORE_BELOW);
			// The query never reached the chat input.
			expect(frame).not.toMatch(/❯ NUMBER/);
		});
		stdin.write("\u001B");
		await eventually(() => expect(lastFrame() ?? "").not.toContain("Find:"));
		stdin.write("hi");
		await eventually(() => expect(lastFrame() ?? "").toContain("hi"));
		unmount();
	});

	it("Enter cycles through several matches", async () => {
		const { lastFrame, stdin, unmount } = render(
			React.createElement(ChatView, makeProps({ messages: manyMessages })),
		);
		await pinned(lastFrame);
		stdin.write("\u0006");
		await eventually(() => expect(lastFrame() ?? "").toContain("Find:"));
		stdin.write("number 2");
		const match = () => /(\d+)\/11\b/.exec(stripAnsi(lastFrame() ?? ""))?.[1];
		await eventually(() => expect(match()).toBeDefined());
		const first = match();
		stdin.write("\r");
		await eventually(() => {
			expect(match()).toBeDefined();
			expect(match()).not.toBe(first);
		});
		unmount();
	});

	it("renders real elapsed time and animated spinner frame on in-flight tool cards in fullscreen", async () => {
		const startTime = Date.now() - 42_000;
		const inFlightTools = new Map([
			[
				"call-spin",
				{ toolName: "aux", startTime, args: { action: "invoke", name: "implementer" } },
			],
		]);
		const { lastFrame, unmount } = render(
			React.createElement(
				ChatView,
				makeProps({
					messages: manyMessages.slice(0, 4),
					isProcessing: true,
					inFlightTools,
				}),
			),
		);
		await eventually(() => {
			const frame = stripAnsi(lastFrame() ?? "");
			expect(frame).toMatch(/4[2-9]s aux/);
			expect(frame).not.toContain("0s aux");
		});
		unmount();
	});
});

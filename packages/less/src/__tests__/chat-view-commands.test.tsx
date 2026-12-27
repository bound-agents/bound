import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { deflateSync } from "node:zlib";
import type { ContentBlock } from "@bound/llm";
import { cleanup, render } from "ink-testing-library";
import React from "react";
import * as clipboardImage from "../tui/util/clipboard-image";
import { clearImagePreviews } from "../tui/util/image-preview";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";
import { stripAnsi, waitForFrame } from "./ink-terminal-harness";

/**
 * Covers ChatView's remaining uncovered input paths: the `/clear` and
 * `/inspect` slash commands, the unknown-command error banner, and the
 * Ctrl+V image-paste → staged-chip → send flow. The slash dispatch and
 * submission-gating cases already live in chat-view.test.tsx; these add the
 * branches that file left uncovered.
 */

const INPUT_PLACEHOLDER = "Enter message or /help";

/** Every `/help` row, written out so a command dropped from the palette fails here. */
const HELP_ROWS = [
	["/help", "Show available commands"],
	["/model [name]", "Switch model (picker without a name)"],
	["/attach", "Switch to a different thread"],
	["/effort [level|clear]", "Show or set the model's reasoning effort"],
	["/mcp", "MCP server configuration"],
	["/inspect", "Browse the transcript at full fidelity"],
	["/sandbox [off|on|allow <path>]", "Show or override this thread's filesystem sandbox"],
	["/clear", "Start a new thread"],
] as const;
const LAST_HELP_ROW = /^\/clear +Start a new thread/m;
const SANDBOX_OFF_NOTICE = /\/sandbox:\s+OFF\s+for\s+this\s+thread/;

// Unmount every view: a lingering ChatView keeps its timers running.
afterEach(cleanup);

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

type View = ReturnType<typeof render>;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Wait until the empty input box is on screen and Ink is reading stdin. */
async function waitForInput(view: View) {
	await waitForFrame(view.lastFrame, INPUT_PLACEHOLDER);
	await expect.poll(() => view.stdin.listenerCount("readable")).toBeGreaterThan(0);
}

/** Type `text`, wait for it in the input box, then press Enter. Callers wait for the result. */
async function typeAndSubmit(view: View, text: string) {
	await waitForInput(view);
	view.stdin.write(text);
	await waitForFrame(view.lastFrame, new RegExp(`^│ ❯ +${escapeRegExp(text)} +│$`, "m"));
	view.stdin.write("\r");
}

/** A real, decodable 2×2 RGB PNG so decodePng/renderHalfBlocks run for real. */
function buildPng(): Uint8Array {
	const width = 2;
	const height = 2;
	const chunk = (type: string, data: Uint8Array): Uint8Array => {
		const out = new Uint8Array(12 + data.length);
		const view = new DataView(out.buffer);
		view.setUint32(0, data.length);
		for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
		out.set(data, 8);
		return out;
	};
	const ihdr = new Uint8Array(13);
	const iv = new DataView(ihdr.buffer);
	iv.setUint32(0, width);
	iv.setUint32(4, height);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // color type: truecolor RGB
	const stride = width * 3;
	const raw = new Uint8Array((stride + 1) * height);
	for (let y = 0; y < height; y++) {
		raw[y * (stride + 1)] = 0; // filter: none
		for (let x = 0; x < width; x++) {
			const base = y * (stride + 1) + 1 + x * 3;
			raw[base] = 255;
			raw[base + 1] = 0;
			raw[base + 2] = 0;
		}
	}
	const idat = deflateSync(raw);
	const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdrChunk = chunk("IHDR", ihdr);
	const idatChunk = chunk("IDAT", idat);
	const iendChunk = chunk("IEND", new Uint8Array(0));
	const total = sig.length + ihdrChunk.length + idatChunk.length + iendChunk.length;
	const png = new Uint8Array(total);
	let off = 0;
	for (const part of [sig, ihdrChunk, idatChunk, iendChunk]) {
		png.set(part, off);
		off += part.length;
	}
	return png;
}

describe("ChatView /clear and /inspect commands", () => {
	it("dispatches onInspect for /inspect", async () => {
		const onInspect = vi.fn();
		const view = render(React.createElement(ChatView, makeProps({ onInspect })));
		await typeAndSubmit(view, "/inspect");
		await expect.poll(() => onInspect.mock.calls.length).toBeGreaterThan(0);
		// The cleared input box shows the submit was fully handled.
		await waitForInput(view);
		expect(onInspect).toHaveBeenCalledTimes(1);
	});

	it("dispatches onClear for /clear", async () => {
		const onClear = vi.fn();
		const view = render(React.createElement(ChatView, makeProps({ onClear })));
		await typeAndSubmit(view, "/clear");
		await expect.poll(() => onClear.mock.calls.length).toBeGreaterThan(0);
		await waitForInput(view);
		expect(onClear).toHaveBeenCalledTimes(1);
	});

	it("shows an error banner for an unknown slash command and sends nothing", async () => {
		const onSendMessage = vi.fn();
		const view = render(React.createElement(ChatView, makeProps({ onSendMessage })));
		await typeAndSubmit(view, "/frobnicate");
		// The banner shows the command was handled before the send is ruled out.
		await waitForFrame(view.lastFrame, "Unknown command: /frobnicate");
		await waitForInput(view);
		expect(onSendMessage).not.toHaveBeenCalled();
	});
});

describe("ChatView image paste + staged send", () => {
	afterEach(() => {
		clearImagePreviews();
	});

	it("stages a pasted image and sends it as an image content block", async () => {
		const png = buildPng();
		const spy = spyOn(clipboardImage, "readClipboardImage").mockResolvedValue({
			bytes: png,
			mediaType: "image/png",
		});
		try {
			const onSendMessage = vi.fn();
			const view = render(React.createElement(ChatView, makeProps({ onSendMessage })));
			await waitForInput(view);
			// Ctrl+V triggers the paste handler (TextInput's onPasteImage).
			view.stdin.write("\x16");
			// The staged chip caption is rendered in the dynamic region.
			await waitForFrame(view.lastFrame, "1 image staged");

			// Enter submits the staged image. No text typed → a single image block.
			view.stdin.write("\r");
			await expect.poll(() => onSendMessage.mock.calls.length).toBeGreaterThan(0);
			// An accepted send drops the chip.
			await expect.poll(() => stripAnsi(view.lastFrame() ?? "")).not.toContain("staged");
			expect(onSendMessage).toHaveBeenCalledTimes(1);
			const blocks = onSendMessage.mock.calls[0][0] as ContentBlock[];
			expect(Array.isArray(blocks)).toBe(true);
			const imageBlock = blocks.find((b) => b.type === "image");
			expect(imageBlock).toBeDefined();
		} finally {
			spy.mockRestore();
		}
	});

	it("rides typed text ahead of the staged image when both are present", async () => {
		const png = buildPng();
		const spy = spyOn(clipboardImage, "readClipboardImage").mockResolvedValue({
			bytes: png,
			mediaType: "image/png",
		});
		try {
			const onSendMessage = vi.fn();
			const view = render(React.createElement(ChatView, makeProps({ onSendMessage })));
			await waitForInput(view);
			view.stdin.write("\x16"); // Ctrl+V
			await waitForFrame(view.lastFrame, "1 image staged");
			await typeAndSubmit(view, "caption text");

			await expect.poll(() => onSendMessage.mock.calls.length).toBeGreaterThan(0);
			await expect.poll(() => stripAnsi(view.lastFrame() ?? "")).not.toContain("staged");
			expect(onSendMessage).toHaveBeenCalledTimes(1);
			const blocks = onSendMessage.mock.calls[0][0] as ContentBlock[];
			expect(blocks[0]).toMatchObject({ type: "text", text: "caption text" });
			expect(blocks.some((b) => b.type === "image")).toBe(true);
		} finally {
			spy.mockRestore();
		}
	});

	it("surfaces an error banner when the clipboard has no image", async () => {
		const spy = spyOn(clipboardImage, "readClipboardImage").mockResolvedValue(null);
		try {
			const view = render(React.createElement(ChatView, makeProps()));
			await waitForInput(view);
			view.stdin.write("\x16"); // Ctrl+V
			await waitForFrame(view.lastFrame, "No image on the clipboard");
		} finally {
			spy.mockRestore();
		}
	});
});

type YardEventListener = (event: unknown) => void;

/**
 * A client that lets a test push yard:execution events into ChatView. Both the
 * card hook and the session HUD subscribe, so every listener is kept.
 */
function makeYardClient() {
	const listeners = new Set<YardEventListener>();
	return {
		client: {
			on: (event: string, handler: YardEventListener) => {
				if (event === "yard:execution") listeners.add(handler);
			},
			off: (_event: string, handler: YardEventListener) => {
				listeners.delete(handler);
			},
		},
		/** Wait for both subscribers, then deliver the event. */
		emit: async (event: unknown) => {
			await expect.poll(() => listeners.size).toBe(2);
			for (const listener of listeners) listener(event);
		},
	};
}

describe("ChatView resize and yard static-item rendering", () => {
	it("re-emits the Static region on a terminal resize without crashing", async () => {
		const view = render(React.createElement(ChatView, makeProps()));
		const { lastFrame, stdout } = view;
		await waitForInput(view);
		await expect.poll(() => stdout.listenerCount("resize")).toBeGreaterThan(0);
		// Drive the resize handler: a width change bumps the redraw nonce and
		// re-emits Static. The handler's resize listener + cleanup are the
		// uncovered closures.
		Object.defineProperty(stdout, "columns", { value: 40, configurable: true, writable: true });
		(stdout as unknown as { emit: (e: string) => void }).emit("resize");
		// The input box repaints at the new width, with the status bar still there.
		const frame = await waitForFrame(lastFrame, /^╭─{38}╮$/m);
		expect(frame).toContain("thread-123");
	});

	it("renders a completed yard execution as a yard card correlated to its tool_result", async () => {
		const { client, emit } = makeYardClient();
		// A tool_result whose tool_name is the yard call id correlates to the
		// completed snapshot (ChatView keys completedByCall by toolCallId).
		const messages = [
			{
				id: "m-yard",
				thread_id: "thread-123",
				role: "tool_result" as const,
				content: "yard output",
				model_id: null,
				tool_name: "yard-call-1",
				created_at: "2026-07-18T01:02:03Z",
				modified_at: null,
				host_origin: "test",
				deleted: 0,
				exit_code: 0,
				metadata: null,
			},
		];
		const { lastFrame } = render(
			React.createElement(
				ChatView,
				makeProps({
					client: client as any,
					messages: messages as any,
				}),
			),
		);
		// Until the run is known, the tool_result renders as a plain message.
		await waitForFrame(lastFrame, "yard output");
		// Push a terminal (completed) tree-root yard event carrying the call id.
		await emit({
			thread_id: "thread-123",
			trace_id: "trace-1",
			run_id: "run-1",
			node_id: "run-1",
			parent_id: null,
			seq: 1,
			phase: "completed",
			node: { kind: "run", depth: 0 },
			tool_call_id: "yard-call-1",
			result_preview: "done",
			started_at: "2026-07-18T01:02:00Z",
			finished_at: "2026-07-18T01:02:03Z",
		});
		// The yard card renders in place of the plain message block for the
		// correlated tool_result. The frame stays well-formed.
		const frame = await waitForFrame(lastFrame, /Yard · completed/);
		expect(frame).not.toContain("yard output");
		expect(frame).toContain("thread-123");
	});

	describe("ChatView help list and live-yard spinner", () => {
		it("renders the full /help command list", async () => {
			const view = render(React.createElement(ChatView, makeProps()));
			await typeAndSubmit(view, "/help");
			const out = await waitForFrame(view.lastFrame, LAST_HELP_ROW);
			// The help block maps over every command row (the map callback).
			expect(out).toContain("Available commands");
			for (const [command, description] of HELP_ROWS) {
				expect(out).toMatch(
					new RegExp(`^${escapeRegExp(command)} +${escapeRegExp(description)}`, "m"),
				);
			}
		});

		it("never paints a cut-off /help list while the layout settles", async () => {
			const messages = Array.from({ length: 30 }, (_, i) => ({
				id: `m-${i}`,
				thread_id: "thread-123",
				role: "user" as const,
				content: `transcript line ${i}.`,
				model_id: null,
				tool_name: null,
				created_at: "2026-07-18T01:02:03Z",
				modified_at: null,
				host_origin: "test",
				deleted: 0,
				exit_code: null,
				metadata: null,
			}));
			const view = render(React.createElement(ChatView, makeProps({ messages: messages as any })));
			await waitForFrame(view.lastFrame, "transcript line 29.");
			await typeAndSubmit(view, "/help");
			await waitForFrame(view.lastFrame, LAST_HELP_ROW);

			// Every frame, including the one painted before the chrome is
			// re-measured, holds the whole list, the input box and the newest line.
			const helpFrames = view.frames.map(stripAnsi).filter((f) => f.includes("Available commands"));
			expect(helpFrames.length).toBeGreaterThan(0);
			for (const frame of helpFrames) {
				expect(frame).toMatch(LAST_HELP_ROW);
				expect(frame).toContain("│ ❯");
				expect(frame).toContain("transcript line 29.");
			}
		});

		it("renders a running yard card for a live (non-terminal) execution", async () => {
			const { client, emit } = makeYardClient();
			const { lastFrame } = render(
				React.createElement(
					ChatView,
					makeProps({
						client: client as any,
						isProcessing: true,
					}),
				),
			);
			// A live (started, not completed) tree-root event keeps the run in the
			// live region so the running YardExecutionCard map callback fires.
			await emit({
				thread_id: "thread-123",
				trace_id: "trace-live",
				run_id: "run-live",
				node_id: "run-live",
				parent_id: null,
				seq: 1,
				phase: "started",
				node: { kind: "run", depth: 0 },
				input_preview: '{"task":"demo"}',
				started_at: "2026-07-18T01:02:00Z",
			});
			const frame = await waitForFrame(lastFrame, /Yard · running/);
			// The frame still renders the status bar with the live run present.
			expect(frame).toContain("thread-123");
		});
	});
});

describe("ChatView /sandbox notice", () => {
	it("shows the /sandbox confirmation once and clears it on the next submit", async () => {
		const view = render(React.createElement(ChatView, makeProps()));
		await typeAndSubmit(view, "/sandbox off");
		await waitForFrame(view.lastFrame, SANDBOX_OFF_NOTICE);
		await typeAndSubmit(view, "/help");
		// The help list shows the next submit was handled.
		const out = await waitForFrame(view.lastFrame, LAST_HELP_ROW);
		expect(out).not.toMatch(SANDBOX_OFF_NOTICE);
	});

	it("replaces rather than stacks repeated /sandbox notices", async () => {
		const view = render(React.createElement(ChatView, makeProps()));
		await typeAndSubmit(view, "/sandbox off");
		await waitForFrame(view.lastFrame, SANDBOX_OFF_NOTICE);
		await typeAndSubmit(view, "/sandbox on");
		const out = await waitForFrame(view.lastFrame, /back\s+to\s+the\s+configured\s+default/);
		expect(out).not.toMatch(SANDBOX_OFF_NOTICE);
	});
});

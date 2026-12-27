import { afterEach, describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import React from "react";
import type { McpServerManager } from "../mcp/manager";
import { App } from "../tui/App";
import { createFullscreenStdout } from "../tui/util/fullscreen-stdout";
import { clearImageCrops } from "../tui/util/image-crop";
import { clearImagePreviews, storeImageGraphics } from "../tui/util/image-preview";
import { BOUNDLESS_INK_RENDER_OPTIONS } from "../tui/util/ink-render-options";
import { encodePng } from "../tui/util/png";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";
import { flushEffects, mountTerminal } from "./ink-terminal-harness";
import { messageFixture as msg } from "./tui-message-fixtures";
import { IMAGE_CELL, VtScreen } from "./vt-screen";

/**
 * #1008: when the chrome below the transcript grows, the frame painted before
 * it is re-measured already moves or clips the transcript. iTerm2 images are
 * drawn only as part of an Ink write, so they must match that frame: the next
 * one often has the same text, and Ink then writes nothing. These tests replay
 * every write through a VT screen that models the image's cells.
 */

const HASH = "0000abcd";
const IMAGE_ROWS = 6;
const ROWS = 44;
const COLUMNS = 100;
const ABOVE = "text above the image";
const CAPTION = "[pasted image 12×12]";

const line = (i: number) => msg({ id: `m${i}`, role: "user", content: `transcript line ${i}.` });
const image = msg({
	id: "image",
	role: "user",
	content: JSON.stringify([
		{ type: "text", text: ABOVE },
		{
			type: "image",
			source: { type: "file_ref", file_id: "f" },
			description: `pasted image 12×12 · pv:${HASH}`,
		},
	]),
});
/** `after` one-line messages follow the image. */
const transcript = (after: number) => [
	...Array.from({ length: 40 }, (_, i) => line(i)),
	image,
	...Array.from({ length: after }, (_, i) => line(100 + i)),
];

function props(overrides: Partial<ChatViewProps>): ChatViewProps {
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

const mounted: Array<() => void> = [];
afterEach(() => {
	for (const unmount of mounted.splice(0)) unmount();
	clearImagePreviews();
	clearImageCrops();
});

/** A 1 ms frame interval paints every layout, so no frame is coalesced away. */
const EVERY_FRAME = 1000;

function mountScreen(tree: React.ReactElement, maxFps = EVERY_FRAME) {
	const t = mountTerminal(tree, {
		rows: ROWS,
		columns: COLUMNS,
		debug: false,
		inkOptions: { ...BOUNDLESS_INK_RENDER_OPTIONS, interactive: true, maxFps },
		wrapStdout: createFullscreenStdout,
	});
	mounted.push(t.unmount);
	const vt = new VtScreen(ROWS, COLUMNS);
	/** The screen after each frame since mount. */
	const screens: string[][] = [];
	let seen = 0;
	const screen = () => {
		for (; seen < t.stdout.writes.length; seen++) {
			const chunk = t.stdout.writes[seen];
			vt.write(chunk);
			// The overlay is its own chunk, inside the synchronized update of the
			// frame before it: the terminal shows both at once.
			if (chunk.startsWith("\u001B7") && chunk.includes("]1337;")) screens.pop();
			screens.push(vt.lines());
		}
		return screens.at(-1) ?? [];
	};
	return {
		stdin: t.stdin,
		rerender: t.rerender,
		screen,
		screens,
		waitFor: (expected: string | RegExp) =>
			expect.poll(() => screen().join("\n"), { timeout: 3000 }).toMatch(expected),
	};
}

function mountChat(base: ChatViewProps) {
	const t = mountScreen(React.createElement(ChatView, base));
	let current = base;
	return {
		...t,
		set: (overrides: Partial<ChatViewProps>) => {
			current = { ...current, ...overrides };
			t.rerender(React.createElement(ChatView, current));
		},
	};
}

function mountApp(maxFps: number) {
	const client = {
		listThreads: vi.fn().mockResolvedValue([]),
		listModels: vi.fn().mockResolvedValue({ models: [], default: "" }),
		subscribe: vi.fn(),
		unsubscribe: vi.fn(),
		on: vi.fn().mockReturnValue(() => {}),
		off: vi.fn(),
		onToolCall: vi.fn(),
		getThread: vi.fn().mockResolvedValue({ id: "t1", title: "T" }),
		sendMessage: vi.fn().mockReturnValue(true),
		connectionState: "connected",
	} as unknown as BoundClient;
	const mcpManager = {
		getServerStates: vi.fn().mockReturnValue(new Map()),
		getRunningTools: vi.fn().mockReturnValue(new Map()),
		ensureAllEnabled: vi.fn(),
	} as unknown as McpServerManager;
	return mountScreen(
		React.createElement(App, {
			client,
			threadId: "t1",
			configDir: "/config",
			cwd: "/work",
			hostname: "localhost",
			mcpManager,
			mcpConfigs: [],
			logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } as never,
			initialMessages: transcript(3),
			model: "gpt-4",
			toolHandlers: new Map(),
		}),
		maxFps,
	);
}

/** Store the image's bytes, as pasting it in iTerm2 does. */
function storeImage() {
	const png = encodePng({ width: 12, height: 12, pixels: new Uint8Array(12 * 12 * 4).fill(255) });
	storeImageGraphics(HASH, {
		rows: IMAGE_ROWS,
		cols: 12,
		protocol: "iterm2",
		pngBase64: Buffer.from(png).toString("base64"),
		byteLength: png.byteLength,
		cropSource: png,
	});
}

const rowOf = (lines: string[], text: string) => lines.findIndex((l) => l.includes(text));
const imageRows = (lines: string[]) => lines.flatMap((l, i) => (l.includes(IMAGE_CELL) ? [i] : []));
const range = (from: number, to: number) =>
	Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);

/** Rows the image belongs on, read from the text the transcript shows around it. */
function expectedImageRows(lines: string[]): number[] {
	const caption = rowOf(lines, CAPTION);
	if (caption >= 0) return range(Math.max(0, caption - IMAGE_ROWS), caption);
	const above = rowOf(lines, ABOVE);
	if (above < 0) return [];
	// The caption is below the window: the rest of the window is the image,
	// down to the "more lines" row that starts the chrome.
	const start = above + 1;
	return range(start, Math.min(start + IMAGE_ROWS, rowOf(lines, "to follow")));
}

/** Shift+Up until the bottom edge of the window cuts the image to 4 rows. */
async function scrollUpToCutImage(t: ReturnType<typeof mountScreen>) {
	for (let i = 0; i < 40 && imageRows(t.screen()).length !== 4; i++) {
		const before = t.screen().join("\n");
		t.stdin.write("\u001B[1;2A");
		await expect.poll(() => t.screen().join("\n") !== before).toBe(true);
	}
	expect(imageRows(t.screen()).length).toBe(4);
	expect(rowOf(t.screen(), CAPTION)).toBe(-1);
}

type Chat = ReturnType<typeof mountChat>;

const GROWTHS: Array<[string, (chat: Chat) => Promise<void> | void, string | RegExp]> = [
	[
		"/help",
		async (chat) => {
			chat.stdin.write("/help");
			await chat.waitFor(/❯ +\/help/);
			chat.stdin.write("\r");
		},
		"Start a new thread",
	],
	[
		"a banner",
		(chat) => chat.set({ bannerMessage: "daemon said hello", bannerType: "info" }),
		"daemon said hello",
	],
	["Ctrl+F", (chat) => void chat.stdin.write("\x06"), "Find:"],
	["the Ctrl-C hint", (chat) => chat.set({ ctrlCHint: "press again to exit" }), "press again"],
];

describe("iTerm2 images while the chrome grows (#1008)", () => {
	/** Run one growth and check the image in every frame that shows it. */
	async function checkGrowth(chat: Chat, grow: (typeof GROWTHS)[number]) {
		const [, act, shown] = grow;
		expect(imageRows(chat.screen())).toEqual(expectedImageRows(chat.screen()));
		await act(chat);
		await chat.waitFor(shown);
		const first = chat.screens.findIndex((s) => s.some((l) => l.match(shown)));
		// A later repaint marks the end. Nothing loops in between: at most the
		// first frame, the re-measured one, the transcript re-wrapped for a new
		// scrollbar, and the marker's own frame.
		chat.set({ model: "settled-model" });
		await chat.waitFor("settled-model");
		const frames = chat.screens.slice(first);
		expect(frames.length).toBeLessThanOrEqual(4);
		expect(frames.map(imageRows)).toEqual(frames.map(expectedImageRows));
		return frames;
	}

	for (const grow of GROWTHS) {
		it(`stays with its caption when ${grow[0]} appears, following the bottom`, async () => {
			storeImage();
			const chat = mountChat(props({ messages: transcript(3) }));
			await chat.waitFor("transcript line 102.");
			await expect.poll(() => imageRows(chat.screen()).length).toBe(IMAGE_ROWS);
			const frames = await checkGrowth(chat, grow);
			expect(imageRows(frames[0]).length).toBeGreaterThan(0);
		});

		it(`never covers the chrome when ${grow[0]} appears, scrolled up`, async () => {
			storeImage();
			const chat = mountChat(props({ messages: transcript(3) }));
			await chat.waitFor("transcript line 102.");
			await expect.poll(() => imageRows(chat.screen()).length).toBe(IMAGE_ROWS);
			await scrollUpToCutImage(chat);
			await checkGrowth(chat, grow);
		});
	}
});

describe("iTerm2 images when another view closes (#1008)", () => {
	const VIEWS = [
		["/model", "Select Model"],
		["/attach", "Select Thread"],
		["/mcp", "MCP Server Configuration"],
		["/inspect", "Inspector — "],
	] as const;
	/** The message's row in the transcript; /inspect lists the same text without the stripe. */
	const IN_CHAT = `│ ${ABOVE}`;

	/** Open `command`'s view, close it with Esc, and check every frame of the return. */
	async function checkReturn(t: ReturnType<typeof mountApp>, command: string, title: string) {
		const before = imageRows(t.screen());
		expect(before.length).toBeGreaterThan(0);
		expect(before).toEqual(expectedImageRows(t.screen()));
		t.stdin.write(command);
		await t.waitFor(new RegExp(`❯ +${command}`));
		// The view must be listening before Esc: its text alone does not prove that.
		await flushEffects(() => t.stdin.write("\r"));
		await t.waitFor(title);
		// Not drawn over the view. Ink rewrites only the changed part of a row, so
		// /inspect, whose rows start with the same two cells, keeps those two.
		expect(t.screen().join("\n")).not.toContain(IMAGE_CELL.repeat(3));

		const hidden = t.screens.length;
		t.stdin.write("\u001B");
		await t.waitFor(IN_CHAT);
		// The next key only marks the end: every frame before it, including the
		// one the terminal would keep showing, already has the image.
		const returned = () => t.screens.slice(hidden).filter((s) => rowOf(s, IN_CHAT) >= 0);
		const back = returned();
		t.stdin.write("z");
		await t.waitFor(/❯ +z/);
		const frames = returned();
		expect(back.length).toBeGreaterThan(0);
		expect(frames.map(imageRows)).toEqual(frames.map(expectedImageRows));
		expect(imageRows(back[0]).length).toBeGreaterThan(0);
		expect(imageRows(t.screen())).toEqual(before);
		// No redraw loop: the first frame, the re-measured ones, and the key's.
		expect(frames.length).toBeLessThanOrEqual(4);
	}

	for (const [command, title] of VIEWS) {
		for (const maxFps of [BOUNDLESS_INK_RENDER_OPTIONS.maxFps, EVERY_FRAME]) {
			it(`come back with the transcript after ${command} at ${maxFps} fps`, async () => {
				storeImage();
				const t = mountApp(maxFps);
				await t.waitFor("transcript line 102.");
				await expect.poll(() => imageRows(t.screen()).length).toBe(IMAGE_ROWS);
				await checkReturn(t, command, title);
			});
		}
	}

	// Submitting a command re-pins the transcript, so hide a scrolled-up one directly.
	it("come back cropped when the transcript was scrolled up", async () => {
		storeImage();
		const chat = mountChat(props({ messages: transcript(3) }));
		await chat.waitFor("transcript line 102.");
		await expect.poll(() => imageRows(chat.screen()).length).toBe(IMAGE_ROWS);
		await scrollUpToCutImage(chat);
		const before = imageRows(chat.screen());
		chat.set({ active: false });
		await expect.poll(() => rowOf(chat.screen(), ABOVE)).toBe(-1);
		expect(imageRows(chat.screen())).toEqual([]);

		const hidden = chat.screens.length;
		chat.set({ active: true });
		await chat.waitFor(ABOVE);
		chat.set({ model: "settled-model" });
		await chat.waitFor("settled-model");
		const frames = chat.screens.slice(hidden).filter((s) => rowOf(s, ABOVE) >= 0);
		expect(frames.map(imageRows)).toEqual(frames.map(expectedImageRows));
		expect(imageRows(frames[0]).length).toBeGreaterThan(0);
		expect(imageRows(chat.screen())).toEqual(before);
		expect(frames.length).toBeLessThanOrEqual(4);
	});
});

describe("open inspector pane while the chrome grows (#1008)", () => {
	it("keeps the top of the pane in every frame", async () => {
		const chat = mountChat(props({ messages: transcript(3) }));
		await chat.waitFor("transcript line 102.");
		chat.stdin.write("\x0f"); // Ctrl+O
		await chat.waitFor("Yard & aux inspector");
		const top = rowOf(chat.screen(), "Yard & aux inspector");
		const topRow = chat.screen()[top];
		chat.set({ bannerMessage: "daemon said hello", bannerType: "info" });
		await chat.waitFor("daemon said hello");
		const frames = chat.screens.filter((s) => rowOf(s, "daemon said hello") >= 0);
		expect(frames.map((s) => s.includes(topRow))).toEqual(frames.map(() => true));
	});
});

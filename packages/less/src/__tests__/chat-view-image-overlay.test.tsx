import { afterEach, describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import React from "react";
import { ApprovalQueue } from "../mcp/approval";
import { ElicitationQueue } from "../mcp/elicitation";
import type { McpServerManager } from "../mcp/manager";
import { App } from "../tui/App";
import { emitFullscreenMouse, SYNC_OUTPUT_BEGIN, SYNC_OUTPUT_END } from "../tui/util/fullscreen";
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
 * it is re-measured already moves or clips the transcript. #1013: a card above
 * the transcript moves its top row. Images are drawn only as part of an Ink
 * write, so they must match that frame: the next one often has the same text,
 * and Ink then writes nothing. These tests replay every write through a VT
 * screen that models the image's cells.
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

/** Everything the image overlay adds to Ink's output sits between DECSC and DECRC. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const OVERLAY_RE = /\u001B7[\s\S]*?\u001B8/g;

function mountScreen(
	tree: React.ReactElement,
	maxFps = EVERY_FRAME,
	size = { rows: ROWS, columns: COLUMNS },
) {
	const t = mountTerminal(tree, {
		...size,
		debug: false,
		inkOptions: { ...BOUNDLESS_INK_RENDER_OPTIONS, interactive: true, maxFps },
		wrapStdout: createFullscreenStdout,
	});
	mounted.push(t.unmount);
	const vt = new VtScreen(size.rows, size.columns);
	/** The same frames without any image: the text every cell should show. */
	const text = new VtScreen(size.rows, size.columns);
	/** The screen after each frame since mount. */
	const screens: string[][] = [];
	let seen = 0;
	/** No frame loses text to an image or to the erasing of one. */
	const checkText = () => {
		const shown = vt.lines().map((l) => l.replaceAll(IMAGE_CELL, " ").trimEnd());
		expect(shown).toEqual(text.lines());
	};
	const screen = () => {
		for (; seen < t.stdout.writes.length; seen++) {
			const chunk = t.stdout.writes[seen];
			vt.write(chunk);
			text.write(chunk.replace(OVERLAY_RE, ""));
			// The overlay is its own chunk, inside the synchronized update of the
			// frame before it: the terminal shows both at once.
			if (chunk.startsWith("\u001B7")) screens.pop();
			// Erasing old image cells is part of the frame that follows it.
			if (chunk.startsWith(SYNC_OUTPUT_BEGIN) && !chunk.endsWith(SYNC_OUTPUT_END)) continue;
			screens.push(vt.lines());
			if (chunk.endsWith(SYNC_OUTPUT_END)) checkText();
		}
		checkText();
		return screens.at(-1) ?? [];
	};
	return {
		stdin: t.stdin,
		rerender: t.rerender,
		resize: (rows: number, columns: number) => {
			screen();
			vt.resize(rows, columns);
			text.resize(rows, columns);
			t.stdout.resize(rows, columns);
		},
		writes: t.stdout.writes,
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

function mountApp(
	maxFps: number,
	queues: { approvals?: ApprovalQueue; elicitations?: ElicitationQueue } = {},
	size?: { rows: number; columns: number },
) {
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
			...queues,
		}),
		maxFps,
		size,
	);
}

const PROTOCOLS = ["iterm2", "kitty"] as const;
type Protocol = (typeof PROTOCOLS)[number];

/** Store the image's bytes, as pasting it in such a terminal does. */
function storeImage(protocol: Protocol) {
	const png = encodePng({ width: 12, height: 12, pixels: new Uint8Array(12 * 12 * 4).fill(255) });
	storeImageGraphics(HASH, {
		rows: IMAGE_ROWS,
		cols: 12,
		protocol,
		pngBase64: Buffer.from(png).toString("base64"),
		byteLength: png.byteLength,
		pixelWidth: 12,
		pixelHeight: 12,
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

describe.each(PROTOCOLS)("%s images while the chrome grows (#1008)", (protocol) => {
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
			storeImage(protocol);
			const chat = mountChat(props({ messages: transcript(3) }));
			await chat.waitFor("transcript line 102.");
			await expect.poll(() => imageRows(chat.screen()).length).toBe(IMAGE_ROWS);
			const frames = await checkGrowth(chat, grow);
			expect(imageRows(frames[0]).length).toBeGreaterThan(0);
		});

		it(`never covers the chrome when ${grow[0]} appears, scrolled up`, async () => {
			storeImage(protocol);
			const chat = mountChat(props({ messages: transcript(3) }));
			await chat.waitFor("transcript line 102.");
			await expect.poll(() => imageRows(chat.screen()).length).toBe(IMAGE_ROWS);
			await scrollUpToCutImage(chat);
			await checkGrowth(chat, grow);
		});
	}
});

describe.each(PROTOCOLS)("%s images when another view closes (#1008)", (protocol) => {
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
		// Not drawn over the view, and no cell of it is left there.
		expect(imageRows(t.screen())).toEqual([]);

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
				storeImage(protocol);
				const t = mountApp(maxFps);
				await t.waitFor("transcript line 102.");
				await expect.poll(() => imageRows(t.screen()).length).toBe(IMAGE_ROWS);
				await checkReturn(t, command, title);
			});
		}
	}

	// Submitting a command re-pins the transcript, so hide a scrolled-up one directly.
	it("come back cropped when the transcript was scrolled up", async () => {
		storeImage(protocol);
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

	const CHANGES: Array<[string, (chat: Chat) => void]> = [
		["a shorter terminal", (chat) => chat.resize(ROWS - 10, COLUMNS)],
		["a taller, narrower terminal", (chat) => chat.resize(ROWS + 6, COLUMNS - 20)],
		["new messages", (chat) => chat.set({ messages: transcript(8) })],
		["a banner", (chat) => chat.set({ bannerMessage: "daemon said hello", bannerType: "info" })],
	];
	for (const [name, change] of CHANGES) {
		it(`come back on their rows after ${name} while hidden`, async () => {
			storeImage(protocol);
			const chat = mountChat(props({ messages: transcript(3) }));
			await chat.waitFor("transcript line 102.");
			await expect.poll(() => imageRows(chat.screen()).length).toBe(IMAGE_ROWS);
			await flushEffects(() => chat.set({ active: false }));
			await expect.poll(() => rowOf(chat.screen(), ABOVE)).toBe(-1);
			await flushEffects(() => change(chat));
			expect(imageRows(chat.screen())).toEqual([]);

			const hidden = chat.screens.length;
			chat.set({ active: true });
			await chat.waitFor(name === "new messages" ? "transcript line 107." : ABOVE);
			chat.set({ model: "settled-model" });
			await chat.waitFor("settled-model");
			const frames = chat.screens.slice(hidden).filter((s) => rowOf(s, ABOVE) >= 0);
			expect(frames.map(imageRows)).toEqual(frames.map(expectedImageRows));
			expect(imageRows(chat.screen()).length).toBe(IMAGE_ROWS);
			expect(frames.length).toBeLessThanOrEqual(5);
		});
	}
});

interface Card {
	title: string;
	/** Text on the card's last row above its border. */
	controls: string;
	queues: { approvals?: ApprovalQueue; elicitations?: ElicitationQueue };
	open: () => void;
	/** Make the card taller; `taller` is text only the taller card shows. */
	grow: (t: ReturnType<typeof mountApp>) => void;
	taller: string;
	close: () => void;
}

function approvalCard(): Card {
	const approvals = new ApprovalQueue();
	const ask = (args: Record<string, unknown>) =>
		void approvals.approve(
			{ serverName: "fs", toolName: "write_file", arguments: args },
			new AbortController().signal,
		);
	return {
		title: "Approve MCP tool call",
		controls: "n / Esc: refuse",
		queues: { approvals },
		open: () => {
			ask({ path: "a" });
			ask({ path: "b", mode: "w", text: "hello", last: "taller card" });
		},
		// The next queued call has more arguments.
		grow: () => void approvals.respond(approvals.current()?.id ?? -1, false),
		taller: "taller card",
		close: () => approvals.refuseAll(),
	};
}

function elicitationCard(): Card {
	const elicitations = new ElicitationQueue();
	return {
		title: "Input requested by srv",
		controls: "Enter: next",
		queues: { elicitations },
		open: () =>
			void elicitations.handle({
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
			}),
		// An empty required field adds an error row.
		grow: (t) => void t.stdin.write("\r"),
		taller: "Name is required",
		close: () => elicitations.cancelAll(),
	};
}

const CARDS: Array<[string, () => Card]> = [
	["an approval card", approvalCard],
	["an elicitation card", elicitationCard],
];

describe.each(PROTOCOLS)(
	"%s images while a card is open above the transcript (#1013)",
	(protocol) => {
		/** Open the card, make it taller and close it; return every frame painted meanwhile. */
		async function cycle(t: ReturnType<typeof mountApp>, card: Card) {
			const start = t.screens.length;
			await flushEffects(card.open);
			await t.waitFor(card.title);
			await flushEffects(() => card.grow(t));
			await t.waitFor(card.taller);
			await flushEffects(card.close);
			await expect.poll(() => rowOf(t.screen(), card.title)).toBe(-1);
			// The key only marks the end.
			t.stdin.write("z");
			await t.waitFor(/❯ +z/);
			return t.screens.slice(start);
		}

		function checkFrames(frames: string[][], card: Card) {
			expect(frames.map(imageRows)).toEqual(frames.map(expectedImageRows));
			const open = frames.filter((s) => rowOf(s, card.title) >= 0);
			expect(open.length).toBeGreaterThan(1);
			for (const s of open) {
				// The whole card shows, from the top row, and the chat's status bar with it.
				expect(rowOf(s, card.title)).toBe(1);
				expect(rowOf(s, "gpt-4")).toBeGreaterThan(rowOf(s, card.controls));
				for (const row of imageRows(s)) expect(row).toBeGreaterThan(rowOf(s, card.controls) + 1);
			}
			// Four changes, each at most the first frame, the re-measured one and a re-wrap.
			expect(frames.length).toBeLessThanOrEqual(12);
		}

		for (const [name, makeCard] of CARDS) {
			for (const maxFps of [BOUNDLESS_INK_RENDER_OPTIONS.maxFps, EVERY_FRAME]) {
				it(`stay with their caption around ${name}, following the bottom, at ${maxFps} fps`, async () => {
					storeImage(protocol);
					const card = makeCard();
					const t = mountApp(maxFps, card.queues);
					await t.waitFor("transcript line 102.");
					await expect.poll(() => imageRows(t.screen()).length).toBe(IMAGE_ROWS);
					const before = imageRows(t.screen());
					const frames = await cycle(t, card);
					checkFrames(frames, card);
					// Following the bottom, the card takes rows from the top: nothing below moves.
					expect(frames.map(imageRows)).toEqual(frames.map(() => before));
				});
			}

			it(`stay with their text around ${name}, scrolled up`, async () => {
				storeImage(protocol);
				const card = makeCard();
				const t = mountApp(EVERY_FRAME, card.queues);
				await t.waitFor("transcript line 102.");
				await expect.poll(() => imageRows(t.screen()).length).toBe(IMAGE_ROWS);
				await scrollUpToCutImage(t);
				const before = imageRows(t.screen());
				checkFrames(await cycle(t, card), card);
				expect(imageRows(t.screen())).toEqual(before);
			});
		}

		it("are not drawn over a card taller than the terminal", async () => {
			storeImage(protocol);
			const elicitations = new ElicitationQueue();
			const t = mountApp(EVERY_FRAME, { elicitations });
			await t.waitFor("transcript line 102.");
			await expect.poll(() => imageRows(t.screen()).length).toBe(IMAGE_ROWS);
			const before = imageRows(t.screen());
			const start = t.screens.length;
			await flushEffects(
				() =>
					void elicitations.handle({
						serverName: "srv",
						params: {
							mode: "url",
							message: Array.from({ length: ROWS + 10 }, (_, i) => `card line ${i}`).join("\n"),
							url: "https://example.com",
							elicitationId: "e",
						},
					}),
			);
			await t.waitFor("Enter: done");
			const open = t.screens.slice(start).filter((s) => rowOf(s, "card line") >= 0);
			expect(open.map(imageRows)).toEqual(open.map(() => []));
			await flushEffects(() => elicitations.cancelAll());
			await t.waitFor("transcript line 102.");
			t.stdin.write("z");
			await t.waitFor(/❯ +z/);
			expect(imageRows(t.screen())).toEqual(before);
		});
	},
);

/** Cards with rows or indentation Ink never writes, because they were blank before too. */
const BLANK_CARDS: Array<[string, () => Omit<Card, "grow" | "taller">]> = [
	[
		"an approval card with nested arguments",
		() => {
			const approvals = new ApprovalQueue();
			return {
				title: "Approve MCP tool call",
				controls: "n / Esc: refuse",
				queues: { approvals },
				open: () =>
					void approvals.approve(
						{
							serverName: "fs",
							toolName: "write_file",
							arguments: { a: { b: { c: { d: { e: { f: 1 } } } } } },
						},
						new AbortController().signal,
					),
				close: () => approvals.refuseAll(),
			};
		},
	],
	[
		"an elicitation card with blank message lines",
		() => {
			const elicitations = new ElicitationQueue();
			return {
				title: "Action requested by srv",
				controls: "Enter: done",
				queues: { elicitations },
				open: () =>
					void elicitations.handle({
						serverName: "srv",
						params: {
							mode: "url",
							message: "first\n\nsecond\n\nthird",
							url: "https://example.com",
							elicitationId: "e",
						},
					}),
				close: () => elicitations.cancelAll(),
			};
		},
	],
];

describe.each(PROTOCOLS)("%s images under an opening card (#1013)", (protocol) => {
	for (const [name, makeCard] of BLANK_CARDS) {
		for (const rows of [24, 28]) {
			async function mountUnder() {
				storeImage(protocol);
				const card = makeCard();
				const t = mountApp(BOUNDLESS_INK_RENDER_OPTIONS.maxFps, card.queues, {
					rows,
					columns: COLUMNS,
				});
				await t.waitFor("transcript line 102.");
				await expect.poll(() => imageRows(t.screen()).length).toBe(IMAGE_ROWS);
				// The card's rows lie over the image's.
				expect(imageRows(t.screen())[0]).toBeLessThan(6);
				return { card, t, before: imageRows(t.screen()) };
			}
			/** Rows below the card where the image belongs. */
			function wantedRows(s: string[], card: { title: string; controls: string }) {
				const below = rowOf(s, card.title) < 0 ? 0 : rowOf(s, card.controls) + 2;
				return expectedImageRows(s).filter((row) => row >= below);
			}
			/** The image shows on its rows below the card, and nowhere else. */
			function expectClean(frames: string[][], card: { title: string; controls: string }) {
				expect(frames.map(imageRows)).toEqual(frames.map((s) => wantedRows(s, card)));
			}

			it(`leave nothing in ${name} at ${rows} rows`, async () => {
				const { card, t, before } = await mountUnder();
				const start = t.screens.length;
				const firstWrite = t.writes.length;
				await flushEffects(card.open);
				await t.waitFor(card.title);
				await flushEffects(card.close);
				await expect.poll(() => rowOf(t.screen(), card.title)).toBe(-1);
				t.stdin.write("z");
				await t.waitFor(/❯ +z/);
				const frames = t.screens.slice(start);
				expectClean(frames, card);
				expect(imageRows(t.screen())).toEqual(before);
				expect(frames.length).toBeLessThanOrEqual(12);
				// Rows are updated in place: the screen is never cleared.
				expect(t.writes.slice(firstWrite).filter((w) => /\[[0-3]?J/.test(w))).toEqual([]);
			});

			it(`leave nothing in ${name} at ${rows} rows while it is scrolled past and resized`, async () => {
				const { card, t, before } = await mountUnder();
				const start = t.screens.length;
				await flushEffects(card.open);
				await t.waitFor(card.title);
				for (const direction of ["up", "up", "up", "down", "down", "down"] as const) {
					const shown = t.screen().join("\n");
					await flushEffects(() => emitFullscreenMouse([{ kind: "wheel", direction, x: 5, y: 5 }]));
					await expect.poll(() => t.screen().join("\n") !== shown).toBe(true);
				}
				expectClean(t.screens.slice(start), card);
				const resized = t.screens.length;
				for (const [r, c] of [
					[rows + 6, COLUMNS],
					[rows, COLUMNS],
					[rows, COLUMNS - 20],
					[rows, COLUMNS],
				]) {
					await flushEffects(() => t.resize(r, c));
					await t.waitFor(card.title);
					await expect
						.poll(() => imageRows(t.screen()).join() === wantedRows(t.screen(), card).join())
						.toBe(true);
				}
				await flushEffects(card.close);
				await expect.poll(() => rowOf(t.screen(), card.title)).toBe(-1);
				t.stdin.write("z");
				await t.waitFor(/❯ +z/);
				// A frame laid out for the old size scrolls and shows no image; none is misplaced.
				const drawn = t.screens.slice(resized).filter((s) => imageRows(s).length > 0);
				expectClean(drawn, card);
				expect(imageRows(t.screen())).toEqual(before);
			});
		}
	}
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

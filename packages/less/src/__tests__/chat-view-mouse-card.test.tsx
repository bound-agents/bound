import { afterEach, describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import { Box, type DOMElement, useBoxMetrics } from "ink";
import React, { useRef } from "react";
import { ApprovalQueue } from "../mcp/approval";
import { ElicitationQueue } from "../mcp/elicitation";
import type { McpServerManager } from "../mcp/manager";
import { App } from "../tui/App";
import { ApprovalPrompt, useApprovalCurrent } from "../tui/components/ApprovalPrompt";
import { ElicitationPrompt, useElicitationCurrent } from "../tui/components/ElicitationPrompt";
import { emitFullscreenMouse, type SgrMouseEvent } from "../tui/util/fullscreen";
import { createFullscreenStdout } from "../tui/util/fullscreen-stdout";
import { BOUNDLESS_INK_RENDER_OPTIONS } from "../tui/util/ink-render-options";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";
import { flushEffects, mountTerminal } from "./ink-terminal-harness";
import { messageFixture as msg, toolCall, toolResult } from "./tui-message-fixtures";
import { VtScreen } from "./vt-screen";

/**
 * #1020: mouse reports count rows from the top of the terminal, and an approval
 * or elicitation card moves the transcript down. Every test reads the target's
 * row from the screen a terminal would show, and points the mouse at that row.
 */

const ROWS = 40;
const COLUMNS = 100;

const url = (i: number) => `https://example.com/page-${i}`;
const text = (i: number) => `see ${url(i)} now`;
/** Every message holds its own link, so a hit on a wrong row names that row. */
const links = (from: number, to: number) =>
	Array.from({ length: to - from }, (_, i) =>
		msg({ id: `m${from + i}`, role: "user", content: text(from + i) }),
	);
const RESULT_ROW = "output row 58 of 60";
const withResult = () => [
	...links(0, 20),
	toolCall("call", [{ id: "tu", name: "boundless_shell", input: { command: "make" } }]),
	toolResult(
		"result",
		"tu",
		Array.from({ length: 60 }, (_, i) => `output row ${i + 1} of 60`).join("\n"),
	),
	...links(20, 24),
];

interface Queues {
	approvals: ApprovalQueue;
	elicitations: ElicitationQueue;
}

const CARDS: Array<[string, { title: string; open: (q: Queues) => void }]> = [
	[
		"an approval card",
		{
			title: "Approve MCP tool call",
			open: ({ approvals }) =>
				void approvals.approve(
					{ serverName: "fs", toolName: "write_file", arguments: { path: "a", mode: "w" } },
					new AbortController().signal,
				),
		},
	],
	[
		"an elicitation card",
		{
			title: "Input requested by srv",
			open: ({ elicitations }) =>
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
		},
	],
];

const mounted: Array<() => void> = [];
afterEach(() => {
	for (const unmount of mounted.splice(0)) unmount();
});

function mountScreen(tree: React.ReactElement) {
	const t = mountTerminal(tree, {
		rows: ROWS,
		columns: COLUMNS,
		debug: false,
		inkOptions: { ...BOUNDLESS_INK_RENDER_OPTIONS, interactive: true, maxFps: 1000 },
		wrapStdout: createFullscreenStdout,
	});
	mounted.push(t.unmount);
	const vt = new VtScreen(ROWS, COLUMNS);
	let seen = 0;
	const screen = () => {
		for (; seen < t.stdout.writes.length; seen++) vt.write(t.stdout.writes[seen]);
		return vt.lines();
	};
	return {
		screen,
		/** 1-based terminal row showing `needle`. */
		row: (needle: string) => {
			const index = screen().findIndex((l) => l.includes(needle));
			if (index < 0) throw new Error(`not on screen: ${needle}\n${screen().join("\n")}`);
			return index + 1;
		},
		press: (key: string) => flushEffects(() => t.stdin.write(key)),
		waitFor: (expected: string | RegExp) =>
			expect.poll(() => screen().join("\n"), { timeout: 3000 }).toMatch(expected),
		waitGone: (needle: string) =>
			expect.poll(() => screen().join("\n"), { timeout: 3000 }).not.toContain(needle),
	};
}
type Screen = ReturnType<typeof mountScreen>;

const newQueues = (): Queues => ({
	approvals: new ApprovalQueue(),
	elicitations: new ElicitationQueue(),
});

function mountApp(messages: ReturnType<typeof links>) {
	const queues = newQueues();
	const listeners = new Map<string, Set<(event: unknown) => void>>();
	const client = {
		listThreads: vi.fn().mockResolvedValue([]),
		listModels: vi.fn().mockResolvedValue({ models: [], default: "" }),
		subscribe: vi.fn(),
		unsubscribe: vi.fn(),
		on: vi.fn((channel: string, fn: (event: unknown) => void) => {
			listeners.set(channel, (listeners.get(channel) ?? new Set()).add(fn));
			return () => {};
		}),
		off: vi.fn((channel: string, fn: (event: unknown) => void) => {
			listeners.get(channel)?.delete(fn);
		}),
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
	const t = mountScreen(
		<App
			client={client}
			threadId="t1"
			configDir="/config"
			cwd="/work"
			hostname="localhost"
			mcpManager={mcpManager}
			mcpConfigs={[]}
			logger={{ info: vi.fn(), error: vi.fn(), warn: vi.fn() } as never}
			initialMessages={messages}
			model="gpt-4"
			toolHandlers={new Map()}
			{...queues}
		/>,
	);
	const emit = (channel: string, event: unknown) => {
		for (const fn of listeners.get(channel) ?? []) fn(event);
	};
	return { ...t, queues, emit };
}

/** The cards above ChatView as App lays them out, with a clipboard the test can read. */
function CardsAndChat({ queues, chat }: { queues: Queues; chat: ChatViewProps }) {
	const elicitationOpen = useElicitationCurrent(queues.elicitations) !== null;
	const approvalOpen = useApprovalCurrent(queues.approvals) !== null;
	const promptRef = useRef<DOMElement>(null);
	const metrics = useBoxMetrics(promptRef);
	const open = elicitationOpen || approvalOpen;
	const promptRows = open && metrics.hasMeasured ? metrics.height : 0;
	return (
		<Box flexDirection="column" maxHeight={ROWS - 1}>
			<Box ref={promptRef} flexDirection="column" flexShrink={0}>
				<ApprovalPrompt queue={queues.approvals} maxRows={20} drawnRows={promptRows} />
				<ElicitationPrompt queue={queues.elicitations} isActive={!approvalOpen} />
			</Box>
			<ChatView {...chat} inputCaptured={open} reservedRows={promptRows} />
		</Box>
	);
}

function mountChat(messages: ReturnType<typeof links>) {
	const queues = newQueues();
	const copied: string[] = [];
	const chat: ChatViewProps = {
		client: null,
		threadId: "t1",
		model: "gpt-4",
		connectionState: "connected",
		cwd: "/work",
		commitHash: "sha",
		messages,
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
		clipboard: async (value) => {
			copied.push(value);
			return { osc52: true, native: null };
		},
	};
	return { ...mountScreen(<CardsAndChat queues={queues} chat={chat} />), queues, copied };
}

const mouse = (...events: SgrMouseEvent[]) => flushEffects(() => emitFullscreenMouse(events));
const button = (x: number, y: number, release: boolean): SgrMouseEvent => ({
	kind: "button",
	button: 0,
	x,
	y,
	release,
});
const down = (x: number, y: number) => button(x, y, false);
const up = (x: number, y: number) => button(x, y, true);
const drag = (x: number, y: number): SgrMouseEvent => ({ kind: "drag", button: 0, x, y });
const click = (x: number, y: number) => mouse(down(x, y), up(x, y));
const wheelUp = () => mouse({ kind: "wheel", direction: "up", x: 5, y: 5 });

const FOLLOW = "to follow";
const linesBelow = (t: Screen) =>
	Number(/↓ (\d+) more line/.exec(t.screen().join("\n"))?.[1] ?? Number.NaN);
/** 1-based column of `needle` on terminal row `y`. */
const column = (t: Screen, y: number, needle: string) => t.screen()[y - 1].indexOf(needle) + 1;
/** Terminal row of the card's bottom border. */
const cardBottom = (t: Screen) => t.screen().findIndex((l) => l.includes("╰")) + 1;

describe.each(CARDS)("mouse with %s open (#1020)", (_name, card) => {
	/** Open the card above the transcript. */
	async function openCard(t: Screen & { queues: Queues }) {
		await flushEffects(() => card.open(t.queues));
		await t.waitFor(card.title);
		expect(t.row(card.title)).toBe(2);
		expect(cardBottom(t)).toBeGreaterThan(4);
	}

	it("a click copies the link under the pointer", async () => {
		const t = mountChat(links(0, 30));
		await t.waitFor(url(29));
		await openCard(t);
		const y = t.row(url(25));
		await click(column(t, y, "https") + 3, y);
		expect(t.copied).toEqual([url(25)]);
	});

	it("a drag copies the text under it", async () => {
		const t = mountChat(links(0, 30));
		await t.waitFor(url(29));
		await openCard(t);
		const y = t.row(url(25));
		const from = column(t, y, "see");
		const to = from + text(25).length - 1;
		await mouse(down(from, y), drag(from + 4, y), drag(to, y), up(to, y));
		expect(t.copied).toEqual([text(25)]);
	});

	it("a drag that moves over the card selects up to the transcript's first row", async () => {
		const t = mountChat(links(0, 30));
		await t.waitFor(url(29));
		await openCard(t);
		const shown = t
			.screen()
			.flatMap((l) => /page-(\d+)/.exec(l)?.[1] ?? [])
			.map(Number);
		const y = t.row(url(25));
		const end = column(t, y, "now") + 2;
		await mouse(down(end, y), drag(end, y - 1), drag(1, 3), up(1, 3));
		expect(t.copied).toHaveLength(1);
		const pages = [...t.copied[0].matchAll(/page-(\d+)/g)].map((m) => Number(m[1]));
		expect(pages).toEqual(shown.filter((page) => page <= 25));
	});

	it("a press on the card selects and opens nothing", async () => {
		const t = mountChat(links(0, 30));
		await t.waitFor(url(29));
		await openCard(t);
		const bottom = cardBottom(t);
		for (let y = 1; y <= bottom; y++) await click(8, y);
		await mouse(down(3, 2), drag(20, 4), up(20, 4));
		// Dragged from the card into the transcript.
		const y = t.row(url(25));
		await mouse(down(3, 2), drag(20, y), up(20, y));
		expect(t.copied).toEqual([]);
	});

	it("a drag scrolls only below the transcript", async () => {
		const t = mountChat(links(0, 30));
		await t.waitFor(url(29));
		for (let i = 0; i < 4; i++) await wheelUp();
		// Four wheel steps of 3 lines, and the row the "more lines" text takes.
		const uncovered = 13;
		await expect.poll(() => linesBelow(t)).toBe(uncovered);
		await openCard(t);
		// The transcript has given up the card's rows.
		const before = uncovered + cardBottom(t);
		await expect.poll(() => linesBelow(t)).toBe(before);
		const follow = t.row(FOLLOW);
		await mouse(down(5, follow - 4), drag(8, follow - 1));
		expect(linesBelow(t)).toBe(before);
		await mouse(drag(8, follow));
		await expect.poll(() => linesBelow(t)).toBe(before - 1);
		await mouse(up(8, follow));
	});

	it("a click on the more-lines row follows the bottom", async () => {
		const t = mountApp(links(0, 30));
		await t.waitFor(url(29));
		for (let i = 0; i < 4; i++) await wheelUp();
		await t.waitFor(FOLLOW);
		await openCard(t);
		await click(4, t.row(FOLLOW));
		await t.waitGone(FOLLOW);
		expect(t.screen().join("\n")).toContain(url(29));
	});

	it("a click opens the tool result under the pointer", async () => {
		const t = mountApp(withResult());
		await t.waitFor(url(23));
		await openCard(t);
		await click(8, t.row(RESULT_ROW));
		await t.waitFor("· full output");
	});

	it("a click opens the Yard card under the pointer", async () => {
		const t = mountApp(links(0, 30));
		await t.waitFor(url(29));
		await startYard(t);
		await openCard(t);
		await click(8, t.row("[Ctrl+O to inspect]"));
		await t.waitFor("Yard & aux inspector (1/1)");
	});

	const PANES: Array<[string, string, string]> = [
		["Yard inspector", "\u000F", "Yard & aux inspector"],
		["result inspector", "\u001Bi", "· full output"],
	];
	for (const [name, key, title] of PANES) {
		/** Open the pane, then the card; return the pane's first and last terminal row. */
		async function openPane() {
			const t = mountApp(withResult());
			await t.waitFor(url(23));
			await t.press(key);
			await t.waitFor(title);
			await openCard(t);
			const card = cardBottom(t);
			const rowsWith = (corner: string) =>
				t.screen().flatMap((l, i) => (i >= card && l.includes(corner) ? [i + 1] : []));
			// The first frame clips the pane's bottom border; then the pane and the input box both show one.
			await expect.poll(() => rowsWith("╰").length).toBe(2);
			const top = rowsWith("╭")[0];
			const bottom = rowsWith("╰")[0];
			// The transcript shows around the pane on both sides.
			expect(top).toBeGreaterThan(card + 1);
			expect(bottom).toBeGreaterThan(top + 6);
			return { t, card, top, bottom };
		}

		it(`clicks inside the ${name} and on the card keep it open`, async () => {
			const { t, card, top, bottom } = await openPane();
			for (const y of [top, top + 1, bottom - 1, bottom, 1, card]) {
				await click(40, y);
				expect(t.screen().join("\n")).toContain(title);
			}
		});

		it(`a click just above the ${name} closes it`, async () => {
			const { t, top } = await openPane();
			await click(40, top - 1);
			await t.waitGone(title);
		});

		it(`a click just below the ${name} closes it`, async () => {
			const { t, bottom } = await openPane();
			await click(40, bottom + 1);
			await t.waitGone(title);
		});
	}
});

async function startYard(t: ReturnType<typeof mountApp>) {
	await flushEffects(() =>
		t.emit("yard:execution", {
			thread_id: "t1",
			trace_id: "trace-1",
			run_id: "run-1",
			node_id: "run-1",
			parent_id: null,
			seq: 1,
			phase: "started",
			node: { kind: "run", depth: 0 },
			program_preview: "function* main() { yield 1; }",
		}),
	);
	await t.waitFor("[Ctrl+O to inspect]");
}

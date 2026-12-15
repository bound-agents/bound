import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Message } from "@bound/shared";
import { cleanup, render } from "ink-testing-library";
import React from "react";
import { buildAuxThreadSources } from "../tui/components/AuxThreadTranscript";
import { YardInspectorOverlay } from "../tui/components/YardInspectorOverlay";
import { type AuxRun, reduceAuxCompleted, reduceAuxStarted } from "../tui/hooks/useAuxRuns";
import {
	EMPTY_YARD_STATE,
	reduceYardExecution,
	type YardTreeSnapshot,
} from "../tui/hooks/useYardExecutions";
import {
	emitFullscreenMouse,
	isFullscreenReservedInput,
	isInspectorKey,
} from "../tui/util/fullscreen";
import { buildTranscriptLines, createTranscriptLineCache } from "../tui/util/transcript-lines";
import {
	attachHistoricalChildThreads,
	auxThreadSpanMs,
	buildYardInspectorDetailRows,
	buildYardInspectorEntries,
	effectLabel,
	inspectorEntryLabel,
	mergeAuxRuns,
	mergeInspectableYards,
	reconstructPersistedAuxRuns,
	reconstructPersistedYards,
	yardProgramsByToolCall,
} from "../tui/util/yard-inspector";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";

const tick = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

// Unmount every rendered tree between tests, including after a failed
// assertion: a lingering view keeps its live-frame and input subscriptions
// running and starves the renders of later tests in the same process.
afterEach(() => {
	cleanup();
});
const NOW = Date.parse("2026-12-03T10:05:00.000Z");

const LONG_INSTRUCTIONS = Array.from({ length: 40 }, (_, i) => `instruction line ${i + 1}`).join(
	"\n",
);
const LONG_PROGRAM = `function* main() {\n${Array.from({ length: 30 }, (_, i) => `  // stage ${i + 1}`).join("\n")}\n}`;

const tree: YardTreeSnapshot = {
	traceId: "trace-1",
	runId: "run-1",
	phase: "completed",
	programPreview: LONG_PROGRAM,
	inputPreview: '{"goal":"audit"}',
	resultPreview: '{"ok":true}',
	startedAt: "2026-12-03T10:00:00.000Z",
	finishedAt: "2026-12-03T10:02:00.000Z",
	nodes: [
		{
			id: "run-1",
			parentId: null,
			node: { kind: "run", depth: 0 },
			phase: "completed",
			seq: 1,
			startSeq: 1,
		},
		{
			id: "aux-node",
			parentId: "run-1",
			node: { kind: "tool", name: "aux:reviewer" },
			phase: "completed",
			seq: 2,
			startSeq: 2,
			startedAt: "2026-12-03T10:00:01.000Z",
			finishedAt: "2026-12-03T10:01:01.000Z",
			inputPreview: JSON.stringify({ name: "reviewer", instructions: LONG_INSTRUCTIONS }),
			resultPreview: "REVIEW-RESULT-TEXT",
		},
		{
			id: "tool-node",
			parentId: "run-1",
			node: { kind: "tool", name: "boundless_bash" },
			phase: "failed",
			seq: 3,
			startSeq: 3,
			summary: "exit 2: boom",
		},
	],
};

const auxRuns: AuxRun[] = [
	{
		threadId: "aaaaaaaa-1111-2222-3333-444444444444",
		agentName: "reviewer",
		background: false,
		startedAt: NOW - 240_000,
		finishedAt: NOW - 180_000,
	},
	{ threadId: "bbbbbbbb-5555", agentName: "scout", background: true, startedAt: NOW - 10_000 },
];

const auxMessages: Message[] = Array.from({ length: 30 }, (_, i) => ({
	id: `am${i}`,
	thread_id: auxRuns[0].threadId,
	role: i % 2 === 0 ? "user" : "assistant",
	content: `AUX-MESSAGE-${i}`,
	model_id: null,
	tool_name: null,
	created_at: `2026-12-03T10:00:${String(i).padStart(2, "0")}.000Z`,
	modified_at: null,
	host_origin: "h",
	deleted: 0,
})) as unknown as Message[];

describe("aux run reducers (#406)", () => {
	it("tracks started/completed runs for the viewed parent only, once each", () => {
		let runs = reduceAuxStarted(
			[],
			{ thread_id: "c1", parent_thread_id: "p", agent_name: "impl", call_id: "tu1" },
			"p",
			100,
		);
		runs = reduceAuxStarted(
			runs,
			{ thread_id: "c1", parent_thread_id: "p", agent_name: "impl" },
			"p",
			200,
		);
		runs = reduceAuxStarted(
			runs,
			{ thread_id: "c2", parent_thread_id: "other", agent_name: "x" },
			"p",
			300,
		);
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({
			threadId: "c1",
			agentName: "impl",
			callId: "tu1",
			startedAt: 100,
		});
		runs = reduceAuxCompleted(runs, { thread_id: "c1", parent_thread_id: "p" }, "p", 500);
		expect(runs[0].finishedAt).toBe(500);
		expect(reduceAuxCompleted(runs, { thread_id: "c1", parent_thread_id: "p" }, "p", 900)).toBe(
			runs,
		);
	});

	it("keeps per-effect input/result previews from lifecycle events", () => {
		let state = reduceYardExecution(EMPTY_YARD_STATE, {
			thread_id: "t",
			trace_id: "tr",
			run_id: "r",
			node_id: "r",
			parent_id: null,
			seq: 1,
			phase: "started",
			node: { kind: "run", depth: 0 },
		});
		state = reduceYardExecution(state, {
			thread_id: "t",
			trace_id: "tr",
			run_id: "r",
			node_id: "n",
			parent_id: "r",
			seq: 2,
			phase: "started",
			node: { kind: "tool", name: "aux:x" },
			input_preview: '{"instructions":"do it"}',
		});
		state = reduceYardExecution(state, {
			thread_id: "t",
			trace_id: "tr",
			run_id: "r",
			node_id: "n",
			parent_id: "r",
			seq: 3,
			phase: "completed",
			node: { kind: "tool", name: "aux:x" },
			result_preview: "done",
		});
		const node = state.live.get("tr")?.nodes.find((n) => n.id === "n");
		expect(node?.inputPreview).toBe('{"instructions":"do it"}');
		expect(node?.resultPreview).toBe("done");
	});
});

describe("buildYardInspectorEntries (#406)", () => {
	it("lists Yards, their effects, matched aux threads, and standalone aux runs", () => {
		const entries = buildYardInspectorEntries([{ tree, running: false }], auxRuns, NOW);
		expect(entries.map((e) => e.kind)).toEqual(["yard", "node", "node", "aux"]);
		expect(entries[0].label).toContain("Yard · completed · 2/2 effects · 2m 0s");
		expect(entries[1].label).toContain("aux · reviewer · 1m 0s · thread aaaaaaaa");
		expect(entries[1].auxRun?.threadId).toBe(auxRuns[0].threadId);
		expect(entries[2].label).toContain("boundless_bash · exit 2: boom");
		expect(entries[3].label).toContain(
			"aux · scout · running · 10.0s · thread bbbbbbbb · background",
		);
	});

	it("builds untruncated detail rows: whole program, full args, and aux thread messages", () => {
		const entries = buildYardInspectorEntries([{ tree, running: false }], auxRuns, NOW);
		const text = (rows: ReturnType<typeof buildYardInspectorDetailRows>) =>
			rows.map((r) => r.map((t) => t.content).join("")).join("\n");
		const yard = text(buildYardInspectorDetailRows(entries[0], 80, undefined, NOW));
		expect(yard).toContain("// stage 30");
		expect(yard).toContain("✗ boundless_bash · exit 2: boom");
		const node = text(
			buildYardInspectorDetailRows(entries[1], 80, { messages: auxMessages.slice(0, 2) }, NOW),
		);
		expect(node).toContain("instruction line 40");
		expect(node).toContain("REVIEW-RESULT-TEXT");
		expect(node).toContain(`thread id: ${auxRuns[0].threadId}`);
		expect(node).toContain("AUX-MESSAGE-1");
		const loading = text(buildYardInspectorDetailRows(entries[3], 80, undefined, NOW));
		expect(loading).toContain("loading aux thread messages");
	});

	it("reads the whole program from the persisted yard tool_call row, past the 4,000-char preview", () => {
		const full = `function* main() {\n${"  // filler line\n".repeat(400)}  return "PROGRAM-TAIL-MARKER";\n}`;
		expect(full.length).toBeGreaterThan(4000);
		const preview = `${full.slice(0, 4000)}…`;
		const longTree: YardTreeSnapshot = { ...tree, toolCallId: "tu-yard", programPreview: preview };
		const toolCall = {
			...auxMessages[0],
			id: "tc1",
			role: "tool_call",
			content: JSON.stringify([
				{ type: "tool_use", id: "tu-other", name: "boundless_bash", input: { command: "ls" } },
				{ type: "tool_use", id: "tu-yard", name: "yard", input: { program: full } },
			]),
		} as unknown as Message;
		const programs = yardProgramsByToolCall([auxMessages[0], toolCall]);
		expect([...programs.keys()]).toEqual(["tu-yard"]);
		const text = (rows: ReturnType<typeof buildYardInspectorDetailRows>) =>
			rows.map((r) => r.map((t) => t.content).join("")).join("\n");
		const [withRow] = buildYardInspectorEntries(
			[{ tree: longTree, running: false }],
			[],
			NOW,
			programs,
		);
		expect(text(buildYardInspectorDetailRows(withRow, 80, undefined, NOW))).toContain(
			"PROGRAM-TAIL-MARKER",
		);
		// No persisted row: fall back to the preview.
		const [noRow] = buildYardInspectorEntries([{ tree: longTree, running: false }], [], NOW);
		const fallback = text(buildYardInspectorDetailRows(noRow, 80, undefined, NOW));
		expect(fallback).toContain("// filler line");
		expect(fallback).not.toContain("PROGRAM-TAIL-MARKER");
	});
});

describe("YardInspectorOverlay (#406)", () => {
	function renderOverlay(onClose = vi.fn()) {
		const listMessages = vi.fn(async () => auxMessages);
		const entries = buildYardInspectorEntries([{ tree, running: false }], auxRuns, NOW);
		const r = render(
			React.createElement(YardInspectorOverlay, {
				entries,
				client: { listMessages } as never,
				width: 90,
				height: 16,
				onClose,
				initialKey: null,
				now: () => NOW,
			}),
		);
		return { ...r, listMessages, onClose };
	}

	it("opens on the newest entry, navigates, and walks back out with Esc", async () => {
		const { lastFrame, stdin, onClose, unmount } = renderOverlay();
		await tick();
		expect(lastFrame()).toContain("Yard & aux inspector — 4 entries");
		expect(lastFrame()).toMatch(/❯ .*aux · scout/);
		stdin.write("k");
		await tick();
		stdin.write("k");
		await tick();
		expect(lastFrame()).toMatch(/❯ .*aux · reviewer/);
		stdin.write("\r");
		await tick();
		expect(lastFrame()).toContain("instructions / args");
		expect(lastFrame()).toContain("(2/4)");
		stdin.write("\u001B");
		await tick();
		expect(lastFrame()).toContain("Enter open");
		stdin.write("\u001B");
		await tick();
		expect(onClose).toHaveBeenCalled();
		unmount();
	});

	it("scrolls untruncated aux detail and fetches the aux thread's messages", async () => {
		const { lastFrame, stdin, listMessages, unmount } = renderOverlay();
		await tick();
		stdin.write("k");
		await tick();
		stdin.write("k");
		await tick();
		stdin.write("\r");
		await tick();
		expect(listMessages).toHaveBeenCalledWith(auxRuns[0].threadId);
		expect(lastFrame()).not.toContain("instruction line 40");
		// The right-edge rail replaces the old ↑/↓ N more text (#417).
		const railAt = (frame: string) =>
			Bun.stripANSI(frame)
				.split("\n")
				.filter((line) => line.includes("│") && !line.includes("╭") && !line.includes("╰"))
				.findIndex((line) => line.includes("┃"));
		expect(lastFrame()).not.toMatch(/[↑↓] \d+ more/);
		const thumbTop = railAt(lastFrame() ?? "");
		expect(thumbTop).toBe(0);
		stdin.write("\u001B[6~"); // PgDn
		await tick();
		expect(railAt(lastFrame() ?? "")).toBeGreaterThan(thumbTop);
		stdin.write("G");
		await tick();
		expect(lastFrame()).toContain("AUX-MESSAGE-29");
		stdin.write("g");
		await tick();
		stdin.write("j");
		await tick();
		expect(lastFrame()).not.toContain("✓ aux · reviewer · completed");
		// n steps to the next entry without leaving the detail.
		stdin.write("n");
		await tick();
		expect(lastFrame()).toContain("(3/4)");
		expect(lastFrame()).toContain("exit 2: boom");
		unmount();
	});

	// #444: the 90×16 overlay's pane spans cols 6..85, rows 2..15 (1-based).
	const click = (x: number, y: number) =>
		emitFullscreenMouse([
			{ kind: "button", button: 0, x, y, release: false },
			{ kind: "button", button: 0, x, y, release: true },
		]);

	it("stays open on a click inside the floating pane (#444)", async () => {
		const { lastFrame, onClose, unmount } = renderOverlay();
		await tick();
		click(40, 8);
		await tick();
		expect(onClose).not.toHaveBeenCalled();
		expect(lastFrame()).toContain("Yard & aux inspector — 4 entries");
		unmount();
	});

	it("closes on a plain click outside the floating pane, even from the detail (#444)", async () => {
		const onClose = vi.fn();
		const entries = buildYardInspectorEntries([{ tree, running: false }], auxRuns, NOW);
		const { lastFrame, unmount } = render(
			React.createElement(YardInspectorOverlay, {
				entries,
				client: { listMessages: vi.fn(async () => auxMessages) } as never,
				width: 90,
				height: 16,
				onClose,
				initialKey: entries[0]?.key ?? null,
				now: () => NOW,
			}),
		);
		await tick();
		expect(lastFrame()).toContain("Esc back");
		click(1, 1);
		await tick();
		expect(onClose).toHaveBeenCalledTimes(1);
		unmount();
	});

	it("ignores a drag that ends outside the pane and clicks in the chrome below close it (#444)", async () => {
		const { onClose, unmount } = renderOverlay();
		await tick();
		emitFullscreenMouse([
			{ kind: "button", button: 0, x: 40, y: 8, release: false },
			{ kind: "drag", button: 0, x: 2, y: 1 },
			{ kind: "button", button: 0, x: 2, y: 1, release: true },
		]);
		await tick();
		expect(onClose).not.toHaveBeenCalled();
		click(40, 20);
		await tick();
		expect(onClose).toHaveBeenCalledTimes(1);
		unmount();
	});
});

describe("ChatView inspector (#406)", () => {
	it("Ctrl+O is reserved from the input", () => {
		expect(isInspectorKey("o", { ctrl: true })).toBe(true);
		expect(isFullscreenReservedInput("o", { ctrl: true })).toBe(true);
		expect(isInspectorKey("o", {})).toBe(false);
	});

	it("opens the overlay with Ctrl+O, shows the Yard run, and closes with Esc", async () => {
		const listeners = new Map<string, Set<(e: unknown) => void>>();
		const subscribed = Promise.withResolvers<void>();
		const client = {
			on: vi.fn((ch: string, fn: (e: unknown) => void) => {
				if (!listeners.has(ch)) listeners.set(ch, new Set());
				listeners.get(ch)?.add(fn);
				if (listeners.get("yard:execution")?.size && listeners.get("aux:started")?.size) {
					subscribed.resolve();
				}
			}),
			off: vi.fn((ch: string, fn: (e: unknown) => void) => listeners.get(ch)?.delete(fn)),
			listMessages: vi.fn(async () => []),
		} as unknown as ChatViewProps["client"];
		const emit = (ch: string, e: unknown) => {
			for (const fn of listeners.get(ch) ?? []) fn(e);
		};
		const props: ChatViewProps = {
			client,
			threadId: "thread-123",
			model: "m",
			connectionState: "connected",
			cwd: "/tmp/w",
			commitHash: "sha",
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
		};
		const { lastFrame, stdin, unmount } = render(React.createElement(ChatView, props));
		// ChatView builds transcript lines in a deferred task, then Ink paints
		// them separately. Wait for the painted transition rather than an 80 ms sleep.
		const waitForFrame = async (ready: (frame: string) => boolean) => {
			const deadline = performance.now() + 2000;
			let frame = lastFrame() ?? "";
			while (!ready(frame) && performance.now() < deadline) {
				await tick(10);
				frame = lastFrame() ?? "";
			}
			return frame;
		};
		await subscribed.promise;
		emit("yard:execution", {
			thread_id: "thread-123",
			trace_id: "tr-9",
			run_id: "r9",
			node_id: "r9",
			parent_id: null,
			seq: 1,
			phase: "started",
			node: { kind: "run", depth: 0 },
			program_preview: "function* main() { yield 1; }",
		});
		emit("aux:started", {
			thread_id: "aux-thread-77",
			parent_thread_id: "thread-123",
			agent_name: "solo",
		});
		const hint = "[Ctrl+O to inspect]";
		const title = "Yard & aux inspector";
		const openTitle = `${title} — 2 entries`;
		expect(await waitForFrame((frame) => frame.includes(hint))).toContain(hint);
		stdin.write("\u000F");
		const open = await waitForFrame((frame) => frame.includes(openTitle));
		expect(open).toContain(openTitle);
		expect(open).toContain("Yard · running");
		expect(open).toContain("aux · solo · running");
		// The draft never received the chord.
		expect(open).not.toContain("\u000F");
		stdin.write("\u001B");
		const closed = await waitForFrame((frame) => !frame.includes(title));
		expect(closed).not.toContain(title);
		expect(closed).toContain(hint);
		unmount();
	});

	it("Ctrl+O on a freshly attached thread lists Yard and aux runs that exist only in persisted messages (#415)", async () => {
		const AUX_THREAD = "cccccccc-1111-2222-3333-444444444444";
		const BG_THREAD = "dddddddd-1111-2222-3333-444444444444";
		const row = (id: string, role: string, created: string, extra: Partial<Message>): Message =>
			({
				id,
				thread_id: "thread-123",
				role,
				content: "",
				model_id: null,
				tool_name: null,
				created_at: created,
				modified_at: null,
				host_origin: "h",
				deleted: 0,
				exit_code: null,
				metadata: null,
				...extra,
			}) as Message;
		const messages: Message[] = [
			row("u1", "user", "2026-12-03T10:00:00.000Z", { content: "go" }),
			row("c1", "tool_call", "2026-12-03T10:00:01.000Z", {
				content: JSON.stringify([
					{
						type: "tool_use",
						id: "tu-yard",
						name: "yard",
						input: { program: "function* main() { return 'PERSISTED-PROGRAM'; }" },
					},
				]),
			}),
			row("r1", "tool_result", "2026-12-03T10:01:01.000Z", {
				tool_name: "tu-yard",
				content: JSON.stringify({ result: { ok: "YARD-RESULT" }, trace_id: "trace-persisted" }),
			}),
			row("c2", "tool_call", "2026-12-03T10:02:00.000Z", {
				content: JSON.stringify([
					{
						type: "tool_use",
						id: "tu-aux",
						name: "aux",
						input: { action: "invoke", name: "historian", instructions: "dig" },
					},
					{
						type: "tool_use",
						id: "tu-bg",
						name: "aux",
						input: { action: "invoke", name: "courier", instructions: "run", background: true },
					},
				]),
			}),
			row("r2", "tool_result", "2026-12-03T10:03:00.000Z", {
				tool_name: "tu-aux",
				content: "found it",
				metadata: JSON.stringify({ aux_thread: AUX_THREAD }),
			}),
			// Legacy background placeholder: thread only in the text, still running.
			row("r3", "tool_result", "2026-12-03T10:03:01.000Z", {
				tool_name: "tu-bg",
				content: `Auxiliary agent 'courier' queued on thread ${BG_THREAD} — running in background.`,
				metadata: JSON.stringify({ background: true }),
			}),
		];
		const auxThreadMessages = [
			{ ...auxMessages[0], thread_id: AUX_THREAD, content: "HISTORIAN-ERRAND" },
			{ ...auxMessages[1], thread_id: AUX_THREAD, content: "HISTORIAN-REPLY" },
		] as Message[];
		const listMessages = vi.fn(async (id: string) => (id === AUX_THREAD ? auxThreadMessages : []));
		const client = {
			on: vi.fn(),
			off: vi.fn(),
			listMessages,
		} as unknown as ChatViewProps["client"];
		const props: ChatViewProps = {
			client,
			threadId: "thread-123",
			model: "m",
			connectionState: "connected",
			cwd: "/tmp/w",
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
		};
		const { lastFrame, stdin, unmount } = render(React.createElement(ChatView, props));
		await tick();
		stdin.write("\u000F");
		await tick();
		const open = lastFrame() ?? "";
		expect(open).toContain("Yard & aux inspector — 3 entries");
		expect(open).toContain("Yard · completed");
		// No fabricated duration from the tool rows' created_at gap (#416).
		expect(open).toContain("aux · historian · done · thread cccccccc");
		expect(open).toMatch(/❯ .*aux · courier · running.*thread dddddddd · background/);
		// Open the historical aux entry: its full thread loads and scrolls.
		stdin.write("k");
		await tick();
		stdin.write("\r");
		await tick();
		expect(listMessages).toHaveBeenCalledWith(AUX_THREAD);
		// Once loaded, the header shows the thread's real message span (#416).
		expect(lastFrame()).toContain("aux · historian · done · 1.0s · thread cccccccc");
		stdin.write("G");
		await tick();
		const detail = lastFrame() ?? "";
		expect(detail).toContain("HISTORIAN-REPLY");
		// And the persisted Yard: whole program + result.
		stdin.write("\u001B");
		await tick();
		stdin.write("g");
		await tick();
		stdin.write("\r");
		await tick();
		stdin.write("G");
		await tick();
		const yard = lastFrame() ?? "";
		expect(yard).toContain("YARD-RESULT");
		unmount();
	});
});

describe("persisted run reconstruction (#415)", () => {
	const live: YardTreeSnapshot = { ...tree, traceId: "trace-live", toolCallId: "tu-y" };
	const callRow = {
		...auxMessages[0],
		id: "c",
		role: "tool_call",
		created_at: "2026-12-03T10:00:00.000Z",
		content: JSON.stringify([
			{ type: "tool_use", id: "tu-y", name: "yard", input: { program: "P", input: { a: 1 } } },
			{ type: "tool_use", id: "tu-a", name: "aux", input: { action: "invoke", name: "x" } },
			{ type: "tool_use", id: "tu-v", name: "aux", input: { action: "invoke", name: "nope" } },
		]),
	} as unknown as Message;
	const resultRow = (toolName: string, content: string, metadata: string | null = null) =>
		({
			...auxMessages[0],
			id: `r-${toolName}`,
			role: "tool_result",
			tool_name: toolName,
			created_at: "2026-12-03T10:00:30.000Z",
			content,
			metadata,
		}) as unknown as Message;
	const messages = [
		callRow,
		resultRow("tu-y", `${JSON.stringify({ result: 7, trace_id: "trace-live" })}\n[duration: 1s]`),
		resultRow("tu-a", "ok", JSON.stringify({ aux_thread: "child-1" })),
		resultRow("tu-v", "Error: no active auxiliary agent named 'nope'"),
	];

	it("rebuilds yard trees and aux runs, skipping calls that name no thread", () => {
		const [yard] = reconstructPersistedYards(messages);
		expect(yard).toMatchObject({
			traceId: "trace-live",
			phase: "completed",
			programPreview: "P",
			inputPreview: '{"a":1}',
			toolCallId: "tu-y",
			startedAt: "2026-12-03T10:00:00.000Z",
			finishedAt: "2026-12-03T10:00:30.000Z",
		});
		expect(reconstructPersistedAuxRuns(messages)).toEqual([
			{
				threadId: "child-1",
				agentName: "x",
				callId: "tu-a",
				background: false,
				startedAt: Date.parse("2026-12-03T10:00:00.000Z"),
				finishedAt: Date.parse("2026-12-03T10:00:30.000Z"),
				persisted: true,
			},
		]);
	});

	it("live session state wins duplicates on trace id, tool-call id, thread id, or call id", () => {
		const persisted = reconstructPersistedYards(messages);
		const byCall = { ...persisted[0], traceId: "other-trace" };
		const merged = mergeInspectableYards({ live: [live], completed: [] }, [...persisted, byCall]);
		expect(merged).toEqual([{ tree: live, running: true }]);
		const historical = { ...persisted[0], traceId: "t-old", toolCallId: "tu-old" };
		expect(mergeInspectableYards({ live: [], completed: [] }, [historical])).toEqual([
			{ tree: historical, running: false },
		]);
		const [persistedAux] = reconstructPersistedAuxRuns(messages);
		const liveAux: AuxRun = {
			threadId: "child-1",
			agentName: "x",
			background: false,
			startedAt: 1,
		};
		expect(mergeAuxRuns([liveAux], [persistedAux])).toEqual([liveAux]);
		const liveByCall: AuxRun = { ...liveAux, threadId: "child-9", callId: "tu-a" };
		expect(mergeAuxRuns([liveByCall], [persistedAux])).toEqual([liveByCall]);
		expect(mergeAuxRuns([], [persistedAux])).toEqual([persistedAux]);
	});
});

describe("persisted durations and effect counts (#416)", () => {
	const row = (id: string, role: string, created: string, extra: Partial<Message>): Message =>
		({
			id,
			thread_id: "p",
			role,
			content: "",
			model_id: null,
			tool_name: null,
			created_at: created,
			modified_at: null,
			host_origin: "h",
			deleted: 0,
			exit_code: null,
			metadata: null,
			...extra,
		}) as Message;
	// persistToolRoundTrip writes both rows ~2ms apart, after execution.
	const call = (id: string) =>
		row(`c-${id}`, "tool_call", "2026-12-03T10:00:00.000Z", {
			content: JSON.stringify([{ type: "tool_use", id, name: "yard", input: { program: "P" } }]),
		});
	const result = (id: string, payload: unknown) =>
		row(`r-${id}`, "tool_result", "2026-12-03T10:00:00.002Z", {
			tool_name: id,
			content: JSON.stringify(payload),
		});
	const text = (rows: ReturnType<typeof buildYardInspectorDetailRows>) =>
		rows.map((r) => r.map((t) => t.content).join("")).join("\n");

	it("reads elapsed time and tool/infer counts from the yard result's usage", () => {
		const messages = [
			call("tu-1"),
			result("tu-1", {
				result: 1,
				trace_id: "t1",
				usage: { elapsed_ms: 83_000, tool_calls: 10, inference_calls: 1, inference_tokens: 512 },
			}),
		];
		const [tree] = reconstructPersistedYards(messages);
		expect(tree.persistedUsage).toEqual({
			elapsedMs: 83_000,
			toolCalls: 10,
			inferenceCalls: 1,
			inferenceTokens: 512,
		});
		const [entry] = buildYardInspectorEntries([{ tree, running: false }], [], NOW);
		expect(entry.label).toBe("Yard · completed · 10 tools, 1 infer · 1m 23s");
		expect(entry.label).not.toContain("0/0 effects");
		const detail = text(buildYardInspectorDetailRows(entry, 80, undefined, NOW));
		expect(detail).toContain("Yard · completed · 10 tools, 1 infer · 1m 23s");
		expect(detail).toContain("512 inference tokens");
	});

	it("counts persisted decide() calls alongside tools and infers", () => {
		const messages = [
			call("tu-d"),
			result("tu-d", {
				result: 1,
				trace_id: "td",
				usage: {
					elapsed_ms: 2_000,
					tool_calls: 1,
					inference_calls: 0,
					inference_tokens: 0,
					decision_calls: 3,
					decision_tokens: 900,
				},
			}),
		];
		const [tree] = reconstructPersistedYards(messages);
		expect(tree.persistedUsage).toEqual({
			elapsedMs: 2_000,
			toolCalls: 1,
			inferenceCalls: 0,
			inferenceTokens: 0,
			decisionCalls: 3,
			decisionTokens: 900,
		});
		const [entry] = buildYardInspectorEntries([{ tree, running: false }], [], NOW);
		expect(entry.label).toBe("Yard · completed · 1 tool, 0 infer, 3 decide · 2.0s");
	});

	it("labels a decision node with its model", () => {
		expect(
			effectLabel({
				id: "n",
				parentId: "r",
				node: { kind: "decision", model: "jev" },
				phase: "completed",
				seq: 2,
			} as Parameters<typeof effectLabel>[0]),
		).toBe("decide · jev");
	});

	it("omits duration and the effect counter when usage is absent or invalid", () => {
		const messages = [
			call("tu-2"),
			result("tu-2", { result: 1, trace_id: "t2" }),
			call("tu-3"),
			result("tu-3", { result: 1, trace_id: "t3", usage: { elapsed_ms: -5, tool_calls: "x" } }),
		];
		for (const tree of reconstructPersistedYards(messages)) {
			const [entry] = buildYardInspectorEntries([{ tree, running: false }], [], NOW);
			expect(entry.label).toBe("Yard · completed");
			const detail = text(buildYardInspectorDetailRows(entry, 80, undefined, NOW));
			expect(detail).not.toContain("0.0s");
			expect(detail).not.toContain("0/0 effects");
		}
	});

	it("a persisted aux run shows no duration until its thread loads, then the message span", () => {
		const messages = [
			row("c", "tool_call", "2026-12-03T10:00:00.000Z", {
				content: JSON.stringify([
					{ type: "tool_use", id: "tu-a", name: "aux", input: { action: "invoke", name: "x" } },
				]),
			}),
			row("r", "tool_result", "2026-12-03T10:00:00.002Z", {
				tool_name: "tu-a",
				content: "ok",
				metadata: JSON.stringify({ aux_thread: "child-1" }),
			}),
		];
		const runs = reconstructPersistedAuxRuns(messages);
		const [entry] = buildYardInspectorEntries([], runs, NOW);
		expect(entry.label).toBe("aux · x · done · thread child-1");
		expect(inspectorEntryLabel(entry, undefined, NOW)).toBe("aux · x · done · thread child-1");
		const thread = {
			messages: [
				{ ...auxMessages[0], created_at: "2026-12-03T09:58:00.000Z" },
				{ ...auxMessages[1], created_at: "2026-12-03T09:59:30.000Z" },
			],
		};
		expect(inspectorEntryLabel(entry, thread, NOW)).toBe(
			"aux · x · done · 1m 30s · thread child-1",
		);
		expect(text(buildYardInspectorDetailRows(entry, 80, thread, NOW))).toContain(
			"aux · x · done · 1m 30s",
		);
		// One message (or garbage timestamps) has no span.
		expect(auxThreadSpanMs([auxMessages[0]])).toBeNull();
		expect(auxThreadSpanMs([{ ...auxMessages[0], created_at: "nope" }, auxMessages[1]])).toBeNull();
		// Live runs keep their live wall-clock duration.
		const [live] = buildYardInspectorEntries([], [auxRuns[1]], NOW);
		expect(live.label).toContain("running · 10.0s");
	});
});

describe("nested aux threads render through <MessageBlock> (#417)", () => {
	const aux = (id: string, role: string, content: string, extra: Partial<Message> = {}) =>
		({ ...auxMessages[0], id, role, content, ...extra }) as unknown as Message;
	const threadMessages = [
		aux("m1", "user", "please **audit** it"),
		aux("m2", "assistant", "Done.\n\n```ts\nconst AUX_CODE = 1;\n```\n\nSee **BOLD-WORD**."),
		aux(
			"m3",
			"tool_call",
			JSON.stringify([
				{ type: "tool_use", id: "tu-b", name: "boundless_bash", input: { command: "ls -la" } },
			]),
		),
		aux("m4", "tool_result", "TOOL-OUTPUT", { tool_name: "tu-b" }),
	];

	it("renders Markdown and tool cards, not the raw text dump", () => {
		const lines = buildTranscriptLines(
			buildAuxThreadSources(threadMessages, { columns: 70, cwd: "/tmp/w", agentName: "reviewer" }),
			70,
			createTranscriptLineCache(),
		).map((line) => Bun.stripANSI(line.text));
		const joined = lines.join("\n");
		expect(joined).toContain("BOLD-WORD");
		expect(joined).not.toContain("**BOLD-WORD**");
		expect(joined).toContain("const AUX_CODE = 1;");
		expect(joined).not.toContain("```");
		expect(joined).toContain("TOOL-OUTPUT");
		for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(70);
	});

	it("the overlay swaps the plain dump for the rendered thread once it is ready", async () => {
		const listMessages = vi.fn(async () => threadMessages);
		const run: AuxRun = { ...auxRuns[0] };
		const entries = buildYardInspectorEntries([], [run], NOW);
		const r = render(
			React.createElement(YardInspectorOverlay, {
				entries,
				client: { listMessages } as never,
				width: 90,
				height: 40,
				onClose: vi.fn(),
				initialKey: entries[0].key,
				now: () => NOW,
				baseLines: Array.from({ length: 40 }, (_, i) => `BASE-ROW-${i}`),
			}),
		);
		// listMessages resolves, then the rendered thread is built and painted in
		// separate ticks; poll for the painted frame instead of a fixed sleep.
		const rendered = (f: string) => f.includes("BOLD-WORD") && !f.includes("● assistant ·");
		const deadline = performance.now() + 3000;
		let frame = Bun.stripANSI(r.lastFrame() ?? "");
		while (!rendered(frame) && performance.now() < deadline) {
			await tick(10);
			frame = Bun.stripANSI(r.lastFrame() ?? "");
		}
		expect(frame).toContain("BOLD-WORD");
		expect(frame).not.toContain("**BOLD-WORD**");
		expect(frame).not.toContain("● assistant ·");
		// The transcript stays visible around the pane.
		expect(frame).toContain("BASE-ROW-0");
		expect(frame).toContain("╭─ Yard & aux inspector (1/1)");
		r.unmount();
	});
});

describe("Yard → aux thread linkage (#418)", () => {
	const row = (id: string, role: string, created: string, extra: Partial<Message>): Message =>
		({
			id,
			thread_id: "thread-123",
			role,
			content: "",
			model_id: null,
			tool_name: null,
			created_at: created,
			modified_at: null,
			host_origin: "h",
			deleted: 0,
			exit_code: null,
			metadata: null,
			...extra,
		}) as Message;
	const yardCall = (id: string, created: string) =>
		row(`c-${id}`, "tool_call", created, {
			content: JSON.stringify([{ type: "tool_use", id, name: "yard", input: { program: "P" } }]),
		});
	const yardResult = (id: string, created: string, elapsedMs: number, metadata: unknown = null) =>
		row(`r-${id}`, "tool_result", created, {
			tool_name: id,
			content: JSON.stringify({
				result: "ok",
				trace_id: `trace-${id}`,
				usage: { elapsed_ms: elapsedMs, tool_calls: 2, inference_calls: 0 },
			}),
			metadata: metadata === null ? null : JSON.stringify(metadata),
		});

	it("binds live aux effects by aux_thread_id, even two auxes with the same agent name", () => {
		const base = { thread_id: "t", trace_id: "tr", run_id: "r" } as const;
		let state = reduceYardExecution(EMPTY_YARD_STATE, {
			...base,
			node_id: "r",
			parent_id: null,
			seq: 1,
			phase: "started",
			node: { kind: "run", depth: 0 },
		});
		const effect = (
			nodeId: string,
			seq: number,
			phase: "started" | "completed",
			auxId?: string,
		) => {
			state = reduceYardExecution(state, {
				...base,
				node_id: nodeId,
				parent_id: "r",
				seq,
				phase,
				node: { kind: "tool", name: "aux:skeptic" },
				...(phase === "started"
					? { started_at: "2026-12-03T10:00:00.000Z" }
					: { finished_at: "2026-12-03T10:00:05.000Z" }),
				...(auxId ? { aux_thread_id: auxId } : {}),
			});
		};
		effect("n1", 2, "started");
		effect("n2", 3, "started");
		// n2 finishes first; its aux:started event arrived first too.
		effect("n2", 4, "completed", "thread-second");
		effect("n1", 5, "completed", "thread-first");
		const live = state.live.get("tr");
		expect(live?.nodes.find((n) => n.id === "n1")?.auxThreadId).toBe("thread-first");
		expect(live?.nodes.find((n) => n.id === "n2")?.auxThreadId).toBe("thread-second");
		const runs: AuxRun[] = [
			{ threadId: "thread-second", agentName: "skeptic", background: false, startedAt: 1 },
			// thread-first has no aux:started event: synthesized from the node.
		];
		const entries = buildYardInspectorEntries(
			[{ tree: live as YardTreeSnapshot, running: true }],
			runs,
			NOW,
		);
		const nodes = entries.filter((e) => e.kind === "node");
		expect(nodes.map((e) => e.auxRun?.threadId)).toEqual(["thread-first", "thread-second"]);
		expect(nodes[0].auxRun).toMatchObject({ agentName: "skeptic", background: false });
		expect(nodes[0].auxRun?.finishedAt).toBe(Date.parse("2026-12-03T10:00:05.000Z"));
		// No standalone duplicate of an exactly-linked run.
		expect(entries.some((e) => e.kind === "aux")).toBe(false);
	});

	it("rebuilds persisted yard metadata.aux_threads into indented child aux entries", () => {
		const messages = [
			yardCall("tu-y", "2026-12-03T10:00:10.000Z"),
			yardResult("tu-y", "2026-12-03T10:00:10.002Z", 10_000, {
				aux_threads: [
					{
						thread_id: "eeeeeeee-1",
						agent_name: "skeptic",
						phase: "completed",
						started_at: "2026-12-03T10:00:01.000Z",
						finished_at: "2026-12-03T10:00:04.000Z",
					},
					{
						thread_id: "ffffffff-2",
						agent_name: "skeptic",
						phase: "failed",
						started_at: "2026-12-03T10:00:02.000Z",
						finished_at: "2026-12-03T10:00:09.000Z",
					},
					{ thread_id: 7 },
				],
			}),
		];
		const [yard] = reconstructPersistedYards(messages);
		expect(yard.nodes.slice(1)).toMatchObject([
			{
				parentId: "trace-tu-y",
				node: { kind: "tool", name: "aux:skeptic" },
				auxThreadId: "eeeeeeee-1",
			},
			{ parentId: "trace-tu-y", phase: "failed", auxThreadId: "ffffffff-2" },
		]);
		const entries = buildYardInspectorEntries([{ tree: yard, running: false }], [], NOW);
		expect(entries.map((e) => [e.kind, e.depth])).toEqual([
			["yard", 0],
			["node", 1],
			["node", 1],
		]);
		expect(entries[1].label).toContain("aux · skeptic · 3.0s · thread eeeeeeee");
		expect(entries[2].auxRun?.threadId).toBe("ffffffff-2");
	});

	it("hydrates the full runtime tree from metadata.yard_execution (#539)", () => {
		const snapshot = {
			version: 1,
			trace_id: "trace-snap",
			run_id: "run-root",
			phase: "completed",
			started_at: "2026-12-03T10:00:00.000Z",
			finished_at: "2026-12-03T10:00:08.000Z",
			summary: "3 tools · 0 inferences",
			nodes: [
				{
					id: "run-root",
					parent_id: null,
					run_id: "run-root",
					node: { kind: "run", depth: 0 },
					phase: "completed",
					start_seq: 1,
					seq: 20,
					started_at: "2026-12-03T10:00:00.000Z",
					finished_at: "2026-12-03T10:00:08.000Z",
				},
				{
					id: "all-1",
					parent_id: "run-root",
					run_id: "run-root",
					node: { kind: "all" },
					phase: "completed",
					start_seq: 2,
					seq: 9,
				},
				{
					id: "leaf-a",
					parent_id: "all-1",
					run_id: "run-root",
					node: { kind: "tool", name: "read" },
					phase: "completed",
					start_seq: 3,
					seq: 6,
					started_at: "2026-12-03T10:00:01.000Z",
					finished_at: "2026-12-03T10:00:03.000Z",
					result_preview: "A",
				},
				{
					id: "leaf-b",
					parent_id: "all-1",
					run_id: "run-root",
					node: { kind: "tool", name: "read" },
					phase: "failed",
					start_seq: 4,
					seq: 7,
					summary: "denied",
				},
				{
					id: "aux-1",
					parent_id: "run-root",
					run_id: "run-root",
					node: { kind: "tool", name: "aux:skeptic" },
					phase: "completed",
					start_seq: 10,
					seq: 12,
					aux_thread_id: "eeeeeeee-1",
				},
				{
					id: "nested-call",
					parent_id: "run-root",
					run_id: "run-root",
					node: { kind: "tool", name: "yard" },
					phase: "completed",
					start_seq: 13,
					seq: 18,
				},
				{
					id: "nested-run",
					parent_id: "nested-call",
					run_id: "nested-run",
					node: { kind: "run", depth: 1 },
					phase: "completed",
					start_seq: 14,
					seq: 17,
				},
				{
					id: "nested-infer",
					parent_id: "nested-run",
					run_id: "nested-run",
					node: { kind: "inference", model: "fable" },
					phase: "completed",
					start_seq: 15,
					seq: 16,
				},
			],
			truncated: { dropped_nodes: 1 },
		};
		const [yard] = reconstructPersistedYards([
			yardCall("tu-s", "2026-12-03T10:00:10.000Z"),
			yardResult("tu-s", "2026-12-03T10:00:10.002Z", 8_000, {
				yard_execution: snapshot,
				aux_threads: [
					{
						thread_id: "eeeeeeee-1",
						agent_name: "skeptic",
						phase: "completed",
						started_at: "2026-12-03T10:00:04.000Z",
						finished_at: "2026-12-03T10:00:05.000Z",
					},
					// Dropped from the byte-capped snapshot: still linked from aux_threads.
					{
						thread_id: "ffffffff-2",
						agent_name: "late",
						phase: "failed",
						started_at: "2026-12-03T10:00:06.000Z",
						finished_at: "2026-12-03T10:00:07.000Z",
					},
				],
			}),
		]);
		expect(yard).toMatchObject({
			traceId: "trace-snap",
			runId: "run-root",
			phase: "completed",
			startedAt: "2026-12-03T10:00:00.000Z",
			finishedAt: "2026-12-03T10:00:08.000Z",
			summary: "3 tools · 0 inferences",
			persistedUsage: { elapsedMs: 8_000 },
		});
		expect(yard.nodes.map((n) => n.id)).toEqual([
			...snapshot.nodes.map((n) => n.id),
			"aux:ffffffff-2",
		]);
		const byId = new Map(yard.nodes.map((n) => [n.id, n]));
		expect(byId.get("leaf-a")).toMatchObject({
			parentId: "all-1",
			resultPreview: "A",
			startedAt: "2026-12-03T10:00:01.000Z",
		});
		expect(byId.get("leaf-b")).toMatchObject({ phase: "failed", summary: "denied" });
		expect(byId.get("aux-1")?.auxThreadId).toBe("eeeeeeee-1");
		expect(byId.get("nested-infer")?.parentId).toBe("nested-run");
		expect(byId.get("aux:ffffffff-2")).toMatchObject({
			parentId: "run-root",
			auxThreadId: "ffffffff-2",
			phase: "failed",
		});

		const entries = buildYardInspectorEntries([{ tree: yard, running: false }], [], NOW);
		const depthOf = (key: string) => entries.find((e) => e.key.endsWith(key))?.depth;
		expect(entries[0]?.kind).toBe("yard");
		expect(depthOf("leaf-a")).toBeGreaterThan(depthOf("all-1") ?? 99);
		expect(depthOf("nested-infer")).toBeGreaterThan(depthOf("nested-run") ?? 99);
		expect(entries.find((e) => e.key.endsWith("aux-1"))?.auxRun?.threadId).toBe("eeeeeeee-1");
	});

	it("uses the snapshot's failed phase and trace id over the content heuristics", () => {
		const [yard] = reconstructPersistedYards([
			yardCall("tu-f", "2026-12-03T10:00:10.000Z"),
			row("r-tu-f", "tool_result", "2026-12-03T10:00:10.002Z", {
				tool_name: "tu-f",
				content: "Error: kaboom",
				metadata: JSON.stringify({
					yard_execution: {
						version: 1,
						trace_id: "trace-fail",
						run_id: "run-f",
						phase: "failed",
						summary: "kaboom",
						nodes: [
							{
								id: "run-f",
								parent_id: null,
								run_id: "run-f",
								node: { kind: "run", depth: 0 },
								phase: "failed",
								start_seq: 1,
								seq: 3,
							},
						],
					},
				}),
			}),
		]);
		expect(yard).toMatchObject({
			traceId: "trace-fail",
			runId: "run-f",
			phase: "failed",
			summary: "kaboom",
		});
	});

	it("falls back to the bare root + aux_threads for legacy rows without a snapshot", () => {
		const [yard] = reconstructPersistedYards([
			yardCall("tu-l", "2026-12-03T10:00:10.000Z"),
			yardResult("tu-l", "2026-12-03T10:00:10.002Z", 1_000, { yard_execution: { version: 99 } }),
		]);
		expect(yard.runId).toBe("trace-tu-l");
		expect(yard.nodes).toHaveLength(1);
	});

	it("attaches historical child threads by Yard time window, else lists them standalone", () => {
		const yards = reconstructPersistedYards([
			yardCall("tu-a", "2026-12-03T10:01:00.000Z"),
			yardResult("tu-a", "2026-12-03T10:01:00.002Z", 60_000),
		]).map((tree) => ({ tree, running: false }));
		const known: AuxRun = {
			threadId: "known",
			agentName: "x",
			background: false,
			startedAt: Date.parse("2026-12-03T10:00:30.000Z"),
		};
		const child = (id: string, created: string, name: string | null = "skeptic") => ({
			id,
			title: `aux: ${id}`,
			agent_id: name ? "agent" : null,
			agent_name: name,
			created_at: created,
			last_message_at: "2026-12-03T10:00:50.000Z",
		});
		const linked = attachHistoricalChildThreads(
			yards,
			[known],
			[
				child("in-window", "2026-12-03T10:00:20.000Z"),
				child("slack-edge", "2026-12-03T09:59:58.500Z"),
				child("known", "2026-12-03T10:00:30.000Z"),
				child("before", "2026-12-03T09:50:00.000Z", null),
			],
		);
		const nodes = linked.yards[0].tree.nodes.slice(1);
		expect(nodes.map((n) => n.auxThreadId)).toEqual(["in-window", "slack-edge"]);
		expect(nodes[0]).toMatchObject({
			parentId: "trace-tu-a",
			node: { kind: "tool", name: "aux:skeptic" },
			phase: "completed",
			startedAt: "2026-12-03T10:00:20.000Z",
			finishedAt: "2026-12-03T10:00:50.000Z",
		});
		expect(linked.auxRuns.map((r) => r.threadId)).toEqual(["before", "known"]);
		expect(linked.auxRuns[0]).toMatchObject({ agentName: "aux: before", persisted: true });
		// A Yard that already lists aux children is never window-matched.
		const again = attachHistoricalChildThreads(
			linked.yards,
			[],
			[child("late", "2026-12-03T10:00:40.000Z")],
		);
		expect(again.yards[0].tree.nodes).toHaveLength(3);
		expect(again.auxRuns.map((r) => r.threadId)).toEqual(["late"]);
	});

	it("Ctrl+O opens a Yard-nested historical aux thread and renders its messages", async () => {
		const CHILD = "abcdef12-1111-2222-3333-444444444444";
		const messages = [
			row("u1", "user", "2026-12-03T10:00:00.000Z", { content: "go" }),
			yardCall("tu-h", "2026-12-03T10:01:00.000Z"),
			yardResult("tu-h", "2026-12-03T10:01:00.002Z", 60_000),
		];
		const childMessages = [
			{ ...auxMessages[0], thread_id: CHILD, content: "NESTED-ERRAND" },
			{ ...auxMessages[1], thread_id: CHILD, content: "NESTED-REPLY" },
		] as Message[];
		const listMessages = vi.fn(async (id: string) => (id === CHILD ? childMessages : []));
		const listChildThreads = vi.fn(async () => [
			{
				id: CHILD,
				title: "aux: skeptic",
				agent_id: "agent-1",
				agent_name: "skeptic",
				created_at: "2026-12-03T10:00:10.000Z",
				last_message_at: "2026-12-03T10:00:40.000Z",
			},
		]);
		const client = {
			on: vi.fn(),
			off: vi.fn(),
			listMessages,
			listChildThreads,
		} as unknown as ChatViewProps["client"];
		const props: ChatViewProps = {
			client,
			threadId: "thread-123",
			model: "m",
			connectionState: "connected",
			cwd: "/tmp/w",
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
		};
		const { lastFrame, stdin, unmount } = render(React.createElement(ChatView, props));
		await tick();
		stdin.write("\u000F");
		await tick();
		expect(listChildThreads).toHaveBeenCalledWith("thread-123");
		const open = lastFrame() ?? "";
		expect(open).toContain("Yard & aux inspector — 2 entries");
		// The child list arrives after the pane mounts on the Yard row.
		expect(open).toContain("aux · skeptic · 30.0s · thread abcdef12");
		stdin.write("j");
		await tick();
		expect(lastFrame()).toMatch(/❯ .*aux · skeptic · 30\.0s · thread abcdef12/);
		stdin.write("\r");
		await tick();
		expect(listMessages).toHaveBeenCalledWith(CHILD);
		stdin.write("G");
		await tick();
		expect(lastFrame()).toContain("NESTED-REPLY");
		unmount();
	});

	it("tolerates a server without GET /api/threads/:id/children", async () => {
		const client = {
			on: vi.fn(),
			off: vi.fn(),
			listMessages: vi.fn(async () => []),
			listChildThreads: vi.fn(async () => {
				throw new Error("HTTP 404");
			}),
		} as unknown as ChatViewProps["client"];
		const { lastFrame, stdin, unmount } = render(
			React.createElement(ChatView, {
				client,
				threadId: "thread-123",
				model: "m",
				connectionState: "connected",
				cwd: "/tmp/w",
				commitHash: "sha",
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
			} satisfies ChatViewProps),
		);
		await tick();
		stdin.write("\u000F");
		await tick();
		expect(lastFrame()).toContain("No Yard runs or aux invocations in this thread yet.");
		unmount();
	});
});

import { describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import { Text } from "ink";
import { render } from "ink-testing-library";
import React from "react";
import { clampStreamingTail } from "../tui/components/StreamingOutputBlock";
import {
	EMPTY_STREAMING_OUTPUT,
	reduceStreamingOutput,
	type StreamingOutput,
	useStreamingOutput,
} from "../tui/hooks/useStreamingOutput";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";

const tick = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

type EventHandler = (...args: unknown[]) => void;

function createMockClient() {
	const listeners = new Map<string, Set<EventHandler>>();
	return {
		on: vi.fn((event: string, handler: EventHandler) => {
			if (!listeners.has(event)) listeners.set(event, new Set());
			listeners.get(event)?.add(handler);
		}),
		off: vi.fn((event: string, handler: EventHandler) => {
			listeners.get(event)?.delete(handler);
		}),
		listMessages: vi.fn(async () => []),
		emit: (event: string, data: unknown) => {
			for (const handler of listeners.get(event) ?? []) handler(data);
		},
	};
}

type MockClient = ReturnType<typeof createMockClient>;

const chunk = (client: MockClient, threadId: string, c: Record<string, unknown>) =>
	client.emit("stream:chunk", { thread_id: threadId, chunk: c });

describe("reduceStreamingOutput (#409)", () => {
	it("accumulates text and thinking/reasoning deltas and ignores everything else by identity", () => {
		let state = reduceStreamingOutput(EMPTY_STREAMING_OUTPUT, { type: "text", content: "Hel" });
		state = reduceStreamingOutput(state, { type: "text", content: "lo" });
		state = reduceStreamingOutput(state, { type: "thinking", content: "pondering " });
		state = reduceStreamingOutput(state, { type: "reasoning", content: "more" });
		expect(state).toEqual({ text: "Hello", reasoning: "pondering more" });
		expect(reduceStreamingOutput(state, { type: "tool_use_start", id: "x" })).toBe(state);
		expect(reduceStreamingOutput(state, { type: "text", content: "" })).toBe(state);
		expect(reduceStreamingOutput(state, null)).toBe(state);
	});

	it("clampStreamingTail keeps the newest rows that fit and counts the dropped lines", () => {
		const text = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
		expect(clampStreamingTail(text, 80, 3)).toEqual({
			text: "line 8\nline 9\nline 10",
			hiddenLines: 7,
		});
		expect(clampStreamingTail(text, 80, Number.POSITIVE_INFINITY).hiddenLines).toBe(0);
		// A wrapped line costs multiple rows.
		expect(clampStreamingTail(`short\n${"x".repeat(25)}`, 10, 3)).toEqual({
			text: "x".repeat(25),
			hiddenLines: 1,
		});
	});
});

describe("useStreamingOutput (#409)", () => {
	function renderHook(client: MockClient, threadId: string) {
		let latest: StreamingOutput = EMPTY_STREAMING_OUTPUT;
		function Harness({ id }: { id: string }) {
			latest = useStreamingOutput(client as unknown as BoundClient, id);
			return React.createElement(Text, null, `t:${latest.text.length}`);
		}
		const r = render(React.createElement(Harness, { id: threadId }));
		return {
			...r,
			get output() {
				return latest;
			},
			switchTo(id: string) {
				r.rerender(React.createElement(Harness, { id }));
			},
		};
	}

	it("accumulates the viewed thread only and clears on a non-user message", async () => {
		const client = createMockClient();
		const h = renderHook(client, "t-1");
		await tick();
		chunk(client, "t-1", { type: "thinking", content: "hmm" });
		chunk(client, "t-1", { type: "text", content: "answer" });
		chunk(client, "other", { type: "text", content: "leak" });
		await tick();
		expect(h.output).toEqual({ text: "answer", reasoning: "hmm" });
		client.emit("message:created", { thread_id: "t-1", role: "user" });
		await tick();
		expect(h.output.text).toBe("answer");
		client.emit("message:created", { thread_id: "t-1", role: "assistant" });
		await tick();
		expect(h.output).toEqual(EMPTY_STREAMING_OUTPUT);
		h.unmount();
	});

	it("clears when the thread goes idle and on a thread switch", async () => {
		const client = createMockClient();
		const h = renderHook(client, "t-1");
		await tick();
		chunk(client, "t-1", { type: "text", content: "a" });
		await tick();
		client.emit("thread:status", { thread_id: "t-1", active: true });
		await tick();
		expect(h.output.text).toBe("a");
		client.emit("thread:status", { thread_id: "t-1", active: false });
		await tick();
		expect(h.output.text).toBe("");
		chunk(client, "t-1", { type: "text", content: "b" });
		await tick();
		h.switchTo("t-2");
		await tick();
		expect(h.output.text).toBe("");
		chunk(client, "t-1", { type: "text", content: "stale" });
		await tick();
		expect(h.output.text).toBe("");
		h.unmount();
	});
});

describe("ChatView live streaming output (#409)", () => {
	function props(client: MockClient, fullscreen: boolean): ChatViewProps {
		return {
			client: client as unknown as ChatViewProps["client"],
			threadId: "thread-1",
			agentName: "polaris",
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
			isProcessing: true,
			onModelChange: vi.fn(),
			onModelPicker: vi.fn(),
			onAttachThread: vi.fn(),
			onMcpView: vi.fn(),
			onInspect: vi.fn(),
			onClear: vi.fn(),
			onBannerDismiss: vi.fn(),
			onSendMessage: vi.fn(),
			fullscreen,
		};
	}

	for (const fullscreen of [false, true]) {
		it(`renders streaming reasoning and markdown text, then clears on the persisted row (${fullscreen ? "fullscreen" : "default"})`, async () => {
			const client = createMockClient();
			const { lastFrame, unmount } = render(
				React.createElement(ChatView, props(client, fullscreen)),
			);
			await tick();
			chunk(client, "thread-1", {
				type: "thinking",
				content: "weighing OPTION-A against OPTION-B",
			});
			await tick();
			expect(lastFrame()).toContain("thinking");
			expect(lastFrame()).toContain("OPTION-A");
			chunk(client, "thread-1", { type: "text", content: "The **STREAMED-ANSWER** is" });
			chunk(client, "thread-1", { type: "text", content: " ready." });
			await tick();
			const frame = lastFrame() ?? "";
			expect(frame).toContain("polaris");
			expect(frame).toContain("STREAMED-ANSWER is ready.");
			// Markdown renders: the bold markers are gone.
			expect(frame).not.toContain("**STREAMED-ANSWER**");
			client.emit("message:created", {
				id: "m1",
				thread_id: "thread-1",
				role: "assistant",
				content: "",
			});
			await tick();
			expect(lastFrame()).not.toContain("STREAMED-ANSWER");
			expect(lastFrame()).not.toContain("OPTION-A");
			unmount();
		});
	}

	it("clears the default-mode preview when the thread goes idle", async () => {
		const client = createMockClient();
		const { lastFrame, unmount } = render(React.createElement(ChatView, props(client, false)));
		await tick();
		chunk(client, "thread-1", { type: "text", content: "IDLE-CHECK" });
		await tick();
		expect(lastFrame()).toContain("IDLE-CHECK");
		client.emit("thread:status", { thread_id: "thread-1", active: false });
		await tick();
		expect(lastFrame()).not.toContain("IDLE-CHECK");
		unmount();
	});

	it("bounds a long answer in the default layout to the newest rows", async () => {
		const client = createMockClient();
		const { lastFrame, unmount } = render(React.createElement(ChatView, props(client, false)));
		await tick();
		const long = Array.from({ length: 200 }, (_, i) => `row-${i + 1}`).join("\n\n");
		chunk(client, "thread-1", { type: "text", content: long });
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toContain("row-200");
		expect(frame).not.toContain("row-1\n");
		expect(frame).toMatch(/… \d+ earlier lines streaming/);
		expect(frame.split("\n").length).toBeLessThan(80);
		unmount();
	});
});

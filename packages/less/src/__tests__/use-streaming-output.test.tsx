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

/**
 * Polls until the frame satisfies `predicate`. ChatView rebuilds transcript
 * lines in a `setTimeout(0)` effect, which parallel CI load can push past a
 * fixed tick.
 */
async function waitForFrame(
	lastFrame: () => string | undefined,
	predicate: (frame: string) => boolean,
	timeoutMs = 3000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const frame = lastFrame() ?? "";
		if (predicate(frame)) return frame;
		await tick(40);
	}
	return lastFrame() ?? "";
}

/** Polls until `predicate` holds; returns whether it did before the deadline. */
async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await tick(10);
	}
	return predicate();
}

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
		/** Number of live handlers for `event` (effect subscriptions flush asynchronously). */
		listenerCount: (event: string) => listeners.get(event)?.size ?? 0,
	};
}

type MockClient = ReturnType<typeof createMockClient>;

const chunk = (client: MockClient, threadId: string, c: Record<string, unknown>) =>
	client.emit("stream:chunk", { thread_id: threadId, chunk: c });

/**
 * Waits for the hook's `useEffect` to subscribe. Under parallel CI load the
 * effect can flush well after mount, so a fixed tick drops early chunks (#601).
 */
async function waitForSubscription(client: MockClient): Promise<void> {
	const subscribed = await waitFor(
		() =>
			client.listenerCount("stream:chunk") > 0 &&
			client.listenerCount("message:created") > 0 &&
			client.listenerCount("thread:status") > 0,
	);
	expect(subscribed).toBe(true);
}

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
		await waitForSubscription(client);
		chunk(client, "t-1", { type: "thinking", content: "hmm" });
		chunk(client, "t-1", { type: "text", content: "answer" });
		chunk(client, "other", { type: "text", content: "leak" });
		await waitFor(() => h.output.text === "answer" && h.output.reasoning === "hmm");
		expect(h.output).toEqual({ text: "answer", reasoning: "hmm" });
		client.emit("message:created", { thread_id: "t-1", role: "user" });
		// A user row must not clear; give React a chance to (wrongly) apply it.
		await tick();
		expect(h.output.text).toBe("answer");
		client.emit("message:created", { thread_id: "t-1", role: "assistant" });
		await waitFor(() => h.output.text === "" && h.output.reasoning === "");
		expect(h.output).toEqual(EMPTY_STREAMING_OUTPUT);
		h.unmount();
	});

	it("clears when the thread goes idle and on a thread switch", async () => {
		const client = createMockClient();
		const h = renderHook(client, "t-1");
		await waitForSubscription(client);
		chunk(client, "t-1", { type: "text", content: "a" });
		await waitFor(() => h.output.text === "a");
		client.emit("thread:status", { thread_id: "t-1", active: true });
		// An active status must not clear.
		await tick();
		expect(h.output.text).toBe("a");
		client.emit("thread:status", { thread_id: "t-1", active: false });
		await waitFor(() => h.output.text === "");
		expect(h.output.text).toBe("");
		chunk(client, "t-1", { type: "text", content: "b" });
		await waitFor(() => h.output.text === "b");
		expect(h.output.text).toBe("b");
		h.switchTo("t-2");
		await waitFor(() => h.output.text === "");
		expect(h.output.text).toBe("");
		// The switch re-subscribes; wait for it so the stale chunk is actually tested.
		await waitForSubscription(client);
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
			await waitForSubscription(client);
			chunk(client, "thread-1", {
				type: "thinking",
				content: "weighing OPTION-A against OPTION-B",
			});
			const thinkingFrame = await waitForFrame(
				lastFrame,
				(f) => f.includes("thinking") && f.includes("OPTION-A"),
			);
			expect(thinkingFrame).toContain("thinking");
			expect(thinkingFrame).toContain("OPTION-A");
			chunk(client, "thread-1", { type: "text", content: "The **STREAMED-ANSWER** is" });
			chunk(client, "thread-1", { type: "text", content: " ready." });
			const frame = await waitForFrame(lastFrame, (f) => f.includes("STREAMED-ANSWER is ready."));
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
			const clearedFrame = await waitForFrame(
				lastFrame,
				(f) => !f.includes("STREAMED-ANSWER") && !f.includes("OPTION-A"),
			);
			expect(clearedFrame).not.toContain("STREAMED-ANSWER");
			expect(clearedFrame).not.toContain("OPTION-A");
			unmount();
		});
	}

	it("clears the default-mode preview when the thread goes idle", async () => {
		const client = createMockClient();
		const { lastFrame, unmount } = render(React.createElement(ChatView, props(client, false)));
		await waitForSubscription(client);
		chunk(client, "thread-1", { type: "text", content: "IDLE-CHECK" });
		expect(await waitForFrame(lastFrame, (f) => f.includes("IDLE-CHECK"))).toContain("IDLE-CHECK");
		client.emit("thread:status", { thread_id: "thread-1", active: false });
		expect(await waitForFrame(lastFrame, (f) => !f.includes("IDLE-CHECK"))).not.toContain(
			"IDLE-CHECK",
		);
		unmount();
	});
});

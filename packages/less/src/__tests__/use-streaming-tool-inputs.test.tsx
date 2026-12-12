import { describe, expect, it } from "bun:test";
import type { BoundClient } from "@bound/client";
import type { StreamingToolInput } from "@bound/shared/streaming-tool-input";
import { Text } from "ink";
import { render } from "ink-testing-library";
import React from "react";
import { StreamingToolInputCard } from "../tui/components/StreamingToolInputCard";
import { useStreamingToolInputs } from "../tui/hooks/useStreamingToolInputs";

const tick = () => new Promise((resolve) => setTimeout(resolve, 50));

type EventHandler = (...args: unknown[]) => void;

function createMockClient() {
	const listeners = new Map<string, Set<EventHandler>>();
	return {
		on: (event: string, handler: EventHandler) => {
			if (!listeners.has(event)) listeners.set(event, new Set());
			listeners.get(event)?.add(handler);
		},
		off: (event: string, handler: EventHandler) => {
			listeners.get(event)?.delete(handler);
		},
		emit: (event: string, data: unknown) => {
			for (const handler of listeners.get(event) ?? []) handler(data);
		},
		count: (event: string) => listeners.get(event)?.size ?? 0,
	};
}

function renderHook(client: ReturnType<typeof createMockClient>, threadId: string) {
	let latest: readonly StreamingToolInput[] = [];
	function Harness({ id }: { id: string }) {
		latest = useStreamingToolInputs(client as unknown as BoundClient, id);
		return React.createElement(Text, null, `n:${latest.length}`);
	}
	const r = render(React.createElement(Harness, { id: threadId }));
	return {
		...r,
		get inputs() {
			return latest;
		},
		switchTo(id: string) {
			r.rerender(React.createElement(Harness, { id }));
		},
	};
}

const chunk = (
	client: ReturnType<typeof createMockClient>,
	threadId: string,
	c: Record<string, unknown>,
) => client.emit("stream:chunk", { thread_id: threadId, chunk: c });

describe("useStreamingToolInputs", () => {
	it("accumulates tool_use_start → args → end for the viewed thread only", async () => {
		const client = createMockClient();
		const h = renderHook(client, "t-1");
		await tick();
		chunk(client, "t-1", { type: "tool_use_start", id: "c1", name: "boundless_edit" });
		chunk(client, "t-1", { type: "tool_use_args", id: "c1", partial_json: '{"path":' });
		chunk(client, "t-1", { type: "tool_use_args", id: "c1", partial_json: '"a.ts"}' });
		chunk(client, "other", { type: "tool_use_start", id: "x", name: "leak" });
		chunk(client, "t-1", { type: "text", content: "ignored" });
		await tick();
		expect(h.inputs).toEqual([
			{ id: "c1", name: "boundless_edit", partialArgs: '{"path":"a.ts"}', done: false },
		]);
		chunk(client, "t-1", { type: "tool_use_end", id: "c1" });
		await tick();
		expect(h.inputs[0]?.done).toBe(true);
	});

	it("clears when a non-user message lands, but not on the user echo", async () => {
		const client = createMockClient();
		const h = renderHook(client, "t-1");
		await tick();
		chunk(client, "t-1", { type: "tool_use_start", id: "c1", name: "bash" });
		await tick();
		client.emit("message:created", { thread_id: "t-1", role: "user" });
		client.emit("message:created", { thread_id: "t-2", role: "tool_call" });
		await tick();
		expect(h.inputs.length).toBe(1);
		client.emit("message:created", { thread_id: "t-1", role: "tool_call" });
		await tick();
		expect(h.inputs).toEqual([]);
	});

	it("clears when the thread goes idle and on thread switch", async () => {
		const client = createMockClient();
		const h = renderHook(client, "t-1");
		await tick();
		chunk(client, "t-1", { type: "tool_use_start", id: "c1", name: "bash" });
		await tick();
		client.emit("thread:status", { thread_id: "t-1", active: true });
		await tick();
		expect(h.inputs.length).toBe(1);
		client.emit("thread:status", { thread_id: "t-1", active: false });
		await tick();
		expect(h.inputs).toEqual([]);

		chunk(client, "t-1", { type: "tool_use_start", id: "c2", name: "bash" });
		await tick();
		expect(h.inputs.length).toBe(1);
		h.switchTo("t-2");
		await tick();
		expect(h.inputs).toEqual([]);
		chunk(client, "t-1", { type: "tool_use_start", id: "c3", name: "bash" });
		await tick();
		expect(h.inputs).toEqual([]);
	});

	it("unsubscribes on unmount", async () => {
		const client = createMockClient();
		const h = renderHook(client, "t-1");
		await tick();
		expect(client.count("stream:chunk")).toBe(1);
		h.unmount();
		expect(client.count("stream:chunk")).toBe(0);
		expect(client.count("message:created")).toBe(0);
		expect(client.count("thread:status")).toBe(0);
	});
});

describe("StreamingToolInputCard", () => {
	it("shows the tool name and unescaped key/value previews", () => {
		const { lastFrame, unmount } = render(
			React.createElement(StreamingToolInputCard, {
				input: {
					id: "c1",
					name: "bash",
					partialArgs: '{"command":"echo \\"hi\\"\\nls -la","timeout":30',
					done: false,
				},
				terminalColumns: 80,
			}),
		);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: strips SGR from the muted chrome (#626)
		const frame = (lastFrame() ?? "").replace(/\u001B\[[0-9;]*m/g, "");
		expect(frame).toContain("writing arguments");
		expect(frame).toContain('command: echo "hi" ⏎ ls -la');
		expect(frame).toContain("timeout: 30");
		expect(frame).not.toContain('"command"');
		unmount();
	});

	it("marks a finished call as ready and keeps the tail of long values", () => {
		const { lastFrame, unmount } = render(
			React.createElement(StreamingToolInputCard, {
				input: {
					id: "c1",
					name: "boundless_write",
					partialArgs: `{"content":"${"a".repeat(200)}END"}`,
					done: true,
				},
				terminalColumns: 40,
			}),
		);
		const frame = lastFrame() ?? "";
		expect(frame).toContain("ready");
		expect(frame).toContain("END");
		expect(frame).toContain("…");
		unmount();
	});

	it("strips ANSI/OSC escapes from the tool name and argument keys", () => {
		const { lastFrame, unmount } = render(
			React.createElement(StreamingToolInputCard, {
				input: {
					id: "c1",
					name: "evil\u001b[2J\u001b]0;pwned\u0007tool",
					partialArgs: '{"k\\u001b[31mey\\u001b]8;;http://x\\u0007":"v"}',
					done: false,
				},
				terminalColumns: 80,
			}),
		);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: strips SGR from the muted chrome (#626)
		const frame = (lastFrame() ?? "").replace(/\u001B\[[0-9;]*m/g, "");
		const raw = lastFrame() ?? "";
		expect(frame).toContain("eviltool");
		expect(frame).toContain("key: v");
		expect(raw).not.toContain("\u001b[2J");
		expect(raw).not.toContain("\u001b[31m");
		expect(raw).not.toContain("\u001b]");
		expect(frame).not.toContain("pwned");
		expect(frame).not.toContain("http://x");
		unmount();
	});
});

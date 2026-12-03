import { describe, expect, it, vi } from "bun:test";
import { render } from "ink-testing-library";
import React from "react";
import { emitFullscreenMouse, parseSgrMouse } from "../tui/util/fullscreen";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";
import { messageFixture as msg, toolCall } from "./tui-message-fixtures";

const tick = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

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

describe("ChatView --fullscreen", () => {
	it("follows the bottom of a long transcript inside the viewport", async () => {
		const { lastFrame, unmount } = render(
			React.createElement(ChatView, makeProps({ fullscreen: true, messages: manyMessages })),
		);
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toContain("message number 29");
		expect(frame).not.toContain("message number 0\n");
		expect(frame).not.toMatch(/more lines? · End/);
		unmount();
	});

	it("scrolls up on a wheel tick without leaking the report into the input", async () => {
		const { lastFrame, stdin, unmount } = render(
			React.createElement(ChatView, makeProps({ fullscreen: true, messages: manyMessages })),
		);
		await tick();
		// Wheel reports reach ChatView through the stdin proxy's emitter; a raw
		// report on Ink's stdin must still never land in the draft.
		for (let i = 0; i < 3; i++) {
			emitFullscreenMouse(parseSgrMouse("\u001B[<64;5;5M") ?? []);
			stdin.write("\u001B[<64;5;5M");
			await tick(20);
		}
		stdin.write("hi");
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toMatch(/↓ \d+ more lines? · End or Alt\+G to follow/);
		expect(frame).toContain("hi");
		expect(frame).not.toContain("[<64");
		expect(frame).not.toContain("5;5M");
		// End re-follows the bottom.
		stdin.write("\u001B[F");
		await tick();
		expect(lastFrame() ?? "").not.toMatch(/more lines? · End/);
		unmount();
	});

	it("PgUp scrolls and plain typing still edits the draft", async () => {
		const { lastFrame, stdin, unmount } = render(
			React.createElement(ChatView, makeProps({ fullscreen: true, messages: manyMessages })),
		);
		await tick();
		stdin.write("\u001B[5~");
		await tick();
		stdin.write("gG");
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toMatch(/more lines? · End/);
		expect(frame).toContain("gG");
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
				makeProps({ fullscreen: true, client, messages: [call, later], isProcessing: true }),
			),
		);
		await tick();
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
		await tick();
		const frame = lastFrame() ?? "";
		const card = frame.indexOf('{"inline":true}');
		const laterAt = frame.indexOf("LATER-AGENT-TEXT");
		expect(card).toBeGreaterThan(-1);
		expect(laterAt).toBeGreaterThan(card);
		unmount();
	});

	it("leaves the default transcript on <Static> with no viewport chrome", async () => {
		const { lastFrame, stdin, unmount } = render(
			React.createElement(ChatView, makeProps({ messages: manyMessages })),
		);
		await tick();
		stdin.write("\u001B[5~");
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toContain("message number 0");
		expect(frame).not.toMatch(/more lines? · End/);
		unmount();
	});
});

import { describe, expect, it, vi } from "bun:test";
import { Box } from "ink";
import { render } from "ink-testing-library";
import React from "react";
import { ElicitationQueue } from "../mcp/elicitation";
import { ElicitationPrompt, useElicitationCurrent } from "../tui/components/ElicitationPrompt";
import { ChatView, type ChatViewProps } from "../tui/views/ChatView";

/**
 * #525: while an MCP elicitation prompt is open, every keystroke belongs to
 * the prompt. ChatView renders alongside it (as in App) but must not receive
 * the typed answer, submit it on Enter, or act on Esc.
 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 60));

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
		isProcessing: true,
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

/** Mirrors App's wiring: the prompt above ChatView, focus gated on the queue head. */
function Harness({ queue, props }: { queue: ElicitationQueue; props: ChatViewProps }) {
	const open = useElicitationCurrent(queue) !== null;
	return React.createElement(
		Box,
		{ flexDirection: "column" },
		React.createElement(ElicitationPrompt, { queue }),
		React.createElement(ChatView, { ...props, inputCaptured: open }),
	);
}

async function type(stdin: { write: (s: string) => void }, text: string): Promise<void> {
	for (const ch of text) {
		stdin.write(ch);
		await tick();
	}
}

describe("ElicitationPrompt + ChatView focus", () => {
	it("captures typing and Enter exclusively in the prompt", async () => {
		const queue = new ElicitationQueue();
		const onSendMessage = vi.fn();
		const onClear = vi.fn();
		const { stdin, lastFrame } = render(
			React.createElement(Harness, { queue, props: makeProps({ onSendMessage, onClear }) }),
		);
		await tick();
		const answer = queue.handle({
			serverName: "srv",
			params: {
				mode: "form",
				message: "Configure",
				requestedSchema: {
					type: "object",
					properties: { name: { type: "string", title: "Name" } },
					required: ["name"],
				},
			},
		});
		await tick();
		await type(stdin, "zephyr");
		const frame = lastFrame() ?? "";
		expect(frame).toContain("> zephyr");
		// The answer appears once (the prompt buffer), never in the composer.
		expect(frame.split("zephyr").length - 1).toBe(1);
		stdin.write("\r");
		expect(await answer).toEqual({ action: "accept", content: { name: "zephyr" } });
		await tick();
		expect(onSendMessage).not.toHaveBeenCalled();
		expect(lastFrame() ?? "").not.toContain("zephyr");

		// With the prompt closed, ChatView owns the keyboard again.
		await type(stdin, "hi");
		stdin.write("\r");
		await tick();
		expect(onSendMessage).toHaveBeenCalledTimes(1);
		expect(onSendMessage.mock.calls[0][0]).toBe("hi");
		expect(onClear).not.toHaveBeenCalled();
	});

	it("routes Esc to the prompt's cancel without touching the composer draft", async () => {
		const queue = new ElicitationQueue();
		const onSendMessage = vi.fn();
		const { stdin, lastFrame } = render(
			React.createElement(Harness, { queue, props: makeProps({ onSendMessage }) }),
		);
		await tick();
		await type(stdin, "draft");
		expect(lastFrame() ?? "").toContain("draft");
		const answer = queue.handle({
			serverName: "srv",
			params: { mode: "url", message: "Sign in", url: "https://example.com/x", elicitationId: "e" },
		});
		await tick();
		stdin.write("\x1b");
		await new Promise((r) => setTimeout(r, 100));
		expect(await answer).toEqual({ action: "cancel" });
		await tick();
		// Esc in the composer clears the draft; it must not have reached it.
		expect(lastFrame() ?? "").toContain("draft");
		expect(onSendMessage).not.toHaveBeenCalled();
	});
});

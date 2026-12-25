import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import { cleanup, render } from "ink-testing-library";
import React from "react";
import { ChatView } from "../tui/views/ChatView";
import { PickerView } from "../tui/views/PickerView";
import { stripAnsi } from "./ink-terminal-harness";

async function waitForFrame(
	lastFrame: () => string | undefined,
	expected: string | RegExp,
): Promise<string> {
	let frame = "";
	await expect
		.poll(
			() => {
				frame = stripAnsi(lastFrame() ?? "");
				return frame;
			},
			{ timeout: 3000 },
		)
		.toMatch(expected);
	return frame;
}

const INPUT_PLACEHOLDER = "Enter message or /help";

async function submitCommand(view: ReturnType<typeof render>, command: "/help" | "/clear") {
	await waitForFrame(view.lastFrame, INPUT_PLACEHOLDER);
	view.stdin.write(command);
	// Wait for the command in the input box, not the /help hint in the footer.
	await waitForFrame(view.lastFrame, new RegExp(`^│ ❯ +${command} +│$`, "m"));
	view.stdin.write("\r");
}

describe("TUI Views", () => {
	let mockClient: BoundClient;

	afterEach(cleanup);

	beforeEach(() => {
		mockClient = {
			listThreads: vi.fn().mockResolvedValue([
				{ id: "thread-1", title: "Thread 1" },
				{ id: "thread-2", title: "Thread 2" },
			]),
			listModels: vi.fn().mockResolvedValue({
				models: [
					{ id: "gpt-4", provider: "openai", host: "localhost", via: "local", status: "online" },
					{
						id: "claude-opus",
						provider: "anthropic",
						host: "localhost",
						via: "local",
						status: "online",
					},
				],
				default: "gpt-4",
			}),
		} as unknown as BoundClient;
	});

	describe("ChatView", () => {
		it("should render message history", async () => {
			const { lastFrame } = render(
				React.createElement(ChatView, {
					client: mockClient,
					threadId: "thread-1",
					model: "gpt-4",
					connectionState: "connected",
					cwd: "/tmp/work",
					messages: [
						{
							id: "msg-1",
							role: "user",
							content: "Hello",
							threadId: "thread-1",
							createdAt: new Date(),
						},
						{
							id: "msg-2",
							role: "assistant",
							content: "Hi there",
							threadId: "thread-1",
							createdAt: new Date(),
						},
					],
					inFlightTools: new Map(),
					mcpServerCount: 2,
					bannerMessage: null,
					bannerType: null,
					onModelChange: vi.fn(),
					onAttachThread: vi.fn(),
					onMcpView: vi.fn(),
					onBannerDismiss: vi.fn(),
					onSendMessage: vi.fn(),
				}),
			);

			const output = await waitForFrame(lastFrame, /Hello[\s\S]*Hi there/);
			expect(output).toContain("you");
			expect(output).toContain("Hello");
			expect(output).toContain("agent");
			expect(output).toContain("Hi there");
		});

		it("should display banner message when present", () => {
			const { lastFrame } = render(
				React.createElement(ChatView, {
					client: mockClient,
					threadId: "thread-1",
					model: "gpt-4",
					connectionState: "connected",
					cwd: "/tmp/work",
					messages: [],
					inFlightTools: new Map(),
					mcpServerCount: 0,
					bannerMessage: "MCP server failed",
					bannerType: "error",
					onModelChange: vi.fn(),
					onAttachThread: vi.fn(),
					onMcpView: vi.fn(),
					onBannerDismiss: vi.fn(),
					onSendMessage: vi.fn(),
				}),
			);

			const output = lastFrame();
			expect(output).toContain("MCP server failed");
		});

		it("should render with in-flight tools", async () => {
			const { lastFrame } = render(
				React.createElement(ChatView, {
					client: mockClient,
					threadId: "abc123",
					model: "claude-opus",
					connectionState: "connected",
					cwd: "/tmp/work",
					messages: [],
					inFlightTools: new Map([
						[
							"call-1",
							{
								toolName: "boundless_bash",
								startTime: Date.now(),
								stdout: "$ echo hello\nhello",
							},
						],
					]),
					mcpServerCount: 1,
					bannerMessage: null,
					bannerType: null,
					onModelChange: vi.fn(),
					onAttachThread: vi.fn(),
					onMcpView: vi.fn(),
					onBannerDismiss: vi.fn(),
					onSendMessage: vi.fn(),
				}),
			);

			const output = await waitForFrame(lastFrame, "$ echo hello");
			// Check that tool card is rendered with stripped prefix
			expect(output).toContain("bash");
			expect(output).not.toContain("boundless_bash");
			expect(output).toBeDefined();
		});

		it("should show status bar with thread and model info", () => {
			const { lastFrame } = render(
				React.createElement(ChatView, {
					client: mockClient,
					threadId: "thread-long-id-1234567890",
					model: "gpt-4-turbo",
					connectionState: "connected",
					cwd: "/tmp/work",
					messages: [],
					inFlightTools: new Map(),
					mcpServerCount: 3,
					bannerMessage: null,
					bannerType: null,
					onModelChange: vi.fn(),
					onAttachThread: vi.fn(),
					onMcpView: vi.fn(),
					onBannerDismiss: vi.fn(),
					onSendMessage: vi.fn(),
				}),
			);

			const output = lastFrame();
			expect(output).toContain("gpt-4");
			// StatusBar uses dot separators, not verbose labels
			expect(output).toContain("·");
			expect(output).toContain("●");
		});
	});

	describe("PickerView", () => {
		it("should render thread picker title", async () => {
			const { lastFrame } = render(
				React.createElement(PickerView, {
					mode: "thread",
					client: mockClient,
					onSelect: vi.fn(),
					onCancel: vi.fn(),
				}),
			);

			const output = await waitForFrame(lastFrame, "Select Thread");
			expect(output).toContain("Select Thread");
		});

		it("should render model picker title", async () => {
			const { lastFrame } = render(
				React.createElement(PickerView, {
					mode: "model",
					client: mockClient,
					onSelect: vi.fn(),
					onCancel: vi.fn(),
				}),
			);

			const output = await waitForFrame(lastFrame, "Select Model");
			expect(output).toContain("Select Model");
		});

		it("should handle null client gracefully", async () => {
			const { lastFrame } = render(
				React.createElement(PickerView, {
					mode: "thread",
					client: null,
					onSelect: vi.fn(),
					onCancel: vi.fn(),
				}),
			);

			const output = await waitForFrame(lastFrame, "Client not connected");
			expect(output).toBeDefined();
		});

		it("should load thread list items", async () => {
			const { lastFrame } = render(
				React.createElement(PickerView, {
					mode: "thread",
					client: mockClient,
					onSelect: vi.fn(),
					onCancel: vi.fn(),
				}),
			);

			const output = await waitForFrame(lastFrame, "Thread 1");
			expect(output).toMatch(/Select Thread|Loading/);
		});

		it("should load model list items", async () => {
			const { lastFrame } = render(
				React.createElement(PickerView, {
					mode: "model",
					client: mockClient,
					onSelect: vi.fn(),
					onCancel: vi.fn(),
				}),
			);

			const output = await waitForFrame(lastFrame, "gpt-4");
			// Either loading message or Select Model title
			expect(output).toMatch(/Select Model|Loading/);
		});

		it("shows (active) marker next to the currently-configured model", async () => {
			const { lastFrame } = render(
				React.createElement(PickerView, {
					mode: "model",
					client: mockClient,
					onSelect: vi.fn(),
					onCancel: vi.fn(),
					currentValue: "claude-opus",
				}),
			);

			const output = await waitForFrame(lastFrame, "claude-opus (active)");
			expect(output).toContain("(active)");
			// The active model name must still appear alongside the marker
			expect(output).toContain("claude-opus");
		});

		it("does not show (active) marker when no currentValue is provided", async () => {
			const { lastFrame } = render(
				React.createElement(PickerView, {
					mode: "model",
					client: mockClient,
					onSelect: vi.fn(),
					onCancel: vi.fn(),
				}),
			);

			const output = await waitForFrame(lastFrame, "claude-opus");
			expect(output).not.toContain("(active)");
		});
	});

	describe("TUI Commands", () => {
		it("/help displays available slash commands", async () => {
			const view = render(
				React.createElement(ChatView, {
					client: mockClient,
					threadId: "thread-1",
					model: "gpt-4",
					connectionState: "connected",
					cwd: "/tmp/work",
					messages: [],
					inFlightTools: new Map(),
					mcpServerCount: 0,
					bannerMessage: null,
					bannerType: null,
					onModelChange: vi.fn(),
					onAttachThread: vi.fn(),
					onMcpView: vi.fn(),
					onClear: vi.fn(),
					onBannerDismiss: vi.fn(),
					onSendMessage: vi.fn(),
				}),
			);

			await submitCommand(view, "/help");
			const output = await waitForFrame(view.lastFrame, /Available commands:[\s\S]*\/clear/);
			expect(output).toContain("/model");
			expect(output).toContain("/attach");
			expect(output).toContain("/mcp");
			expect(output).toContain("/clear");
			expect(output).toContain("/help");
		});

		it("/help does not send a message to the server", async () => {
			const onSendMessage = vi.fn();
			const view = render(
				React.createElement(ChatView, {
					client: mockClient,
					threadId: "thread-1",
					model: "gpt-4",
					connectionState: "connected",
					cwd: "/tmp/work",
					messages: [],
					inFlightTools: new Map(),
					mcpServerCount: 0,
					bannerMessage: null,
					bannerType: null,
					onModelChange: vi.fn(),
					onAttachThread: vi.fn(),
					onMcpView: vi.fn(),
					onClear: vi.fn(),
					onBannerDismiss: vi.fn(),
					onSendMessage,
				}),
			);

			await submitCommand(view, "/help");
			await waitForFrame(view.lastFrame, "Available commands:");

			expect(onSendMessage).not.toHaveBeenCalled();
		});

		it("/clear calls onClear callback", async () => {
			const onClear = vi.fn();
			const view = render(
				React.createElement(ChatView, {
					client: mockClient,
					threadId: "thread-1",
					model: "gpt-4",
					connectionState: "connected",
					cwd: "/tmp/work",
					messages: [],
					inFlightTools: new Map(),
					mcpServerCount: 0,
					bannerMessage: null,
					bannerType: null,
					onModelChange: vi.fn(),
					onAttachThread: vi.fn(),
					onMcpView: vi.fn(),
					onClear,
					onBannerDismiss: vi.fn(),
					onSendMessage: vi.fn(),
				}),
			);

			await submitCommand(view, "/clear");
			await waitForFrame(view.lastFrame, INPUT_PLACEHOLDER);

			expect(onClear).toHaveBeenCalledTimes(1);
		});

		it("/clear does not send a message to the server", async () => {
			const onSendMessage = vi.fn();
			const onClear = vi.fn();
			const view = render(
				React.createElement(ChatView, {
					client: mockClient,
					threadId: "thread-1",
					model: "gpt-4",
					connectionState: "connected",
					cwd: "/tmp/work",
					messages: [],
					inFlightTools: new Map(),
					mcpServerCount: 0,
					bannerMessage: null,
					bannerType: null,
					onModelChange: vi.fn(),
					onAttachThread: vi.fn(),
					onMcpView: vi.fn(),
					onClear,
					onBannerDismiss: vi.fn(),
					onSendMessage,
				}),
			);

			await submitCommand(view, "/clear");
			await waitForFrame(view.lastFrame, INPUT_PLACEHOLDER);
			expect(onClear).toHaveBeenCalledTimes(1);

			expect(onSendMessage).not.toHaveBeenCalled();
		});
	});
});

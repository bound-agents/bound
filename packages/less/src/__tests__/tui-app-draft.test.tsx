import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import { render } from "ink-testing-library";
import React from "react";
import type { McpServerManager } from "../mcp/manager";
import { App } from "../tui/App";

const tick = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

/** #541: a boundless launched without --attach creates no thread until the first send. */
describe("App draft session (#541)", () => {
	let mockClient: BoundClient;
	let mockMcpManager: McpServerManager;
	let createThreadResolvers: Array<(thread: { id: string; title: null }) => void>;
	const mockLogger = { info: vi.fn(), error: vi.fn() };

	beforeEach(() => {
		createThreadResolvers = [];
		mockClient = {
			listThreads: vi.fn().mockResolvedValue([]),
			listModels: vi.fn().mockResolvedValue({ models: [], default: "" }),
			subscribe: vi.fn(),
			unsubscribe: vi.fn(),
			getThread: vi.fn().mockResolvedValue({ id: "t-new", title: null }),
			createThread: vi.fn(
				() =>
					new Promise((resolve) => {
						createThreadResolvers.push(resolve);
					}),
			),
			on: vi.fn().mockReturnValue(() => {}),
			off: vi.fn(),
			onToolCall: vi.fn(),
			sendMessage: vi.fn().mockResolvedValue(undefined),
			connectionState: "connected",
		} as unknown as BoundClient;
		mockMcpManager = {
			getServerStates: vi.fn().mockReturnValue(new Map()),
			getRunningTools: vi.fn().mockReturnValue(new Map()),
			ensureAllEnabled: vi.fn(),
		} as unknown as McpServerManager;
	});

	function renderDraft(overrides: Record<string, unknown> = {}) {
		const acquireLock = vi.fn();
		const rememberLocalSession = vi.fn();
		const onActiveThreadChange = vi.fn();
		const view = render(
			React.createElement(App, {
				client: mockClient,
				threadId: null,
				configDir: "/config",
				cwd: "/work",
				hostname: "localhost",
				mcpManager: mockMcpManager,
				mcpConfigs: [],
				logger: mockLogger as never,
				initialMessages: [],
				model: "gpt-4",
				toolHandlers: new Map(),
				onActiveThreadChange,
				materializeDeps: { acquireLock, rememberLocalSession },
				...overrides,
			}),
		);
		return { ...view, acquireLock, rememberLocalSession, onActiveThreadChange };
	}

	it("renders without creating, subscribing to, or fetching a thread", async () => {
		const { lastFrame } = renderDraft();
		await tick();
		expect(lastFrame()).toBeDefined();
		expect(mockClient.createThread).not.toHaveBeenCalled();
		expect(mockClient.subscribe).not.toHaveBeenCalled();
		expect(mockClient.getThread).not.toHaveBeenCalled();
	});

	it("non-thread commands work in draft: /model opens the picker without a thread", async () => {
		const { lastFrame, stdin } = renderDraft();
		await tick();
		stdin.write("/model");
		await tick();
		stdin.write("\r");
		await tick();
		expect(lastFrame() ?? "").toContain("Select Model");
		expect(mockClient.createThread).not.toHaveBeenCalled();
	});

	it("materializes on first send: create (boundless), lock, register, subscribe, then send", async () => {
		const { stdin, acquireLock, rememberLocalSession, onActiveThreadChange } = renderDraft();
		await tick();
		stdin.write("hello");
		await tick();
		stdin.write("\r");
		await tick();
		expect(mockClient.createThread).toHaveBeenCalledTimes(1);
		expect(mockClient.createThread).toHaveBeenCalledWith({ interface: "boundless" });
		expect(mockClient.sendMessage).not.toHaveBeenCalled();

		createThreadResolvers[0]?.({ id: "t-new", title: null });
		await tick();
		expect(acquireLock).toHaveBeenCalledWith("/config", "t-new", "/work");
		expect(rememberLocalSession).toHaveBeenCalledWith("/config", "t-new", "/work");
		expect(mockClient.subscribe).toHaveBeenCalledWith("t-new");
		expect(mockClient.sendMessage).toHaveBeenCalledWith("t-new", "hello", { modelId: "gpt-4" });
		expect(onActiveThreadChange).toHaveBeenCalledWith("t-new");
	});

	it("a double submit during creation makes one thread and sends both messages to it", async () => {
		const { stdin } = renderDraft();
		await tick();
		stdin.write("one");
		await tick();
		stdin.write("\r");
		await tick();
		stdin.write("two");
		await tick();
		stdin.write("\r");
		await tick();
		expect(mockClient.createThread).toHaveBeenCalledTimes(1);

		createThreadResolvers[0]?.({ id: "t-new", title: null });
		await tick();
		expect(mockClient.sendMessage).toHaveBeenCalledTimes(2);
		const targets = (mockClient.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map(
			(call) => call[0],
		);
		expect(targets).toEqual(["t-new", "t-new"]);
	});

	it("a failed creation stays in draft and the next send retries", async () => {
		let attempt = 0;
		(mockClient as unknown as { createThread: unknown }).createThread = vi.fn(async () => {
			attempt++;
			if (attempt === 1) throw new Error("daemon down");
			return { id: "t-retry", title: null };
		});
		const { stdin, lastFrame } = renderDraft();
		await tick();
		stdin.write("first");
		await tick();
		stdin.write("\r");
		await tick();
		expect(lastFrame() ?? "").toContain("daemon down");
		expect(mockClient.subscribe).not.toHaveBeenCalled();
		expect(mockClient.sendMessage).not.toHaveBeenCalled();

		// The error banner captures input until dismissed.
		stdin.write("x");
		await tick();
		stdin.write("second");
		await tick();
		stdin.write("\r");
		await tick();
		expect(mockClient.subscribe).toHaveBeenCalledWith("t-retry");
		expect(mockClient.sendMessage).toHaveBeenCalledWith("t-retry", "second", { modelId: "gpt-4" });
	});
});

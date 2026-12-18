import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import { render } from "ink-testing-library";
import React, { act } from "react";
import type { McpServerManager } from "../mcp/manager";
import { App } from "../tui/App";
import { stripAnsi } from "./ink-terminal-harness";

const PROMPT = "Enter message or /help";

async function expectState(ready: () => boolean, label: string) {
	const deadline = performance.now() + 2000;
	while (!ready() && performance.now() < deadline) await Bun.sleep(5);
	if (!ready()) throw new Error(`Did not observe ${label}`);
}

async function expectFrame(lastFrame: () => string | undefined, text: string) {
	await expectState(() => stripAnsi(lastFrame() ?? "").includes(text), `frame with ${text}`);
}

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
		await expectFrame(lastFrame, PROMPT);
		expect(lastFrame()).toBeDefined();
		expect(mockClient.createThread).not.toHaveBeenCalled();
		expect(mockClient.subscribe).not.toHaveBeenCalled();
		expect(mockClient.getThread).not.toHaveBeenCalled();
	});

	it("non-thread commands work in draft: /model opens the picker without a thread", async () => {
		const { lastFrame, stdin } = renderDraft();
		await expectFrame(lastFrame, PROMPT);
		stdin.write("/model");
		await expectFrame(lastFrame, "/model");
		stdin.write("\r");
		await expectFrame(lastFrame, "Select Model");
		expect(lastFrame() ?? "").toContain("Select Model");
		expect(mockClient.createThread).not.toHaveBeenCalled();
	});

	it("materializes on first send: create (boundless), lock, register, subscribe, then send", async () => {
		const { lastFrame, stdin, acquireLock, rememberLocalSession, onActiveThreadChange } =
			renderDraft();
		await expectFrame(lastFrame, PROMPT);
		stdin.write("hello");
		await expectFrame(lastFrame, "hello");
		stdin.write("\r");
		await expectState(() => createThreadResolvers.length > 0, "createThread request");
		expect(mockClient.createThread).toHaveBeenCalledTimes(1);
		expect(mockClient.createThread).toHaveBeenCalledWith({ interface: "boundless" });
		expect(mockClient.sendMessage).not.toHaveBeenCalled();

		createThreadResolvers[0]?.({ id: "t-new", title: null });
		await expectState(
			() => onActiveThreadChange.mock.calls.some(([id]) => id === "t-new"),
			"active-thread change to t-new",
		);
		expect(acquireLock).toHaveBeenCalledWith("/config", "t-new", "/work");
		expect(rememberLocalSession).toHaveBeenCalledWith("/config", "t-new", "/work");
		expect(mockClient.subscribe).toHaveBeenCalledWith("t-new");
		expect(mockClient.sendMessage).toHaveBeenCalledWith("t-new", "hello", { modelId: "gpt-4" });
		expect(onActiveThreadChange).toHaveBeenCalledWith("t-new");
	});

	it("a double submit during creation makes one thread and sends both messages to it", async () => {
		const { stdin, lastFrame } = renderDraft();
		await expectFrame(lastFrame, PROMPT);
		stdin.write("one");
		await expectFrame(lastFrame, "one");
		stdin.write("\r");
		await expectState(() => createThreadResolvers.length > 0, "createThread request");
		stdin.write("two");
		await expectFrame(lastFrame, "two");
		stdin.write("\r");
		await expectFrame(lastFrame, PROMPT);
		expect(mockClient.createThread).toHaveBeenCalledTimes(1);

		createThreadResolvers[0]?.({ id: "t-new", title: null });
		await expectState(
			() => (mockClient.sendMessage as ReturnType<typeof vi.fn>).mock.calls.length >= 2,
			"both sends",
		);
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
		await expectFrame(lastFrame, PROMPT);
		stdin.write("first");
		await expectFrame(lastFrame, "first");
		// Flush the banner's passive useInput effect as well as the frame.
		const reactTest = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
		const previous = reactTest.IS_REACT_ACT_ENVIRONMENT;
		reactTest.IS_REACT_ACT_ENVIRONMENT = true;
		try {
			await act(async () => {
				stdin.write("\r");
			});
		} finally {
			if (previous === undefined) delete reactTest.IS_REACT_ACT_ENVIRONMENT;
			else reactTest.IS_REACT_ACT_ENVIRONMENT = previous;
		}
		await expectFrame(lastFrame, "daemon down");
		expect(lastFrame() ?? "").toContain("daemon down");
		expect(mockClient.subscribe).not.toHaveBeenCalled();
		expect(mockClient.sendMessage).not.toHaveBeenCalled();

		// The error banner captures input until dismissed.
		stdin.write("x");
		await expectState(() => !(lastFrame() ?? "").includes("daemon down"), "dismissed banner");
		stdin.write("second");
		await expectFrame(lastFrame, "second");
		stdin.write("\r");
		await expectState(
			() => (mockClient.sendMessage as ReturnType<typeof vi.fn>).mock.calls.length > 0,
			"retry send",
		);
		expect(mockClient.subscribe).toHaveBeenCalledWith("t-retry");
		expect(mockClient.sendMessage).toHaveBeenCalledWith("t-retry", "second", { modelId: "gpt-4" });
	});
});

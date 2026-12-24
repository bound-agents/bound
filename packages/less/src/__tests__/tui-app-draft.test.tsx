import { beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import { render } from "ink-testing-library";
import React, { act } from "react";
import type { McpServerManager } from "../mcp/manager";
import { App } from "../tui/App";
import * as clipboardImage from "../tui/util/clipboard-image";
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
			sendMessage: vi.fn().mockReturnValue(true),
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

	it.each(["existing", "draft"] as const)(
		"keeps text and staged images after a refused send (%s thread), then sends once on retry",
		async (mode) => {
			const isDraft = mode === "draft";
			const png = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l4sAAAAASUVORK5CYII=",
				"base64",
			);
			const paste = spyOn(clipboardImage, "readClipboardImage").mockResolvedValue({
				bytes: png,
				mediaType: "image/png",
			});
			const send = mockClient.sendMessage as ReturnType<typeof vi.fn>;
			send.mockReturnValueOnce(false);
			const { stdin, lastFrame, unmount } = renderDraft({ threadId: isDraft ? null : "t-new" });
			try {
				await expectFrame(lastFrame, PROMPT);
				stdin.write("\x16");
				await expectFrame(lastFrame, "1 image staged");
				stdin.write("unsent draft");
				await expectFrame(lastFrame, "unsent draft");
				stdin.write("\r");
				if (isDraft) {
					await expectState(() => createThreadResolvers.length > 0, "createThread request");
					stdin.write("more text");
					await expectFrame(lastFrame, "more text");
					stdin.write("\x16");
					await expectFrame(lastFrame, "2 images staged");
					stdin.write("\r"); // A second Enter must not queue a send during creation.
					createThreadResolvers[0]?.({ id: "t-new", title: null });
				}

				await expectFrame(lastFrame, "Not connected");
				const caption = isDraft ? "unsent draft more text" : "unsent draft";
				await expectFrame(lastFrame, caption);
				await expectFrame(lastFrame, isDraft ? "2 images staged" : "1 image staged");
				expect(stripAnsi(lastFrame() ?? "")).not.toContain("sending…");
				expect(send).toHaveBeenCalledTimes(1);
				const image = expect.objectContaining({
					type: "image",
					source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
				});
				expect(send).toHaveBeenNthCalledWith(
					1,
					"t-new",
					[{ type: "text", text: "unsent draft" }, image],
					{ modelId: "gpt-4" },
				);

				stdin.write("x");
				await expectState(() => !(lastFrame() ?? "").includes("Not connected"), "dismissed banner");
				stdin.write("\r");
				await expectFrame(lastFrame, PROMPT);
				expect(lastFrame() ?? "").not.toContain("images staged");
				expect(lastFrame() ?? "").not.toContain("image staged");
				expect(send).toHaveBeenCalledTimes(2);
				expect(send).toHaveBeenNthCalledWith(
					2,
					"t-new",
					[{ type: "text", text: caption }, image, ...(isDraft ? [image] : [])],
					{ modelId: "gpt-4" },
				);
				expect(mockClient.createThread).toHaveBeenCalledTimes(isDraft ? 1 : 0);
			} finally {
				unmount();
				paste.mockRestore();
			}
		},
	);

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
		await expectFrame(lastFrame, "first");
		stdin.write("\r");
		await expectState(
			() => (mockClient.sendMessage as ReturnType<typeof vi.fn>).mock.calls.length > 0,
			"retry send",
		);
		expect(mockClient.subscribe).toHaveBeenCalledWith("t-retry");
		expect(mockClient.sendMessage).toHaveBeenCalledWith("t-retry", "first", { modelId: "gpt-4" });
	});
});

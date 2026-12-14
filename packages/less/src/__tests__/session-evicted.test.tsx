import { afterEach, describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import { render } from "ink-testing-library";
import React from "react";
import type { McpServerManager } from "../mcp/manager";
import { App } from "../tui/App";

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

// #695: the daemon evicts a tool-bearing session when a newer client with the
// same satellite ref attaches to the thread. The evicted client must not look
// like a healthy idle client.
describe("App session:evicted (#695)", () => {
	const listeners = new Map<string, Array<(data: unknown) => void>>();
	const emit = (event: string, data: unknown) => {
		for (const h of listeners.get(event) ?? []) h(data);
	};

	afterEach(() => {
		listeners.clear();
		vi.clearAllMocks();
	});

	function renderApp(threads: Array<{ id: string; title: string }> = []) {
		const client = {
			listThreads: vi.fn().mockResolvedValue(threads),
			listModels: vi.fn().mockResolvedValue({ models: [], default: "" }),
			subscribe: vi.fn(),
			on: vi.fn((event: string, handler: (data: unknown) => void) => {
				listeners.set(event, [...(listeners.get(event) ?? []), handler]);
			}),
			off: vi.fn((event: string, handler: (data: unknown) => void) => {
				listeners.set(
					event,
					(listeners.get(event) ?? []).filter((h) => h !== handler),
				);
			}),
			onToolCall: vi.fn(),
			getThread: vi.fn().mockResolvedValue({ id: "thread-123", title: "T" }),
			sendMessage: vi.fn().mockResolvedValue(undefined),
			connectionState: "connected",
		} as unknown as BoundClient;
		const mcpManager = {
			getServerStates: vi.fn().mockReturnValue(new Map()),
			getRunningTools: vi.fn().mockReturnValue(new Map()),
			ensureAllEnabled: vi.fn(),
		} as unknown as McpServerManager;
		return {
			client,
			...render(
				React.createElement(App, {
					client,
					threadId: "thread-123",
					configDir: "/tmp",
					cwd: "/home/user",
					commitHash: "abc1234",
					hostname: "localhost",
					mcpManager,
					mcpConfigs: [],
					logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } as never,
					initialMessages: [],
					model: "gpt-4",
					toolHandlers: new Map(),
					shell: { kind: "bash", command: "/bin/bash" } as never,
					sandbox: { enabled: false, writablePaths: [], network: "open" } as never,
				}),
			),
		};
	}

	async function waitForFrame(
		r: { lastFrame: () => string | undefined },
		predicate: (frame: string) => boolean,
	): Promise<string> {
		const deadline = Date.now() + 3000;
		while (Date.now() < deadline) {
			const frame = r.lastFrame() ?? "";
			if (predicate(frame)) return frame;
			await tick(40);
		}
		return r.lastFrame() ?? "";
	}

	it("/attach on the evicted thread resubscribes and clears the banner", async () => {
		const r = renderApp([{ id: "thread-123", title: "Current" }]);
		await tick();
		const subscribe = r.client.subscribe as unknown as { mock: { calls: unknown[][] } };
		const before = subscribe.mock.calls.length;
		emit("session:evicted", {
			type: "session:evicted",
			thread_id: "thread-123",
			reason: "superseded_by_new_tool_session",
		});
		await waitForFrame(r, (f) => f.includes("another boundless session"));

		// A banner captures input until dismissed with x; then run /attach. The
		// banner text names /attach, so wait for the input to settle instead.
		r.stdin.write("x");
		await waitForFrame(r, (f) => !f.includes("another boundless session"));
		r.stdin.write("/attach");
		await waitForFrame(r, (f) => f.includes("/attach"));
		r.stdin.write("\r");
		await waitForFrame(r, (f) => f.includes("Select Thread") && f.includes("Current"));
		await tick(40);
		r.stdin.write("\r");
		const frame = await waitForFrame(r, (f) => !f.includes("Select Thread"));

		expect(subscribe.mock.calls.slice(before)).toEqual([["thread-123"]]);
		expect(frame).not.toContain("another boundless session");
		// A second re-select after taking the thread back does not resubscribe.
		r.stdin.write("/attach");
		await waitForFrame(r, (f) => f.includes("/attach"));
		r.stdin.write("\r");
		await waitForFrame(r, (f) => f.includes("Select Thread") && f.includes("Current"));
		await tick(40);
		r.stdin.write("\r");
		await waitForFrame(r, (f) => !f.includes("Select Thread"));
		expect(subscribe.mock.calls.slice(before)).toEqual([["thread-123"]]);
		r.unmount();
	});

	it("/attach on the current thread without an eviction does not resubscribe", async () => {
		const r = renderApp([{ id: "thread-123", title: "Current" }]);
		await tick();
		const subscribe = r.client.subscribe as unknown as { mock: { calls: unknown[][] } };
		const before = subscribe.mock.calls.length;
		r.stdin.write("/attach");
		await waitForFrame(r, (f) => f.includes("/attach"));
		r.stdin.write("\r");
		await waitForFrame(r, (f) => f.includes("Select Thread") && f.includes("Current"));
		await tick(40);
		r.stdin.write("\r");
		await waitForFrame(r, (f) => !f.includes("Select Thread"));
		expect(subscribe.mock.calls.length).toBe(before);
		r.unmount();
	});

	it("surfaces an eviction of the viewed thread with a recovery hint", async () => {
		const { lastFrame, unmount } = renderApp();
		await tick();
		expect(listeners.get("session:evicted")?.length ?? 0).toBeGreaterThan(0);

		emit("session:evicted", {
			type: "session:evicted",
			thread_id: "thread-123",
			reason: "superseded_by_new_tool_session",
		});
		await tick();

		const frame = lastFrame() ?? "";
		expect(frame).toContain("another boundless session");
		expect(frame).toContain("/attach");
		unmount();
	});

	it("ignores an eviction for a different thread", async () => {
		const { lastFrame, unmount } = renderApp();
		await tick();
		emit("session:evicted", {
			type: "session:evicted",
			thread_id: "other-thread",
			reason: "superseded_by_new_tool_session",
		});
		await tick();
		expect(lastFrame() ?? "").not.toContain("another boundless session");
		unmount();
	});
});

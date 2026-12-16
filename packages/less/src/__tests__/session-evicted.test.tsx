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

	// Throw on timeout so a stalled step names itself instead of surfacing as a
	// later assertion. The deadline tolerates loaded macOS runners.
	async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 5000) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await tick(40);
		}
		throw new Error(`timed out waiting for ${what}`);
	}

	async function waitForFrame(
		r: { lastFrame: () => string | undefined },
		predicate: (frame: string) => boolean,
		timeoutMs = 5000,
	): Promise<string> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const frame = r.lastFrame() ?? "";
			if (predicate(frame)) return frame;
			await tick(40);
		}
		throw new Error(`timed out waiting for frame; last frame:\n${r.lastFrame() ?? ""}`);
	}

	// App registers its session:evicted listener in an effect. Emitting before
	// that effect runs drops the event: no banner, no evicted flag, and the
	// later "x" lands in the prompt instead of dismissing anything.
	const waitForEvictionListener = () =>
		waitUntil(
			() => (listeners.get("session:evicted")?.length ?? 0) > 0,
			"the session:evicted listener",
		);

	it("/attach on the evicted thread resubscribes and clears the banner", async () => {
		const r = renderApp([{ id: "thread-123", title: "Current" }]);
		await waitForEvictionListener();
		const subscribe = r.client.subscribe as unknown as { mock: { calls: unknown[][] } };
		const before = subscribe.mock.calls.length;
		emit("session:evicted", {
			type: "session:evicted",
			thread_id: "thread-123",
			reason: "superseded_by_new_tool_session",
		});
		await waitForFrame(r, (f) => f.includes("another boundless session"));
		// Let the banner's useInput effect attach before pressing x.
		await tick(40);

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
	}, 30_000);

	it("/attach on the current thread without an eviction does not resubscribe", async () => {
		const r = renderApp([{ id: "thread-123", title: "Current" }]);
		await waitForEvictionListener();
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
	}, 30_000);

	it("surfaces an eviction of the viewed thread with a recovery hint", async () => {
		const r = renderApp();
		await waitForEvictionListener();

		emit("session:evicted", {
			type: "session:evicted",
			thread_id: "thread-123",
			reason: "superseded_by_new_tool_session",
		});
		const frame = await waitForFrame(r, (f) => f.includes("another boundless session"));
		expect(frame).toContain("/attach");
		r.unmount();
	}, 15_000);

	it("ignores an eviction for a different thread", async () => {
		const { lastFrame, unmount } = renderApp();
		await waitForEvictionListener();
		emit("session:evicted", {
			type: "session:evicted",
			thread_id: "other-thread",
			reason: "superseded_by_new_tool_session",
		});
		await tick();
		expect(lastFrame() ?? "").not.toContain("another boundless session");
		unmount();
	}, 15_000);

	// #759: after an eviction the daemon no longer sends this thread's frames, so
	// the next send's echo never reconciled the "sending…" placeholder.
	it("a send after eviction takes the thread back and is acknowledged", async () => {
		const r = renderApp([{ id: "thread-123", title: "Current" }]);
		await waitForEvictionListener();
		const subscribe = r.client.subscribe as unknown as { mock: { calls: unknown[][] } };
		const before = subscribe.mock.calls.length;
		emit("session:evicted", {
			type: "session:evicted",
			thread_id: "thread-123",
			reason: "superseded_by_new_tool_session",
		});
		await waitForFrame(r, (f) => f.includes("another boundless session"));
		await tick(40);
		r.stdin.write("x");
		await waitForFrame(r, (f) => !f.includes("another boundless session"));
		r.stdin.write("hello there");
		await waitForFrame(r, (f) => f.includes("hello there"));
		r.stdin.write("\r");
		await waitUntil(
			() =>
				(r.client.sendMessage as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0,
			"the send",
		);
		expect(subscribe.mock.calls.slice(before)).toEqual([["thread-123"]]);
		await waitForFrame(r, (f) => f.includes("sending…"));
		emit("message:created", {
			id: "m-1",
			thread_id: "thread-123",
			role: "user",
			content: "hello there",
			model_id: null,
			tool_name: null,
			created_at: new Date().toISOString(),
			modified_at: null,
			host_origin: "h",
			deleted: 0,
			exit_code: null,
			metadata: null,
		});
		const frame = await waitForFrame(r, (f) => !f.includes("sending…"));
		expect(frame).toContain("hello there");
		r.unmount();
	}, 30_000);

	// #759: a late result for a call the daemon already settled answers
	// unknown_call_id. Nothing is left to pair, so no banner.
	it("does not banner unknown_call_id for a call the daemon already settled", async () => {
		const r = renderApp();
		await waitUntil(() => (listeners.get("error")?.length ?? 0) > 0, "the error listener");
		emit("error", {
			type: "error",
			code: "unknown_call_id",
			message: "No pending tool call with this call_id",
			call_id: "c1",
		});
		await tick();
		expect(r.lastFrame() ?? "").not.toContain("No pending tool call");
		emit("error", { type: "error", code: "invalid_content", message: "Content must not be empty" });
		await waitForFrame(r, (f) => f.includes("Content must not be empty"));
		r.unmount();
	}, 15_000);
});

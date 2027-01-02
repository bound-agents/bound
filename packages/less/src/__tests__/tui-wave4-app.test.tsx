import { describe, expect, it, vi } from "bun:test";
import { tmpdir } from "node:os";
import type { BoundClient } from "@bound/client";
import { render } from "ink-testing-library";
import React from "react";
import type { McpServerManager } from "../mcp/manager";
import { App } from "../tui/App";

const tick = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

function makeClient(overrides: Record<string, unknown> = {}): BoundClient {
	return {
		listThreads: vi.fn().mockResolvedValue([
			{ id: "t-current", title: "Current" },
			{ id: "t-other", title: "Other" },
		]),
		listModels: vi.fn().mockResolvedValue({ models: [], default: "" }),
		getThread: vi.fn().mockResolvedValue({ id: "t-current", title: "Current" }),
		createThread: vi.fn().mockResolvedValue({ id: "t-new" }),
		listMessages: vi.fn().mockResolvedValue([]),
		subscribe: vi.fn(),
		unsubscribe: vi.fn(),
		on: vi.fn().mockReturnValue(() => {}),
		off: vi.fn(),
		onToolCall: vi.fn(),
		sendMessage: vi.fn().mockReturnValue(true),
		configureTools: vi.fn(),
		connectionState: "connected",
		...overrides,
	} as unknown as BoundClient;
}

const mcpManager = {
	getServerStates: vi.fn().mockReturnValue(new Map()),
	getRunningTools: vi.fn().mockReturnValue(new Map()),
	ensureAllEnabled: vi.fn(),
} as unknown as McpServerManager;

function renderApp(client: BoundClient | null) {
	return render(
		React.createElement(App, {
			client,
			threadId: "t-current",
			configDir: tmpdir(),
			cwd: "/home/user",
			hostname: "localhost",
			mcpManager,
			mcpConfigs: [],
			logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } as any,
			initialMessages: [],
			model: "gpt-4",
			toolHandlers: new Map(),
		}),
	);
}

async function waitForFrame(
	r: ReturnType<typeof renderApp>,
	predicate: (frame: string) => boolean,
	timeoutMs = 3000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const frame = r.lastFrame() ?? "";
		if (predicate(frame)) return frame;
		await tick(40);
	}
	return r.lastFrame() ?? "";
}

async function openAttach(r: ReturnType<typeof renderApp>) {
	await waitForFrame(r, (f) => f.includes("t-current"));
	r.stdin.write("/attach");
	await waitForFrame(r, (f) => f.includes("/attach"));
	r.stdin.write("\r");
	// Wait for SelectList items (not just the loading header) + its useInput effect.
	const frame = await waitForFrame(r, (f) => f.includes("Select Thread") && f.includes("Current"));
	expect(frame).toContain("Select Thread");
	expect(frame).toContain("Current");
	await tick(40);
}

describe("App /attach transitions", () => {
	it("re-selecting the current thread just closes the picker", async () => {
		const client = makeClient();
		const r = renderApp(client);
		await openAttach(r);
		r.stdin.write("\r");
		const frame = await waitForFrame(r, (f) => !f.includes("Select Thread"));
		expect(frame).not.toContain("Select Thread");
		expect(client.unsubscribe).not.toHaveBeenCalled();
		r.unmount();
	});

	it("a failed attach closes the picker and a second Enter does not start a second transition", async () => {
		let reject: (e: Error) => void = () => {};
		const getThread = vi.fn(
			() =>
				new Promise((_, rej) => {
					reject = rej;
				}),
		);
		const client = makeClient({ getThread });
		const r = renderApp(client);
		await openAttach(r);
		r.stdin.write("\u001B[B"); // down to t-other
		await tick();
		r.stdin.write("\r");
		await tick();
		r.stdin.write("\r");
		await tick();
		const calls = getThread.mock.calls.filter((c) => c[0] === "t-other").length;
		expect(calls).toBe(1);
		reject(new Error("boom"));
		const frame = await waitForFrame(r, (f) => !f.includes("Select Thread"));
		expect(frame).not.toContain("Select Thread");
		r.unmount();
	});
});

describe("App /clear", () => {
	it("returns to a draft session without creating a thread (#541)", async () => {
		const client = makeClient();
		const r = renderApp(client);
		await tick();
		r.stdin.write("/clear");
		await tick();
		r.stdin.write("\r");
		await tick(250);
		// The next send materializes the thread; /clear itself creates none.
		expect(client.createThread).not.toHaveBeenCalled();
		r.unmount();
	});
});

describe("App hint timer", () => {
	it("re-arms the hint timer and clears it on unmount", async () => {
		const r = renderApp(makeClient());
		await tick();
		r.stdin.write("\u0003");
		await tick(40);
		r.stdin.write("x");
		await tick(40);
		r.stdin.write("\u0003");
		await tick(40);
		r.unmount();
	});
});

describe("ChatView offline submit", () => {
	it("refuses the send and keeps the draft when disconnected", async () => {
		const client = makeClient({ connectionState: "disconnected" });
		const r = renderApp(client);
		await tick();
		r.stdin.write("hello there");
		await tick();
		r.stdin.write("\r");
		await tick();
		const frame = r.lastFrame() ?? "";
		expect(frame).toContain("Not connected");
		expect(frame).toContain("hello there");
		expect(client.sendMessage).not.toHaveBeenCalled();
		r.unmount();
	});
});

describe("App server error frames (#402)", () => {
	function errorHandler(client: BoundClient): (data: unknown) => void {
		const on = client.on as unknown as { mock: { calls: Array<[string, (d: unknown) => void]> } };
		const call = on.mock.calls.find((c) => c[0] === "error");
		if (!call) throw new Error("App did not subscribe to error frames");
		return call[1];
	}

	it("shows a server error frame in the error banner", async () => {
		const client = makeClient();
		const r = renderApp(client);
		await tick();
		errorHandler(client)({
			type: "error",
			code: "invalid_content",
			message: "Content must not be empty",
		});
		const frame = await waitForFrame(r, (f) => f.includes("Content must not be empty"));
		expect(frame).toContain("Server error: Content must not be empty");
		r.unmount();
	});

	it("ignores socket-level error events without a code", async () => {
		const client = makeClient();
		const r = renderApp(client);
		await tick();
		errorHandler(client)({ type: "error", message: "socket hiccup" });
		await tick();
		expect(r.lastFrame() ?? "").not.toContain("socket hiccup");
		r.unmount();
	});
});

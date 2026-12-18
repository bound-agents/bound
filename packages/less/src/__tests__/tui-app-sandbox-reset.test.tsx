import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoundClient } from "@bound/client";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { render } from "ink-testing-library";
import React, { act } from "react";
import type { McpServerManager } from "../mcp/manager";
import { recordSandboxOverride, takeResetSandboxOverride } from "../tools/sandbox-override-marker";
import { App } from "../tui/App";
import { stripAnsi } from "./ink-terminal-harness";

/**
 * #763: a `/sandbox` override is session-scoped, so a restart drops it. The
 * session that starts on the thread afterwards must say so instead of
 * silently running sandboxed again.
 */
function readFrame(lastFrame: () => string | undefined) {
	return stripAnsi(lastFrame() ?? "").replace(/\s+/g, " ");
}

describe("App: /sandbox override reset notice", () => {
	let configDir: string;
	let client: BoundClient;
	let mcpManager: McpServerManager;

	beforeEach(() => {
		configDir = mkdtempSync(join(tmpdir(), "sbo-app-"));
		client = {
			listThreads: vi.fn().mockResolvedValue([]),
			listModels: vi.fn().mockResolvedValue({ models: [], default: "" }),
			subscribe: vi.fn(),
			on: vi.fn().mockReturnValue(() => {}),
			off: vi.fn(),
			onToolCall: vi.fn(),
			sendMessage: vi.fn().mockResolvedValue(undefined),
			connectionState: "connected",
		} as unknown as BoundClient;
		mcpManager = {
			getServerStates: vi.fn().mockReturnValue(new Map()),
			getRunningTools: vi.fn().mockReturnValue(new Map()),
			ensureAllEnabled: vi.fn(),
		} as unknown as McpServerManager;
	});

	afterEach(() => {
		cleanupTmpDirSync(configDir);
	});

	const renderApp = async (observe = false) => {
		const reactTest = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
		const previous = reactTest.IS_REACT_ACT_ENVIRONMENT;
		reactTest.IS_REACT_ACT_ENVIRONMENT = true;
		let view!: ReturnType<typeof render>;
		try {
			// A first frame can precede the marker effect. Flush all startup effects
			// and their resulting paint before asserting absence or taking the marker.
			await act(async () => {
				view = render(
					React.createElement(App, {
						client,
						threadId: "thread-123",
						configDir,
						cwd: "/home/user",
						commitHash: "test",
						hostname: "localhost",
						mcpManager,
						mcpConfigs: [],
						logger: { info: vi.fn(), error: vi.fn() } as any,
						initialMessages: [],
						model: "gpt-4",
						toolHandlers: new Map(),
						shell: { kind: "posix", path: "/bin/sh", toolName: "boundless_bash" } as any,
						sandbox: { enabled: true, writablePaths: [], network: "open", onUnavailable: "error" },
						observe,
					}),
				);
			});
		} finally {
			if (previous === undefined) delete reactTest.IS_REACT_ACT_ENVIRONMENT;
			else reactTest.IS_REACT_ACT_ENVIRONMENT = previous;
		}
		return view;
	};

	it("warns on startup that the thread's override was reset, once", async () => {
		recordSandboxOverride(configDir, "thread-123", { mode: "off" });
		const { lastFrame, unmount } = await renderApp();
		// The banner box wraps the text; assert on fragments that stay on one row.
		const frame = readFrame(lastFrame);
		expect(frame).toContain("was reset when boundless");
		expect(frame).toContain("Run /sandbox off");
		expect(takeResetSandboxOverride(configDir, "thread-123")).toBeNull();
		unmount();
	});

	it("shows no notice when the previous session left no override", async () => {
		const { lastFrame, unmount } = await renderApp();
		const frame = readFrame(lastFrame);
		expect(frame).toContain("thread-1");
		expect(frame).not.toContain("was reset");
		unmount();
	});

	it("an observer leaves the marker for the thread's tool session", async () => {
		recordSandboxOverride(configDir, "thread-123", { mode: "off" });
		const { lastFrame, unmount } = await renderApp(true);
		const frame = readFrame(lastFrame);
		expect(frame).toContain("thread-1");
		expect(frame).not.toContain("was reset");
		expect(takeResetSandboxOverride(configDir, "thread-123")).toEqual({ mode: "off" });
		unmount();
	});
});

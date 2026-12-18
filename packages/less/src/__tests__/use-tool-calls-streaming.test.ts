import { describe, expect, it, vi } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoundClient, ToolCallRequest, ToolCallResult } from "@bound/client";
import { Text } from "ink";
import { render } from "ink-testing-library";
import React from "react";
import { DISABLED_SANDBOX } from "../tools/sandbox-policy";
import { resolveShell } from "../tools/shell";
import type { ToolHandler } from "../tools/types";
import { useToolCalls } from "../tui/hooks/useToolCalls";

/**
 * Covers the shell-streaming branch of useToolCalls (the `toolName ===
 * shell.toolName` path that routes bashToolWithStreaming's onStdoutChunk into
 * the in-flight card's `stdout`). The other handler paths live in
 * use-tool-calls.test.ts; this file drives a REAL bash command through the
 * streaming path so the chunk callback actually fires and accumulates on the
 * card, then confirms the final result carries the command output.
 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 50));

/**
 * Poll `predicate` until it holds. Real bash spawns and React/Ink commits are
 * slow and unordered under parallel-worker contention (macOS CI), so the tests
 * wait for the observable state instead of sleeping a fixed interval.
 */
async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("waitUntil: condition not met before deadline");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Per-test budget: a real shell spawn under contention can take seconds. */
const STREAM_TEST_TIMEOUT_MS = 30_000;

type EventHandler = (...args: unknown[]) => void;
interface MockClient extends BoundClient {
	fireToolCall: (call: ToolCallRequest) => Promise<ToolCallResult>;
	hasToolHandler: () => boolean;
}

function createMockClient(): MockClient {
	const listeners = new Map<string, Set<EventHandler>>();
	let toolHandler: ((call: ToolCallRequest) => Promise<ToolCallResult>) | null = null;
	return {
		onToolCall: vi.fn((handler: (call: ToolCallRequest) => Promise<ToolCallResult>) => {
			toolHandler = handler;
		}),
		on: vi.fn((event: string, handler: EventHandler) => {
			if (!listeners.has(event)) listeners.set(event, new Set());
			listeners.get(event)?.add(handler);
		}),
		off: vi.fn(),
		hasToolHandler: () => toolHandler !== null,
		fireToolCall: (call: ToolCallRequest) => {
			if (!toolHandler) throw new Error("no tool handler registered");
			return toolHandler(call);
		},
	} as unknown as MockClient;
}

// Resolve the host's real shell (bash/zsh on POSIX, PowerShell or cmd on
// Windows) and drive output through `bun -e`, which every shell invokes the
// same way. The scripts avoid `$`, backticks, and nested double quotes so the
// command string means the same thing under sh, PowerShell, and cmd.
const shell = resolveShell(undefined);
const cwd = tmpdir();

/** A `bun -e` command running `script`; `script` must use single quotes only. */
function bunEval(script: string): string {
	return `bun -e "${script}"`;
}

describe("useToolCalls shell streaming branch", () => {
	function mountHook(client: MockClient, handlers: Map<string, ToolHandler>) {
		let latest: ReturnType<typeof useToolCalls> | null = null;
		function Harness() {
			latest = useToolCalls(client, handlers, "host", cwd, shell, DISABLED_SANDBOX);
			return React.createElement(Text, null, `n:${latest.inFlightTools.size}`);
		}
		const { unmount } = render(React.createElement(Harness));
		return { result: () => latest as ReturnType<typeof useToolCalls>, unmount };
	}

	it("counts shell guard rejections separately for the parent and each aux thread", async () => {
		const client = createMockClient();
		const noop: ToolHandler = vi.fn(async () => ({ content: [], isError: false }));
		const { unmount } = mountHook(client, new Map([[shell.toolName, noop]]));
		try {
			await waitUntil(client.hasToolHandler);
			let id = 0;
			const fire = async (thread_id: string) => {
				const result = await client.fireToolCall({
					call_id: `guard-${++id}`,
					tool_name: shell.toolName,
					arguments: { command: "echo a | echo b | echo c | echo d" },
					thread_id,
				});
				expect(result.is_error).toBe(true);
				const text = JSON.stringify(result.content);
				expect(text).toContain("[guard:shell-complexity]");
				return text;
			};
			expect(await fire("parent")).not.toContain("rejection in this session");
			expect(await fire("aux-a")).not.toContain("rejection in this session");
			expect(await fire("parent")).toContain("2nd rejection in this session");
			expect(await fire("aux-b")).not.toContain("rejection in this session");
			expect(await fire("aux-a")).toContain("2nd rejection in this session");
			expect(noop).not.toHaveBeenCalled();
		} finally {
			unmount();
		}
	});

	it(
		"streams stdout chunks into the in-flight card and returns the command output",
		async () => {
			const client = createMockClient();
			// The streaming branch is reached only when a handler IS registered
			// under the shell tool name (the not-found guard returns first); the
			// shell path then ignores that handler and calls bashToolWithStreaming.
			const noop: ToolHandler = vi.fn(async () => ({ content: [], isError: false }));
			const { result, unmount } = mountHook(client, new Map([[shell.toolName, noop]]));
			await tick();

			const resultPromise = client.fireToolCall({
				call_id: "bash1",
				tool_name: shell.toolName,
				arguments: { command: bunEval("console.log('streaming-marker')") },
				thread_id: "t1",
			} as ToolCallRequest);

			const resolved = await resultPromise;

			expect(resolved.call_id).toBe("bash1");
			const text = JSON.stringify(resolved.content);
			expect(text).toContain("streaming-marker");
			// After completion the in-flight card is cleared. The removal is a
			// React state update that commits after the handler resolves, so wait
			// for the commit rather than asserting on the same tick.
			await waitUntil(() => !result().inFlightTools.has("bash1"));
			expect(result().inFlightTools.has("bash1")).toBe(false);
			unmount();
		},
		STREAM_TEST_TIMEOUT_MS,
	);

	it(
		"accumulates streamed output on the card while the command runs",
		async () => {
			const client = createMockClient();
			const noop: ToolHandler = vi.fn(async () => ({ content: [], isError: false }));
			const handlers = new Map<string, ToolHandler>([[shell.toolName, noop]]);
			let seenStdout: string | undefined;
			function Harness() {
				const r = useToolCalls(client, handlers, "host", cwd, shell, DISABLED_SANDBOX);
				const card = r.inFlightTools.get("bash2");
				if (card?.stdout) seenStdout = card.stdout;
				return React.createElement(Text, null, `n:${r.inFlightTools.size}`);
			}
			const { unmount } = render(React.createElement(Harness));
			await tick();

			const dir = mkdtempSync(join(tmpdir(), "bound-stream-"));
			const gate = join(dir, "release");
			try {
				// Forward slashes keep the path literal inside a JS string on Windows.
				const gatePath = gate.replaceAll("\\", "/");
				const resultPromise = client.fireToolCall({
					call_id: "bash2",
					tool_name: shell.toolName,
					// Hold the command after the first chunk until the test has seen it
					// on the card, so the mid-run render cannot lose a race with
					// `finally` removing the completed entry.
					arguments: {
						command: bunEval(
							`const fs = require('fs'); process.stdout.write('chunk-a\\n'); const t = setInterval(() => { if (fs.existsSync('${gatePath}')) { clearInterval(t); process.stdout.write('chunk-b\\n'); } }, 20);`,
						),
					},
					thread_id: "t1",
				} as ToolCallRequest);
				await waitUntil(() => (seenStdout ?? "").includes("chunk-a"));
				writeFileSync(gate, "");
				const resolved = await resultPromise;

				// The streamed-into-card text (captured during the run) carried output.
				expect(seenStdout ?? "").toContain("chunk-a");
				expect(JSON.stringify(resolved.content)).toContain("chunk-b");
			} finally {
				writeFileSync(gate, "");
				unmount();
				rmSync(dir, { recursive: true, force: true });
			}
		},
		STREAM_TEST_TIMEOUT_MS,
	);
});

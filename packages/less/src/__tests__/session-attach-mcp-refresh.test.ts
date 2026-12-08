/**
 * performAttach re-sends session:configure when the MCP catalog changes
 * (#527), carrying server instructions, and a re-attach replaces the
 * previous subscription instead of stacking a second one.
 */
import { describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import type { AppLogger } from "../logging";
import type { McpChangeEvent, McpServerManager } from "../mcp/manager";
import { type AttachParams, performAttach } from "../session/attach";

function fakeManager() {
	const listeners = new Set<(event: McpChangeEvent) => void>();
	let instructions: Array<{ serverName: string; instructions: string }> = [];
	const manager = {
		setRoots: vi.fn(async () => []),
		ensureAllEnabled: vi.fn(async () => {}),
		getServerStates: vi.fn(() => new Map()),
		getRunningTools: vi.fn(() => new Map()),
		getServerInstructions: vi.fn(() => instructions),
		onChange: vi.fn((listener: (event: McpChangeEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		}),
	} as unknown as McpServerManager;
	return {
		manager,
		listenerCount: () => listeners.size,
		setInstructions: (next: typeof instructions) => {
			instructions = next;
		},
		emit: (event: McpChangeEvent) => {
			for (const listener of listeners) listener(event);
		},
	};
}

function params(manager: McpServerManager, client: BoundClient, logger: AppLogger): AttachParams {
	return {
		client,
		threadId: "thread1",
		mcpManager: manager,
		mcpConfigs: [],
		cwd: process.cwd(),
		hostname: "test-host",
		logger,
		sandbox: { enabled: false, writablePaths: [], network: "open", onUnavailable: "passthrough" },
		shell: { command: "sh", execFlag: "-c", toolName: "boundless_bash", label: "POSIX shell (sh)" },
	};
}

describe("performAttach MCP refresh (#527)", () => {
	it("reconfigures tools with fresh instructions on change and replaces the subscription on re-attach", async () => {
		const configureTools = vi.fn();
		const client = {
			getContextDebug: vi.fn(async () => []),
			listMessages: vi.fn(async () => []),
			subscribe: vi.fn(),
			configureTools,
			getBaseUrl: vi.fn(() => "http://localhost:3001"),
		} as unknown as BoundClient;
		const logger = {
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
			debug: vi.fn(),
		} as unknown as AppLogger;
		const fake = fakeManager();

		await performAttach(params(fake.manager, client, logger));
		expect(configureTools).toHaveBeenCalledTimes(1);
		expect(fake.listenerCount()).toBe(1);

		fake.setInstructions([{ serverName: "fx", instructions: "Use fx carefully." }]);
		fake.emit({ serverName: "fx", kind: "status" });
		for (let i = 0; i < 100 && configureTools.mock.calls.length < 2; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(configureTools).toHaveBeenCalledTimes(2);
		const options = configureTools.mock.calls[1]?.[1] as { systemPromptAddition: string };
		expect(options.systemPromptAddition).toContain("Use fx carefully.");
		expect(logger.info).toHaveBeenCalledWith(
			"attach_flow_tools_reconfigured",
			expect.objectContaining({ threadId: "thread1" }),
		);

		await performAttach(params(fake.manager, client, logger));
		expect(fake.listenerCount()).toBe(1);
	});
});

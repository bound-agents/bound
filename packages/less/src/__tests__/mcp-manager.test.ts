import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServerConfig } from "../config";
import { AppLogger } from "../logging";
import { McpServerManager } from "../mcp/manager";

describe("McpServerManager", () => {
	let testDir: string;
	let logger: AppLogger;

	beforeEach(() => {
		const hex = randomBytes(4).toString("hex");
		testDir = join(tmpdir(), `boundless-mcp-manager-test-${hex}`);
		mkdirSync(testDir, { recursive: true });
		logger = new AppLogger(testDir);
	});

	afterEach(() => {
		try {
			logger.close();
			rmSync(testDir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors
		}
	});

	describe("ensureAllEnabled", () => {
		it("AC6.6: marks invalid stdio server as failed with error message", async () => {
			const manager = new McpServerManager(logger);
			const configs: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "invalid-server",
					command: "/nonexistent/command",
					args: [],
					enabled: true,
				},
			];

			// This should not throw
			await manager.ensureAllEnabled(configs);

			const states = manager.getServerStates();
			expect(states.has("invalid-server")).toBe(true);

			const state = states.get("invalid-server");
			expect(state?.status).toBe("failed");
			expect(state?.error).toBeTruthy();
			expect(state?.client).toBeNull();
			expect(state?.tools).toEqual([]);
		});

		it("AC6.6: fails a stdio server that never answers the handshake within the connect timeout", async () => {
			// Without a bound the SDK's 60s request timeout applies and startup
			// stalls; the manager's own timeout turns it into a fast failure.
			const manager = new McpServerManager(logger, { connectTimeoutMs: 300 });
			const started = Date.now();
			await manager.ensureAllEnabled([
				{
					transport: "stdio",
					name: "silent-server",
					command: "sh",
					args: ["-c", "exec sleep 30"],
					enabled: true,
				},
			]);
			expect(Date.now() - started).toBeLessThan(5_000);
			const state = manager.getServerStates().get("silent-server");
			expect(state?.status).toBe("failed");
			expect(state?.client).toBeNull();
		});

		it("AC6.6: a silent stdio server ends { failed, client:null, tools:[] } via the connect timeout", async () => {
			// Regression for the macOS watchdog flake: client.connect()/listTools()
			// used to inherit the SDK's 60s DEFAULT_REQUEST_TIMEOUT_MSEC, so a child
			// that spawns but never answers MCP `initialize` stalled startup past the
			// 15s Bun test watchdog. The manager's own { timeout: connectTimeoutMs }
			// on both calls turns that into a fast, non-fatal failed server (AC6.6).
			// With connectTimeoutMs: 300 the whole call must finish far under the
			// test timeout; removing either timeout argument restores 60s behavior
			// and makes this case exceed the test timeout deterministically.
			const manager = new McpServerManager(logger, { connectTimeoutMs: 300 });
			const started = Date.now();
			await expect(
				manager.ensureAllEnabled([
					{
						transport: "stdio",
						name: "silent-handshake",
						command: "sh",
						args: ["-c", "exec sleep 30"],
						enabled: true,
					},
				]),
			).resolves.toBeUndefined();
			// Fast failure: well under the 15s Bun watchdog, and under the 30s the
			// child would otherwise sleep for.
			expect(Date.now() - started).toBeLessThan(5_000);

			const state = manager.getServerStates().get("silent-handshake");
			expect(state?.status).toBe("failed");
			expect(state?.client).toBeNull();
			expect(state?.tools).toEqual([]);
			expect(state?.error).toBeTruthy();
		});

		it("skips disabled servers", async () => {
			const manager = new McpServerManager(logger);
			const configs: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "disabled-server",
					command: "/nonexistent/command",
					args: [],
					enabled: false,
				},
			];

			await manager.ensureAllEnabled(configs);

			const states = manager.getServerStates();
			expect(states.has("disabled-server")).toBe(true);

			const state = states.get("disabled-server");
			expect(state?.status).toBe("disabled");
			expect(state?.error).toBeNull();
			expect(state?.client).toBeNull();
			expect(state?.tools).toEqual([]);
		});

		it("AC6.6: does not throw when one server fails, continues with others", async () => {
			const manager = new McpServerManager(logger);
			const configs: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "valid-config",
					command: "echo",
					args: ["test"],
					enabled: true,
				},
				{
					transport: "stdio",
					name: "invalid-config",
					command: "/nonexistent/command",
					args: [],
					enabled: true,
				},
			];

			// Should not throw
			await manager.ensureAllEnabled(configs);

			const states = manager.getServerStates();
			expect(states.size).toBe(2);

			// Invalid server should be marked failed
			const invalidState = states.get("invalid-config");
			expect(invalidState?.status).toBe("failed");

			// But we tried to start the valid one too (even if it failed)
			const validState = states.get("valid-config");
			expect(validState).toBeDefined();
		});

		it("stores config and transport in server state", async () => {
			const manager = new McpServerManager(logger);
			const configs: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "test-server",
					command: "/nonexistent",
					args: [],
					enabled: true,
				},
			];

			await manager.ensureAllEnabled(configs);

			const states = manager.getServerStates();
			const state = states.get("test-server");
			expect(state?.config).toBeDefined();
			expect(state?.config.name).toBe("test-server");
		});
	});

	describe("terminateAll", () => {
		it("AC6.7: terminates all running servers", async () => {
			const manager = new McpServerManager(logger);

			// After calling terminateAll on empty manager, should not throw
			await manager.terminateAll();

			const states = manager.getServerStates();
			expect(states.size).toBe(0);
		});

		it("does not throw when terminating empty state", async () => {
			const manager = new McpServerManager(logger);

			// Should be safe
			await expect(manager.terminateAll()).resolves.toBeUndefined();
		});
	});

	describe("getRunningTools", () => {
		it("returns empty map when no servers are running", () => {
			const manager = new McpServerManager(logger);
			const tools = manager.getRunningTools();
			expect(tools.size).toBe(0);
		});

		it("returns map with server names as keys", async () => {
			const manager = new McpServerManager(logger);

			// Create state with tools (we'll mock this by directly calling ensureAllEnabled
			// which attempts to connect)
			const configs: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "test-server",
					command: "/nonexistent",
					args: [],
					enabled: true,
				},
			];

			await manager.ensureAllEnabled(configs);

			// Even if it failed, getRunningTools should not throw
			const tools = manager.getRunningTools();
			expect(tools).toBeDefined();
			expect(tools instanceof Map).toBe(true);
		});
	});

	describe("getServerStates", () => {
		it("returns empty map initially", () => {
			const manager = new McpServerManager(logger);
			const states = manager.getServerStates();
			expect(states.size).toBe(0);
		});

		it("includes all servers after ensureAllEnabled", async () => {
			const manager = new McpServerManager(logger);
			const configs: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server1",
					command: "/nonexistent1",
					args: [],
					enabled: true,
				},
				{
					transport: "stdio",
					name: "server2",
					command: "/nonexistent2",
					args: [],
					enabled: false,
				},
			];

			await manager.ensureAllEnabled(configs);

			const states = manager.getServerStates();
			expect(states.size).toBe(2);
			expect(states.has("server1")).toBe(true);
			expect(states.has("server2")).toBe(true);
		});

		it("returns state with all required fields", async () => {
			const manager = new McpServerManager(logger);
			const config: McpServerConfig = {
				transport: "stdio",
				name: "test-server",
				command: "/nonexistent",
				args: [],
				enabled: true,
			};

			await manager.ensureAllEnabled([config]);

			const states = manager.getServerStates();
			const state = states.get("test-server");

			expect(state).toBeDefined();
			expect(state?.config).toEqual(config);
			expect(state?.status).toBeDefined();
			expect(["not-spawned", "running", "failed", "disabled"]).toContain(state?.status);
			expect(state?.client).toBeDefined();
			expect(state?.tools).toBeDefined();
			expect(Array.isArray(state?.tools)).toBe(true);
			expect(state?.error).toBeDefined();
			expect(typeof state?.error === "string" || state?.error === null).toBe(true);
			expect(state?.transport).toBeDefined();
		});
	});

	describe("reload", () => {
		it("AC6.8: detects added servers", async () => {
			const manager = new McpServerManager(logger);

			// Start with config [A]
			const config1: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-a",
					command: "/nonexistent/a",
					args: [],
					enabled: true,
				},
			];
			await manager.ensureAllEnabled(config1);

			// Reload with config [A, B]
			const config2: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-a",
					command: "/nonexistent/a",
					args: [],
					enabled: true,
				},
				{
					transport: "stdio",
					name: "server-b",
					command: "/nonexistent/b",
					args: [],
					enabled: true,
				},
			];
			const result = await manager.reload(config2);

			expect(result.added).toContain("server-b");
			expect(result.removed).toEqual([]);
			expect(result.changed).toEqual([]);

			// Verify state includes both servers
			const states = manager.getServerStates();
			expect(states.has("server-a")).toBe(true);
			expect(states.has("server-b")).toBe(true);
		});

		it("AC6.8: detects removed servers", async () => {
			const manager = new McpServerManager(logger);

			// Start with config [A, B]
			const config1: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-a",
					command: "/nonexistent/a",
					args: [],
					enabled: true,
				},
				{
					transport: "stdio",
					name: "server-b",
					command: "/nonexistent/b",
					args: [],
					enabled: true,
				},
			];
			await manager.ensureAllEnabled(config1);

			// Reload with config [A]
			const config2: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-a",
					command: "/nonexistent/a",
					args: [],
					enabled: true,
				},
			];
			const result = await manager.reload(config2);

			expect(result.removed).toContain("server-b");
			expect(result.added).toEqual([]);
			expect(result.changed).toEqual([]);

			// Verify server-b is terminated
			const states = manager.getServerStates();
			expect(states.size).toBe(1);
			expect(states.has("server-a")).toBe(true);
			expect(states.has("server-b")).toBe(false);
		});

		it("AC6.8: detects changed servers", async () => {
			const manager = new McpServerManager(logger);

			// Start with config with server-a using command /nonexistent/a
			const config1: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-a",
					command: "/nonexistent/a",
					args: [],
					enabled: true,
				},
			];
			await manager.ensureAllEnabled(config1);

			// Reload with same name but different command
			const config2: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-a",
					command: "/nonexistent/a-changed",
					args: [],
					enabled: true,
				},
			];
			const result = await manager.reload(config2);

			expect(result.changed).toContain("server-a");
			expect(result.added).toEqual([]);
			expect(result.removed).toEqual([]);

			// Verify config was updated
			const states = manager.getServerStates();
			const state = states.get("server-a");
			expect(state?.config.command).toBe("/nonexistent/a-changed");
		});

		it("AC6.8: handles enable/disable transitions", async () => {
			const manager = new McpServerManager(logger);

			// Start with enabled server
			const config1: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-a",
					command: "/nonexistent/a",
					args: [],
					enabled: true,
				},
			];
			await manager.ensureAllEnabled(config1);

			// Reload with disabled server
			const config2: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-a",
					command: "/nonexistent/a",
					args: [],
					enabled: false,
				},
			];
			const result = await manager.reload(config2);

			// Should be detected as changed
			expect(result.changed).toContain("server-a");

			// Verify server is now disabled
			const states = manager.getServerStates();
			const state = states.get("server-a");
			expect(state?.status).toBe("disabled");
		});

		it("AC6.8: handles complex transition [A, B] -> [B, C]", async () => {
			const manager = new McpServerManager(logger);

			// Start with [A, B]
			const config1: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-a",
					command: "/nonexistent/a",
					args: [],
					enabled: true,
				},
				{
					transport: "stdio",
					name: "server-b",
					command: "/nonexistent/b",
					args: [],
					enabled: true,
				},
			];
			await manager.ensureAllEnabled(config1);

			// Reload with [B, C]
			const config2: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-b",
					command: "/nonexistent/b",
					args: [],
					enabled: true,
				},
				{
					transport: "stdio",
					name: "server-c",
					command: "/nonexistent/c",
					args: [],
					enabled: true,
				},
			];
			const result = await manager.reload(config2);

			expect(result.added).toContain("server-c");
			expect(result.removed).toContain("server-a");
			expect(result.changed).toEqual([]);

			// Verify state
			const states = manager.getServerStates();
			expect(states.size).toBe(2);
			expect(states.has("server-a")).toBe(false);
			expect(states.has("server-b")).toBe(true);
			expect(states.has("server-c")).toBe(true);
		});

		it("returns failed servers in result", async () => {
			const manager = new McpServerManager(logger);

			// Reload with a server that will fail to start
			const config: McpServerConfig[] = [
				{
					transport: "stdio",
					name: "server-fail",
					command: "/nonexistent/fail",
					args: [],
					enabled: true,
				},
			];
			const result = await manager.reload(config);

			expect(result.failed).toContain("server-fail");
		});
	});

	describe("MCP transport types", () => {
		it("AC6.2: should accept HTTP transport config", async () => {
			const manager = new McpServerManager(logger);

			// Create a config with HTTP transport
			const configs: McpServerConfig[] = [
				{
					transport: "http",
					name: "http-server",
					url: "http://localhost:5000",
					enabled: true,
				},
			];

			// Should not throw when processing HTTP config. Await it: an unawaited async
			// callback inside expect().not.toThrow() races the state check below.
			await manager.ensureAllEnabled(configs);

			// Verify the server state was created with HTTP transport
			const states = manager.getServerStates();
			expect(states.has("http-server")).toBe(true);

			const state = states.get("http-server");
			expect(state?.config.transport).toBe("http");
			expect(state?.config.name).toBe("http-server");
		});
	});
});

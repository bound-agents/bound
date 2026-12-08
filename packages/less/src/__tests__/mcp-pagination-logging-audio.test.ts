import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServerConfig } from "../config";
import { AppLogger } from "../logging";
import {
	forwardMcpServerLog,
	MAX_MCP_LIST_ITEMS,
	MAX_MCP_LIST_PAGES,
	McpServerManager,
} from "../mcp/manager";
import { persistMcpAudio, proxyToolCall } from "../mcp/proxy";

type ManagerInternals = {
	listAllTools(
		client: unknown,
		serverName: string,
		requestOptions: { timeout: number },
	): Promise<Array<{ name: string }>>;
	applyLogLevel(
		client: unknown,
		config: McpServerConfig,
		requestOptions: { timeout: number },
	): Promise<void>;
};

describe("boundless MCP pagination, logging, and audio (#518/#523/#524)", () => {
	let testDir: string;
	let logger: AppLogger;

	beforeEach(() => {
		testDir = join(tmpdir(), `boundless-mcp-518-${randomBytes(4).toString("hex")}`);
		mkdirSync(testDir, { recursive: true });
		logger = new AppLogger(testDir);
	});

	afterEach(() => {
		try {
			logger.close();
			rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// Ignore cleanup errors
		}
	});

	const appLog = () =>
		readFileSync(join(testDir, "logs", "application.log"), "utf-8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);

	const internals = (manager: McpServerManager) => manager as unknown as ManagerInternals;
	const opts = { timeout: 1000 };

	describe("tools/list pagination", () => {
		it("walks every page, passing each nextCursor", async () => {
			const cursors: unknown[] = [];
			const client = {
				listTools: async (params?: { cursor?: string }) => {
					cursors.push(params?.cursor);
					if (!params?.cursor) return { tools: [{ name: "a" }], nextCursor: "p2" };
					if (params.cursor === "p2") return { tools: [{ name: "b" }], nextCursor: "p3" };
					return { tools: [{ name: "c" }] };
				},
			};
			const tools = await internals(new McpServerManager(logger)).listAllTools(client, "s", opts);
			expect(tools.map((t) => t.name)).toEqual(["a", "b", "c"]);
			expect(cursors).toEqual([undefined, "p2", "p3"]);
		});

		it("stops on a repeated cursor and logs the truncation", async () => {
			const client = { listTools: async () => ({ tools: [{ name: "x" }], nextCursor: "loop" }) };
			const tools = await internals(new McpServerManager(logger)).listAllTools(client, "s", opts);
			expect(tools).toHaveLength(2);
			expect(appLog()).toContainEqual(
				expect.objectContaining({ event: "mcp_tools_list_truncated", reason: "repeated_cursor" }),
			);
		});

		it("stops at the page ceiling", async () => {
			let n = 0;
			const client = { listTools: async () => ({ tools: [], nextCursor: `c${++n}` }) };
			await internals(new McpServerManager(logger)).listAllTools(client, "s", opts);
			expect(n).toBe(MAX_MCP_LIST_PAGES);
			expect(appLog()).toContainEqual(expect.objectContaining({ reason: "page_limit" }));
		});

		it("caps the tool count", async () => {
			const client = {
				listTools: async () => ({
					tools: new Array(MAX_MCP_LIST_ITEMS + 3).fill({ name: "t" }),
					nextCursor: "more",
				}),
			};
			const tools = await internals(new McpServerManager(logger)).listAllTools(client, "s", opts);
			expect(tools).toHaveLength(MAX_MCP_LIST_ITEMS);
			expect(appLog()).toContainEqual(expect.objectContaining({ reason: "item_limit" }));
		});
	});

	describe("server logging", () => {
		it("forwards notifications/message entries tagged with the server name", () => {
			forwardMcpServerLog(logger, "srv", { level: "warning", logger: "db", data: { n: 1 } });
			forwardMcpServerLog(logger, "srv", { level: "critical", data: "boom" });
			forwardMcpServerLog(logger, "srv", { level: "notice", data: "hi" });
			const entries = appLog();
			expect(entries[0]).toMatchObject({
				event: "mcp_server_log",
				level: "WARN",
				serverName: "srv",
				logger: "db",
				data: { n: 1 },
			});
			expect(entries[1]).toMatchObject({ level: "ERROR", data: "boom" });
			expect(entries[2]).toMatchObject({ level: "INFO", data: "hi" });
		});

		const base: McpServerConfig = {
			transport: "stdio",
			name: "s",
			command: "/nonexistent",
			args: [],
			enabled: true,
		};

		it("sends logging/setLevel only when configured and advertised", async () => {
			const sent: string[] = [];
			const client = (logging: boolean) => ({
				getServerCapabilities: () => (logging ? { logging: {} } : {}),
				setLoggingLevel: async (level: string) => {
					sent.push(level);
				},
			});
			const m = internals(new McpServerManager(logger));
			await m.applyLogLevel(client(true), { ...base, logLevel: "error" }, opts);
			await m.applyLogLevel(client(false), { ...base, logLevel: "error" }, opts);
			await m.applyLogLevel(client(true), base, opts);
			expect(sent).toEqual(["error"]);
		});

		it("logs (not throws) when the server rejects logging/setLevel", async () => {
			const client = {
				getServerCapabilities: () => ({ logging: {} }),
				setLoggingLevel: async () => {
					throw new Error("nope");
				},
			};
			await internals(new McpServerManager(logger)).applyLogLevel(
				client,
				{ ...base, logLevel: "debug" },
				opts,
			);
			expect(appLog()).toContainEqual(
				expect.objectContaining({ event: "mcp_server_set_log_level_failed", error: "nope" }),
			);
		});

		it("treats a logLevel change as a config change on reload", async () => {
			const manager = new McpServerManager(logger, { connectTimeoutMs: 500 });
			await manager.ensureAllEnabled([{ ...base, logLevel: "info" }]);
			const result = await manager.reload([{ ...base, logLevel: "error" }]);
			expect(result.changed).toEqual(["s"]);
		});
	});

	describe("audio content blocks", () => {
		const wavBase64 = Buffer.from("RIFF....WAVE").toString("base64");

		it("persists audio to the media dir and returns its path", async () => {
			const mediaDir = join(testDir, "media");
			const manager = {
				getTaskRunner: () => undefined,
				getServerStates: () => new Map(),
				getClient: () => ({
					callTool: async () => ({
						content: [{ type: "audio", mimeType: "audio/wav", data: wavBase64 }],
					}),
				}),
			} as unknown as McpServerManager;
			const result = await proxyToolCall(
				manager,
				{ serverName: "tts", toolName: "speak" },
				{},
				"host",
				{ mediaDir },
			);
			const block = result.content[1] as { type: string; text: string };
			expect(block.type).toBe("text");
			const match = block.text.match(/saved to (.+\.wav)\]$/);
			expect(match).not.toBeNull();
			const path = match?.[1] as string;
			expect(path.startsWith(mediaDir)).toBe(true);
			expect(readFileSync(path).toString()).toBe("RIFF....WAVE");
			expect(block.text).toContain("audio/wav, 12 bytes");
		});

		it("names files by content hash and falls back to .bin for unknown mimes", () => {
			const mediaDir = join(testDir, "media");
			const a = persistMcpAudio(mediaDir, "audio/wav", wavBase64);
			const b = persistMcpAudio(mediaDir, "audio/wav", wavBase64);
			expect(a).toBe(b);
			const odd = persistMcpAudio(mediaDir, "audio/x-unknown", wavBase64);
			expect(odd.endsWith(".bin")).toBe(true);
			expect(existsSync(odd)).toBe(true);
		});

		it("reports audio without data instead of writing a file", async () => {
			const manager = {
				getTaskRunner: () => undefined,
				getServerStates: () => new Map(),
				getClient: () => ({
					callTool: async () => ({ content: [{ type: "audio", mimeType: "audio/ogg" }] }),
				}),
			} as unknown as McpServerManager;
			const result = await proxyToolCall(manager, { serverName: "s", toolName: "t" }, {}, "h", {
				mediaDir: join(testDir, "media"),
			});
			expect(result.content[1]).toEqual({ type: "text", text: "[audio: audio/ogg, no data]" });
		});
	});
});

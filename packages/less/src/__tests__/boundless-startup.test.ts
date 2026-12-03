import { describe, expect, it, mock } from "bun:test";
import type { BoundClient } from "@bound/client";
import type { Message, Thread } from "@bound/shared";
import { parseArgs, resolveThreadId } from "../boundless";

// Mock types for testing
const mockClient = (): BoundClient => {
	const instance = {
		connect: mock(() => Promise.resolve()),
		disconnect: mock(() => void 0),
		getThread: mock(async (_id: string): Promise<Thread> => ({
			id: "test-thread",
			title: "Test Thread",
			created_at: new Date().toISOString(),
		})),
		createThread: mock(async (): Promise<Thread> => ({
			id: "new-thread",
			title: "",
			created_at: new Date().toISOString(),
		})),
		listMessages: mock(async (_id: string): Promise<Message[]> => []),
		subscribe: mock((_id: string) => void 0),
		configureTools: mock((_tools, _opts) => void 0),
		on: mock(() => void 0),
		off: mock(() => void 0),
		onToolCall: mock((_handler) => void 0),
		sendMessage: mock(() => Promise.resolve()),
	} as unknown as BoundClient;
	return instance;
};

describe("boundless startup", () => {
	describe("argument parsing", () => {
		it("should parse --attach <threadId> argument", async () => {
			const args = ["--attach", "thread-123"];
			const result = await parseArgs(args);
			expect(result.attachArg).toBe("thread-123");
		});

		it("should parse --url <url> argument", async () => {
			const args = ["--url", "http://localhost:3002"];
			const result = await parseArgs(args);
			expect(result.urlArg).toBe("http://localhost:3002");
		});

		it("should parse combined arguments", async () => {
			const args = ["--attach", "thread-123", "--url", "http://example.com"];
			const result = await parseArgs(args);
			expect(result.attachArg).toBe("thread-123");
			expect(result.urlArg).toBe("http://example.com");
		});

		it("should default acp to false", async () => {
			const result = await parseArgs([]);
			expect(result.acp).toBe(false);
		});

		it("should parse --acp flag", async () => {
			const result = await parseArgs(["--acp"]);
			expect(result.acp).toBe(true);
		});

		it("should parse --acp combined with --url", async () => {
			const result = await parseArgs(["--acp", "--url", "http://example.com"]);
			expect(result.acp).toBe(true);
			expect(result.urlArg).toBe("http://example.com");
		});

		it("should default the sandbox setup flags to false", async () => {
			const result = await parseArgs([]);
			expect(result?.setupSandbox).toBe(false);
			expect(result?.uninstallSandboxSetup).toBe(false);
		});

		it("should parse --setup-sandbox", async () => {
			const result = await parseArgs(["--setup-sandbox"]);
			expect(result?.setupSandbox).toBe(true);
			expect(result?.uninstallSandboxSetup).toBe(false);
		});

		it("should parse --uninstall-sandbox-setup", async () => {
			const result = await parseArgs(["--uninstall-sandbox-setup"]);
			expect(result?.uninstallSandboxSetup).toBe(true);
			expect(result?.setupSandbox).toBe(false);
		});

		it("should default fullscreen to false", async () => {
			const result = await parseArgs([]);
			expect(result?.fullscreen).toBe(false);
		});

		it("should parse --fullscreen", async () => {
			const result = await parseArgs(["--fullscreen"]);
			expect(result?.fullscreen).toBe(true);
		});

		it("should parse --fullscreen combined with --attach", async () => {
			const result = await parseArgs(["--attach", "thread-123", "--fullscreen"]);
			expect(result?.fullscreen).toBe(true);
			expect(result?.attachArg).toBe("thread-123");
		});

		it("should reject unknown flags", async () => {
			const args = ["--unknown"];
			await expect(parseArgs(args)).rejects.toThrow("Unknown flag: --unknown");
		});

		it("should require value for --attach", async () => {
			const args = ["--attach"];
			await expect(parseArgs(args)).rejects.toThrow("Flag --attach requires a value");
		});

		it("should require value for --url", async () => {
			const args = ["--url"];
			await expect(parseArgs(args)).rejects.toThrow("Flag --url requires a value");
		});

		it("should parse the attached --url=<url> form", async () => {
			const result = await parseArgs(["--url=http://example.com:3002"]);
			expect(result?.urlArg).toBe("http://example.com:3002");
		});

		it("should reject a single-dash token as an unknown flag", async () => {
			await expect(parseArgs(["-x"])).rejects.toThrow("Unknown flag: -x");
		});

		it("should print help and resolve to null for --help", async () => {
			let out = "";
			const result = await parseArgs(["--help"], (text) => {
				out += text;
			});
			expect(result).toBeNull();
			expect(out).toContain("boundless [--attach thread-id] [--url url] [--acp]");
		});

		it("should print the version line and resolve to null for --version and -V", async () => {
			for (const flag of ["--version", "-V"]) {
				let out = "";
				const result = await parseArgs([flag], (text) => {
					out += text;
				});
				expect(result).toBeNull();
				expect(out).toMatch(/^boundless \S+ \(\S+, built \S+\)\n$/);
			}
		});

		it("should print the version instead of entering ACP mode for --acp --version", async () => {
			let out = "";
			const result = await parseArgs(["--acp", "--version"], (text) => {
				out += text;
			});
			expect(result).toBeNull();
			expect(out.startsWith("boundless ")).toBe(true);
		});
	});

	describe("thread resolution", () => {
		it("AC1.1: should create new thread when no --attach provided", async () => {
			const client = mockClient();
			const threadId = await resolveThreadId(client, null);
			expect(threadId).toBe("new-thread");
			expect((client.createThread as any).mock.calls.length).toBe(1);
		});

		it("AC1.2: should attach to existing thread when --attach provided", async () => {
			const client = mockClient();
			const threadId = await resolveThreadId(client, "thread-123");
			expect(threadId).toBe("test-thread");
			expect((client.getThread as any).mock.calls.length).toBe(1);
			expect((client.getThread as any).mock.calls[0][0]).toBe("thread-123");
		});
	});
});

import { describe, expect, it } from "bun:test";
import { getBmsMcpDiagnostics, resetBmsMcpDiagnostics } from "../bms-mcp-diagnostics";
import { BmsClientTransport, type BmsSubprocess } from "../mcp-bms-transport";
import { MCPClient, toGuestMcpRoots } from "../mcp-client";

interface FakeProc extends BmsSubprocess {
	/** JSON-RPC messages the client wrote to stdin. */
	received: unknown[];
	/** Push raw bytes onto stdout. */
	emitStdout(text: string): void;
	emitStderr(text: string): void;
	endStderr(): void;
	/** End the program as if it exited. */
	exit(code: number): void;
	closed: boolean;
	killed: string[];
}

/**
 * A fake guest program. With `serve`, it answers JSON-RPC requests like a tiny
 * MCP server (initialize, tools/list, tools/call, roots via a server request).
 */
function fakeProc(
	serve?: (msg: Record<string, unknown>, proc: FakeProc) => void,
	keepStderrOpen = false,
): FakeProc {
	let out!: ReadableStreamDefaultController<Uint8Array>;
	let err!: ReadableStreamDefaultController<Uint8Array>;
	let resolveEnded!: (end: { kind: string; exitCode: number | null }) => void;
	const enc = new TextEncoder();
	const dec = new TextDecoder();
	let pending = "";
	const ended = new Promise<{ kind: string; exitCode: number | null }>((r) => {
		resolveEnded = r;
	});
	let done = false;
	const finish = (end: { kind: string; exitCode: number | null }) => {
		if (done) return;
		done = true;
		try {
			out.close();
		} catch {}
		try {
			if (!keepStderrOpen) err.close();
		} catch {}
		resolveEnded(end);
	};
	const proc: FakeProc = {
		pid: 42,
		received: [],
		closed: false,
		killed: [],
		stdin: new WritableStream<Uint8Array | string>({
			write(chunk) {
				pending += typeof chunk === "string" ? chunk : dec.decode(chunk);
				const lines = pending.split("\n");
				pending = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.trim()) continue;
					const msg = JSON.parse(line) as Record<string, unknown>;
					proc.received.push(msg);
					serve?.(msg, proc);
				}
			},
		}),
		stdout: new ReadableStream<Uint8Array>({
			start(c) {
				out = c;
			},
		}),
		stderr: new ReadableStream<Uint8Array>({
			start(c) {
				err = c;
			},
		}),
		emitStdout: (text) => out.enqueue(enc.encode(text)),
		emitStderr: (text) => err.enqueue(enc.encode(text)),
		endStderr: () => err.close(),
		exit: (code) => finish({ kind: "exit", exitCode: code }),
		kill: (sig) => {
			proc.killed.push(sig ?? "SIGTERM");
			finish({ kind: "signal", exitCode: null });
		},
		close: async () => {
			proc.closed = true;
			finish({ kind: "closed", exitCode: null });
		},
		ended,
	};
	return proc;
}

const reply = (proc: FakeProc, id: unknown, result: unknown) =>
	proc.emitStdout(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

/** A minimal MCP server: initialize + one `echo` tool. */
function miniServer(msg: Record<string, unknown>, proc: FakeProc): void {
	const id = msg.id;
	switch (msg.method) {
		case "initialize":
			reply(proc, id, {
				protocolVersion: (msg.params as { protocolVersion: string }).protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "fake-bms", version: "1.0.0" },
			});
			break;
		case "tools/list":
			reply(proc, id, {
				tools: [{ name: "echo", inputSchema: { type: "object" } }],
			});
			break;
		case "tools/call":
			reply(proc, id, {
				content: [
					{
						type: "text",
						text: `echo:${JSON.stringify((msg.params as { arguments: unknown }).arguments)}`,
					},
				],
			});
			break;
		default:
			if (id !== undefined) reply(proc, id, {});
	}
}

const quietLogger = () => {
	const lines: Array<{ msg: string; fields?: unknown }> = [];
	const log = (msg: string, fields?: unknown) => lines.push({ msg, fields });
	return {
		lines,
		logger: {
			debug: log,
			info: log,
			warn: log,
			error: log,
			child: () => undefined,
			isLevelEnabled: () => true,
		},
	};
};

describe("BmsClientTransport (#467)", () => {
	it("frames newline-delimited JSON-RPC both ways, across split chunks", async () => {
		const proc = fakeProc();
		const transport = new BmsClientTransport(async () => proc, { serverName: "t" });
		const got: unknown[] = [];
		transport.onmessage = (m) => got.push(m);
		await transport.start();
		expect(transport.pid).toBe(42);

		await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
		expect(proc.received).toEqual([{ jsonrpc: "2.0", id: 1, method: "ping" }]);

		const a = JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} });
		const b = JSON.stringify({ jsonrpc: "2.0", method: "notifications/x" });
		proc.emitStdout(a.slice(0, 5));
		proc.emitStdout(`${a.slice(5)}\n${b}`);
		proc.emitStdout("\n");
		await Bun.sleep(5);
		expect(got).toEqual([JSON.parse(a), JSON.parse(b)]);
		await transport.close();
	});

	it("survives malformed stdout lines and keeps reading", async () => {
		const proc = fakeProc();
		const transport = new BmsClientTransport(async () => proc, { serverName: "t" });
		const errors: Error[] = [];
		const got: unknown[] = [];
		transport.onerror = (e) => errors.push(e);
		transport.onmessage = (m) => got.push(m);
		await transport.start();
		proc.emitStdout("not json\n");
		proc.emitStdout(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} })}\n`);
		await Bun.sleep(5);
		// The SDK's ReadBuffer may skip or throw on a non-JSON line; either way
		// the next valid message still arrives.
		expect(errors.length).toBeLessThanOrEqual(1);
		expect(got.length).toBe(1);
		await transport.close();
	});

	it("forwards stderr lines to the logger", async () => {
		const proc = fakeProc();
		const { lines, logger } = quietLogger();
		const transport = new BmsClientTransport(async () => proc, { serverName: "srv", logger });
		await transport.start();
		proc.emitStderr("hello\r\nwor");
		proc.emitStderr("ld\n\n");
		await Bun.sleep(5);
		proc.emitStderr("tail");
		proc.exit(0);
		await Bun.sleep(5);
		const stderr = lines.filter((l) => l.msg === "[mcp-bms] server stderr");
		expect(stderr.map((l) => (l.fields as { line: string }).line)).toEqual([
			"hello",
			"world",
			"tail",
		]);
	});

	it("fires onclose once when the program exits, and refuses sends after", async () => {
		const proc = fakeProc();
		const { lines, logger } = quietLogger();
		const transport = new BmsClientTransport(async () => proc, { serverName: "srv", logger });
		let closes = 0;
		transport.onclose = () => closes++;
		await transport.start();
		proc.exit(3);
		await Bun.sleep(5);
		expect(closes).toBe(1);
		expect(lines.some((l) => l.msg === "[mcp-bms] server process ended")).toBe(true);
		await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "x" })).rejects.toThrow();
		await transport.close();
		expect(closes).toBe(1);
	});

	it("close() sends EOF, hangs up, and reports onclose", async () => {
		const proc = fakeProc();
		const transport = new BmsClientTransport(async () => proc, { serverName: "t" });
		let closes = 0;
		transport.onclose = () => closes++;
		await transport.start();
		await transport.close();
		expect(proc.closed).toBe(true);
		expect(closes).toBe(1);
		await transport.close();
		expect(closes).toBe(1);
	});

	it("rejects a double start, a start after close, and closes a late spawn", async () => {
		const proc = fakeProc();
		const transport = new BmsClientTransport(async () => proc, { serverName: "t" });
		await transport.start();
		await expect(transport.start()).rejects.toThrow("already started");
		await transport.close();
		await expect(transport.start()).rejects.toThrow();

		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const late = fakeProc();
		const t2 = new BmsClientTransport(
			async () => {
				await gate;
				return late;
			},
			{ serverName: "t" },
		);
		const starting = t2.start();
		await t2.close();
		release();
		await expect(starting).rejects.toThrow("closed while starting");
		expect(late.closed).toBe(true);
	});
});

describe("MCPClient over transport: bms (#467)", () => {
	it("needs a spawner and a command", async () => {
		await expect(
			new MCPClient({ name: "x", transport: "bms", command: "c" }).connect(),
		).rejects.toThrow("no BMS executor");
		await expect(
			new MCPClient(
				{ name: "x", transport: "bms" },
				{ bmsSpawn: async () => fakeProc(miniServer) },
			).connect(),
		).rejects.toThrow("requires a command");
	});

	it("closes a guest that finishes spawning after connect is aborted", async () => {
		const spawning = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const proc = fakeProc(miniServer);
		const client = new MCPClient(
			{ name: "late-guest", transport: "bms", command: "node" },
			{
				bmsSpawn: async () => {
					spawning.resolve();
					await release.promise;
					return proc;
				},
			},
		);
		const shutdown = new AbortController();
		const outcome = client.connect(shutdown.signal).then(
			() => "connected",
			() => "aborted",
		);
		try {
			await spawning.promise;
			shutdown.abort();
			release.resolve();
			expect(await outcome).toBe("aborted");
			expect(proc.closed).toBe(true);
			expect(proc.received).toEqual([]);
		} finally {
			release.resolve();
			await outcome;
			await client.disconnect();
		}
	});

	it("connects, lists and calls tools, advertises /home/user as root", async () => {
		const procs: FakeProc[] = [];
		const client = new MCPClient(
			{ name: "fake", transport: "bms", command: "node" },
			{
				bmsSpawn: async () => {
					const p = fakeProc(miniServer);
					procs.push(p);
					return p;
				},
				idleTimeoutMs: 0,
			},
		);
		await client.connect();
		expect(client.isBms()).toBe(true);
		expect(client.advertisesRoots()).toBe(true);
		const init = procs[0]?.received[0] as { params: { capabilities: { roots?: unknown } } };
		expect(init.params.capabilities.roots).toBeDefined();
		expect((await client.listTools()).map((t) => t.name)).toEqual(["echo"]);
		const result = await client.callTool("echo", { a: 1 });
		expect(JSON.stringify(result)).toContain('echo:{\\"a\\":1}');
		await client.disconnect();
		expect(client.isConnected()).toBe(false);
	});

	it("parks after idling and respawns on the next request", async () => {
		const procs: FakeProc[] = [];
		const client = new MCPClient(
			{ name: "fake", transport: "bms", command: "node" },
			{
				bmsSpawn: async () => {
					const p = fakeProc(miniServer);
					procs.push(p);
					return p;
				},
				idleTimeoutMs: 20,
			},
		);
		await client.connect();
		await Bun.sleep(80);
		expect(client.isParked()).toBe(true);
		expect(client.isConnected()).toBe(true);
		expect(procs[0]?.closed).toBe(true);
		expect((await client.listTools()).length).toBe(1);
		expect(procs.length).toBe(2);
		expect(client.isParked()).toBe(false);
		await client.disconnect();
		expect(client.isParked()).toBe(false);
	});

	it("parks when the program exits on its own and respawns on use", async () => {
		const procs: FakeProc[] = [];
		const client = new MCPClient(
			{ name: "fake", transport: "bms", command: "node" },
			{
				bmsSpawn: async () => {
					const p = fakeProc(miniServer);
					procs.push(p);
					return p;
				},
				idleTimeoutMs: 0,
			},
		);
		await client.connect();
		procs[0]?.exit(1);
		await Bun.sleep(10);
		expect(client.isParked()).toBe(true);
		const result = await client.callToolRaw("echo", {});
		expect(JSON.stringify(result)).toContain("echo:");
		expect(procs.length).toBe(2);
		await client.disconnect();
	});

	it("answers roots/list with guest roots", async () => {
		let proc!: FakeProc;
		const client = new MCPClient(
			{ name: "fake", transport: "bms", command: "node" },
			{
				bmsSpawn: async () => {
					proc = fakeProc(miniServer);
					return proc;
				},
				idleTimeoutMs: 0,
			},
		);
		await client.connect();
		proc.emitStdout(`${JSON.stringify({ jsonrpc: "2.0", id: "r1", method: "roots/list" })}\n`);
		await Bun.sleep(20);
		const response = proc.received.find((m) => (m as { id?: unknown }).id === "r1") as {
			result: { roots: unknown[] };
		};
		expect(response.result.roots).toEqual([{ uri: "file:///home/user", name: "user" }]);
		expect(await client.setRoots(["/home/user/data"])).toBe(true);
		expect(await client.setRoots(["/home/user/data"])).toBe(false);
		await client.disconnect();
	});
});

describe("BMS MCP start-up diagnostics", () => {
	it("records the stderr tail, exit, and a connect error that names the exit", async () => {
		resetBmsMcpDiagnostics();
		const client = new MCPClient(
			{ name: "dies", transport: "bms", command: "bun" },
			{
				bmsSpawn: async () =>
					fakeProc((msg, proc) => {
						if (msg.method !== "initialize") return;
						proc.emitStderr("bun: no bun latest for linux-aarch64 on the npm registry\n");
						setTimeout(() => proc.exit(127), 5);
					}),
				idleTimeoutMs: 0,
			},
		);
		await expect(client.connect()).rejects.toThrow();
		await Bun.sleep(10);
		const diag = getBmsMcpDiagnostics("dies");
		expect(diag?.stderr_tail).toEqual(["bun: no bun latest for linux-aarch64 on the npm registry"]);
		expect(diag?.last_exit).toEqual({ kind: "exit", exit_code: 127 });
		expect(diag?.last_error).toContain("exit 127");
		expect(typeof diag?.last_error_at).toBe("string");
	});

	it("includes stderr delivered after both exit and connect rejection in the recorded error", async () => {
		const name = "late-stderr";
		const proc = fakeProc((msg, child) => {
			if (msg.method === "initialize") child.exit(127);
		}, true);
		const emitted = Promise.withResolvers<void>();
		const client = new MCPClient(
			{ name, transport: "bms", command: "bun" },
			{
				bmsSpawn: async () => proc,
				idleTimeoutMs: 0,
				logger: {
					...quietLogger().logger,
					info: (msg: string) => {
						if (msg === "[mcp-bms] server stderr") emitted.resolve();
					},
				},
			},
		);
		try {
			await expect(client.connect()).rejects.toThrow("exit 127");
			const before = getBmsMcpDiagnostics(name);
			expect(before?.stderr_tail).toEqual([]);
			proc.emitStderr("final diagnostic\n");
			await emitted.promise;
			const after = getBmsMcpDiagnostics(name);
			expect(after?.stderr_tail).toEqual(["final diagnostic"]);
			expect(after?.last_error).toBe(`${before?.last_error}; stderr: final diagnostic`);
			expect(after?.last_error_at).toBe(before?.last_error_at);
		} finally {
			proc.endStderr();
			resetBmsMcpDiagnostics(name);
		}
	});

	it("does not attribute a previous spawn's late stderr to a failed retry", async () => {
		const name = "retry-before-stderr-drains";
		const previous = fakeProc((msg, child) => {
			if (msg.method === "initialize") child.exit(127);
		}, true);
		const retry = fakeProc((msg, child) => {
			if (msg.method === "initialize") child.exit(2);
		}, true);
		const oldLineRead = Promise.withResolvers<void>();
		const newLineRead = Promise.withResolvers<void>();
		const client = (proc: FakeProc, lineRead: () => void) =>
			new MCPClient(
				{ name, transport: "bms", command: "bun" },
				{
					bmsSpawn: async () => proc,
					idleTimeoutMs: 0,
					logger: {
						...quietLogger().logger,
						info: (msg) => {
							if (msg === "[mcp-bms] server stderr") lineRead();
						},
					},
				},
			);
		try {
			await expect(client(previous, oldLineRead.resolve).connect()).rejects.toThrow("exit 127");
			await expect(client(retry, newLineRead.resolve).connect()).rejects.toThrow("exit 2");
			const before = getBmsMcpDiagnostics(name);
			previous.emitStderr("previous spawn diagnostic\n");
			await oldLineRead.promise;
			expect(getBmsMcpDiagnostics(name)).toEqual(before);
			retry.emitStderr("retry diagnostic\n");
			await newLineRead.promise;
			expect(getBmsMcpDiagnostics(name)).toMatchObject({
				last_exit: { kind: "exit", exit_code: 2 },
				last_error: `${before?.last_error}; stderr: retry diagnostic`,
				stderr_tail: ["retry diagnostic"],
			});
		} finally {
			previous.endStderr();
			retry.endStderr();
			resetBmsMcpDiagnostics(name);
		}
	});

	it("clears the error on a successful connect and caps the stderr tail", async () => {
		resetBmsMcpDiagnostics();
		const client = new MCPClient(
			{ name: "chatty", transport: "bms", command: "node" },
			{
				bmsSpawn: async () =>
					fakeProc((msg, proc) => {
						if (msg.method === "initialize") {
							for (let i = 0; i < 30; i++) proc.emitStderr(`line ${i}\n`);
						}
						miniServer(msg, proc);
					}),
				idleTimeoutMs: 0,
			},
		);
		await client.connect();
		await Bun.sleep(10);
		const diag = getBmsMcpDiagnostics("chatty");
		expect(diag?.last_error).toBeNull();
		expect(typeof diag?.connected_at).toBe("string");
		expect(diag?.stderr_tail.length).toBe(20);
		expect(diag?.stderr_tail.at(-1)).toBe("line 29");
		await client.disconnect();
		resetBmsMcpDiagnostics("chatty");
		expect(getBmsMcpDiagnostics("chatty")).toBeNull();
	});
});

describe("toGuestMcpRoots", () => {
	it("encodes POSIX guest paths and dedupes", () => {
		expect(toGuestMcpRoots(["/home/user", "home/user", "/a b/c", "/"])).toEqual([
			{ uri: "file:///home/user", name: "user" },
			{ uri: "file:///a%20b/c", name: "c" },
			{ uri: "file:///" },
		]);
	});
});

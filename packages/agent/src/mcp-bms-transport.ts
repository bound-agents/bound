/**
 * MCP client transport over a BMS (unkernel guest) subprocess (#467).
 *
 * A BMS-jailed MCP server is an ordinary stdio MCP server running inside the
 * unkernel guest. Its stdin/stdout carry newline-delimited JSON-RPC exactly as
 * the stdio transport does; stderr is forwarded line by line to Bound's logger.
 */
import type { Logger } from "@bound/shared";
import {
	type JSONRPCMessage,
	ReadBuffer,
	serializeMessage,
	type Transport,
} from "@modelcontextprotocol/client";
import { beginBmsMcpSpawn } from "./bms-mcp-diagnostics";

/** The slice of a spawned guest program the transport drives (an `UnkernelSubprocess`). */
export interface BmsSubprocess {
	readonly pid: number;
	readonly stdin: WritableStream<Uint8Array | string>;
	readonly stdout: ReadableStream<Uint8Array>;
	readonly stderr: ReadableStream<Uint8Array>;
	kill(signal?: string): void;
	close(): Promise<void>;
	readonly ended: Promise<{ kind: string; exitCode: number | null }>;
}

/** Starts the guest program for one connection. */
export type BmsSubprocessSpawner = () => Promise<BmsSubprocess>;

export interface BmsClientTransportOptions {
	/** Server name, for log fields. */
	serverName: string;
	logger?: Pick<Logger, "warn" | "info" | "debug">;
}

/** How long close() waits for the program to end after hang-up before SIGKILL. */
const CLOSE_GRACE_MS = 2_000;

/**
 * `Transport` over a BMS subprocess. `start()` spawns the program and pumps its
 * stdout through the SDK's `ReadBuffer` (one JSON-RPC message per line);
 * `send()` writes one serialized message to stdin; `close()` sends EOF, hangs
 * up, and reports `onclose` once. A program that exits on its own also closes
 * the transport.
 */
export class BmsClientTransport implements Transport {
	onclose?: () => void;
	onerror?: (error: Error) => void;
	onmessage?: (message: JSONRPCMessage) => void;

	private process: BmsSubprocess | null = null;
	private writer: WritableStreamDefaultWriter<Uint8Array | string> | null = null;
	private readonly readBuffer = new ReadBuffer();
	private closed = false;
	private readonly encoder = new TextEncoder();
	private diagnostics?: ReturnType<typeof beginBmsMcpSpawn>;

	constructor(
		private readonly spawn: BmsSubprocessSpawner,
		private readonly options: BmsClientTransportOptions,
	) {}

	/** The guest pid while the program runs. */
	get pid(): number | undefined {
		return this.process?.pid;
	}

	describeConnectFailure(error: unknown): string | undefined {
		return this.diagnostics?.connectFailed(error);
	}

	recordConnected(): void {
		this.diagnostics?.connected();
	}

	async start(): Promise<void> {
		if (this.diagnostics) throw new Error("BmsClientTransport already started");
		if (this.closed) throw new Error("BmsClientTransport is closed");
		const diagnostics = beginBmsMcpSpawn(this.options.serverName);
		this.diagnostics = diagnostics;
		const proc = await this.spawn();
		if (this.closed) {
			await proc.close().catch(() => {});
			throw new Error("BmsClientTransport closed while starting");
		}
		this.process = proc;
		this.writer = proc.stdin.getWriter();
		void this.pumpStdout(proc.stdout);
		void this.pumpStderr(proc.stderr, diagnostics.stderr);
		void proc.ended.then(
			(end) => {
				diagnostics.exit(end.kind, end.exitCode);
				if (!this.closed) {
					this.options.logger?.warn("[mcp-bms] server process ended", {
						server: this.options.serverName,
						kind: end.kind,
						exitCode: end.exitCode,
					});
				}
				this.finish();
			},
			() => this.finish(),
		);
	}

	async send(message: JSONRPCMessage): Promise<void> {
		if (!this.writer || this.closed) throw new Error("BmsClientTransport is not connected");
		await this.writer.write(this.encoder.encode(serializeMessage(message)));
	}

	async close(): Promise<void> {
		if (this.closed) return;
		const proc = this.process;
		const writer = this.writer;
		this.closed = true;
		if (proc) {
			try {
				await writer?.close();
			} catch {
				// stdin already gone: the program ended.
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			const grace = new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), CLOSE_GRACE_MS);
				(timer as { unref?: () => void }).unref?.();
			});
			await proc.close().catch(() => {});
			const settled = await Promise.race([proc.ended.then(() => "ended" as const), grace]).catch(
				() => "ended" as const,
			);
			clearTimeout(timer);
			if (settled === "timeout") {
				try {
					proc.kill("SIGKILL");
				} catch {
					// Already gone.
				}
			}
		}
		this.finish();
	}

	private finishedReported = false;

	private finish(): void {
		this.closed = true;
		this.readBuffer.clear();
		if (this.finishedReported) return;
		this.finishedReported = true;
		this.onclose?.();
	}

	private async pumpStdout(stream: ReadableStream<Uint8Array>): Promise<void> {
		const reader = stream.getReader();
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				this.readBuffer.append(Buffer.from(value));
				this.drainMessages();
			}
		} catch (error) {
			if (!this.closed) this.onerror?.(error instanceof Error ? error : new Error(String(error)));
		} finally {
			reader.releaseLock();
		}
	}

	private drainMessages(): void {
		for (;;) {
			let message: JSONRPCMessage | null;
			try {
				message = this.readBuffer.readMessage();
			} catch (error) {
				// A malformed line (e.g. stray stdout logging) is reported, not fatal.
				this.onerror?.(error instanceof Error ? error : new Error(String(error)));
				continue;
			}
			if (message === null) return;
			this.onmessage?.(message);
		}
	}

	private async pumpStderr(
		stream: ReadableStream<Uint8Array>,
		recordStderr: (line: string) => void,
	): Promise<void> {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let pending = "";
		const emit = (line: string) => {
			const text = line.replace(/\r$/, "");
			if (text.trim() === "") return;
			recordStderr(text);
			this.options.logger?.info("[mcp-bms] server stderr", {
				server: this.options.serverName,
				line: text,
			});
		};
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				pending += decoder.decode(value, { stream: true });
				const lines = pending.split("\n");
				pending = lines.pop() ?? "";
				for (const line of lines) emit(line);
			}
		} catch {
			// stderr is diagnostics only.
		} finally {
			pending += decoder.decode();
			if (pending) emit(pending);
			reader.releaseLock();
		}
	}
}

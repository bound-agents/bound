// The stdio side of `boundless --acp` (#816). The editor's JSON-RPC traffic is
// newline-delimited JSON on stdin/stdout. Framing it here, instead of through
// the SDK's ndJsonStream, gives an upgrade re-exec what it needs: an exact
// count of requests awaiting a response, a point where input stops being
// dispatched (bytes read after it go to the replacement process), a flush of
// every response already written, and a way to replay `initialize` inside the
// replacement without the editor seeing a response.

import type { AnyMessage, AnyRequest, AnyResponse, Stream } from "@agentclientprotocol/sdk";

/** Byte-level stdio the wire reads and writes (injectable for tests). */
export interface AcpStdio {
	/** Deliver input chunks to `onChunk` until {@link stopReading}; `onEnd` at EOF. */
	startReading(onChunk: (chunk: Uint8Array) => void, onEnd: () => void): void;
	/** Stop delivering input; returns bytes already read but not delivered. */
	stopReading(): Uint8Array;
	/** Write to the output; resolves once the bytes reached the OS. */
	write(text: string): Promise<void>;
}

/** {@link AcpStdio} over this process's stdin and stdout. */
export function processStdio(): AcpStdio {
	let onData: ((chunk: Buffer) => void) | null = null;
	let onEnd: (() => void) | null = null;
	return {
		startReading(onChunk, end) {
			onData = (chunk) => onChunk(new Uint8Array(chunk));
			onEnd = end;
			process.stdin.on("data", onData);
			process.stdin.once("end", onEnd);
			process.stdin.resume();
		},
		stopReading() {
			if (onData) process.stdin.off("data", onData);
			if (onEnd) process.stdin.off("end", onEnd);
			onData = null;
			onEnd = null;
			process.stdin.pause();
			const rest: Buffer[] = [];
			for (;;) {
				const chunk = process.stdin.read() as Buffer | null;
				if (chunk === null) break;
				rest.push(chunk);
			}
			return new Uint8Array(Buffer.concat(rest));
		},
		write(text) {
			return new Promise((resolve, reject) => {
				process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
			});
		},
	};
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
	if (a.length === 0) return b;
	if (b.length === 0) return a;
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

function idKey(id: unknown): string {
	return JSON.stringify(id);
}

function isRequest(message: AnyMessage): message is AnyRequest {
	return "method" in message && "id" in message && message.id !== undefined;
}

function isResponse(message: AnyMessage): message is AnyResponse {
	return !("method" in message) && "id" in message;
}

export interface AcpWireOptions {
	stdio: AcpStdio;
	/** Called after the number of editor requests awaiting a response changes. */
	onActivity?: () => void;
	/** An input line that is not a JSON-RPC message; it is dropped. */
	onInvalidLine?: (error: string) => void;
}

/** JSON-RPC message stream over {@link AcpStdio} for the SDK agent app. */
export class AcpWire {
	readonly stream: Stream;
	private controller: ReadableStreamDefaultController<AnyMessage> | null = null;
	private readonly decoder = new TextDecoder();
	private buffered: Uint8Array = new Uint8Array(0);
	private readonly awaitingResponse = new Set<string>();
	private readonly internal = new Map<string, (response: AnyResponse) => void>();
	private readonly pendingWrites = new Set<Promise<void>>();
	private reading = false;
	private handedOff = false;

	constructor(private readonly opts: AcpWireOptions) {
		const readable = new ReadableStream<AnyMessage>({
			start: (controller) => {
				this.controller = controller;
			},
		});
		const writable = new WritableStream<AnyMessage>({
			write: (message) => this.writeMessage(message),
		});
		this.stream = { readable, writable };
	}

	/** Whether an editor request is still waiting for its response. */
	get busy(): boolean {
		return this.awaitingResponse.size > 0;
	}

	/** Start dispatching stdin, after any `pending` bytes a previous process handed over. */
	startReading(pending: Uint8Array = new Uint8Array(0)): void {
		this.reading = true;
		this.feed(pending);
		this.opts.stdio.startReading(
			(chunk) => this.feed(chunk),
			() => this.controller?.close(),
		);
	}

	/**
	 * Send a request to the agent app that the editor never sees; resolves with
	 * the agent's response, which is not written to stdout.
	 */
	requestInternally(request: AnyRequest): Promise<AnyResponse> {
		return new Promise((resolve) => {
			this.internal.set(idKey(request.id), resolve);
			this.controller?.enqueue(request);
		});
	}

	/**
	 * Stop dispatching input and flush every write already made. Returns the
	 * input bytes read but never dispatched; afterwards nothing more is written.
	 */
	async handOff(): Promise<Uint8Array> {
		this.reading = false;
		const rest = this.opts.stdio.stopReading();
		while (this.pendingWrites.size > 0) await Promise.all([...this.pendingWrites]);
		this.handedOff = true;
		const pending = concatBytes(this.buffered, rest);
		this.buffered = new Uint8Array(0);
		return pending;
	}

	private feed(chunk: Uint8Array): void {
		if (!this.reading) {
			this.buffered = concatBytes(this.buffered, chunk);
			return;
		}
		let data = concatBytes(this.buffered, chunk);
		for (;;) {
			const newline = data.indexOf(0x0a);
			if (newline < 0) break;
			const line = data.subarray(0, newline);
			data = data.subarray(newline + 1);
			this.dispatchLine(this.decoder.decode(line));
		}
		this.buffered = data.slice();
	}

	private dispatchLine(text: string): void {
		const trimmed = text.trim();
		if (trimmed.length === 0) return;
		let message: AnyMessage;
		try {
			message = JSON.parse(trimmed) as AnyMessage;
		} catch (error) {
			this.opts.onInvalidLine?.((error as Error).message);
			return;
		}
		if (typeof message !== "object" || message === null || Array.isArray(message)) {
			this.opts.onInvalidLine?.("not a JSON-RPC object");
			return;
		}
		if (isRequest(message)) {
			this.awaitingResponse.add(idKey(message.id));
			this.opts.onActivity?.();
		}
		this.controller?.enqueue(message);
	}

	private async writeMessage(message: AnyMessage): Promise<void> {
		if (this.handedOff) return;
		let answered = false;
		if (isResponse(message)) {
			const key = idKey(message.id);
			const internal = this.internal.get(key);
			if (internal) {
				this.internal.delete(key);
				internal(message);
				return;
			}
			answered = this.awaitingResponse.delete(key);
		}
		const write = this.opts.stdio.write(`${JSON.stringify(message)}\n`);
		this.pendingWrites.add(write);
		try {
			await write;
		} finally {
			this.pendingWrites.delete(write);
			if (answered) this.opts.onActivity?.();
		}
	}
}

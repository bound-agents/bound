import { describe, expect, it } from "bun:test";
import type { AnyMessage } from "@agentclientprotocol/sdk";
import { type AcpStdio, AcpWire } from "../wire";

function fakeStdio() {
	let onChunk: ((chunk: Uint8Array) => void) | null = null;
	const written: string[] = [];
	let unread = new Uint8Array(0);
	let releaseWrite: (() => void) | null = null;
	let holdWrites = false;
	const stdio: AcpStdio = {
		startReading(chunk) {
			onChunk = chunk;
		},
		stopReading() {
			onChunk = null;
			const rest = unread;
			unread = new Uint8Array(0);
			return rest;
		},
		write(text) {
			written.push(text);
			if (!holdWrites) return Promise.resolve();
			return new Promise((resolve) => {
				releaseWrite = resolve;
			});
		},
	};
	return {
		stdio,
		written,
		send(text: string) {
			onChunk?.(new TextEncoder().encode(text));
		},
		setUnread(text: string) {
			unread = new TextEncoder().encode(text);
		},
		hold() {
			holdWrites = true;
		},
		release() {
			releaseWrite?.();
		},
	};
}

async function readOne(wire: AcpWire): Promise<AnyMessage> {
	const reader = wire.stream.readable.getReader();
	const { value } = await reader.read();
	reader.releaseLock();
	return value as AnyMessage;
}

describe("AcpWire", () => {
	it("frames newline-delimited messages, including lines split across chunks", async () => {
		const io = fakeStdio();
		const wire = new AcpWire({ stdio: io.stdio });
		wire.startReading();
		io.send('{"jsonrpc":"2.0","id":1,"meth');
		io.send('od":"initialize","params":{}}\n');
		const message = await readOne(wire);
		expect(message).toEqual({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
	});

	it("is busy from an editor request until its response is written", async () => {
		const io = fakeStdio();
		let changes = 0;
		const wire = new AcpWire({ stdio: io.stdio, onActivity: () => changes++ });
		wire.startReading();
		io.send('{"jsonrpc":"2.0","id":7,"method":"session/prompt","params":{}}\n');
		expect(wire.busy).toBe(true);
		const writer = wire.stream.writable.getWriter();
		await writer.write({ jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } });
		expect(wire.busy).toBe(false);
		expect(changes).toBe(2);
		expect(io.written).toEqual(['{"jsonrpc":"2.0","id":7,"result":{"stopReason":"end_turn"}}\n']);
	});

	it("notifications and agent-initiated requests do not make it busy", async () => {
		const io = fakeStdio();
		const wire = new AcpWire({ stdio: io.stdio });
		wire.startReading();
		io.send('{"jsonrpc":"2.0","method":"session/cancel","params":{}}\n');
		expect(wire.busy).toBe(false);
		const writer = wire.stream.writable.getWriter();
		await writer.write({ jsonrpc: "2.0", id: 3, method: "fs/read_text_file", params: {} });
		expect(wire.busy).toBe(false);
	});

	it("answers internal requests without writing to stdout", async () => {
		const io = fakeStdio();
		const wire = new AcpWire({ stdio: io.stdio });
		const response = wire.requestInternally({ jsonrpc: "2.0", id: "x", method: "initialize" });
		const request = await readOne(wire);
		expect(request).toMatchObject({ id: "x", method: "initialize" });
		const writer = wire.stream.writable.getWriter();
		await writer.write({ jsonrpc: "2.0", id: "x", result: { ok: true } });
		expect(await response).toEqual({ jsonrpc: "2.0", id: "x", result: { ok: true } });
		expect(io.written).toEqual([]);
	});

	it("drops invalid lines and keeps reading", async () => {
		const io = fakeStdio();
		const invalid: string[] = [];
		const wire = new AcpWire({ stdio: io.stdio, onInvalidLine: (e) => invalid.push(e) });
		wire.startReading();
		io.send('not json\n[1]\n{"jsonrpc":"2.0","method":"n"}\n');
		expect(invalid).toHaveLength(2);
		expect(await readOne(wire)).toEqual({ jsonrpc: "2.0", method: "n" });
	});

	it("handOff flushes pending writes and returns undispatched bytes", async () => {
		const io = fakeStdio();
		const wire = new AcpWire({ stdio: io.stdio });
		wire.startReading();
		io.send('{"jsonrpc":"2.0","method":"partial"');
		io.setUnread(',"params":{}}\n');
		io.hold();
		const writer = wire.stream.writable.getWriter();
		void writer.write({ jsonrpc: "2.0", method: "session/update", params: {} });
		// Let the stream hand the message to the sink before handing off.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(io.written).toHaveLength(1);
		let handed: Uint8Array | null = null;
		const done = wire.handOff().then((bytes) => {
			handed = bytes;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(handed).toBeNull();
		io.release();
		await done;
		expect(new TextDecoder().decode(handed ?? new Uint8Array())).toBe(
			'{"jsonrpc":"2.0","method":"partial","params":{}}\n',
		);
		await writer.write({ jsonrpc: "2.0", method: "after" });
		expect(io.written).toHaveLength(1);
	});

	it("replays handed-over bytes before new input", async () => {
		const io = fakeStdio();
		const wire = new AcpWire({ stdio: io.stdio });
		wire.startReading(new TextEncoder().encode('{"jsonrpc":"2.0","id":9,"method":"a"}\n'));
		expect(wire.busy).toBe(true);
		expect(await readOne(wire)).toMatchObject({ id: 9, method: "a" });
	});
});

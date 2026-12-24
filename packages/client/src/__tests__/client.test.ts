import { describe, expect, it, vi } from "bun:test";
import { BoundClient } from "../client";

describe("BoundClient connection state machine", () => {
	it("does not re-emit 'connection:state' for no-op transitions", () => {
		const client = new BoundClient("http://localhost:3001");
		const transitions: string[] = [];
		client.on("connection:state", (state) => {
			transitions.push(state);
		});

		const setState = (
			client as unknown as { setConnectionState(s: string): void }
		).setConnectionState.bind(client);

		setState("connecting");
		setState("connecting"); // duplicate — must not re-fire
		setState("connected");
		setState("connected"); // duplicate — must not re-fire

		expect(transitions).toEqual(["connecting", "connected"]);
	});
});

describe("BoundClient sendMessage", () => {
	it("returns false without a socket", () => {
		const client = new BoundClient("http://localhost:3001");
		expect(client.sendMessage("thread-1", "hello")).toBe(false);
	});

	it.each([WebSocket.CONNECTING, WebSocket.CLOSING, WebSocket.CLOSED])(
		"returns false and writes no frame in socket state %i",
		(readyState) => {
			const client = new BoundClient("http://localhost:3001");
			const send = vi.fn();
			(client as unknown as { ws: unknown }).ws = { readyState, send };
			expect(client.sendMessage("thread-1", "hello")).toBe(false);
			expect(send).not.toHaveBeenCalled();
		},
	);

	it("returns true after sending one frame with every uploaded attachment id", () => {
		const client = new BoundClient("http://localhost:3001");
		const send = vi.fn((_data: string) => {});
		(client as unknown as { ws: unknown }).ws = { readyState: WebSocket.OPEN, send };
		expect(client.sendMessage("thread-1", "hello", { fileIds: ["first", "second"] })).toBe(true);
		expect(send).toHaveBeenCalledTimes(1);
		expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({
			type: "message:send",
			thread_id: "thread-1",
			content: "hello",
			file_ids: ["first", "second"],
		});
	});
});

describe("daemon build tracking (#344)", () => {
	const welcome = (version: string, commit: string) =>
		JSON.stringify({ type: "session:welcome", version, commit_hash: commit });

	it("pins the first build and emits daemon:version_changed when a reconnect reaches another", () => {
		const client = new BoundClient("http://localhost:3001");
		const changes: unknown[] = [];
		client.on("daemon:version_changed", (data) => changes.push(data));
		client.handleWsMessage(welcome("0.0.279", "aaa"));
		expect(client.daemonBuild).toEqual({ version: "0.0.279", commit_hash: "aaa" });
		expect(client.daemonVersionChanged).toBe(false);
		client.handleWsMessage(welcome("0.0.279", "aaa"));
		expect(changes).toEqual([]);
		client.handleWsMessage(welcome("0.0.280", "bbb"));
		expect(client.daemonVersionChanged).toBe(true);
		expect(changes).toEqual([
			{
				previous: { version: "0.0.279", commit_hash: "aaa" },
				current: { version: "0.0.280", commit_hash: "bbb" },
			},
		]);
	});

	it("ignores a malformed welcome", () => {
		const client = new BoundClient("http://localhost:3001");
		client.handleWsMessage(JSON.stringify({ type: "session:welcome", version: 1 }));
		expect(client.daemonBuild).toBeNull();
	});
});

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
	it("sends every uploaded attachment id in one message", () => {
		const client = new BoundClient("http://localhost:3001");
		const send = vi.fn();
		(client as unknown as { sendWsMessage: typeof send }).sendWsMessage = send;
		client.sendMessage("thread-1", "hello", { fileIds: ["first", "second"] });
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ file_ids: ["first", "second"] }));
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

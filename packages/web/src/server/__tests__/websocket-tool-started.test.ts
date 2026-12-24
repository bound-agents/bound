import { expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

it("forwards a flat tool:started frame only to subscribers of the invoking thread", () => {
	const eventBus = new TypedEventEmitter();
	const handler = createWebSocketHandler({ eventBus });
	function connect(threadId?: string) {
		const frames: Array<{ type: string }> = [];
		const ws = {
			readyState: 1,
			send(message: string | Buffer) {
				if (typeof message === "string") frames.push(JSON.parse(message));
			},
		} as unknown as ServerWebSocket<unknown>;
		handler.open(ws);
		if (threadId) {
			handler.message(ws, JSON.stringify({ type: "thread:subscribe", thread_id: threadId }));
		}
		return () => frames.filter(({ type }) => type === "tool:started");
	}
	try {
		const subscribed = connect("invoking-thread");
		const other = connect("other-thread");
		const unsubscribed = connect();
		const event = {
			thread_id: "invoking-thread",
			call_id: "daemon-call",
			tool: "bms_bash",
			args: { command: "pwd" },
		};
		eventBus.emit("tool:started", event);
		expect(subscribed()).toEqual([{ type: "tool:started", ...event }]);
		expect(other()).toEqual([]);
		expect(unsubscribed()).toEqual([]);
	} finally {
		handler.cleanup();
	}
});

it("sends ephemeral output only to subscribed sockets without backpressure", () => {
	const eventBus = new TypedEventEmitter();
	const handler = createWebSocketHandler({ eventBus });
	function connect(threadId: string, buffered: number) {
		const output: unknown[] = [];
		const ws = {
			readyState: 1,
			getBufferedAmount: () => buffered,
			send(raw: string) {
				const frame = JSON.parse(raw);
				if (frame.type === "tool:output") output.push(frame);
			},
		} as unknown as ServerWebSocket<unknown>;
		handler.open(ws);
		handler.message(ws, JSON.stringify({ type: "thread:subscribe", thread_id: threadId }));
		return output;
	}
	try {
		const live = connect("one", 0);
		const slow = connect("one", 128 * 1024);
		const other = connect("two", 0);
		const data = { thread_id: "one", call_id: "id", stream: "stdout" as const, chunk: "hello" };
		eventBus.emit("tool:output", data);
		expect(live).toEqual([{ type: "tool:output", ...data }]);
		expect(slow).toEqual([]);
		expect(other).toEqual([]);
	} finally {
		handler.cleanup();
	}
});

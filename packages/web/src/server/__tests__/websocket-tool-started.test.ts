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

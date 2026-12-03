import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

// #391: `llm:refusal` / `llm:fallback` reach the Web UI live over WS, scoped to
// the thread's subscribers.

class MockWebSocket {
	readyState = 1;
	frames: Array<{ type?: string; data?: Record<string, unknown> }> = [];
	send(message: string | Buffer) {
		if (typeof message === "string") this.frames.push(JSON.parse(message));
	}
}

describe("WS llm:refusal / llm:fallback broadcast (#391)", () => {
	let eventBus: TypedEventEmitter;
	let handler: ReturnType<typeof createWebSocketHandler>;
	let subscribed: MockWebSocket;
	let other: MockWebSocket;

	beforeEach(() => {
		eventBus = new TypedEventEmitter();
		handler = createWebSocketHandler({ eventBus });
		subscribed = new MockWebSocket();
		other = new MockWebSocket();
		handler.open(subscribed as unknown as ServerWebSocket<unknown>);
		handler.open(other as unknown as ServerWebSocket<unknown>);
		handler.message(
			subscribed as unknown as ServerWebSocket<unknown>,
			JSON.stringify({ type: "thread:subscribe", thread_id: "t-1" }),
		);
		handler.message(
			other as unknown as ServerWebSocket<unknown>,
			JSON.stringify({ type: "thread:subscribe", thread_id: "t-2" }),
		);
	});

	afterEach(() => handler.cleanup());

	const ofType = (ws: MockWebSocket, type: string) => ws.frames.filter((f) => f.type === type);

	it("broadcasts llm:refusal to the thread's subscribers only", () => {
		eventBus.emit("llm:refusal", {
			thread_id: "t-1",
			model: "claude-opus-5-5",
			route_id: "hub:bedrock:opus",
			vendor: "anthropic",
			category: "cyber",
			substitutable: true,
		});
		const frames = ofType(subscribed, "llm:refusal");
		expect(frames).toHaveLength(1);
		expect(frames[0].data).toMatchObject({ thread_id: "t-1", category: "cyber" });
		expect(ofType(other, "llm:refusal")).toHaveLength(0);
	});

	it("broadcasts llm:fallback with the refused and substitute models", () => {
		eventBus.emit("llm:fallback", {
			thread_id: "t-1",
			refused_model: "claude-opus-5-5",
			substitute_model: "glm-5-4",
			credit_redeemed: false,
			policy_mode: "auto",
		});
		const frames = ofType(subscribed, "llm:fallback");
		expect(frames).toHaveLength(1);
		expect(frames[0].data).toMatchObject({
			refused_model: "claude-opus-5-5",
			substitute_model: "glm-5-4",
		});
		expect(ofType(other, "llm:fallback")).toHaveLength(0);
	});

	it("stops broadcasting after cleanup", () => {
		handler.cleanup();
		eventBus.emit("llm:fallback", {
			thread_id: "t-1",
			refused_model: "a",
			substitute_model: null,
			credit_redeemed: false,
			policy_mode: "never",
		});
		expect(ofType(subscribed, "llm:fallback")).toHaveLength(0);
	});
});

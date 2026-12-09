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

	// #387: the usage-limit park and its clearing reach the thread's subscribers.
	it("broadcasts llm:rate_limit_parked and llm:rate_limit_park_cleared to the thread only", () => {
		eventBus.emit("llm:rate_limit_parked", {
			thread_id: "t-1",
			model: "gpt-6-sol",
			route_id: "spoke:chatgpt-oauth:sol",
			resets_at: "2026-12-03T21:00:00.000Z",
			resume_at: "2026-12-03T21:00:02.000Z",
			resume_task_id: "task-1",
		});
		eventBus.emit("llm:rate_limit_park_cleared", {
			thread_id: "t-1",
			reason: "superseded",
			cancelled_task_ids: ["task-1"],
		});
		const parked = ofType(subscribed, "llm:rate_limit_parked");
		expect(parked).toHaveLength(1);
		expect(parked[0].data).toMatchObject({
			model: "gpt-6-sol",
			resets_at: "2026-12-03T21:00:00.000Z",
		});
		expect(ofType(subscribed, "llm:rate_limit_park_cleared")).toHaveLength(1);
		expect(ofType(other, "llm:rate_limit_parked")).toHaveLength(0);
		expect(ofType(other, "llm:rate_limit_park_cleared")).toHaveLength(0);
	});
});

describe("WS thread:updated broadcast (#540)", () => {
	it("forwards thread:updated to the thread's subscribers only, flat-framed", () => {
		const eventBus = new TypedEventEmitter();
		const handler = createWebSocketHandler({ eventBus });
		const subscribed = new MockWebSocket();
		const other = new MockWebSocket();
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
		try {
			eventBus.emit("thread:updated", { thread_id: "t-1", title: "Generated" });
			const frames = subscribed.frames.filter((f) => f.type === "thread:updated");
			expect(frames).toEqual([
				{ type: "thread:updated", thread_id: "t-1", title: "Generated" } as never,
			]);
			expect(other.frames.filter((f) => f.type === "thread:updated")).toHaveLength(0);

			handler.cleanup();
			eventBus.emit("thread:updated", { thread_id: "t-1", title: "After cleanup" });
			expect(subscribed.frames.filter((f) => f.type === "thread:updated")).toHaveLength(1);
		} finally {
			handler.cleanup();
		}
	});
});

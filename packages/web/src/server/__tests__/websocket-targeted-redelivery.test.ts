import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, enqueueClientToolCall } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

// #804: a call from thread T targeted at a satellite whose session serves
// another thread U is pending while that satellite is disconnected. When it
// reconnects, redelivery must find the call by satellite ref, not only by the
// threads the new connection subscribes to, and run it exactly once.

const SITE = "session-site";
const THREAD = "thread-804";
const OTHER_THREAD = "thread-804-other";
const REF = "bound@MSI";
const CALL = "call-804";

class MockWebSocket {
	readyState = 1;
	messages: Array<Record<string, unknown>> = [];
	send(message: string) {
		this.messages.push(JSON.parse(message));
	}
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

function setup() {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, 'MSI', '[]', 1, ?, ?, 0)",
		[SITE, now, now],
	);
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u', 'U', NULL, ?, ?, 0)",
		[now, now],
	);
	for (const id of [THREAD, OTHER_THREAD]) {
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, 'u', 'boundless', 'localhost', 0, 't', ?, ?, ?, 0)",
			[id, now, now, now],
		);
	}
	const eventBus = new TypedEventEmitter();
	const handler = createWebSocketHandler({ eventBus, db, siteId: SITE, defaultUserId: "u" });
	cleanups.push(
		() => db.close(),
		() => handler.cleanup(),
	);
	return { db, eventBus, handler };
}

type Handler = ReturnType<typeof setup>["handler"];

function connectSatellite(handler: Handler, threads: string[]) {
	const ws = new MockWebSocket();
	const sws = ws as unknown as ServerWebSocket<unknown>;
	handler.open(sws);
	for (const threadId of threads) {
		handler.message(sws, JSON.stringify({ type: "thread:subscribe", thread_id: threadId }));
	}
	const configure = JSON.stringify({
		type: "session:configure",
		tools: [
			{
				type: "function",
				function: { name: "boundless_read", description: "read", parameters: { type: "object" } },
			},
		],
		satellite: { name: "bound" },
	});
	handler.message(sws, configure);
	return { ws, sws, configure };
}

const callFrames = (ws: MockWebSocket) => ws.messages.filter((f) => f.type === "tool:call");

function toolResultRows(db: Database): number {
	return (
		db
			.query(
				"SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'tool_result' AND tool_name = ? AND deleted = 0",
			)
			.get(THREAD, CALL) as { n: number }
	).n;
}

async function runReconnect(reconnectThreads: string[]) {
	const { db, eventBus, handler } = setup();
	// B's first session serves U, then drops before the call is delivered.
	const first = connectSatellite(handler, [OTHER_THREAD]);
	handler.close(first.sws);
	first.ws.readyState = 3;

	// T issues a call targeted at B while B is away: nothing can take it.
	const args = { target: REF, file_path: "package.json" };
	const entryId = enqueueClientToolCall(
		db,
		THREAD,
		{ call_id: CALL, tool_name: "boundless_read", arguments: args },
		"conn-gone",
	);
	eventBus.emit("client_tool_call:created", {
		threadId: THREAD,
		callId: CALL,
		entryId,
		toolName: "boundless_read",
		arguments: args,
	});
	expect(callFrames(first.ws)).toHaveLength(0);

	// B reconnects; a reconfigure must not resend the call it already holds.
	const second = connectSatellite(handler, reconnectThreads);
	handler.message(second.sws, second.configure);
	const frames = callFrames(second.ws);
	expect(frames).toHaveLength(1);
	expect(frames[0]).toMatchObject({
		call_id: CALL,
		thread_id: THREAD,
		tool_name: "boundless_read",
	});

	handler.message(
		second.sws,
		JSON.stringify({ type: "tool:result", call_id: CALL, thread_id: THREAD, content: "BYTES" }),
	);
	handler.message(second.sws, second.configure);
	expect(callFrames(second.ws)).toHaveLength(1);
	expect(toolResultRows(db)).toBe(1);
	expect(second.ws.messages.some((f) => f.type === "error")).toBe(false);
}

describe("targeted client calls redeliver by satellite ref on reconnect (#804)", () => {
	it("runs a call from T on the reconnected satellite that serves only U, once", async () => {
		await runReconnect([OTHER_THREAD]);
	});

	it("sends once when the reconnected session matches both the thread and the ref", async () => {
		await runReconnect([OTHER_THREAD, THREAD]);
	});

	it("does not run the call on a reconnect that only observes its thread", () => {
		const { db, handler } = setup();
		enqueueClientToolCall(
			db,
			THREAD,
			{ call_id: CALL, tool_name: "boundless_read", arguments: { target: REF } },
			"conn-gone",
		);
		const ws = new MockWebSocket();
		const sws = ws as unknown as ServerWebSocket<unknown>;
		handler.open(sws);
		handler.message(
			sws,
			JSON.stringify({ type: "thread:subscribe", thread_id: OTHER_THREAD, observe: true }),
		);
		handler.message(
			sws,
			JSON.stringify({
				type: "session:configure",
				tools: [
					{
						type: "function",
						function: { name: "boundless_read", description: "r", parameters: { type: "object" } },
					},
				],
				satellite: { name: "bound" },
			}),
		);
		expect(callFrames(ws)).toHaveLength(0);
	});
});

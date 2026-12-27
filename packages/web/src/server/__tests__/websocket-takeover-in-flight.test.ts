import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	assignQueuedClientToolCallConnection,
	enqueueClientToolCall,
	getClientToolCallStatus,
	insertRow,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

const LOCAL = "site-local";

class MockWebSocket {
	readyState = 1;
	messages: Array<Record<string, unknown>> = [];
	send(message: string) {
		this.messages.push(JSON.parse(message));
	}
	frames(type: string) {
		return this.messages.filter((m) => m.type === type);
	}
}

const tool = (name: string) => ({
	type: "function" as const,
	function: { name, description: name, parameters: { type: "object" } },
});

let db: Database;
let eventBus: TypedEventEmitter;
let handler: ReturnType<typeof createWebSocketHandler>;
const warn = mock((_message: string, _fields: Record<string, unknown>) => {});

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	insertRow(
		db,
		"hosts",
		{
			site_id: LOCAL,
			host_name: "laptop",
			online_at: now,
			modified_at: now,
			work_spool_capable: 1,
			deleted: 0,
		},
		LOCAL,
	);
	eventBus = new TypedEventEmitter();
	warn.mockClear();
	handler = createWebSocketHandler({
		eventBus,
		db,
		siteId: LOCAL,
		defaultUserId: "u",
		logger: { warn },
	});
});

afterEach(() => {
	handler.cleanup();
	db.close();
});

function attach(opts: { observe?: boolean; name?: string } = {}): {
	ws: MockWebSocket;
	sws: ServerWebSocket<unknown>;
} {
	const ws = new MockWebSocket();
	const sws = ws as unknown as ServerWebSocket<unknown>;
	handler.open(sws);
	handler.message(
		sws,
		JSON.stringify({
			type: "thread:subscribe",
			thread_id: "t1",
			...(opts.observe ? { observe: true } : {}),
		}),
	);
	configure(sws, opts.name ?? "bound");
	return { ws, sws };
}

function configure(sws: ServerWebSocket<unknown>, name: string): void {
	handler.message(
		sws,
		JSON.stringify({
			type: "session:configure",
			tools: [tool("boundless_bash")],
			satellite: { name },
		}),
	);
}

function startCall(callId: string, threadId = "t1", target?: string): string {
	const args = { command: "sleep 60", ...(target && { target }) };
	const entryId = enqueueClientToolCall(
		db,
		threadId,
		{ call_id: callId, tool_name: "boundless_bash", arguments: args },
		"any",
	);
	eventBus.emit("client_tool_call:created", {
		threadId,
		callId,
		entryId,
		toolName: "boundless_bash",
		arguments: args,
	});
	return entryId;
}

function liveSessions(): number {
	return (
		db
			.query("SELECT COUNT(*) AS c FROM client_sessions WHERE thread_id = 't1' AND deleted = 0")
			.get() as { c: number }
	).c;
}

function resultRows(callId: string): Array<{ content: string }> {
	return db
		.query("SELECT content FROM messages WHERE role = 'tool_result' AND tool_name = ?")
		.all(callId) as Array<{ content: string }>;
}

describe("tool-session takeover during an in-flight call (#759)", () => {
	it("a second attach does not evict the busy session or take its call", () => {
		const first = attach();
		startCall("c1");
		expect(first.ws.frames("tool:call").map((f) => f.call_id)).toEqual(["c1"]);

		const second = attach();
		expect(first.ws.frames("session:evicted")).toHaveLength(0);
		expect(first.ws.frames("tool:cancel")).toHaveLength(0);
		expect(second.ws.frames("tool:call")).toHaveLength(0);

		// The busy session finishes its call; the result pairs, not unknown_call_id.
		handler.message(
			first.sws,
			JSON.stringify({ type: "tool:result", call_id: "c1", thread_id: "t1", content: "ok" }),
		);
		expect(first.ws.frames("error")).toHaveLength(0);
		const rows = resultRows("c1");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.content).not.toContain("session_reset");

		// With the call settled, the deferred takeover completes.
		expect(first.ws.frames("session:evicted")).toMatchObject([{ thread_id: "t1" }]);
		expect(liveSessions()).toBe(1);
		startCall("c2");
		expect(second.ws.frames("tool:call").map((f) => f.call_id)).toEqual(["c2"]);
		expect(first.ws.frames("tool:call").map((f) => f.call_id)).toEqual(["c1"]);
	});

	it("closing the second attach mid-call cancels nothing the first session runs", () => {
		const first = attach();
		startCall("c1");
		const second = attach();
		handler.close(second.sws);
		expect(resultRows("c1")).toHaveLength(0);
		handler.message(
			first.sws,
			JSON.stringify({ type: "tool:result", call_id: "c1", thread_id: "t1", content: "done" }),
		);
		expect(first.ws.frames("error")).toHaveLength(0);
		expect(resultRows("c1")).toHaveLength(1);
		expect(first.ws.frames("session:evicted")).toHaveLength(0);
	});

	it("completes a deferred takeover when the busy session disconnects", () => {
		const first = attach();
		startCall("c1");
		const second = attach();
		handler.close(first.sws);
		// The close reaper answers c1; the waiting session now holds the thread.
		expect(resultRows("c1")[0]?.content).toContain("session_reset");
		expect(first.ws.frames("tool:cancel")).toHaveLength(0);
		expect(first.ws.frames("session:evicted")).toHaveLength(0);
		expect(second.ws.frames("tool:cancel")).toHaveLength(0);
		startCall("c2");
		expect(second.ws.frames("tool:call").map((f) => f.call_id)).toEqual(["c2"]);
	});
});

describe("tool-session eviction (#760)", () => {
	it("reaps only calls for the lost subscription and cancels only calls sent to its owner", () => {
		const first = attach();
		const firstId = handler.registry.getConnectionForTool("t1", "boundless_bash");
		if (!firstId) throw new Error("missing first connection");
		handler.message(first.sws, JSON.stringify({ type: "thread:subscribe", thread_id: "t2" }));
		const second = attach({ name: "other" });
		const secondId = handler.registry.getConnectionForTool(
			"t1",
			"boundless_bash",
			undefined,
			"other@laptop",
		);
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: "aux",
				user_id: "u",
				interface: "web",
				host_origin: "local",
				parent_thread_id: "t1",
				created_at: now,
				last_message_at: now,
				modified_at: now,
			},
			LOCAL,
		);
		const lost = startCall("lost");
		const inherited = startCall("inherited", "aux");
		const unrelated = startCall("unrelated", "t2");
		const retained = startCall("retained", "t1", "other@laptop");
		const queued = enqueueClientToolCall(
			db,
			"t1",
			{ call_id: "queued", tool_name: "boundless_bash", arguments: {} },
			"any",
		);
		assignQueuedClientToolCallConnection(db, queued, firstId);
		expect(first.ws.frames("tool:call").map((frame) => frame.call_id)).toEqual([
			"lost",
			"inherited",
			"unrelated",
		]);
		expect(second.ws.frames("tool:call").map((frame) => frame.call_id)).toEqual(["retained"]);

		// Reconfiguring to an occupied ref defers the new claim without settling
		// calls dispatched under the old ref. The incumbent then reasserts its claim.
		configure(first.sws, "other");
		expect(first.ws.frames("session:evicted")).toHaveLength(0);
		configure(second.sws, "other");

		expect(
			first.ws.messages.filter(
				(frame) => frame.type === "tool:cancel" || frame.type === "session:evicted",
			),
		).toEqual([
			{
				type: "tool:cancel",
				call_id: "lost",
				entry_id: lost,
				thread_id: "t1",
				reason: "session_evicted",
			},
			{
				type: "tool:cancel",
				call_id: "inherited",
				entry_id: inherited,
				thread_id: "aux",
				reason: "session_evicted",
			},
			{ type: "session:evicted", thread_id: "t1", reason: "superseded_by_new_tool_session" },
		]);
		expect(second.ws.frames("tool:cancel")).toHaveLength(0);
		expect(second.ws.frames("tool:call").map((frame) => frame.call_id)).toEqual(["retained"]);
		expect(warn).toHaveBeenCalledWith(
			"client tool session evicted",
			expect.objectContaining({
				threadId: "t1",
				evictingConnectionId: secondId,
				evictedConnectionId: firstId,
				reason: "superseded_by_new_tool_session",
			}),
		);
		for (const [id, callId] of [
			[lost, "lost"],
			[queued, "queued"],
			[inherited, "inherited"],
		] as const) {
			expect(getClientToolCallStatus(db, id)).toBe("expired");
			expect(resultRows(callId)).toMatchObject([
				{ content: expect.stringContaining("session_evicted") },
			]);
		}
		expect(getClientToolCallStatus(db, unrelated)).toBe("processing");
		expect(getClientToolCallStatus(db, retained)).toBe("processing");
		handler.message(
			first.sws,
			JSON.stringify({ type: "tool:result", call_id: "lost", thread_id: "t1", content: "late" }),
		);
		expect(resultRows("lost")).toHaveLength(1);
		expect(first.ws.frames("error")).toHaveLength(0);
	});

	it("settles a reused call ID only from its new dispatch owner", () => {
		const first = attach();
		const second = attach({ name: "other" });
		const previous = startCall("reused");
		startCall("retained", "t1", "other@laptop");
		configure(first.sws, "other");
		configure(second.sws, "other");
		expect(first.ws.frames("session:evicted")).toMatchObject([{ thread_id: "t1" }]);
		expect(getClientToolCallStatus(db, previous)).toBe("expired");

		const current = startCall("reused", "t1", "other@laptop");
		expect(second.ws.frames("tool:call").map((frame) => frame.call_id)).toEqual([
			"retained",
			"reused",
		]);
		const sendResult = (sws: ServerWebSocket<unknown>, content: string) =>
			handler.message(
				sws,
				JSON.stringify({ type: "tool:result", call_id: "reused", thread_id: "t1", content }),
			);

		const observer = attach({ observe: true });
		sendResult(observer.sws, "not the owner");
		expect(observer.ws.frames("error")).toMatchObject([{ code: "unknown_call_id" }]);
		sendResult(first.sws, "late result from evicted owner");
		expect(first.ws.frames("error")).toHaveLength(0);
		expect(getClientToolCallStatus(db, current)).toBe("processing");
		expect(resultRows("reused")).toMatchObject([
			{ content: expect.stringContaining("session_evicted") },
		]);

		sendResult(second.sws, "result from current owner");
		expect(second.ws.frames("error")).toHaveLength(0);
		expect(getClientToolCallStatus(db, current)).toBe("acknowledged");
		expect(getClientToolCallStatus(db, previous)).toBe("expired");
		expect(resultRows("reused")).toHaveLength(2);
		expect(resultRows("reused")).toContainEqual({
			content: expect.stringContaining("result from current owner"),
		});
	});
});

describe("observer attach (#759)", () => {
	it("never claims the tool session, even while the holder is idle", () => {
		const first = attach();
		const observer = attach({ observe: true });
		expect(first.ws.frames("session:evicted")).toHaveLength(0);
		expect(liveSessions()).toBe(1);

		startCall("c1");
		expect(first.ws.frames("tool:call").map((f) => f.call_id)).toEqual(["c1"]);
		expect(observer.ws.frames("tool:call")).toHaveLength(0);

		// Live frames still reach the observer.
		eventBus.emit("status:forward", {
			thread_id: "t1",
			status: "thinking",
			tokens: 0,
			detail: null,
		} as never);
		expect(observer.ws.frames("thread:status").length).toBeGreaterThan(0);
	});

	it("is not evicted by a later tool-bearing attach", () => {
		const observer = attach({ observe: true });
		const holder = attach();
		expect(observer.ws.frames("session:evicted")).toHaveLength(0);
		startCall("c1");
		expect(holder.ws.frames("tool:call").map((f) => f.call_id)).toEqual(["c1"]);
		expect(observer.ws.frames("tool:call")).toHaveLength(0);
	});

	it("serves no tools when it is the only session on the thread", () => {
		attach({ observe: true });
		expect(handler.registry.getConnectionForTool("t1", "boundless_bash")).toBeUndefined();
		expect(liveSessions()).toBe(0);
	});
});

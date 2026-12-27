import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BoundClient, type ToolCallRequest } from "@bound/client";
import {
	applyMetricsSchema,
	applySchema,
	enqueueClientToolCall,
	expireClientToolCallIfInFlight,
	getClientToolCallStatus,
	insertRow,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

// The real BoundClient against the real WebSocket handler: two client tool
// calls on one thread share a call ID and run at the same time (#1012).

const SITE = "site-local";
const THREAD = "t1";
const CALL = "call_1";
type Frame = Record<string, unknown>;

let db: Database;
let eventBus: TypedEventEmitter;
let handler: ReturnType<typeof createWebSocketHandler>;
let server: ReturnType<typeof Bun.serve>;
let client: BoundClient;
/** Every frame each side received, in order, and the socket it came on. */
let toServer: Array<{ ws: ServerWebSocket<unknown>; raw: string }>;
let toClient: Frame[];
/** Rewrites frames in transit, to stand in for a peer without `entry_id`. */
let onWire: (frame: Frame) => Frame;
let running: Map<string, { signal: AbortSignal; finish: () => void }>;
let started: Map<string, () => void>;

const without = ({ entry_id: _, ...frame }: Frame): Frame => frame;

beforeEach(async () => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	for (const id of [THREAD, "t2"]) {
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: "u",
				interface: "web",
				host_origin: "local",
				created_at: now,
				last_message_at: now,
				modified_at: now,
			},
			SITE,
		);
	}
	eventBus = new TypedEventEmitter();
	handler = createWebSocketHandler({ eventBus, db, siteId: SITE, defaultUserId: "u" });
	toServer = [];
	toClient = [];
	onWire = (frame) => frame;
	running = new Map();
	started = new Map();
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req, srv) =>
			srv.upgrade(req) ? undefined : new Response("no upgrade", { status: 400 }),
		websocket: {
			open(ws) {
				const send = ws.send.bind(ws);
				ws.send = ((raw: string) => {
					const frame = onWire(JSON.parse(raw) as Frame);
					toClient.push(frame);
					return send(JSON.stringify(frame));
				}) as typeof ws.send;
				handler.open(ws);
			},
			message(ws, message) {
				const raw = JSON.stringify(onWire(JSON.parse(String(message)) as Frame));
				toServer.push({ ws, raw });
				handler.message(ws, raw);
			},
			close: (ws) => handler.close(ws),
		},
	});
	client = await connect();
});

afterEach(() => {
	client.disconnect();
	handler.cleanup();
	server.stop(true);
	db.close();
});

async function connect(threadId = THREAD): Promise<BoundClient> {
	const next = new BoundClient(`http://127.0.0.1:${server.port}`);
	next.onToolCall((call: ToolCallRequest, signal) => {
		const name = String(call.arguments.name);
		const { promise, resolve } = Promise.withResolvers<void>();
		running.set(name, { signal, finish: resolve });
		started.get(name)?.();
		return promise.then(() => ({
			call_id: call.call_id,
			thread_id: call.thread_id,
			content: `answer-${name}`,
		}));
	});
	await next.connect();
	next.configureTools([
		{
			type: "function",
			function: { name: "boundless_shell", description: "d", parameters: { type: "object" } },
		},
	]);
	await roundTrip(next, threadId);
	return next;
}

/** Everything sent before this has been handled by both sides once it resolves. */
async function roundTrip(on = client, threadId = THREAD): Promise<void> {
	// Let a finished handler's promise chain put its result on the socket first.
	await new Promise((resolve) => setImmediate(resolve));
	const { promise, resolve } = Promise.withResolvers<void>();
	on.on("background:count", resolve as never);
	on.subscribe(threadId);
	await promise;
	on.off("background:count", resolve as never);
}

async function startCall(name: string, threadId = THREAD, callId = CALL): Promise<string> {
	const args = { name };
	const { promise, resolve } = Promise.withResolvers<void>();
	started.set(name, resolve);
	const entryId = enqueueClientToolCall(
		db,
		threadId,
		{ call_id: callId, tool_name: "boundless_shell", arguments: args },
		"any",
	);
	eventBus.emit("client_tool_call:created", {
		threadId,
		callId,
		entryId,
		toolName: "boundless_shell",
		arguments: args,
	});
	await promise;
	return entryId;
}

async function finish(name: string): Promise<void> {
	running.get(name)?.finish();
	await roundTrip();
}

function answers(): string[] {
	const rows = db
		.query("SELECT content FROM messages WHERE role = 'tool_result' ORDER BY rowid")
		.all() as Array<{ content: string }>;
	return rows.map((row) => row.content.match(/answer-\w+|expired|raw/)?.[0] ?? row.content);
}

const status = (entryId: string) => getClientToolCallStatus(db, entryId);
const errors = () => toClient.filter((frame) => frame.type === "error");

function lastResult(): { ws: ServerWebSocket<unknown>; raw: string } {
	const found = toServer.findLast(({ raw }) => JSON.parse(raw).type === "tool:result");
	if (!found) throw new Error("no tool:result was sent");
	return found;
}

describe("concurrent client calls that share a call ID (#1012)", () => {
	it("sends the answer of the first call while the second still runs", async () => {
		const first = await startCall("one");
		const second = await startCall("two");
		await finish("one");
		expect(answers()).toEqual(["answer-one"]);
		expect([status(first), status(second)]).toEqual(["acknowledged", "processing"]);
		await finish("two");
		expect(answers()).toEqual(["answer-one", "answer-two"]);
		expect(status(second)).toBe("acknowledged");
		expect(errors()).toEqual([]);
	});

	it("gives an answer to its own call when the second finishes first", async () => {
		const first = await startCall("one");
		const second = await startCall("two");
		await finish("two");
		expect([status(first), status(second)]).toEqual(["processing", "acknowledged"]);
		await finish("one");
		expect(answers()).toEqual(["answer-two", "answer-one"]);
		expect(status(first)).toBe("acknowledged");
	});

	it("does not take a repeated answer as the answer to the other call", async () => {
		const calls = [await startCall("one"), await startCall("two")];
		await finish("two");
		const { ws, raw } = lastResult();
		handler.message(ws, raw);
		expect(answers()).toEqual(["answer-two"]);
		expect(calls.map(status).sort()).toEqual(["acknowledged", "processing"]);
		await roundTrip();
		expect(errors()).toEqual([]);
	});

	it("cancels one call and leaves the other running", async () => {
		const first = await startCall("one");
		const second = await startCall("two");
		expireClientToolCallIfInFlight(db, first);
		eventBus.emit("client_tool_call:cancel", {
			threadId: THREAD,
			entryId: first,
			callId: CALL,
			reason: "timeout",
		});
		await roundTrip();
		expect(running.get("one")?.signal.aborted).toBe(true);
		expect(running.get("two")?.signal.aborted).toBe(false);
		await finish("one");
		expect(answers()).toEqual([]);
		await finish("two");
		expect(answers()).toEqual(["answer-two"]);
		expect(status(second)).toBe("acknowledged");
	});

	it("rejects an answer whose row is not this connection's open call", async () => {
		const mine = await startCall("mine");
		const otherId = await startCall("otherId", THREAD, "call_2");
		const other = await connect("t2");
		const elsewhere = await startCall("elsewhere", "t2");
		await finish("otherId");
		const { ws } = lastResult();
		const answer = (fields: Frame) =>
			handler.message(
				ws,
				JSON.stringify({
					type: "tool:result",
					thread_id: THREAD,
					call_id: CALL,
					content: "raw",
					...fields,
				}),
			);
		answer({ entry_id: "no-such-row" });
		answer({ entry_id: otherId });
		answer({ entry_id: elsewhere });
		// The right row, thread and call ID, but another connection runs it.
		answer({ entry_id: elsewhere, thread_id: "t2" });
		answer({ entry_id: mine, call_id: "call_2" });
		expect(errors().map((frame) => frame.code)).toEqual(Array(5).fill("unknown_call_id"));
		expect([status(mine), status(elsewhere)]).toEqual(["processing", "processing"]);
		expect(answers()).toEqual(["answer-otherId"]);
		other.disconnect();
	});

	it("drops a late answer to an expired call without settling the live one", async () => {
		const first = await startCall("one");
		const second = await startCall("two");
		expireClientToolCallIfInFlight(db, first);
		await finish("one");
		expect(answers()).toEqual([]);
		expect(status(second)).toBe("processing");
		expect(errors()).toEqual([]);
	});

	it("takes live output for the call that sent it", async () => {
		await startCall("one");
		await startCall("two");
		await finish("two");
		const output: unknown[] = [];
		eventBus.on("tool:output", (data) => output.push(data));
		const event = { thread_id: THREAD, call_id: CALL, stream: "stdout" as const };
		const callOne = toClient.find(
			(frame) => frame.type === "tool:call" && (frame.arguments as Frame).name === "one",
		);
		client.sendToolOutput({ ...event, entry_id: String(callOne?.entry_id), chunk: "live" });
		await roundTrip();
		expect(output).toEqual([{ ...event, chunk: "live" }]);
	});

	it("gives the answer of a peer without the field to the oldest open call", async () => {
		onWire = without;
		const first = await startCall("one");
		const second = await startCall("two");
		await finish("two");
		expect([status(first), status(second)]).toEqual(["acknowledged", "processing"]);
		expect(toServer.some(({ raw }) => raw.includes("entry_id"))).toBe(false);
	});

	it("accepts a result with a field it does not know", async () => {
		onWire = (frame) => ({ ...frame, from_a_newer_peer: 1 });
		const only = await startCall("one");
		await finish("one");
		expect(status(only)).toBe("acknowledged");
		expect(errors()).toEqual([]);
	});
});

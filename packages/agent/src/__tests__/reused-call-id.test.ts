import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { acknowledgeClientToolCall, applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { LoopToolExecutionBatch, ParsedResponse } from "@bound/loop";
import { type Message, TypedEventEmitter } from "@bound/shared";
import { AuxAgentLoop } from "../aux-agent-loop";
import type { BoundPreparedFrame } from "../bound-agent-loop";
import { assembleContext } from "../context-assembly";
import { RelayProcessor } from "../relay-processor";
import { sanitizeToolPairs } from "../tool-pair-sanitize";
import { MISSING_RESULT_TEXT } from "../tool-pair-sanitize/sanitize";

// A model can reuse a call ID, so an answer goes by the call it names (#1016).

const SITE = "site";
const THREAD = "t1";
const CALL = "call_1";
const logger = { debug() {}, info() {}, warn() {}, error() {} };

let db: Database;
let bus: TypedEventEmitter;
let clock: number;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	bus = new TypedEventEmitter();
	clock = Date.parse("2026-12-27T00:00:00.000Z");
});

afterEach(() => db.close());

function store(
	id: string,
	role: Message["role"],
	content: string,
	metadata: Record<string, unknown> | null = null,
): void {
	const at = new Date(clock++).toISOString();
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: THREAD,
			role,
			content,
			model_id: null,
			tool_name: role === "tool_result" ? CALL : null,
			created_at: at,
			modified_at: at,
			host_origin: SITE,
			deleted: 0,
			exit_code: role === "tool_result" ? 0 : null,
			metadata: metadata ? JSON.stringify(metadata) : null,
		},
		SITE,
	);
}

const useBlock = (name: string) =>
	JSON.stringify([{ type: "tool_use", id: CALL, name: "boundless_read", input: { name } }]);

/** Answer each call the way the WS handler does, once the loop has started to wait. */
function answerCalls(content: string): void {
	bus.on("client_tool_call:created", ({ entryId }) => {
		queueMicrotask(() => {
			store(`answer-${entryId}`, "tool_result", content, { call_row: entryId });
			acknowledgeClientToolCall(db, entryId);
			bus.emit("message:created", { thread_id: THREAD } as never);
		});
	});
}

const EARLIER: Array<[string, Record<string, unknown> | null]> = [
	["an earlier client call", { call_row: "earlier-row" }],
	["an earlier call that names no row", null],
];

describe("a waiting call reads only its own answer (#1016)", () => {
	it.each(EARLIER)("aux: ignores the answer of %s", async (_name, metadata) => {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, deleted, modified_at) VALUES ('s', 'conn', ?, ?, 'bound@host', ?, 0, ?)",
			[THREAD, SITE, now, now],
		);
		store("old", "tool_result", "earlier answer", metadata);
		answerCalls("own answer");
		class Probe extends AuxAgentLoop {
			answer(batch: LoopToolExecutionBatch, frame: BoundPreparedFrame) {
				return this.afterToolPersistence({} as ParsedResponse, frame, batch);
			}
		}
		const loop = new Probe(
			{ db, siteId: SITE, hostName: "host", logger, eventBus: bus } as never,
			{} as never,
			{} as never,
			{ threadId: THREAD, userId: "u", connectionId: "conn" },
		);
		const frame = { messages: [] } as unknown as BoundPreparedFrame;
		const toolCall = { id: CALL, name: "boundless_read", input: { target: "bound@host" } };
		await loop.answer(
			{ results: [], deferred: [{ toolCall }] } as unknown as LoopToolExecutionBatch,
			frame,
		);
		expect(JSON.stringify(frame.messages)).toContain("own answer");
		expect(JSON.stringify(frame.messages)).not.toContain("earlier answer");
	});

	it.each(EARLIER)("relay: does not send back the answer of %s", async (_name, metadata) => {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable) VALUES ('producer', 'p', ?, ?, 0, 1)",
			[now, now],
		);
		store("old", "tool_result", "earlier answer", metadata);
		answerCalls("own answer");
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map(),
			{} as never,
			logger as never,
			bus as never,
		);
		processor.setWsRegistry({
			getClientToolsForThread: () => undefined,
			getConnectionForTool: () => "conn",
			getSystemPromptAdditionForThread: () => undefined,
		});
		const payload = {
			thread_id: THREAD,
			call_id: CALL,
			tool_name: "boundless_read",
			args: {},
			timeout_ms: 5_000,
		};
		await (
			processor as unknown as { handleClientTool(entry: unknown): Promise<null> }
		).handleClientTool({
			id: "request",
			source_site_id: "producer",
			kind: "client_tool",
			payload: JSON.stringify(payload),
		});
		const sent = () =>
			db.query("SELECT payload FROM durable_work WHERE kind = 'client_result'").get() as {
				payload: string;
			} | null;
		for (let i = 0; i < 20 && !sent(); i++) await new Promise((resolve) => setImmediate(resolve));
		expect(JSON.parse(sent()?.payload ?? "{}").content).toBe("own answer");
	});
});

/** The tool messages of the assembled context, as `call:<name>` and the answers. */
function assembledPairs(): string[] {
	const { messages } = assembleContext({ db, threadId: THREAD, userId: "u" } as never);
	return messages
		.filter((m) => m.role === "tool_call" || m.role === "tool_result")
		.map((m) => JSON.stringify(m.content).match(/answer-\w+|not recorded|name\W+(one|two)/)?.[0])
		.map((text) => String(text).replace(/name\W+(\w+)/, "call:$1"));
}

describe("context assembly pairs a result with the call it names (#1016)", () => {
	it("keeps two answers apart when the second call answered first", () => {
		store("u1", "user", "go");
		store("A", "tool_call", useBlock("one"));
		store("B", "tool_call", useBlock("two"));
		store("rB", "tool_result", "answer-two", { call_message: "B" });
		store("rA", "tool_result", "answer-one", { call_message: "A" });
		expect(assembledPairs()).toEqual(["call:one", "answer-one", "call:two", "answer-two"]);
	});

	it("does not give an unanswered call the answer of a later one", () => {
		store("u1", "user", "go");
		store("A", "tool_call", useBlock("one"));
		store("u2", "user", "more");
		store("B", "tool_call", useBlock("two"));
		store("rB", "tool_result", "answer-two", { call_message: "B" });
		expect(assembledPairs()).toEqual(["call:one", "not recorded", "call:two", "answer-two"]);
	});

	it("keeps the order rule for rows without the link", () => {
		store("u1", "user", "go");
		store("A", "tool_call", useBlock("one"));
		store("B", "tool_call", useBlock("two"));
		store("r1", "tool_result", "answer-first");
		store("r2", "tool_result", "answer-second");
		// The first call reaches past the second and takes the first result.
		expect(assembledPairs()).toEqual(["call:one", "answer-first", "call:two", "answer-second"]);
	});
});

describe("sanitizeToolPairs with named results (#1016)", () => {
	const row = (id: string, role: Message["role"], answers?: string, name = CALL): Message => ({
		id,
		thread_id: THREAD,
		role,
		content: role === "tool_call" ? useBlock("x") : id,
		model_id: null,
		tool_name: role === "tool_result" ? name : null,
		created_at: "2026-12-27T00:00:00.000Z",
		modified_at: "2026-12-27T00:00:00.000Z",
		host_origin: SITE,
		deleted: 0,
		exit_code: null,
		metadata: answers ? JSON.stringify({ call_message: answers }) : null,
	});
	const run = (messages: Message[]) =>
		sanitizeToolPairs({ messages, threadId: THREAD, nowIso: "2026-12-27T00:00:00.000Z" });
	const ids = (messages: Message[]) => run(messages).map((m) => m.id);

	it("gives the same output with and without names when no ID is reused", () => {
		const shape = (named: boolean) => [
			row("u1", "user"),
			row("A", "tool_call"),
			row("u2", "user"),
			row("a1", "assistant"),
			row("rA", "tool_result", named ? "A" : undefined),
			row("u3", "user"),
		];
		expect(ids(shape(true))).toEqual(ids(shape(false)));
	});

	it("leaves an unnamed result to the other call", () => {
		const rows = [
			row("A", "tool_call"),
			row("B", "tool_call"),
			row("r", "tool_result"),
			row("rA", "tool_result", "A"),
		];
		expect(ids(rows)).toEqual(["A", "rA", "B", "r"]);
	});

	it("does not pair a result whose call is gone with another call, and is idempotent", () => {
		const once = run([row("B", "tool_call"), row("r", "tool_result", "gone"), row("u", "user")]);
		expect(once.map((m) => m.id)).toEqual(["u", "B", "synthetic-B-0", "synthetic-r", "r"]);
		expect(run(once)).toEqual(once);
	});

	it("keeps only the first of two results that name one call", () => {
		const rows = [
			row("A", "tool_call"),
			row("r1", "tool_result", "A"),
			row("B", "tool_call"),
			row("r2", "tool_result", "A"),
			row("rB", "tool_result", "B"),
		];
		expect(ids(rows)).toEqual(["A", "r1", "B", "rB"]);
	});

	it("gives a named result after a newer call with the same ID to the newer call (#896)", () => {
		const out = run([
			row("old", "tool_call"),
			row("new", "tool_call"),
			row("r", "tool_result", "new"),
		]);
		expect(out.map((m) => m.id)).toEqual(["old", "synthetic-old-0", "new", "r"]);
		expect(out[1].content).toBe(MISSING_RESULT_TEXT);
	});

	it("still gives a late result to its call when no newer call reused the ID (#896)", () => {
		const other: Message = {
			...row("other", "tool_call"),
			content: JSON.stringify([{ type: "tool_use", id: "other_id", name: "x", input: {} }]),
		};
		const rows = [
			row("old", "tool_call"),
			other,
			row("rOther", "tool_result", undefined, "other_id"),
			row("r", "tool_result"),
		];
		expect(ids(rows)).toEqual(["old", "r", "other", "rOther"]);
	});

	it("gives an unnamed result after a newer call with the same ID to the newer call (#896)", () => {
		const out = run([row("old", "tool_call"), row("new", "tool_call"), row("r", "tool_result")]);
		expect(out.map((m) => m.id)).toEqual(["old", "synthetic-old-0", "new", "r"]);
		expect(out[1].content).toBe(MISSING_RESULT_TEXT);
		expect(run(out)).toEqual(out);
	});

	it("gives an unnamed result to the latest of three calls that share its ID (#896)", () => {
		const out = run([
			row("a", "tool_call"),
			row("b", "tool_call"),
			row("c", "tool_call"),
			row("r", "tool_result"),
		]);
		expect(out.map((m) => m.id)).toEqual(["a", "synthetic-a-0", "b", "synthetic-b-0", "c", "r"]);
		expect(run(out)).toEqual(out);
	});

	it("pairs each of three uses of an ID with the result that follows it (#896)", () => {
		const rows = [
			row("a", "tool_call"),
			row("ra", "tool_result"),
			row("b", "tool_call"),
			row("c", "tool_call"),
			row("rc", "tool_result"),
		];
		expect(ids(rows)).toEqual(["a", "ra", "b", "synthetic-b-0", "c", "rc"]);
	});

	it("leaves an unnamed result to the older call when the newer one has a named result (#896)", () => {
		const rows = [
			row("old", "tool_call"),
			row("new", "tool_call"),
			row("rNew", "tool_result", "new"),
			row("r", "tool_result"),
		];
		expect(ids(rows)).toEqual(["old", "r", "new", "rNew"]);
	});

	it.each([
		["three calls", "c1 c2 r1 c3 r2 r3", "c1 r1 c2 r2 c3 r3"],
		["four calls", "c1 c2 r1 c3 r2 c4 r3 r4", "c1 r1 c2 r2 c3 r3 c4 r4"],
		[
			"a later unanswered call",
			"c1 c2 r1 c3 r2 r3 c4",
			"c1 r1 c2 r2 c3 r3 c4 synthetic-close-c4-0",
		],
	])("loses no unnamed result that sorts late: %s (#896)", (_name, input, output) => {
		const out = run(
			input.split(" ").map((id) => row(id, id.startsWith("c") ? "tool_call" : "tool_result")),
		);
		expect(out.map((m) => m.id).join(" ")).toBe(output);
		expect(run(out)).toEqual(out);
	});

	it("in a parallel batch, gives a reused ID's result to the newer call and keeps the rest (#896)", () => {
		const batch: Message = {
			...row("P", "tool_call"),
			content: JSON.stringify([
				{ type: "tool_use", id: CALL, name: "x", input: {} },
				{ type: "tool_use", id: "other_id", name: "x", input: {} },
			]),
		};
		const out = run([
			batch,
			row("Q", "tool_call"),
			row("rQ", "tool_result"),
			row("rOther", "tool_result", undefined, "other_id"),
		]);
		expect(out.map((m) => m.id)).toEqual(["P", "rOther", "synthetic-P-0", "Q", "rQ"]);
		expect(out[2]).toMatchObject({ tool_name: CALL, content: MISSING_RESULT_TEXT });
		expect(run(out)).toEqual(out);
	});
});

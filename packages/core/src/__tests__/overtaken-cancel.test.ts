/** #998: what a cancel stops when a later message has already started a turn. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { randomUUID } from "node:crypto";
import { type NumberedMessage, TypedEventEmitter } from "@bound/shared";
import { insertRow } from "../change-log";
import {
	acknowledgeBatch,
	acknowledgeClientToolCall,
	cancelQueuedWork,
	cancelWorkBefore,
	claimPending,
	enqueueClientToolCall,
	enqueueMessage,
	enqueueNotification,
	enqueueToolResult,
	expireClientToolCallIfInFlight,
	findLaterTurn,
	findWaitingTurnMessages,
	getClientToolCallStatus,
	hasPending,
	holdBackgroundWakes,
	isBackgroundToolWake,
	isMessageCancelled,
	type OlderWork,
	resetProcessingDurableDispatchForThread,
	resolveDeferredToolResult,
} from "../dispatch";
import {
	acknowledgeDurableWorkTransfer,
	beginDurableWorkTransfer,
	insertDurableWork,
} from "../durable-work";
import { applySchema } from "../schema";
import { cancelEarlierMessages, endTurn, reportTurns } from "../turn-reports";

const T = "thread";
const SITE = "site";
const CLIENT = "client";
const BOUNDARY = { client_id: CLIENT, last_seq: 1 };

describe("a cancel that a later message overtook (#998)", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		bus = new TypedEventEmitter();
		reportTurns(db, bus);
	});
	afterEach(() => {
		setSystemTime();
		db.close();
	});

	const message = (seq: number) =>
		enqueueMessage(db, `m${seq}`, T, { client_id: CLIENT, client_seq: seq });
	const call = (callId: string) =>
		enqueueClientToolCall(db, T, { call_id: callId, tool_name: "read", arguments: {} }, "conn");
	const claim = () => claimPending(db, T, SITE);
	const cancel = () =>
		cancelWorkBefore(db, T, BOUNDARY, findLaterTurn(db, T, BOUNDARY) as OlderWork);
	const place = (callId: string, owner: Record<string, unknown>) => {
		const at = new Date().toISOString();
		insertRow(
			db,
			"messages",
			{
				id: randomUUID(),
				thread_id: T,
				role: "tool_result",
				content: "[Background]",
				tool_name: callId,
				created_at: at,
				modified_at: at,
				host_origin: "h",
				deleted: 0,
				metadata: JSON.stringify({ background: true, ...owner }),
			},
			SITE,
		);
	};
	const tool = (executionId: string) => ({ background_tool: { execution_id: executionId } });
	const finish = (callId: string, owner: { executionId: string } | { auxThread: string }) =>
		resolveDeferredToolResult(db, T, callId, "done", false, SITE, undefined, undefined, { owner });

	it("keeps the later turn's call after a peer acknowledges the newest row", () => {
		const old = call("old");
		message(2);
		insertDurableWork(db, {
			id: "peer-row",
			target_site_id: "peer",
			kind: "process",
			payload: "{}",
			idempotency_key: "peer-row",
		});
		const token = beginDurableWorkTransfer(db, "peer-row") as string;
		acknowledgeBatch(db, claim());
		expect(acknowledgeDurableWorkTransfer(db, "peer-row", token)).toBe(true);
		const own = call("own");
		cancel();
		expect(getClientToolCallStatus(db, old)).toBe("expired");
		expect(getClientToolCallStatus(db, own)).toBe("pending");
	});

	it("keeps the wake of a later background tool that reuses an earlier call ID", () => {
		place("bg", tool("bg-1"));
		finish("bg", { executionId: "bg-1" });
		acknowledgeBatch(db, claim());
		message(2);
		acknowledgeBatch(db, claim());
		place("bg", tool("bg-2"));
		finish("bg", { executionId: "bg-2" });
		cancel();
		expect(hasPending(db, T)).toBe(true);
	});

	for (const [kind, metadata, owner] of [
		["tool", tool("bg-1"), { executionId: "bg-1" }],
		["aux", { aux_thread: "aux-1" }, { auxThread: "aux-1" }],
	] as const) {
		it(`keeps the wake of a later background ${kind} that reuses an old client call's ID`, () => {
			call("c");
			message(2);
			acknowledgeBatch(db, claim());
			place("c", metadata);
			finish("c", owner);
			expect(cancel().waitingTurn).toBe(true);
			expect(hasPending(db, T)).toBe(true);
		});

		it(`drops the wake of an old background ${kind} that was already queued`, () => {
			const release = holdBackgroundWakes(db, T);
			place("bg", metadata);
			finish("bg", owner);
			message(2);
			acknowledgeBatch(db, claim());
			release();
			expect(hasPending(db, T)).toBe(true);
			cancel();
			expect(hasPending(db, T)).toBe(false);
		});
	}

	it("does not report a message that waits for its retry as completed", () => {
		const ended: Array<{ messages: NumberedMessage[]; outcome: string }> = [];
		bus.on("turn:ended", ({ messages, outcome }) => ended.push({ messages, outcome }));
		call("old");
		message(2);
		acknowledgeBatch(db, claim());
		endTurn(db, T, { outcome: "completed" });
		message(3);
		claim();
		resetProcessingDurableDispatchForThread(db, T);
		cancel();
		cancelEarlierMessages(db, T, BOUNDARY, false);
		const [second, third] = [2, 3].map((client_seq) => ({ client_id: CLIENT, client_seq }));
		expect(ended).toEqual([{ messages: [second], outcome: "completed" }]);
		acknowledgeBatch(db, claim());
		endTurn(db, T, { outcome: "completed" });
		expect(ended.slice(1)).toEqual([{ messages: [third], outcome: "completed" }]);
	});

	it("does not mark a finished message when a later turn reuses its call ID", () => {
		message(1);
		acknowledgeBatch(db, claim());
		expireClientToolCallIfInFlight(db, call("c"));
		endTurn(db, T, { outcome: "completed" });
		message(2);
		acknowledgeBatch(db, claim());
		acknowledgeClientToolCall(db, call("c"));
		enqueueToolResult(db, T, "c");
		cancelQueuedWork(db, T, { client_id: CLIENT, last_seq: 2 }, findWaitingTurnMessages(db, T));
		const marked = [1, 2].map((client_seq) =>
			isMessageCancelled(db, T, { client_id: CLIENT, client_seq }),
		);
		expect(marked).toEqual([false, true]);
	});

	it("drops the wake of a background tool that the earlier turn left running", () => {
		place("bg", tool("bg-1"));
		message(2);
		acknowledgeBatch(db, claim());
		finish("bg", { executionId: "bg-1" });
		cancel();
		expect(hasPending(db, T)).toBe(false);
	});

	it("drops the late result of an old call that has reused an earlier ID", () => {
		expireClientToolCallIfInFlight(db, call("c"));
		const old = call("c");
		message(2);
		acknowledgeBatch(db, claim());
		expireClientToolCallIfInFlight(db, old);
		enqueueToolResult(db, T, "c");
		cancel();
		expect(hasPending(db, T)).toBe(false);
	});

	it("drops an old call's late result, and wakes for the later turn's call with that ID", () => {
		const old = call("c");
		message(2);
		acknowledgeBatch(db, claim());
		const own = call("c");
		acknowledgeClientToolCall(db, old);
		enqueueToolResult(db, T, "c", old);
		cancel();
		expect(getClientToolCallStatus(db, own)).toBe("pending");
		acknowledgeClientToolCall(db, own);
		expect(hasPending(db, T)).toBe(false);
		enqueueToolResult(db, T, "c", own);
		expect(hasPending(db, T)).toBe(true);
		cancel();
		expect(hasPending(db, T)).toBe(true);
	});

	it("does not credit a result to a newer call with its ID after a restart", () => {
		message(1);
		acknowledgeBatch(db, claim());
		const first = call("c");
		endTurn(db, T, { outcome: "completed" });
		message(2);
		acknowledgeBatch(db, claim());
		const second = call("c");
		endTurn(db, T, { outcome: "completed" });
		acknowledgeClientToolCall(db, first);
		enqueueToolResult(db, T, "c", first);
		// The newer call ends without a result, later than the older one was answered.
		setSystemTime(new Date(Date.now() + 10));
		expireClientToolCallIfInFlight(db, second);
		reportTurns(db, bus);
		expect(findWaitingTurnMessages(db, T)).toEqual([{ client_id: CLIENT, client_seq: 1 }]);
	});

	it("drops the wake of an older background tool that a restart interrupted", () => {
		place("bg", tool("bg-1"));
		message(2);
		acknowledgeBatch(db, claim());
		place("later", tool("bg-2"));
		const interrupt = (callId: string, executionId: string) =>
			resolveDeferredToolResult(db, T, callId, "cut", true, SITE, undefined, undefined, {
				owner: { executionId },
				interrupted: true,
			});
		interrupt("bg", "bg-1");
		cancel();
		expect(hasPending(db, T)).toBe(false);
		interrupt("later", "bg-2");
		cancel();
		const [wake] = claim();
		expect(isBackgroundToolWake(wake)).toBe(false);
	});

	it("does not mark a finished message when a notification's turn is cancelled", () => {
		message(1);
		acknowledgeBatch(db, claim());
		endTurn(db, T, { outcome: "completed" });
		enqueueNotification(db, T, { type: "proactive" });
		acknowledgeBatch(db, claim());
		call("c");
		cancelQueuedWork(db, T, BOUNDARY, findWaitingTurnMessages(db, T));
		expect(isMessageCancelled(db, T, { client_id: CLIENT, client_seq: 1 })).toBe(false);
	});

	it("marks every message of a waiting turn that a notification joined", () => {
		message(1);
		acknowledgeBatch(db, claim());
		call("c");
		enqueueNotification(db, T, { type: "proactive" });
		message(2);
		acknowledgeBatch(db, claim());
		cancelQueuedWork(db, T, { client_id: CLIENT, last_seq: 2 }, findWaitingTurnMessages(db, T));
		for (const client_seq of [1, 2])
			expect(isMessageCancelled(db, T, { client_id: CLIENT, client_seq })).toBe(true);
	});

	it("records what is older through indexes, because the claim holds the write lock", () => {
		message(2);
		const selects: string[] = [];
		const query = db.query.bind(db);
		db.query = ((sql: string) => {
			if (/^\s*select/i.test(sql)) selects.push(sql);
			return query(sql);
		}) as typeof db.query;
		claim();
		db.query = query;
		const plan = selects.flatMap((sql) =>
			(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map(
				(step) => step.detail,
			),
		);
		const reads = plan.filter((detail) => /durable_work|messages/.test(detail));
		expect(reads.join("\n")).toContain("idx_messages_background_placeholders");
		// Piece 13: the hold check reads a held row's wake by its primary key.
		for (const detail of reads)
			expect(detail).toMatch(
				/idx_durable_work_(claimable|processing)|background_placeholders|sqlite_autoindex_durable_work_1 \(id=\?\)/,
			);
	});
});

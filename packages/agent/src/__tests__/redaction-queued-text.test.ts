/** #958: redaction also erases notification text queued in the host-local `durable_work`. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	acknowledgeBatch,
	applyMetricsSchema,
	applySchema,
	claimPending,
	type DispatchEntry,
	enqueueClientToolCall,
	enqueueNotification,
	hasPending,
	insertDurableWork,
	insertRow,
	resolveDeferredToolResult,
	takeEarlyBackgroundResult,
} from "@bound/core";
import { assembleContext, frozenClock } from "../context-assembly";
import { injectNotificationMessage } from "../notification-injection";
import { redactMessage, redactThread } from "../redaction";

const SECRET = "hunter2-swordfish";
const T0 = Date.UTC(2026, 0, 1);
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString();

let db: Database;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	for (const id of ["t1", "other"])
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: "u1",
				interface: "web",
				host_origin: "A",
				color: 0,
				created_at: at(0),
				last_message_at: at(0),
				modified_at: at(0),
				deleted: 0,
			} as never,
			"A",
		);
	addMessage("m1", "user", "hello", 1);
});
afterEach(() => db.close());

function addMessage(id: string, role: string, content: string, sec: number, extra = {}): void {
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: "t1",
			role,
			content,
			model_id: null,
			tool_name: null,
			created_at: at(sec),
			modified_at: at(sec),
			host_origin: "A",
			deleted: 0,
			...extra,
		} as never,
		"A",
	);
}

/** Every stored row's payload, as text. */
const queued = (): string =>
	(db.query("SELECT payload FROM durable_work").all() as Array<{ payload: string }>)
		.map((row) => row.payload)
		.join("\n");

/** Everything about the rows except their payload. */
const fences = () =>
	db
		.query(
			"SELECT id, kind, idempotency_key, claim_state, claim_token, claimed_at, attempt_count, consumed_at FROM durable_work ORDER BY id",
		)
		.all();

const inject = (entries: DispatchEntry[]): string[] =>
	entries.flatMap(
		(entry) => injectNotificationMessage(db, "A", "host", entry.thread_id, entry) ?? [],
	);

/** What the model sees in the next turn of `threadId`, after its queue is drained. */
function nextTurn(threadId: string): string {
	const claimed = claimPending(db, threadId, "A");
	inject(claimed);
	acknowledgeBatch(db, claimed);
	const { messages, systemPrompt } = assembleContext({
		db,
		threadId,
		userId: "u1",
		clock: frozenClock(Date.now() + 60_000),
	});
	return `${systemPrompt}\n${JSON.stringify(messages)}`;
}

/** Deliver what is queued for `threadId` and return the message ids it became. */
function deliver(threadId: string): string[] {
	const claimed = claimPending(db, threadId, "A");
	const ids = inject(claimed);
	acknowledgeBatch(db, claimed);
	return ids;
}

const note = (content: string, extra = {}) => ({ type: "proactive", content, ...extra });

const reportAux = (content = `report ${SECRET}`): void =>
	resolveDeferredToolResult(db, "t1", "call-1", content, false, "A", undefined, undefined, {
		owner: { auxThread: "aux-1", since: at(0) },
	});

describe("redacting a thread", () => {
	it("erases a queued notification and keeps its wake", () => {
		enqueueNotification(db, "t1", note(SECRET));
		const before = fences();
		expect(redactThread(db, "t1", "A").ok).toBe(true);
		expect(queued()).not.toContain(SECRET);
		expect(fences()).toEqual(before);
		expect(hasPending(db, "t1")).toBe(true);
		const turn = nextTurn("t1");
		expect(turn).not.toContain(SECRET);
		expect(turn).toContain("[redacted]");
	});

	it("erases a consumed notification", () => {
		enqueueNotification(db, "t1", note(SECRET));
		deliver("t1");
		const before = fences();
		expect(redactThread(db, "t1", "A").ok).toBe(true);
		expect(queued()).not.toContain(SECRET);
		expect(fences()).toEqual(before);
		expect(nextTurn("t1")).not.toContain(SECRET);
	});

	it("leaves a claimed notification with its claim", () => {
		enqueueNotification(db, "t1", note(SECRET));
		const claimed = claimPending(db, "t1", "A");
		redactThread(db, "t1", "A");
		expect(queued()).not.toContain(SECRET);
		acknowledgeBatch(db, claimed);
		expect(fences()).toMatchObject([{ claim_state: "consumed" }]);
	});

	it("erases a held aux report, whether it becomes a notification or the tool result", () => {
		reportAux();
		redactThread(db, "t1", "A");
		expect(queued()).not.toContain(SECRET);
		expect(takeEarlyBackgroundResult(db, "t1", "call-1", { aux_thread: "aux-1" })).toMatchObject({
			content: "[redacted]",
			exitCode: 0,
		});
	});

	it("delivers an erased aux report without its text when the call was never stored", () => {
		reportAux();
		redactThread(db, "t1", "A");
		expect(nextTurn("t1")).not.toContain(SECRET);
	});

	it.each([
		{ type: "task_complete", task_name: SECRET, result: SECRET },
		{ type: "advisory_created", title: SECRET, detail: SECRET },
		{ event_type: "mcp_auth_resolution", text: SECRET },
		{ type: "something_new", nested: { deep: [SECRET] } },
	])("erases every field of %o", (payload) => {
		enqueueNotification(db, "t1", payload);
		redactThread(db, "t1", "A");
		expect(queued()).not.toContain(SECRET);
		const turn = nextTurn("t1");
		expect(turn).not.toContain(SECRET);
		expect(turn).not.toContain("undefined");
	});

	it("still answers a caller that waits for a reply", () => {
		enqueueNotification(db, "t1", {
			...note(SECRET),
			type: "introspect",
			correlation_id: "c1",
			source_thread: "other",
		});
		redactThread(db, "t1", "A");
		const [id] = deliver("t1");
		expect(db.query("SELECT metadata FROM messages WHERE id = ?").get(id as string)).toEqual({
			metadata: JSON.stringify({ introspect_id: "c1" }),
		});
	});

	it("erases what the thread sent to another thread, and nothing else queued there", () => {
		enqueueNotification(db, "other", note(SECRET, { source_thread: "t1" }));
		enqueueNotification(db, "other", note("keep me", { source_thread: "elsewhere" }));
		insertDurableWork(db, {
			id: "w1",
			target_site_id: "B",
			kind: "notify_wakeup",
			payload: JSON.stringify({
				thread_id: "other",
				payload: note(SECRET, { source_thread: "t1" }),
			}),
			idempotency_key: "w1",
		});
		redactThread(db, "t1", "A");
		expect(queued()).not.toContain(SECRET);
		expect(queued()).toContain("keep me");
	});

	it("stores neither change when one fails", () => {
		enqueueNotification(db, "t1", note(SECRET));
		db.run(
			"CREATE TRIGGER refuse BEFORE UPDATE ON durable_work BEGIN SELECT RAISE(ABORT, 'no'); END",
		);
		expect(redactThread(db, "t1", "A").ok).toBe(false);
		expect(db.query("SELECT content FROM messages WHERE id = 'm1'").get()).toEqual({
			content: "hello",
		});
	});
});

describe("redacting one message", () => {
	const externalWake = (id: string, sources: string[]) =>
		insertDurableWork(db, {
			id,
			target_site_id: "B",
			kind: "notify_wakeup",
			payload: JSON.stringify({
				thread_id: "t1",
				route_id: "B:antigravity:gemini-4-neon",
				triggers: [],
				context: {
					history: [{ kind: "inline", message: { content: SECRET } }],
					history_sources: sources.map((s) => ({ id: s, content_hash: "h" })),
				},
			}),
			idempotency_key: id,
		});

	// Antigravity piece 13: until precise erasure exists, a matched external wake is dropped.
	it("drops an external wake whose history holds the message, and keeps others", () => {
		externalWake("x1", ["m1"]);
		externalWake("x2", ["m9"]);
		expect(redactMessage(db, "m1", "A").ok).toBe(true);
		const ids = db.query("SELECT id FROM durable_work ORDER BY id").all();
		expect(ids).toEqual([{ id: "x2" }]);
	});

	it("erases the queued row a notification was delivered from, and its relayed copy", () => {
		const relayed = note(SECRET, { notification_id: "n1" });
		insertDurableWork(db, {
			id: "w1",
			target_site_id: "A",
			kind: "notify_wakeup",
			payload: JSON.stringify({ thread_id: "t1", payload: relayed }),
			idempotency_key: "notify:n1",
		});
		enqueueNotification(db, "t1", relayed, "notify:n1");
		enqueueNotification(db, "t1", note("keep me"));
		const [id] = deliver("t1");
		expect(redactMessage(db, id as string, "A").ok).toBe(true);
		expect(queued()).not.toContain(SECRET);
		expect(queued()).toContain("keep me");
	});

	it("erases a note the message sent with notify", () => {
		addMessage(
			"call",
			"tool_call",
			JSON.stringify([
				{
					type: "tool_use",
					id: "c1",
					name: "notify",
					input: { thread_id: "other", message: ` ${SECRET}\n` },
				},
			]),
			2,
		);
		enqueueNotification(db, "other", note(SECRET, { source_thread: "t1" }));
		enqueueNotification(db, "other", note("keep me", { source_thread: "t1" }));
		redactMessage(db, "call", "A");
		expect(queued()).not.toContain(SECRET);
		expect(queued()).toContain("keep me");
		expect(nextTurn("other")).not.toContain(SECRET);
	});

	it("erases the held copy of a background result", () => {
		reportAux();
		const early = takeEarlyBackgroundResult(db, "t1", "call-1", { aux_thread: "aux-1" });
		addMessage("result", "tool_result", early?.content ?? "", 2, {
			tool_name: "call-1",
			metadata: JSON.stringify({ aux_thread: "aux-1" }),
		});
		expect(queued()).toContain(SECRET);
		redactMessage(db, "result", "A");
		expect(queued()).not.toContain(SECRET);
	});

	it("erases a held report when the aux message it repeats is redacted", () => {
		reportAux(SECRET);
		addMessage("report", "assistant", SECRET, 2, { thread_id: "aux-1" });
		addMessage("step", "assistant", "looking", 1, { thread_id: "aux-1" });
		redactMessage(db, "step", "A");
		expect(queued()).toContain(SECRET);
		redactMessage(db, "report", "A");
		expect(queued()).not.toContain(SECRET);
	});

	it("erases the arguments of a settled client call it made", () => {
		addMessage(
			"call",
			"tool_call",
			JSON.stringify([{ type: "tool_use", id: "c1", name: "sh", input: { command: SECRET } }]),
			2,
		);
		const entry = enqueueClientToolCall(
			db,
			"t1",
			{ call_id: "c1", tool_name: "sh", arguments: { command: SECRET } },
			"conn",
		);
		db.run("UPDATE durable_work SET claim_state = 'consumed' WHERE id = ?", [entry]);
		redactMessage(db, "m1", "A");
		expect(queued()).toContain(SECRET);
		redactMessage(db, "call", "A");
		expect(queued()).not.toContain(SECRET);
	});

	for (const caller of ["sh", "yard"])
		it(`erases a settled client call that ran under its own id for a ${caller} call`, () => {
			const made = (id: string, callId: string) =>
				addMessage(
					id,
					"tool_call",
					JSON.stringify([
						{ type: "tool_use", id: callId, name: caller, input: { command: SECRET } },
					]),
					2,
				);
			made("call", "c1");
			made("other", "c2");
			const entry = enqueueClientToolCall(
				db,
				"t1",
				{ call_id: "yard-client-1", tool_name: "sh", arguments: { command: SECRET } },
				"conn",
				{ inlineOwned: true, originCallId: "c1" },
			);
			db.run("UPDATE durable_work SET claim_state = 'consumed' WHERE id = ?", [entry]);
			redactMessage(db, "other", "A");
			expect(queued()).toContain(SECRET);
			redactMessage(db, "call", "A");
			expect(queued()).not.toContain(SECRET);
		});

	it("leaves queued text it cannot be tied to", () => {
		enqueueNotification(db, "t1", note(SECRET));
		redactMessage(db, "m1", "A");
		expect(queued()).toContain(SECRET);
	});
});

/** #958: erasing queued text changes a row's payload and nothing a consumer relies on. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import {
	acknowledgeBatch,
	acknowledgeClientToolCall,
	claimPending,
	enqueueClientToolCall,
	enqueueMessage,
	enqueueNotification,
	enqueueToolResult,
	eraseQueuedText,
	expireClientToolCallIfInFlight,
	getPendingClientToolCalls,
	hasExpiredClientToolCall,
	hasPending,
	resetProcessingDurableDispatchForThread,
} from "../dispatch";
import { applySchema } from "../schema";

const SECRET = "hunter2-swordfish";
let db: Database;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

const erase = (threadId: string) =>
	eraseQueuedText(db, threadId, (queued) => queued.threadId === threadId);
const stored = () => JSON.stringify(db.query("SELECT payload FROM durable_work").all());

it("keeps the key, so a repeated notification is still a duplicate", () => {
	enqueueNotification(db, "t1", { type: "proactive", content: SECRET }, "notify:n1");
	erase("t1");
	enqueueNotification(db, "t1", { type: "proactive", content: SECRET }, "notify:n1");
	expect(stored()).not.toContain(SECRET);
	expect(claimPending(db, "t1", "A")).toHaveLength(1);
});

it("lets a claimed row be retried, then acknowledged", () => {
	enqueueNotification(db, "t1", { type: "proactive", content: SECRET });
	claimPending(db, "t1", "A");
	erase("t1");
	resetProcessingDurableDispatchForThread(db, "t1");
	const again = claimPending(db, "t1", "A");
	expect(again[0]?.event_payload).toBe('{"type":"proactive","content":"[redacted]"}');
	acknowledgeBatch(db, again);
	expect(hasPending(db, "t1")).toBe(false);
});

it("changes neither rows without text nor other threads", () => {
	enqueueMessage(db, "m1", "t1");
	enqueueToolResult(db, "t1", "c1");
	enqueueNotification(db, "t10", { type: "proactive", content: "keep me" });
	const before = stored();
	expect(erase("t1")).toBe(0);
	expect(stored()).toBe(before);
});

const enqueueCall = () =>
	enqueueClientToolCall(
		db,
		"t1",
		{ call_id: "c1", tool_name: "sh", arguments: { command: SECRET } },
		"conn",
	);

it("keeps the arguments of a running client call until its result lands", () => {
	const id = enqueueCall();
	erase("t1");
	expect(getPendingClientToolCalls(db, "t1")[0]?.event_payload).toContain(SECRET);
	acknowledgeClientToolCall(db, id);
	expect(stored()).not.toContain(SECRET);
});

it("erases them on expiry too, and still recognises a late result", () => {
	const id = enqueueCall();
	erase("t1");
	expect(expireClientToolCallIfInFlight(db, id)).toBe(true);
	expect(stored()).not.toContain(SECRET);
	expect(hasExpiredClientToolCall(db, "t1", "c1", "conn")).toBe(true);
});

it("keeps the arguments of a settled call nobody redacted", () => {
	acknowledgeClientToolCall(db, enqueueCall());
	expect(stored()).toContain(SECRET);
});

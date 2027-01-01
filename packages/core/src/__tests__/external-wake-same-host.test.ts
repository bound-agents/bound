import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import {
	applySchema,
	consumeExternalWakeAnswers,
	getDurableWork,
	insertDurableWork,
	LOCAL_WORK_TARGET,
	readExternalWakeSend,
} from "../index";

// Step 6: when the starting host is also the route host, the route half writes the
// answer to LOCAL_WORK_TARGET. The consumer must take it with or without an announcement.
it("takes an answer addressed to this same host (source and route host are one)", () => {
	const db = new Database(":memory:");
	applySchema(db);
	db.run(
		"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES ('w-1', 't-1', 'task', NULL, 'accepted', 0, 'me', 'x', 'x')",
	);
	insertDurableWork(db, {
		id: "a-1",
		target_site_id: LOCAL_WORK_TARGET,
		kind: "result",
		payload: JSON.stringify({
			wake_id: "w-1",
			turn_id: "turn-1",
			status: "ok",
			final_message_id: null,
		}),
		idempotency_key: "response:w-1",
		ref_id: "w-1",
		source_site: "me",
	});
	insertDurableWork(db, {
		id: "n-1",
		target_site_id: LOCAL_WORK_TARGET,
		kind: "result",
		payload: "{}",
		idempotency_key: "response:native",
		ref_id: "outbox-1",
		source_site: "me",
	});
	consumeExternalWakeAnswers(db, "me", { warn: () => {} });
	expect(readExternalWakeSend(db, "w-1")?.state).toBe("result_received");
	expect(getDurableWork(db, "a-1")?.claim_state).toBe("consumed");
	expect(getDurableWork(db, "n-1")?.claim_state).toBe("pending");
});

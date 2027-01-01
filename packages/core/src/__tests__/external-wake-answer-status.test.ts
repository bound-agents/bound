import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema, awaitExternalWakeOutcome } from "../index";

// Review fix 1: only a normal completion is a result; `error` is failed, and
// `aborted`, `interrupted` or an unknown status is interrupted.
const answered = (status: string) => {
	const db = new Database(":memory:");
	applySchema(db);
	db.run(
		"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, answer_kind, turn_id, answer_status, final_message_id, created_at, modified_at) VALUES ('w-1', 't-1', 'task', NULL, 'result_received', 0, 'r', 'result', 'turn-1', ?, NULL, 'x', 'x')",
		[status],
	);
	return awaitExternalWakeOutcome(
		db,
		"w-1",
		"me",
		{ warn: () => {} },
		{ leaderLive: () => true, pollMs: 1 },
	);
};

it.each([
	["error", "failed"],
	["aborted", "interrupted"],
	["interrupted", "interrupted"],
	["unheard-of", "interrupted"],
])("an answer with status %s ends %s", async (status, outcome) => {
	expect(await answered(status)).toEqual({ outcome } as never);
});

it("an answer with status ok is a result", async () => {
	expect((await answered("ok")).outcome).toBe("result");
});

// Review fix 4: a poll's abort listener is removed when its timer fires.
it("does not grow abort listeners while polling", async () => {
	const db = new Database(":memory:");
	applySchema(db);
	db.run(
		"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES ('w-2', 't-1', 'task', NULL, 'accepted', 0, 'r', 'x', 'x')",
	);
	const controller = new AbortController();
	let added = 0;
	let removed = 0;
	const add = controller.signal.addEventListener.bind(controller.signal);
	const remove = controller.signal.removeEventListener.bind(controller.signal);
	controller.signal.addEventListener = ((...args: Parameters<typeof add>) => {
		added++;
		return add(...args);
	}) as typeof add;
	controller.signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
		removed++;
		return remove(...args);
	}) as typeof remove;
	const waiting = awaitExternalWakeOutcome(
		db,
		"w-2",
		"me",
		{ warn: () => {} },
		{
			leaderLive: () => true,
			pollMs: 1,
			signal: controller.signal,
		},
	);
	await Bun.sleep(50);
	controller.abort();
	expect((await waiting).outcome).toBe("aborted");
	expect(added).toBeGreaterThan(3);
	expect(added - removed).toBeLessThanOrEqual(1);
});

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createCoreTestDb } from "../../../__tests__/test-database";
import { insertRow, softDelete } from "../../../change-log";
import { findFinishedTaskRunAt } from "../finished-task-run";

const SITE = "site-here";
const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;
const RUN = { taskId: "task", threadId: "thread", siteId: SITE, since: at(2) };

let db: Database;
beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});
afterEach(() => db.close());

function turn(second: number, taskId: string | null = "task"): void {
	insertRow(
		db,
		"turns",
		{
			id: `turn-${second}`,
			thread_id: "thread",
			task_id: taskId,
			model_id: "model",
			tokens_in: 1,
			tokens_out: 1,
			created_at: at(second),
			modified_at: at(second),
			deleted: 0,
		},
		SITE,
	);
}
function message(second: number, role: string, host = SITE): string {
	const id = `${role}-${second}`;
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: "thread",
			role,
			content: "text",
			created_at: at(second),
			modified_at: at(second),
			host_origin: host,
			deleted: 0,
		},
		SITE,
	);
	return id;
}

describe("findFinishedTaskRunAt", () => {
	it("returns when the final reply was written", () => {
		turn(2);
		message(3, "tool_call");
		message(4, "tool_result");
		message(5, "assistant");
		expect(findFinishedTaskRunAt(db, RUN)).toBe(at(5));
	});

	it.each(["tool_call", "tool_result"])("is unfinished when the newest row is a %s", (role) => {
		turn(2);
		message(3, "assistant");
		message(4, role);
		expect(findFinishedTaskRunAt(db, RUN)).toBeNull();
	});

	it("ignores a later message that is not part of the run's steps", () => {
		turn(2);
		message(3, "assistant");
		message(4, "user");
		expect(findFinishedTaskRunAt(db, RUN)).toBe(at(3));
	});

	it("ignores a reply from before the run", () => {
		message(1, "assistant");
		expect(findFinishedTaskRunAt(db, RUN)).toBeNull();
		turn(2);
		expect(findFinishedTaskRunAt(db, RUN)).toBeNull();
	});

	it.each([null, "other-task"])(
		"does not credit a reply when the newest turn is %p's",
		(taskId) => {
			turn(2);
			turn(3, taskId);
			message(4, "assistant");
			expect(findFinishedTaskRunAt(db, RUN)).toBeNull();
		},
	);

	it("ignores another host's reply and a deleted one", () => {
		turn(2);
		message(3, "assistant", "site-peer");
		softDelete(db, "messages", message(4, "assistant"), SITE);
		expect(findFinishedTaskRunAt(db, RUN)).toBeNull();
	});
});

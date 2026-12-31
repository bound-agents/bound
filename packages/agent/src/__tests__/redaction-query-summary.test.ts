/** #914: the `query` tool reads threads.summary as stored; redaction must clear a covering summary there. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow, readRedactionMark } from "@bound/core";
import { redactMessage, redactThread } from "../redaction";
import { createQueryTool } from "../tools/query";
import type { ToolContext } from "../types";

const SECRET = "recap of hunter2";
const at = (sec: number): string => new Date(Date.UTC(2026, 0, 1) + sec * 1000).toISOString();

let db: Database;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	insertRow(
		db,
		"messages",
		{
			id: "m1",
			thread_id: "t1",
			role: "user",
			content: "hunter2",
			model_id: null,
			tool_name: null,
			created_at: at(1),
			modified_at: at(1),
			host_origin: "A",
			deleted: 0,
		} as never,
		"A",
	);
	insertRow(
		db,
		"threads",
		{
			id: "t1",
			user_id: "u1",
			interface: "web",
			host_origin: "A",
			color: 0,
			summary: SECRET,
			summary_through: at(1),
			summary_coverage: JSON.stringify({
				v: 1,
				throughCreatedAt: at(1),
				throughId: "m1",
				redactions: readRedactionMark(db, "t1", at(1)),
			}),
			created_at: at(0),
			last_message_at: at(1),
			modified_at: at(2),
			deleted: 0,
		} as never,
		"A",
	);
});
afterEach(() => db.close());

async function querySummary(): Promise<string> {
	const tool = createQueryTool({ db } as unknown as ToolContext, { authorization: "operator" });
	const out = await tool.execute?.({ sql: "SELECT summary FROM threads WHERE id = 't1'" });
	return String(out !== null && typeof out === "object" && "content" in out ? out.content : out);
}

it("does not return a summary that covers a message redacted on this host", async () => {
	expect(await querySummary()).toContain(SECRET);
	expect(redactMessage(db, "m1", "A").ok).toBe(true);
	expect(await querySummary()).not.toContain(SECRET);
});

it("does not return the summary of a thread redacted on this host", async () => {
	expect(redactThread(db, "t1", "A").ok).toBe(true);
	expect(await querySummary()).not.toContain(SECRET);
});

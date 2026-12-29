/** #914: a host that missed a redaction must not restore a thread title generated from the text. */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, getSiteId, insertRow, updateRow } from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { replayEvents } from "../reducers.js";

type Row = Record<string, unknown>;

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const open: Database[] = [];
let sites = 0;

afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

function database(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	open.push(db);
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [
		`site-${++sites}`,
	]);
	return db;
}

const thread = (db: Database) => db.query("SELECT * FROM threads WHERE id = 't'").get() as Row;
const log = (db: Database) =>
	db.query("SELECT * FROM change_log ORDER BY hlc").all() as ChangeLogEntry[];

/** A short thread with no summary yet, titled from its first message. */
function seed(db: Database): void {
	insertRow(
		db,
		"messages",
		{
			id: "m1",
			thread_id: "t",
			role: "user",
			content: "the secret",
			model_id: null,
			tool_name: null,
			created_at: at(1),
			modified_at: at(1),
			host_origin: "h",
			deleted: 0,
			exit_code: null,
			metadata: null,
		} as never,
		getSiteId(db),
	);
	insertRow(
		db,
		"threads",
		{
			id: "t",
			user_id: "u",
			interface: "web",
			host_origin: "h",
			color: 0,
			title: "Title naming the secret",
			summary: null,
			summary_through: null,
			summary_model_id: null,
			created_at: at(0),
			last_message_at: at(1),
			modified_at: at(2),
			deleted: 0,
		} as never,
		getSiteId(db),
	);
}

describe("a generated title from a host that missed a redaction", () => {
	// Known gap (#914): the row cannot say whether its writer saw the redaction, so
	// last-writer-wins restores the title. Flip these expectations once titles are covered.
	it("is still restored by that host's routine last_message_at update", () => {
		const a = database();
		const b = database();
		for (const db of [a, b]) seed(db);
		// A redacts the message and clears the title generated from it, as redactMessage does.
		updateRow(a, "messages", "m1", { content: "[redacted]" } as never, getSiteId(a), {
			modifiedAt: at(10),
		});
		updateRow(a, "threads", "t", { title: null } as never, getSiteId(a), { modifiedAt: at(10) });
		// B has not heard, and finishes a run.
		updateRow(b, "threads", "t", { last_message_at: at(20) } as never, getSiteId(b), {
			modifiedAt: at(20),
		});
		const fromA = log(a);
		replayEvents(a, log(b));
		replayEvents(b, fromA);
		for (const db of [a, b]) {
			expect(thread(db).last_message_at).toBe(at(20));
			expect(thread(db).title).toBe("Title naming the secret");
		}
	});
});

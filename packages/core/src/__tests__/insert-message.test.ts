// @scans-sources *
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Message } from "@bound/shared";
import { applySchema, insertMessageRow, insertRow, softDelete } from "../index";

const NOW = "2026-01-01T00:00:00.000Z";
function message(id: string, created_at = NOW, thread_id = "thread"): Message {
	return {
		id,
		thread_id,
		role: "assistant",
		content: id,
		model_id: null,
		tool_name: null,
		created_at,
		modified_at: created_at,
		host_origin: "host",
		deleted: 0,
		exit_code: null,
		metadata: null,
	};
}
function database(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}
function stamps(db: Database, id: string) {
	return db.query("SELECT created_at, modified_at FROM messages WHERE id = ?").get(id) as {
		created_at: string;
		modified_at: string;
	};
}

test("rows written in one millisecond get increasing timestamps in insertion order", () => {
	using db = database();
	for (const id of ["z", "y", "x"]) insertMessageRow(db, message(id), "site");
	expect(["z", "y", "x"].map((id) => stamps(db, id).created_at)).toEqual([
		"2026-01-01T00:00:00.000Z",
		"2026-01-01T00:00:00.001Z",
		"2026-01-01T00:00:00.002Z",
	]);
	const logged = db.query("SELECT row_data FROM change_log WHERE row_id = 'x'").get() as {
		row_data: string;
	};
	expect(JSON.parse(logged.row_data).created_at).toBe("2026-01-01T00:00:00.002Z");
});

test("a later clock and other threads leave the supplied timestamp alone", () => {
	using db = database();
	insertMessageRow(db, message("a"), "site");
	insertMessageRow(db, message("other", NOW, "other-thread"), "site");
	insertMessageRow(db, message("b", "2026-01-01T00:00:05.000Z"), "site");
	expect(stamps(db, "other").created_at).toBe(NOW);
	expect(stamps(db, "b").created_at).toBe("2026-01-01T00:00:05.000Z");
});

test("a future row from a skewed peer is followed by 1 ms steps until the clock passes it", () => {
	using db = database();
	insertRow(db, "messages", message("ahead", "2026-01-01T01:00:00.000Z"), "peer");
	insertMessageRow(db, message("answer"), "site");
	insertMessageRow(db, message("next", "2026-01-01T00:30:00.000Z"), "site");
	insertMessageRow(db, message("caught-up", "2026-01-01T01:00:01.000Z"), "site");
	// modified_at stays on this host's clock, so a later edit still outranks the insert.
	expect(stamps(db, "answer")).toEqual({
		created_at: "2026-01-01T01:00:00.001Z",
		modified_at: NOW,
	});
	expect(stamps(db, "next").created_at).toBe("2026-01-01T01:00:00.002Z");
	expect(stamps(db, "caught-up").created_at).toBe("2026-01-01T01:00:01.000Z");
});

test("a deleted newest row still counts, because a peer may hold it live", () => {
	using db = database();
	insertMessageRow(db, message("gone"), "site");
	softDelete(db, "messages", "gone", "site");
	insertMessageRow(db, message("next"), "site");
	expect(stamps(db, "next").created_at).toBe("2026-01-01T00:00:00.001Z");
});

test("a newest timestamp with no sortable successor falls back to the supplied one", () => {
	using db = database();
	for (const [thread, newest] of [
		["unparseable", "not a date"],
		["last-instant", "9999-12-31T23:59:59.999Z"],
	]) {
		insertRow(db, "messages", message(thread, newest, thread), "peer");
		insertMessageRow(db, message(`${thread}-next`, NOW, thread), "site");
		expect(stamps(db, `${thread}-next`).created_at).toBe(NOW);
	}
});

test("the newest-row lookup reads only the thread index", () => {
	using db = database();
	const query = db.query.bind(db);
	const lookups: string[] = [];
	db.query = ((sql: string) => {
		if (/^select/i.test(sql) && sql.includes("messages")) lookups.push(sql);
		return query(sql);
	}) as typeof db.query;
	insertMessageRow(db, message("a"), "site");
	db.query = query;
	expect(lookups.length).toBe(1);
	const plan = query(`EXPLAIN QUERY PLAN ${lookups[0]}`).all("thread") as { detail: string }[];
	expect(plan.map(({ detail }) => detail)).toEqual([
		"SEARCH messages USING COVERING INDEX idx_messages_thread (thread_id=?)",
	]);
});

// Matches a literal "messages" and any table name that is not a string literal.
const DIRECT_WRITE = /\binsertRow(?:<[^>]*>)?\(\s*[^,()]+,\s*(?:["'`]messages["'`]|[^"'`\s])/;

test("the direct-write pattern sees literal and variable table names", () => {
	const direct = [
		'insertRow(db, "messages", row, site)',
		"insertRow(\n\tthis.ctx.db,\n\ttable,\n\trow,\n)",
		"insertRow<Name>(db, spec.table, row, site)",
	];
	for (const call of direct) expect(DIRECT_WRITE.test(call)).toBe(true);
	expect(DIRECT_WRITE.test('insertRow(db, "threads", row, site)')).toBe(false);
});

test("every production writer of messages rows goes through the ordering helper", async () => {
	const packages = join(import.meta.dir, "../../..");
	const direct: string[] = [];
	for await (const path of new Bun.Glob("*/src/**/*.ts").scan(packages)) {
		if (path.includes("__tests__") || path.endsWith("change-log.ts")) continue;
		const source = await Bun.file(join(packages, path)).text();
		if (DIRECT_WRITE.test(source)) direct.push(path);
	}
	expect(direct).toEqual([]);
});

/** #1085 piece 14f-b: the resume state of an agy session, read from the database (R-ET107, R-ET109, R-ET150). */
import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { hashStoredRow } from "../../context-assembly";
import { hashRepeatedText } from "../../external-wake-checks";
import { type AgySessionLedger, decideResume } from "../ledger";
import { buildResumeState } from "../resume-state";

const THREAD = "thread-1";
const HERE = "site-here";
const ROUTE = "route:agy:m";
const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();

let dbs: Database[] = [];
afterEach(() => {
	for (const db of dbs) db.close();
	dbs = [];
});

function seed() {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	dbs.push(db);
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u', 'U', NULL, ?, ?, 0)",
		[iso(0), iso(0)],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, created_at, last_message_at, modified_at, deleted) VALUES (?, 'u', 'web', 'local', 0, 'T', NULL, NULL, ?, ?, ?, 0)",
		[THREAD, iso(0), iso(0), iso(0)],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, created_at, last_message_at, modified_at, deleted) VALUES ('sib', 'u', 'web', 'local', 0, 'Sibling', 'SIB-SUMMARY', NULL, ?, ?, ?, 0)",
		[iso(0), iso(0), iso(0)],
	);
	db.run(
		"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, deleted) VALUES ('mem-1', 'k', 'PINNED', 'pinned', 'test', ?, ?, 0)",
		[iso(0), iso(0)],
	);
	msg(db, "m1", "user", "hello", 1);
	msg(db, "m2", "assistant", "hi there", 2);
	turn(db, "t1", { at: 3, session: "sess-1" });
	return db;
}

function msg(db: Database, id: string, role: string, content: string, at: number) {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, 'local', 0)",
		[id, THREAD, role, content, iso(at), iso(at)],
	);
}

function turn(
	db: Database,
	id: string,
	o: { at: number; session?: string; route?: string | null; host?: string; status?: string },
) {
	db.run(
		"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, modified_at, status, session_id, route_id, host_origin, deleted) VALUES (?, ?, 'agy-model', 0, 0, ?, ?, ?, ?, ?, ?, 0)",
		[
			id,
			THREAD,
			iso(o.at),
			iso(o.at),
			o.status ?? "ok",
			o.session ?? null,
			o.route === undefined ? ROUTE : o.route,
			o.host ?? HERE,
		],
	);
}

function ledgerOf(db: Database, extra: Partial<AgySessionLedger> = {}): AgySessionLedger {
	const rows = db
		.query<{ id: string; role: string; tool_name: string | null; content: string }, []>(
			"SELECT id, role, tool_name, content FROM messages WHERE role != 'purge' ORDER BY created_at",
		)
		.all();
	return {
		sessionId: "sess-1",
		messages: rows.map((r) => ({ id: r.id, contentHash: hashStoredRow(r) })),
		purgeRecords: [],
		repeated: ["memory:mem-1", "thread:sib"],
		repeatedHashes: {
			"memory:mem-1": { value: hashRepeatedText("PINNED") },
			"thread:sib": {
				summary: hashRepeatedText("SIB-SUMMARY"),
				title: hashRepeatedText("Sibling"),
			},
		},
		credentialId: "cred-1",
		fileReadScope: "scope-1",
		identityHash: "id-1",
		...extra,
	};
}

function decide(db: Database, ledger: AgySessionLedger | null, over: { routeId?: string } = {}) {
	return decideResume(
		buildResumeState(db, {
			threadId: THREAD,
			localSiteId: HERE,
			routeId: over.routeId ?? ROUTE,
			runUsesHistory: true,
			identityHash: "id-1",
			credentialId: "cred-1",
			fileReadScope: "scope-1",
			ledger,
		}),
	);
}

const RESUME = { resume: true, sessionId: "sess-1" };
const no = (reason: string) => ({ resume: false, reason });

describe("buildResumeState", () => {
	it("resumes an unchanged session whose last turn completed here on this route", () => {
		const db = seed();
		expect(decide(db, ledgerOf(db))).toEqual(RESUME);
	});

	it("does not resume without a ledger (§4.1)", () => {
		const db = seed();
		expect(decide(db, null)).toEqual(no("no-session"));
	});

	it("a run without history never resumes", () => {
		const db = seed();
		const state = buildResumeState(db, {
			threadId: THREAD,
			localSiteId: HERE,
			routeId: ROUTE,
			runUsesHistory: false,
			identityHash: "id-1",
			credentialId: "cred-1",
			fileReadScope: "scope-1",
			ledger: ledgerOf(db),
		});
		expect(decideResume(state)).toEqual(no("no-history"));
	});

	it("does not resume a ledger for a session that is not the thread's latest", () => {
		const db = seed();
		turn(db, "t2", { at: 4, session: "sess-2" });
		expect(decide(db, ledgerOf(db))).toEqual(no("no-session"));
	});

	it("does not resume a session no turn names", () => {
		const db = seed();
		db.run("DELETE FROM turns");
		expect(decide(db, ledgerOf(db))).toEqual(no("no-session"));
	});

	it("does not resume a session whose last turn ran on another host", () => {
		const db = seed();
		db.run("UPDATE turns SET host_origin = 'site-other' WHERE id = 't1'");
		expect(decide(db, ledgerOf(db))).toEqual(no("other-host"));
	});

	it.each(["open", "error", "aborted"])("does not resume after a session turn that is %s", (s) => {
		const db = seed();
		turn(db, "t2", { at: 4, session: "sess-1", status: s });
		expect(decide(db, ledgerOf(db))).toEqual(no("last-turn-incomplete"));
	});

	it("does not resume once another route served a turn since", () => {
		const db = seed();
		turn(db, "n1", { at: 5, route: "route:bedrock:opus" });
		expect(decide(db, ledgerOf(db))).toEqual(no("other-route"));
	});

	it("a native turn without a recorded route counts as another route", () => {
		const db = seed();
		turn(db, "n1", { at: 5, route: null });
		expect(decide(db, ledgerOf(db))).toEqual(no("other-route"));
	});

	it("an open turn of another route does not count as served (R-ET150)", () => {
		const db = seed();
		turn(db, "n1", { at: 5, route: "route:bedrock:opus", status: "open" });
		expect(decide(db, ledgerOf(db))).toEqual(RESUME);
	});

	it("a turn of another route before the session's last turn does not count", () => {
		const db = seed();
		turn(db, "n0", { at: 2, route: "route:bedrock:opus" });
		expect(decide(db, ledgerOf(db))).toEqual(RESUME);
	});

	it("does not resume a session when the turn now goes to another route", () => {
		const db = seed();
		expect(decide(db, ledgerOf(db), { routeId: "route:agy:other" })).toEqual(no("other-route"));
	});

	it.each([
		["redacted", "UPDATE messages SET content = '[redacted]' WHERE id = 'm1'"],
		["edited", "UPDATE messages SET content = 'hello!' WHERE id = 'm1'"],
		["deleted", "UPDATE messages SET deleted = 1 WHERE id = 'm2'"],
	])("does not resume when a held message was %s", (_, sql) => {
		const db = seed();
		const ledger = ledgerOf(db);
		db.run(sql);
		expect(decide(db, ledger)).toEqual(no("message-changed"));
	});

	it("does not resume after a purge the session does not reflect (R-ET109)", () => {
		const db = seed();
		const ledger = ledgerOf(db);
		msg(db, "p1", "purge", JSON.stringify({ target_ids: ["m1"], summary: "gone" }), 6);
		expect(decide(db, ledger)).toEqual(no("unreflected-purge"));
		expect(decide(db, { ...ledger, purgeRecords: ["p1"] })).toEqual(RESUME);
	});

	it("a purge of messages the session does not hold leaves it resumable", () => {
		const db = seed();
		const ledger = ledgerOf(db);
		msg(db, "p1", "purge", JSON.stringify({ target_ids: ["elsewhere"] }), 6);
		msg(db, "p2", "purge", "{malformed", 7);
		expect(decide(db, ledger)).toEqual(RESUME);
	});

	it.each([
		["redacted", "UPDATE semantic_memory SET value = '[redacted]', deleted = 1 WHERE id = 'mem-1'"],
		["deleted", "UPDATE semantic_memory SET deleted = 1 WHERE id = 'mem-1'"],
		["missing", "DELETE FROM semantic_memory WHERE id = 'mem-1'"],
	])("does not resume when a repeated memory is %s", (_, sql) => {
		const db = seed();
		const ledger = ledgerOf(db);
		db.run(sql);
		expect(decide(db, ledger)).toEqual(no("repeated-redacted"));
	});

	it.each([
		[
			"its summary and title were cleared",
			"UPDATE threads SET summary = NULL, title = NULL WHERE id = 'sib'",
		],
		["its summary was redacted", "UPDATE threads SET summary = '[redacted]' WHERE id = 'sib'"],
		["its title was redacted", "UPDATE threads SET title = '[redacted]' WHERE id = 'sib'"],
		["it was deleted", "UPDATE threads SET deleted = 1 WHERE id = 'sib'"],
		["it is missing", "DELETE FROM threads WHERE id = 'sib'"],
	])("does not resume when a repeated thread's text is gone: %s", (_, sql) => {
		const db = seed();
		const ledger = ledgerOf(db);
		db.run(sql);
		expect(decide(db, ledger)).toEqual(no("repeated-redacted"));
	});

	it("does not resume when a repeated summary covers a message redacted since", () => {
		const db = seed();
		db.run("UPDATE threads SET summary = 'S', summary_through = ? WHERE id = ?", [iso(2), THREAD]);
		const ledger = ledgerOf(db, {
			repeated: [`thread:${THREAD}`],
			repeatedHashes: { [`thread:${THREAD}`]: { summary: hashRepeatedText("S") } },
		});
		expect(decide(db, ledger)).toEqual(RESUME);
		db.run("UPDATE messages SET content = '[redacted]' WHERE id = 'm1'");
		// The message check fires first; without m1 in the ledger the summary check must.
		const withoutM1 = { ...ledger, messages: ledger.messages.filter((m) => m.id !== "m1") };
		expect(decide(db, withoutM1)).toEqual(no("repeated-redacted"));
	});

	it("does not resume a sibling thread resummarised after a redaction of a message it covered", () => {
		const db = seed();
		const ledger = ledgerOf(db);
		// The new summary is usable and not the redaction mark, yet is not the text the session holds.
		db.run("UPDATE threads SET summary = 'SIB-SUMMARY, rewritten' WHERE id = 'sib'");
		expect(decide(db, ledger)).toEqual(no("repeated-redacted"));
	});

	it("does not resume a sibling thread whose title was redacted and then renamed", () => {
		const db = seed();
		const ledger = ledgerOf(db);
		db.run("UPDATE threads SET title = '[redacted]' WHERE id = 'sib'");
		db.run("UPDATE threads SET title = 'Renamed' WHERE id = 'sib'");
		expect(decide(db, ledger)).toEqual(no("repeated-redacted"));
	});

	it("does not resume a repeated memory rewritten since", () => {
		const db = seed();
		const ledger = ledgerOf(db);
		db.run("UPDATE semantic_memory SET value = 'PINNED, rewritten' WHERE id = 'mem-1'");
		expect(decide(db, ledger)).toEqual(no("repeated-redacted"));
	});

	it("does not resume a repeated key the ledger holds no text hash for", () => {
		const db = seed();
		const ledger = ledgerOf(db);
		const { "thread:sib": _, ...rest } = ledger.repeatedHashes;
		expect(decide(db, { ...ledger, repeatedHashes: rest })).toEqual(no("repeated-redacted"));
		expect(decide(db, { ...ledger, repeatedHashes: { ...rest, "thread:sib": {} } })).toEqual(
			no("repeated-redacted"),
		);
	});

	it("a change to a field the session does not repeat leaves it resumable", () => {
		const db = seed();
		const ledger = ledgerOf(db, {
			repeatedHashes: {
				"memory:mem-1": { value: hashRepeatedText("PINNED") },
				"thread:sib": { title: hashRepeatedText("Sibling") },
			},
		});
		db.run("UPDATE threads SET summary = 'SIB-SUMMARY, rewritten' WHERE id = 'sib'");
		expect(decide(db, ledger)).toEqual(RESUME);
	});

	it("reports the identity, login and scope it was given", () => {
		const db = seed();
		const state = buildResumeState(db, {
			threadId: THREAD,
			localSiteId: HERE,
			routeId: ROUTE,
			runUsesHistory: true,
			identityHash: "id-2",
			credentialId: "cred-1",
			fileReadScope: "scope-1",
			ledger: ledgerOf(db),
		});
		expect(decideResume(state)).toEqual(no("identity-changed"));
	});
});

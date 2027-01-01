/**
 * R-ET168: the interruption notice is written by both the starting host and the
 * route host under one ID. A redaction or soft deletion of it on one host must win
 * over the other host's copy, whichever way the two writes travel, through the real
 * change-log replay and snapshot paths.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, getSiteId, updateRow } from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import {
	EXTERNAL_TURN_INTERRUPTED_TEXT,
	externalTurnInterruptedNoticeId,
	noteExternalTurnInterrupted,
} from "../../../core/src/external-wake-turns";
import { applySnapshotRows, replayEvents } from "../reducers.js";

type Row = Record<string, unknown>;

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const ID = externalTurnInterruptedNoticeId("wake-1");
const open: Database[] = [];

afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

function host(site: string): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	open.push(db);
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [site]);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', 'seed', 0, ?, ?, ?, 0)",
		[at(0), at(0), at(0)],
	);
	return db;
}

const log = (db: Database) =>
	db.query("SELECT * FROM change_log ORDER BY hlc").all() as ChangeLogEntry[];
const notice = (db: Database) =>
	db.query("SELECT * FROM messages WHERE id = ?").get(ID) as Row | null;
const write = (db: Database, seconds: number) =>
	noteExternalTurnInterrupted(db, "t-1", "wake-1", getSiteId(db), at(seconds));

const erasures = {
	redaction: { updates: { content: "[redacted]" }, erased: { content: "[redacted]" } },
	deletion: { updates: { deleted: 1 }, erased: { deleted: 1 } },
} as const;

/** A writes and erases its notice; B, not having heard, writes its own copy later. */
function erasedOnA(kind: keyof typeof erasures): { a: Database; b: Database } {
	const a = host("site-a");
	const b = host("site-b");
	write(a, 1);
	updateRow(a, "messages", ID, erasures[kind].updates as never, getSiteId(a), {
		modifiedAt: at(10),
	});
	write(b, 30);
	return { a, b };
}

describe("an erased interruption notice is not brought back (R-ET168)", () => {
	for (const kind of ["redaction", "deletion"] as const) {
		it(`${kind}: the later copy replayed onto the erasing host`, () => {
			const { a, b } = erasedOnA(kind);
			replayEvents(a, log(b));
			expect(notice(a)).toMatchObject(erasures[kind].erased);
		});

		it(`${kind}: the erasure replayed onto the host holding the later copy`, () => {
			const { a, b } = erasedOnA(kind);
			replayEvents(b, log(a));
			expect(notice(b)).toMatchObject(erasures[kind].erased);
		});

		it(`${kind}: the later copy as a snapshot row on the erasing host`, () => {
			const { a, b } = erasedOnA(kind);
			applySnapshotRows(a, "messages", [notice(b) as Row]);
			expect(notice(a)).toMatchObject(erasures[kind].erased);
		});

		it(`${kind}: the erasure as a snapshot row on the host holding the later copy`, () => {
			const { a, b } = erasedOnA(kind);
			applySnapshotRows(b, "messages", [notice(a) as Row]);
			expect(notice(b)).toMatchObject(erasures[kind].erased);
		});
	}

	it("two unerased copies keep one version; a snapshot row makes them identical", () => {
		const a = host("site-a");
		const b = host("site-b");
		write(a, 1);
		write(b, 30);
		const fromA = log(a);
		replayEvents(a, log(b));
		replayEvents(b, fromA);
		for (const db of [a, b]) {
			expect(notice(db)).toMatchObject({ content: EXTERNAL_TURN_INTERRUPTED_TEXT, deleted: 0 });
			expect(
				(db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get() as { n: number })
					.n,
			).toBe(1);
		}
		// Equal versions: replay keeps each host's own copy (created_at, host_origin)...
		expect(notice(a)?.modified_at).toBe(notice(b)?.modified_at as string);
		expect(notice(a)?.created_at).toBe(at(1));
		expect(notice(b)?.created_at).toBe(at(30));
		// ...and the consistency pull, where ties go to the peer, makes them one row.
		applySnapshotRows(b, "messages", [notice(a) as Row]);
		expect(notice(b)).toEqual(notice(a) as Row);
	});
});

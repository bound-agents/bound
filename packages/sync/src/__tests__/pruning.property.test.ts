import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { HLC_ZERO } from "@bound/shared";
import fc from "fast-check";
import { updatePeerCursor } from "../peer-cursor.js";
import { determinePruningMode, pruneChangeLog } from "../pruning.js";

const site = fc.constantFrom("0", "1", "-1", "", "__proto__", "a:b|c");
const timestamp = "2026-01-01T00:00:00.000Z";
const hlc = (n: number) =>
	n === 0 ? HLC_ZERO : `${timestamp}_${n.toString(16).padStart(4, "0")}_sender`;

it("keeps each entry that at least one peer has not acknowledged", () => {
	const n = fc.integer({ min: 0, max: 6 });
	const peer = fc.record({ site, inbound: n, sent: n, ack: n }).map((p) => ({
		...p,
		sent: Math.max(p.sent, p.ack),
	}));
	fc.assert(
		fc.property(fc.uniqueArray(peer, { selector: (p) => p.site, maxLength: 6 }), (peers) => {
			using db = new Database(":memory:");
			applySchema(db);
			const entries = [1, 2, 3, 4, 5, 6];
			for (const i of entries) {
				db.run("INSERT INTO change_log VALUES (?, ?, ?, ?, ?, ?)", [
					hlc(i),
					"semantic_memory",
					`row-${i}`,
					"sender",
					timestamp,
					"{}",
				]);
			}
			for (const p of peers) {
				updatePeerCursor(db, p.site, {
					last_received: hlc(p.inbound),
					last_sent: hlc(p.sent),
					last_confirmed: hlc(p.ack),
				});
			}
			const mode = determinePruningMode(db);
			expect(mode).toBe(peers.length ? "multi-host" : "single-host");
			const keep = entries.filter((i) => peers.length === 0 || peers.some((p) => p.ack < i));
			expect(pruneChangeLog(db, mode)).toEqual({ deleted: entries.length - keep.length });
			expect(db.query("SELECT hlc FROM change_log ORDER BY hlc").values()).toEqual(
				keep.map((i) => [hlc(i)]),
			);
			expect(pruneChangeLog(db, mode)).toEqual({ deleted: 0 });
		}),
		{ seed: 4837, numRuns: 60 },
	);
});

it("retains precisely the newest 100,000 entries at the single-host cutoff", () => {
	using db = new Database(":memory:");
	applySchema(db);
	const cap = 100_000;
	// Pad the time component, not the four-digit logical counter, to keep these
	// large fixtures in the production HLC ordering domain.
	for (const count of [cap - 1, cap, cap + 1, cap + 3]) {
		db.run("DELETE FROM change_log");
		db.run(
			`WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n < ?)
			INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data)
			SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 1767225600+n, 'unixepoch') || '_0000_sender',
			'semantic_memory', CAST(n AS TEXT), 'sender', ?, '{}' FROM seq`,
			[count, timestamp],
		);
		const removed = Math.max(0, count - cap);
		expect(pruneChangeLog(db, "single-host")).toEqual({ deleted: removed });
		expect(
			db
				.query(
					`SELECT COUNT(*), MIN(CAST(row_id AS INTEGER)), MAX(CAST(row_id AS INTEGER))
			FROM change_log`,
				)
				.values(),
		).toEqual([[count - removed, removed + 1, count]]);
	}
});

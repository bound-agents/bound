import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, DEFERRED_INDEXES } from "@bound/core";
import { dismissAdvisory, pruneResolvedAdvisories } from "../advisories";
import { DEFERRED_INDEX_EFFECTS, reconcileDeferredIndexAdvisory } from "../deferred-index-advisory";

const SITE = "site-a";
const HOST = "host-a";
const SKIPPED = [
	{
		name: "idx_messages_parks",
		reason: "predicted write lock of 9000 ms is not under the 2000 ms limit",
		readMs: 4500,
	},
];
const SLOWER_ONLY = [{ name: "idx_messages_live_user_thread", reason: "too slow" }];

interface Row {
	id: string;
	status: string;
	title: string;
	detail: string;
	impact: string | null;
	created_by: string | null;
}

function live(db: Database): Row[] {
	return db
		.query<Row, []>(
			"SELECT id, status, title, detail, impact, created_by FROM advisories WHERE deleted = 0 ORDER BY proposed_at, rowid",
		)
		.all();
}

function reconcile(
	db: Database,
	siteId: string,
	hostName: string,
	missing: ReadonlyArray<{ name: string; reason: string }>,
) {
	return reconcileDeferredIndexAdvisory(db, { siteId, hostName, missing });
}

describe("reconcileDeferredIndexAdvisory (#991)", () => {
	let db: Database;
	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});
	afterEach(() => db.close());

	it("raises one advisory naming the offline command, the host and the skipped indexes", () => {
		expect(reconcile(db, SITE, HOST, SKIPPED)).toBe("raised");
		const rows = live(db);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.status).toBe("proposed");
		expect(rows[0]?.created_by).toBe(SITE);
		expect(rows[0]?.title).toContain(HOST);
		expect(rows[0]?.detail).toContain("boundctl db build-indexes");
		expect(rows[0]?.detail).toContain("idx_messages_parks");
		expect(rows[0]?.detail).toContain("9000 ms");
	});

	it("names the features that do not run or miss results, not only slower ones", () => {
		reconcile(db, SITE, HOST, SKIPPED);
		const [row] = live(db);
		expect(row?.detail).not.toMatch(/still work/);
		expect(row?.detail).toContain(DEFERRED_INDEX_EFFECTS.idx_messages_parks?.effect);
		expect(row?.impact).toContain(DEFERRED_INDEX_EFFECTS.idx_messages_parks?.effect);
		expect(row?.impact).not.toMatch(/slower until/);
	});

	it("says only slower when every missing index only slows its features", () => {
		reconcile(db, SITE, HOST, SLOWER_ONLY);
		expect(live(db)[0]?.impact).toMatch(/slower until they are built/);
	});

	it("describes every deferred index", () => {
		for (const { name } of DEFERRED_INDEXES) {
			expect(DEFERRED_INDEX_EFFECTS[name]?.effect).toBeTruthy();
		}
	});

	it("does not raise a second one on the next boot", () => {
		reconcile(db, SITE, HOST, SKIPPED);
		expect(reconcile(db, SITE, HOST, SKIPPED)).toBe("unchanged");
		expect(live(db)).toHaveLength(1);
	});

	it("keeps one advisory when the host name changes across restarts, and resolves it", () => {
		reconcile(db, SITE, "b506f19a75ff", SKIPPED);
		expect(reconcile(db, SITE, "4311fbb9ed28", SKIPPED)).toBe("unchanged");
		const rows = live(db);
		expect(rows).toHaveLength(1);
		// The display follows the current name.
		expect(rows[0]?.title).toContain("4311fbb9ed28");
		expect(rows[0]?.detail).toContain("4311fbb9ed28");
		expect(reconcile(db, SITE, "e8e6f29c29c3", [])).toBe("resolved");
		expect(live(db).map((row) => row.status)).toEqual(["applied"]);
	});

	it("keeps two sites sharing a host name apart", () => {
		expect(reconcile(db, "site-a", "localhost", SKIPPED)).toBe("raised");
		expect(reconcile(db, "site-b", "localhost", SKIPPED)).toBe("raised");
		expect(live(db).map((row) => [row.created_by, row.status])).toEqual([
			["site-a", "proposed"],
			["site-b", "proposed"],
		]);
		expect(reconcile(db, "site-b", "localhost", [])).toBe("resolved");
		expect(live(db).map((row) => [row.created_by, row.status])).toEqual([
			["site-a", "proposed"],
			["site-b", "applied"],
		]);
	});

	it("never replaces another site's resolved advisory", () => {
		reconcile(db, "site-a", "localhost", SKIPPED);
		reconcile(db, "site-a", "localhost", []);
		expect(reconcile(db, "site-b", "localhost", SKIPPED)).toBe("raised");
		expect(live(db).map((row) => [row.created_by, row.status])).toEqual([
			["site-a", "applied"],
			["site-b", "proposed"],
		]);
	});

	it("respects a dismissal while the indexes stay missing", () => {
		reconcile(db, SITE, HOST, SKIPPED);
		const [row] = live(db);
		if (!row) throw new Error("no advisory");
		dismissAdvisory(db, row.id, { note: "later", by: "operator" }, SITE);
		expect(reconcile(db, SITE, "renamed", SKIPPED)).toBe("unchanged");
		expect(live(db)).toEqual([expect.objectContaining({ id: row.id, status: "dismissed" })]);
		expect(live(db)[0]?.title).toContain(HOST);
	});

	it("raises again after a dismissal once the indexes were built and went missing again", () => {
		reconcile(db, SITE, HOST, SKIPPED);
		const [row] = live(db);
		if (!row) throw new Error("no advisory");
		dismissAdvisory(db, row.id, { note: "later", by: "operator" }, SITE);
		expect(reconcile(db, SITE, HOST, [])).toBe("retired");
		expect(live(db).map((r) => r.status)).toEqual(["applied"]);
		expect(reconcile(db, SITE, HOST, SKIPPED)).toBe("raised");
		expect(live(db).map((r) => r.status)).toEqual(["proposed"]);
	});

	function dismissAndPrune(): string {
		reconcile(db, SITE, HOST, SKIPPED);
		const [row] = live(db);
		if (!row) throw new Error("no advisory");
		dismissAdvisory(db, row.id, { note: "later", by: "operator" }, SITE);
		// Two days ago, past the one-day cutoff of the heartbeat prune.
		const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
		db.run("UPDATE advisories SET resolved_at = ? WHERE id = ?", [old, row.id]);
		expect(pruneResolvedAdvisories(db, SITE).pruned).toBe(1);
		expect(live(db)).toEqual([]);
		return row.id;
	}

	it("keeps a dismissal after the heartbeat prunes it, while the indexes stay missing", () => {
		dismissAndPrune();
		expect(reconcile(db, SITE, "renamed", SKIPPED)).toBe("unchanged");
		expect(live(db)).toEqual([]);
	});

	it("raises again after a pruned dismissal once the indexes were built and went missing again", () => {
		dismissAndPrune();
		expect(reconcile(db, SITE, HOST, [])).toBe("retired");
		expect(reconcile(db, SITE, HOST, [])).toBe("unchanged");
		expect(reconcile(db, SITE, HOST, SKIPPED)).toBe("raised");
		expect(live(db).map((r) => r.status)).toEqual(["proposed"]);
	});

	it("ignores another site's pruned dismissal", () => {
		dismissAndPrune();
		expect(reconcile(db, "site-b", HOST, SKIPPED)).toBe("raised");
		expect(reconcile(db, "site-b", HOST, [])).toBe("resolved");
		// Site A's dismissal still holds.
		expect(reconcile(db, SITE, HOST, SKIPPED)).toBe("unchanged");
	});

	it("does not rewrite the open advisory when only measured numbers change", () => {
		const measured = (ms: number) => [
			{
				name: "idx_messages_parks",
				reason: `predicted write lock of ${ms} ms is not under the 2000 ms limit`,
			},
		];
		reconcile(db, SITE, HOST, measured(9000));
		const writes = () =>
			db
				.query<{ n: number }, []>(
					"SELECT count(*) AS n FROM change_log WHERE table_name = 'advisories'",
				)
				.get()?.n;
		const before = writes();
		expect(reconcile(db, SITE, HOST, measured(9134))).toBe("unchanged");
		expect(writes()).toBe(before);
		// A different index is still a real change.
		reconcile(db, SITE, HOST, [...measured(9134), ...SLOWER_ONLY]);
		expect(writes()).toBe((before ?? 0) + 1);
	});

	it("does not blame the write lock for a skip that has another cause", () => {
		reconcile(db, SITE, HOST, [
			{ name: "idx_messages_parks", reason: "no timed read predicts its write lock" },
		]);
		const opening = live(db)[0]?.detail.split("\n")[0] ?? "";
		expect(opening).not.toMatch(/long enough for other writes to fail/);
		expect(opening).not.toMatch(/because/);
	});

	it("resolves the open advisory once nothing is missing", () => {
		reconcile(db, SITE, HOST, SKIPPED);
		expect(reconcile(db, SITE, HOST, [])).toBe("resolved");
		expect(live(db)[0]?.status).toBe("applied");
		// Nothing open, nothing missing: nothing to do.
		expect(reconcile(db, SITE, HOST, [])).toBe("unchanged");
	});

	it("raises again after a resolved advisory when indexes go missing again", () => {
		reconcile(db, SITE, HOST, SKIPPED);
		reconcile(db, SITE, HOST, []);
		expect(reconcile(db, SITE, HOST, SKIPPED)).toBe("raised");
		expect(live(db).map((row) => row.status)).toEqual(["proposed"]);
	});

	it("leaves another host's advisory alone", () => {
		reconcile(db, "site-b", "host-b", SKIPPED);
		expect(reconcile(db, SITE, HOST, [])).toBe("unchanged");
		expect(live(db)[0]?.status).toBe("proposed");
	});

	it("ignores an advisory of this site with another title", () => {
		reconcile(db, SITE, HOST, SKIPPED);
		db.run("UPDATE advisories SET title = 'something else'");
		expect(reconcile(db, SITE, HOST, SKIPPED)).toBe("raised");
	});
});

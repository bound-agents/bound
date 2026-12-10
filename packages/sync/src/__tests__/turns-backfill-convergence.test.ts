import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	getBackfillableEntriesSorted,
	installRowHashInvalidationTriggers,
	mergeDiffEntries,
} from "@bound/core";
import { applySnapshotRows } from "../reducers.js";

const TURN = {
	id: "turn-1",
	thread_id: "thread-1",
	model_id: "opus",
	tokens_in: 100,
	tokens_out: 10,
	cost_usd: 0.25,
	created_at: "2026-11-01T00:00:00.000Z",
	modified_at: "2026-11-01T00:00:00.001Z",
	deleted: 0,
};

/** A host booted on a build whose `turns` table predates `substituted_from`. */
function preUpgradeHost(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	db.run("ALTER TABLE turns DROP COLUMN substituted_from");
	installRowHashInvalidationTriggers(db);
	const columns = Object.keys(TURN);
	db.run(
		`INSERT INTO turns (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		Object.values(TURN),
	);
	return db;
}

describe("turns backfill after a column-adding upgrade", () => {
	it("converges instead of re-pulling rows whose peer cached a pre-upgrade hash", () => {
		using hub = preUpgradeHost();
		using spoke = preUpgradeHost();
		// The hub served a consistency exchange before the upgrade, so its cache
		// holds the hash of the row without `substituted_from`.
		getBackfillableEntriesSorted(hub, "turns");

		// Both hosts upgrade: the ADD COLUMN runs again and fires no row trigger.
		applyMetricsSchema(hub);
		applyMetricsSchema(spoke);

		const remoteNewerMismatchByCycle: number[] = [];
		for (let cycle = 0; cycle < 3; cycle++) {
			const diff = mergeDiffEntries(
				getBackfillableEntriesSorted(spoke, "turns"),
				getBackfillableEntriesSorted(hub, "turns"),
			);
			expect(diff.localNewerMismatch).toEqual([]);
			remoteNewerMismatchByCycle.push(diff.remoteNewerMismatch.length);
			const pull = diff.remoteOnly.concat(diff.remoteNewerMismatch);
			if (pull.length === 0) continue;
			const rows = hub
				.query(`SELECT * FROM turns WHERE id IN (${pull.map(() => "?").join(", ")})`)
				.all(...pull) as Array<Record<string, unknown>>;
			applySnapshotRows(spoke, "turns", rows);
		}

		expect(remoteNewerMismatchByCycle).toEqual([0, 0, 0]);
	});
});

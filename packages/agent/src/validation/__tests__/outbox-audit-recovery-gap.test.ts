import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	computePkBucket,
	readOutboxAuditCursors,
	readOutboxAuditRecentPass,
	saveOutboxAuditCursors,
	saveOutboxAuditRecentPass,
} from "@bound/core";
import { outboxAuditSteps, runOutboxAuditValidation } from "../run-outbox-audit-validation";

const WHEN = "2026-01-01T00:00:00.000Z";
const NOW = Date.parse("2026-01-01T01:00:00.000Z");
const SITE = "hub";

function seedEvidence(db: Database) {
	applySchema(db);
	// A retained entry can have the same wall-clock timestamp as the deleted
	// write, so the ordinary timestamp horizon does not disambiguate the gap.
	db.run("INSERT INTO change_log VALUES (?, 'hosts', 'other', 'hub', ?, '{}')", [
		`${WHEN}_0001_hub`,
		WHEN,
	]);
	db.run("INSERT INTO hosts (site_id, host_name, modified_at) VALUES ('affected', 'affected', ?)", [
		WHEN,
	]);
}

function recordGap(db: Database) {
	const hlc = `${WHEN}_0000_hub`;
	db.run("INSERT INTO sync_recovery_obligations VALUES ('peer', ?, ?)", [hlc, hlc]);
}

test("outbox audit skips ambiguous absence while a recovery gap is pending", () => {
	using db = new Database(":memory:");
	seedEvidence(db);
	recordGap(db);
	expect(runOutboxAuditValidation(db, SITE, NOW)).toMatchObject({
		skipReason: "recovery-gap",
		violations: [],
	});
});

test("outbox audit discards its evidence if a gap appears between batches", () => {
	using db = new Database(":memory:");
	seedEvidence(db);
	applyMetricsSchema(db);
	const cursors = { hosts: { bucket: computePkBucket("affected"), pk: "later" } };
	saveOutboxAuditCursors(db, cursors);
	saveOutboxAuditRecentPass(db, WHEN);

	let scannedHosts = false;
	const steps = outboxAuditSteps(db, SITE, NOW, (step) => {
		if (step === "outbox-audit-batch:hosts") scannedHosts = true;
	});
	let step = steps.next();
	while (!step.done && !scannedHosts) step = steps.next();
	expect(step.done).toBe(false);
	expect(scannedHosts).toBe(true);
	recordGap(db);
	while (!step.done) step = steps.next();
	expect(step.value).toMatchObject({ skipReason: "recovery-gap", violations: [] });
	expect(readOutboxAuditCursors(db)).toEqual(cursors);
	expect(readOutboxAuditRecentPass(db)).toBe(WHEN);
});

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow, loadRolloutView } from "@bound/core";
import { publishHostSupervisor, supervisorAdvertisementFrom } from "../supervisor-advertisement";

// #754: each daemon publishes its supervisor on the synced hosts row, so every
// host's rollout view shows peers' supervisor commits and stale flags.

const SITE = "site-local";
const AD = {
	pid: 4242,
	startedAt: "2026-12-16T05:00:00.000Z",
	commit: "old1234",
	capabilities: ["env-reread", "reexec"],
};

function seedHost(db: Database): void {
	insertRow(
		db,
		"hosts",
		{
			site_id: SITE,
			host_name: "local",
			version: "0.0.312",
			commit_hash: "new5678",
			modified_at: "2026-12-16T00:00:00.000Z",
			deleted: 0,
		},
		SITE,
	);
}

function hostChangeRows(db: Database): Array<{ row_data: string }> {
	return db
		.query("SELECT row_data FROM change_log WHERE table_name = 'hosts' AND row_id = ? ORDER BY hlc")
		.all(SITE) as Array<{ row_data: string }>;
}

describe("supervisorAdvertisementFrom", () => {
	it("advertises the supervisor only while it supervises this daemon", () => {
		const supervisor = { ...AD, stale: true };
		expect(supervisorAdvertisementFrom({ supervised: true, supervisor })).toEqual(AD);
		expect(supervisorAdvertisementFrom({ supervised: false, supervisor })).toBeNull();
		expect(supervisorAdvertisementFrom({ supervised: true, supervisor: null })).toBeNull();
	});
});

describe("publishHostSupervisor", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		seedHost(db);
	});

	it("writes through the outbox and surfaces supervisor_commit and supervisor_stale", () => {
		const before = hostChangeRows(db).length;
		publishHostSupervisor(db, SITE, AD);
		const rows = hostChangeRows(db);
		expect(rows).toHaveLength(before + 1);
		expect(JSON.parse(rows.at(-1)?.row_data ?? "{}").supervisor).toBe(
			'{"pid":4242,"startedAt":"2026-12-16T05:00:00.000Z","commit":"old1234","capabilities":["env-reread","reexec"]}',
		);
		expect(loadRolloutView(db, null).hosts[0]).toMatchObject({
			site_id: SITE,
			supervisor_pid: 4242,
			supervisor_commit: "old1234",
			supervisor_capabilities: ["env-reread", "reexec"],
			supervisor_stale: true,
		});
	});

	it("skips an unchanged advertisement and clears it when unsupervised", () => {
		publishHostSupervisor(db, SITE, AD);
		const after = hostChangeRows(db).length;
		publishHostSupervisor(db, SITE, AD);
		expect(hostChangeRows(db)).toHaveLength(after);
		publishHostSupervisor(db, SITE, { ...AD, commit: "new5678" });
		expect(loadRolloutView(db, null).hosts[0]?.supervisor_stale).toBe(false);
		publishHostSupervisor(db, SITE, null);
		expect(loadRolloutView(db, null).hosts[0]).toMatchObject({
			supervisor_commit: null,
			supervisor_stale: null,
		});
	});

	it("is a no-op when the host row does not exist yet", () => {
		publishHostSupervisor(db, "unregistered", AD);
		expect(
			db.query("SELECT COUNT(*) AS n FROM hosts WHERE site_id = 'unregistered'").get(),
		).toEqual({ n: 0 });
	});
});

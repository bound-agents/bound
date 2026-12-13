import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import type { ReleaseTarget } from "@bound/shared";
import { insertRow, updateRow } from "../change-log";
import { listAdvisoriesByType } from "../repositories/advisories";
import { findClusterConfigValueByKey } from "../repositories/cluster-config";
import {
	clearCompletedRolloutTarget,
	clearRolloutHalt,
	clearRolloutTarget,
	haltRollout,
	loadRolloutView,
	ROLLOUT_HALT_ADVISORY_TYPE,
	readRolloutSnapshot,
	recordRolloutStatus,
	resumeRollout,
	setRolloutTarget,
} from "../rollout";
import { createCoreTestDb } from "./test-database";

const SITE = "site-operator";

function target(version = "0.0.280"): ReleaseTarget {
	return {
		version,
		artifact_url_template: "https://example.test/{tag}/{asset}",
		sha256sums_url: `https://example.test/v${version}/SHA256SUMS`,
		set_at: "2026-12-04T10:00:00.000Z",
	};
}

function addHost(db: Database, siteId: string, hostName: string): void {
	insertRow(
		db,
		"hosts",
		{
			site_id: siteId,
			host_name: hostName,
			version: "0.0.279",
			commit_hash: null,
			sync_url: null,
			mcp_servers: null,
			mcp_tools: null,
			mcp_tool_annotations: null,
			mcp_capabilities: null,
			work_spool_capable: 1,
			models: null,
			online_at: "2026-12-04T09:00:00.000Z",
			modified_at: "2026-12-04T09:00:00.000Z",
			platforms: null,
			deleted: 0,
		},
		siteId,
	);
}

function changeLogCount(db: Database, table: string): number {
	return (
		db.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = ?").get(table) as {
			n: number;
		}
	).n;
}

const halt = {
	site_id: "site-b",
	host_name: "spoke-b",
	version: "0.0.280",
	error: "preflight of the new binary exited 1",
	halted_at: "2026-12-04T10:10:00.000Z",
};

describe("rollout records", () => {
	let db: Database;
	beforeEach(() => {
		db = createCoreTestDb();
		addHost(db, "site-a", "spoke-a");
		addHost(db, "site-b", "spoke-b");
		addHost(db, "site-hub", "hub");
		insertRow(
			db,
			"cluster_config",
			{ key: "cluster_hub", value: "hub", modified_at: new Date().toISOString(), deleted: 0 },
			SITE,
		);
	});

	it("writes the target through the change log and resolves the hub by name", () => {
		const before = changeLogCount(db, "cluster_config");
		setRolloutTarget(db, target(), SITE);
		expect(changeLogCount(db, "cluster_config")).toBeGreaterThan(before);
		const snapshot = readRolloutSnapshot(db);
		expect(snapshot.target).toEqual(target());
		expect(snapshot.hubSiteId).toBe("site-hub");
		expect(loadRolloutView(db).hosts.map((h) => h.site_id)).toEqual([
			"site-a",
			"site-b",
			"site-hub",
		]);
	});

	it("rejects an invalid target", () => {
		expect(() => setRolloutTarget(db, { ...target(), version: "" }, SITE)).toThrow();
	});

	it("halts once and files one advisory per host and version", () => {
		setRolloutTarget(db, target(), SITE);
		const first = haltRollout(db, halt, "site-b");
		const second = haltRollout(db, { ...halt, halted_at: "2026-12-04T10:20:00.000Z" }, "site-b");
		expect(first).not.toBeNull();
		expect(second).toBeNull();
		const advisories = listAdvisoriesByType(db, ROLLOUT_HALT_ADVISORY_TYPE);
		expect(advisories).toHaveLength(1);
		expect(advisories[0]?.title).toContain("spoke-b");
		expect(changeLogCount(db, "advisories")).toBe(1);
		const view = loadRolloutView(db);
		expect(view.halt?.halted_at).toBe(halt.halted_at);
		expect(view.hosts.find((h) => h.site_id === "site-b")?.state).toBe("halted");
	});

	it("resume lifts the halt and the failed host's status; re-set clears both", () => {
		setRolloutTarget(db, target(), SITE);
		haltRollout(db, halt, "site-b");
		expect(resumeRollout(db, SITE)).toBe(true);
		expect(readRolloutSnapshot(db).halt).toBeNull();
		expect(findClusterConfigValueByKey(db, "release.status:site-b")).toBeNull();
		expect(resumeRollout(db, SITE)).toBe(false);

		haltRollout(db, { ...halt, version: "0.0.281" }, "site-b");
		setRolloutTarget(db, target("0.0.281"), SITE);
		expect(readRolloutSnapshot(db).halt).toBeNull();
		expect(readRolloutSnapshot(db).statuses).toEqual([]);
	});

	it("clear tombstones the target, halt and statuses, and a later set un-tombstones", () => {
		setRolloutTarget(db, target(), SITE);
		recordRolloutStatus(
			db,
			{ site_id: "site-a", version: "0.0.280", state: "upgrading", at: halt.halted_at },
			"site-a",
		);
		haltRollout(db, halt, "site-b");
		clearRolloutTarget(db, SITE);
		const snapshot = readRolloutSnapshot(db);
		expect(snapshot.target).toBeNull();
		expect(snapshot.halt).toBeNull();
		expect(snapshot.statuses).toEqual([]);
		const tombstoned = db
			.query("SELECT deleted FROM cluster_config WHERE key = 'release.target'")
			.get() as { deleted: number };
		expect(tombstoned.deleted).toBe(1);
		setRolloutTarget(db, target(), SITE);
		expect(readRolloutSnapshot(db).target?.version).toBe("0.0.280");
	});

	it("clearRolloutHalt removes release.halt without clearing host statuses", () => {
		setRolloutTarget(db, target(), SITE);
		haltRollout(db, halt, "site-b");
		recordRolloutStatus(
			db,
			{ site_id: "site-b", version: "0.0.280", state: "upgraded", at: "2026-12-04T10:15:00.000Z" },
			"site-b",
		);
		expect(clearRolloutHalt(db, "site-b")).toBe(true);
		expect(readRolloutSnapshot(db).halt).toBeNull();
		expect(findClusterConfigValueByKey(db, "release.status:site-b")).not.toBeNull();
		expect(clearRolloutHalt(db, "site-b")).toBe(false);
	});

	describe("clearCompletedRolloutTarget (#670)", () => {
		const DONE_AT = "2026-12-04T10:30:00.000Z";
		const finish = (siteId: string) => {
			updateRow(db, "hosts", siteId, { version: "0.0.280" }, siteId);
			recordRolloutStatus(
				db,
				{ site_id: siteId, version: "0.0.280", state: "upgraded", at: DONE_AT },
				siteId,
			);
		};

		it("clears only once every in-scope host has recorded upgraded", () => {
			setRolloutTarget(db, target(), SITE);
			finish("site-a");
			finish("site-b");
			expect(clearCompletedRolloutTarget(db, target(), SITE)).toBe(false);
			updateRow(db, "hosts", "site-hub", { version: "0.0.280" }, "site-hub");
			// Booted on the target but still under the stability watch.
			recordRolloutStatus(
				db,
				{ site_id: "site-hub", version: "0.0.280", state: "upgrading", at: DONE_AT },
				"site-hub",
			);
			expect(clearCompletedRolloutTarget(db, target(), SITE)).toBe(false);
			finish("site-hub");
			const before = changeLogCount(db, "cluster_config");
			expect(clearCompletedRolloutTarget(db, target(), SITE)).toBe(true);
			expect(changeLogCount(db, "cluster_config")).toBeGreaterThan(before);
			const snapshot = readRolloutSnapshot(db);
			expect(snapshot.target).toBeNull();
			expect(snapshot.statuses).toEqual([]);
			expect(clearCompletedRolloutTarget(db, target(), SITE)).toBe(false);
		});

		it("leaves a concurrently replaced target alone, including the same version", () => {
			const replacement = { ...target(), set_at: "2026-12-04T10:20:00.000Z" };
			setRolloutTarget(db, replacement, SITE);
			for (const site of ["site-a", "site-b", "site-hub"]) finish(site);
			expect(clearCompletedRolloutTarget(db, target(), SITE)).toBe(false);
			expect(clearCompletedRolloutTarget(db, target("0.0.281"), SITE)).toBe(false);
			expect(readRolloutSnapshot(db).target).toEqual(replacement);
			expect(clearCompletedRolloutTarget(db, replacement, SITE)).toBe(true);
		});

		it("waits only for the hub on a hub-only target and never clears without participants", () => {
			const hubOnly = { ...target(), hub_only: true };
			setRolloutTarget(db, hubOnly, SITE);
			finish("site-hub");
			expect(clearCompletedRolloutTarget(db, hubOnly, SITE, null)).toBe(false);
			expect(readRolloutSnapshot(db).target).not.toBeNull();
			expect(clearCompletedRolloutTarget(db, hubOnly, SITE)).toBe(true);
		});
	});
});

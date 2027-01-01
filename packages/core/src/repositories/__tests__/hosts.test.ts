import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Host } from "@bound/shared";
import { createCoreTestDb } from "../../__tests__/test-database";
import { insertRow, softDelete } from "../../index";
import {
	allLiveHostsWriteTaskRowKeys,
	findHostCredentialsCapabilityById,
	findHostDoctorRowById,
	findHostNameAndVersionById,
	findHostRoutingRowById,
	findHostSiteIdAndNameById,
	findHostSiteIdById,
	findHostSiteIdByName,
	findHostSupervisorById,
	findHostTaskRowKeysCapabilityById,
	findHostWorkSpoolCapabilityById,
	hostRowWritesTaskRowKeys,
	listAllHostModels,
	listHostMcpInfo,
	listHostSiteIdAndName,
	listHostSiteIdNameAndModels,
	listHostSyncTargets,
	listHostsOrderedByName,
	listHostsWithLiveness,
	listRemoteHostMcpCapabilities,
	listRemoteHostModelLiveness,
	listWorkSpoolPeersWithLiveness,
	TASK_ROW_KEYS_MIN_VERSION,
} from "../hosts";

const SITE = "site-local";

/**
 * Build a fully-populated Host row. Every column is explicit so the seed is
 * deterministic; callers override only the fields a given test cares about.
 */
function makeHost(overrides: Partial<Host> & { site_id: string }): Host {
	return {
		site_id: overrides.site_id,
		host_name: "host-default",
		version: "1.0.0",
		sync_url: "https://example.test",
		mcp_servers: null,
		mcp_tools: null,
		mcp_tool_annotations: null,
		mcp_capabilities: null,
		models: null,
		online_at: "2026-01-01T00:00:00.000Z",
		modified_at: "2026-01-01T00:00:00.000Z",
		platforms: null,
		...overrides,
	};
}

describe("repositories/hosts finders", () => {
	let db: Database;

	beforeEach(() => {
		db = createCoreTestDb({ metrics: true });
	});

	afterEach(() => {
		db.close();
	});

	// ---- deleted-omission ----

	describe("findHostSiteIdById (ignores deleted)", () => {
		beforeEach(() => {
			insertRow(db, "hosts", makeHost({ site_id: "live" }), SITE);
			insertRow(db, "hosts", makeHost({ site_id: "dead" }), SITE);
			softDelete(db, "hosts", "dead", SITE);
		});

		it("findHostSiteIdById (NO deleted filter) returns the tombstone", () => {
			expect(findHostSiteIdById(db, "dead")).toEqual({ site_id: "dead" });
			expect(findHostSiteIdById(db, "live")).toEqual({ site_id: "live" });
		});

		it("findHostSiteIdAndNameById (WITH deleted filter) also hides the tombstone", () => {
			expect(findHostSiteIdAndNameById(db, "dead")).toBeNull();
			expect(findHostSiteIdAndNameById(db, "live")?.site_id).toBe("live");
		});
	});

	// ---- list finders with deleted=0 filter --------------------------------

	describe("listHostSiteIdAndName (deleted=0)", () => {
		beforeEach(() => {
			insertRow(db, "hosts", makeHost({ site_id: "h1", host_name: "alpha" }), SITE);
			insertRow(db, "hosts", makeHost({ site_id: "h2", host_name: "beta" }), SITE);
			insertRow(db, "hosts", makeHost({ site_id: "h3", host_name: "gamma" }), SITE);
			softDelete(db, "hosts", "h3", SITE);
		});

		it("listHostSiteIdAndName excludes soft-deleted rows", () => {
			const rows = listHostSiteIdAndName(db).sort((a, b) => a.site_id.localeCompare(b.site_id));
			expect(rows).toEqual([
				{ site_id: "h1", host_name: "alpha" },
				{ site_id: "h2", host_name: "beta" },
			]);
		});
	});

	// ---- ORDER BY host_name -------------------------------------------------

	describe("listHostsOrderedByName / listHostMcpInfo (ORDER BY host_name)", () => {
		beforeEach(() => {
			// Insert out of alphabetical order to prove the SQL ORDER BY, not insertion order.
			insertRow(db, "hosts", makeHost({ site_id: "h1", host_name: "gamma" }), SITE);
			insertRow(db, "hosts", makeHost({ site_id: "h2", host_name: "alpha" }), SITE);
			insertRow(db, "hosts", makeHost({ site_id: "h3", host_name: "beta" }), SITE);
			insertRow(db, "hosts", makeHost({ site_id: "h4", host_name: "zeta" }), SITE);
			softDelete(db, "hosts", "h4", SITE);
		});

		it("listHostsOrderedByName sorts ascending by host_name and excludes deleted", () => {
			const names = listHostsOrderedByName(db).map((h) => h.host_name);
			expect(names).toEqual(["alpha", "beta", "gamma"]);
		});

		it("listHostMcpInfo sorts ascending by host_name and excludes deleted", () => {
			const names = listHostMcpInfo(db).map((h) => h.host_name);
			expect(names).toEqual(["alpha", "beta", "gamma"]);
		});
	});

	describe("models IS NOT NULL filters", () => {
		beforeEach(() => {
			insertRow(db, "hosts", makeHost({ site_id: "m1", models: '["opus"]' }), SITE);
			insertRow(db, "hosts", makeHost({ site_id: "m2", models: null }), SITE);
			insertRow(db, "hosts", makeHost({ site_id: "m3", models: '["sonnet"]' }), SITE);
			softDelete(db, "hosts", "m3", SITE);
		});

		it("listAllHostModels keeps null-model rows (no IS NOT NULL filter)", () => {
			const models = listAllHostModels(db)
				.map((r) => r.models)
				.sort((a, b) => String(a).localeCompare(String(b)));
			// m1 and m2 live (m3 deleted); m2 has null models which is still included.
			expect(models).toEqual(['["opus"]', null]);
		});
	});

	// ---- site_id != ? self-exclusion finders --------------------------------

	describe("site_id != ? (remote-only) finders", () => {
		beforeEach(() => {
			insertRow(
				db,
				"hosts",
				makeHost({ site_id: SITE, host_name: "local", models: '["local"]' }),
				SITE,
			);
			insertRow(
				db,
				"hosts",
				makeHost({ site_id: "r1", host_name: "remote1", models: '["opus"]' }),
				SITE,
			);
			insertRow(db, "hosts", makeHost({ site_id: "r2", host_name: "remote2", models: null }), SITE);
			insertRow(
				db,
				"hosts",
				makeHost({ site_id: "r3", host_name: "remote3", models: '["sonnet"]' }),
				SITE,
			);
			softDelete(db, "hosts", "r3", SITE);
		});

		it("listRemoteHostModelLiveness excludes local, deleted, AND null models", () => {
			const rows = listRemoteHostModelLiveness(db, SITE);
			expect(rows.map((r) => r.host_name)).toEqual(["remote1"]);
			expect(rows[0]?.models).toBe('["opus"]');
		});
	});

	// ---- capability and routing finders --------------------------------------

	describe("capability and routing finders", () => {
		beforeEach(() => {
			const capable = {
				work_spool_capable: 1,
				credentials_capable: 1,
				commit_hash: "abc",
				supervisor: "launchd",
				mcp_capabilities: "{}",
			};
			const add = (host: Parameters<typeof makeHost>[0], extra: object = capable) =>
				insertRow(db, "hosts", { ...makeHost(host), ...extra }, SITE);
			add({ site_id: SITE, host_name: "local" });
			add({ site_id: "r1", host_name: "peer", modified_at: "2026-01-02T00:00:00.000Z" });
			add({ site_id: "r2", host_name: "newer", modified_at: "2026-01-03T00:00:00.000Z" });
			add({ site_id: "old", host_name: "legacy", version: null }, {});
			add({ site_id: "a-dead", host_name: "peer" });
			softDelete(db, "hosts", "a-dead", SITE);
		});

		it("reads the row relay routing and `bound doctor` need, never a removed host's", () => {
			expect(findHostRoutingRowById(db, "r1")).toEqual({
				site_id: "r1",
				host_name: "peer",
				sync_url: "https://example.test",
				online_at: "2026-01-01T00:00:00.000Z",
				modified_at: "2026-01-02T00:00:00.000Z",
			});
			expect(findHostDoctorRowById(db, "r1")).toEqual({
				version: "1.0.0",
				commit_hash: "abc",
				online_at: "2026-01-01T00:00:00.000Z",
				mcp_servers: null,
			});
			expect(findHostNameAndVersionById(db, "old")).toEqual({ host_name: "legacy", version: null });
			for (const find of [
				findHostRoutingRowById,
				findHostDoctorRowById,
				findHostNameAndVersionById,
				findHostWorkSpoolCapabilityById,
				findHostCredentialsCapabilityById,
			]) {
				expect(find(db, "a-dead")).toBeNull();
			}
		});

		it("treats a host that never advertised a capability as not having it", () => {
			expect(findHostWorkSpoolCapabilityById(db, "r1")).toEqual({ work_spool_capable: 1 });
			expect(findHostWorkSpoolCapabilityById(db, "old")).toEqual({ work_spool_capable: 0 });
			expect(findHostCredentialsCapabilityById(db, "r1")?.credentials_capable).toBe(1);
			expect(findHostCredentialsCapabilityById(db, "old")?.credentials_capable).toBe(0);
			expect(findHostSupervisorById(db, "r1")).toEqual({ supervisor: "launchd" });
			expect(findHostSupervisorById(db, "old")).toEqual({ supervisor: null });
			expect(findHostSupervisorById(db, "absent")).toBeNull();
		});

		it("lists only live, capable peers, newest MCP inventory first", () => {
			const spool = listWorkSpoolPeersWithLiveness(db, SITE).map((row) => row.site_id);
			expect(spool.sort()).toEqual(["r1", "r2"]);
			const mcp = listRemoteHostMcpCapabilities(db, SITE).map((row) => row.site_id);
			expect(mcp).toEqual(["r2", "r1"]);
		});

		it("finds a live host by name, not a removed one with the same name", () => {
			expect(findHostSiteIdByName(db, "peer")).toEqual({ site_id: "r1" });
			expect(findHostSiteIdByName(db, "absent")).toBeNull();
		});
	});

	// ---- remaining list shapes (representatives) ----------------------------

	describe("misc projection list finders", () => {
		beforeEach(() => {
			insertRow(
				db,
				"hosts",
				makeHost({
					site_id: "h1",
					host_name: "alpha",
					models: '["opus"]',
					mcp_tools: '["t"]',
					platforms: '["discord"]',
					mcp_servers: '["s"]',
				}),
				SITE,
			);
			insertRow(db, "hosts", makeHost({ site_id: "h2", host_name: "beta" }), SITE);
			insertRow(db, "hosts", makeHost({ site_id: "h3", host_name: "gamma" }), SITE);
			softDelete(db, "hosts", "h3", SITE);
		});

		it("listHostsWithLiveness excludes deleted and projects liveness columns", () => {
			const ids = listHostsWithLiveness(db)
				.map((r) => r.site_id)
				.sort();
			expect(ids).toEqual(["h1", "h2"]);
		});

		it("listHostSyncTargets excludes deleted rows", () => {
			const ids = listHostSyncTargets(db)
				.map((r) => r.site_id)
				.sort();
			expect(ids).toEqual(["h1", "h2"]);
		});

		it("listHostSiteIdNameAndModels keeps null models, excludes deleted", () => {
			const rows = listHostSiteIdNameAndModels(db).sort((a, b) =>
				a.site_id.localeCompare(b.site_id),
			);
			expect(rows).toEqual([
				{ site_id: "h1", host_name: "alpha", models: '["opus"]' },
				{ site_id: "h2", host_name: "beta", models: null },
			]);
		});

		it("listHostMcpInfo projects mcp metadata, excludes deleted (zero-extra case)", () => {
			const rows = listHostMcpInfo(db).map((r) => r.site_id);
			expect(rows).toEqual(["h1", "h2"]);
		});
	});

	// ---- #1112: task ordering-key capability ---------------------------------

	describe("allLiveHostsWriteTaskRowKeys (#1112)", () => {
		const add = (siteId: string, capable?: 0 | 1, version?: string | null) =>
			insertRow(
				db,
				"hosts",
				{
					...makeHost({ site_id: siteId, version: "0.0.395" }),
					...(capable === undefined ? {} : { task_row_keys_capable: capable }),
					...(version === undefined ? {} : { version }),
				},
				SITE,
			);

		it("is false when a rolled-back host keeps the flag below the minimum version", () => {
			add("a", 1);
			add("back", 1, "0.0.394");
			expect(allLiveHostsWriteTaskRowKeys(db)).toBe(false);
			expect(findHostTaskRowKeysCapabilityById(db, "back")).toBe(false);
			expect(findHostTaskRowKeysCapabilityById(db, "a")).toBe(true);
			expect(allLiveHostsWriteTaskRowKeys(db, "0.0.394")).toBe(true);
		});

		it("reads a missing, dev or unparseable version as below the minimum", () => {
			for (const version of [null, "dev", "garbage"]) {
				expect(hostRowWritesTaskRowKeys({ task_row_keys_capable: 1, version })).toBe(false);
			}
			expect(hostRowWritesTaskRowKeys({ task_row_keys_capable: 1, version: "v0.0.395" })).toBe(
				true,
			);
			expect(hostRowWritesTaskRowKeys({ task_row_keys_capable: 1, version: "0.1.0" })).toBe(true);
			expect(hostRowWritesTaskRowKeys({ task_row_keys_capable: 0, version: "0.0.395" })).toBe(
				false,
			);
			expect(TASK_ROW_KEYS_MIN_VERSION).toBe("0.0.395");
		});

		it("is true when every live host advertises it", () => {
			add("a", 1);
			add("b", 1);
			expect(allLiveHostsWriteTaskRowKeys(db)).toBe(true);
		});

		it("is false in a mixed-version cluster", () => {
			add("a", 1);
			add("b", 0);
			expect(allLiveHostsWriteTaskRowKeys(db)).toBe(false);
		});

		it("reads a host that never advertised it (column default) as not capable", () => {
			add("a", 1);
			add("old");
			expect(allLiveHostsWriteTaskRowKeys(db)).toBe(false);
		});

		it("ignores a removed old host", () => {
			add("a", 1);
			add("old", 0);
			softDelete(db, "hosts", "old", SITE);
			expect(allLiveHostsWriteTaskRowKeys(db)).toBe(true);
		});

		it("is false with no live hosts, so an unregistered cluster never switches on", () => {
			expect(allLiveHostsWriteTaskRowKeys(db)).toBe(false);
			add("gone", 1);
			softDelete(db, "hosts", "gone", SITE);
			expect(allLiveHostsWriteTaskRowKeys(db)).toBe(false);
		});
	});
});

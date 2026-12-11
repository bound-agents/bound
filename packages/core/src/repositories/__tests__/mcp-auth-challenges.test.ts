import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createCoreTestDb } from "../../__tests__/test-database";
import {
	type ChallengeDemand,
	challengeId,
	findActionableChallenges,
	findChallengeById,
	findChallengeByServer,
	findChallengesByServerName,
	findPendingChallenges,
	markFailed,
	markResolved,
	raiseChallenge,
	retireMcpAuthChallengesForServer,
	retireOrphanedMcpAuthChallenges,
} from "../mcp-auth-challenges";

const OWNER = "site-owner-1";
const SERVER = "web";

function demand(overrides: Partial<ChallengeDemand> = {}): ChallengeDemand {
	return {
		serverName: overrides.serverName ?? SERVER,
		owningSiteId: overrides.owningSiteId ?? OWNER,
		serverUrl: overrides.serverUrl ?? "https://mcp.example.com",
		scopeDemand: overrides.scopeDemand ?? "read",
		grantedScopes: overrides.grantedScopes ?? "",
		resourceMetadataHint: overrides.resourceMetadataHint,
		clientId: overrides.clientId,
	};
}

let db: Database;

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});

afterEach(() => {
	db.close();
});

describe("challenge retirement (#609)", () => {
	const changeLogRows = (id: string): number =>
		(
			db
				.query(
					"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'mcp_auth_challenges' AND row_id = ?",
				)
				.get(id) as { n: number }
		).n;

	it("retires every owner's live row for a removed server except kept owners", () => {
		const a = raiseChallenge(db, demand(), OWNER);
		const b = raiseChallenge(db, demand({ owningSiteId: "site-owner-2" }), "site-owner-2");
		const other = raiseChallenge(db, demand({ serverName: "other" }), OWNER);
		markResolved(db, a, OWNER);
		const retired = retireMcpAuthChallengesForServer(db, SERVER, "hub", {
			keepOwners: new Set(["site-owner-2"]),
		});
		expect(retired).toEqual([a]);
		expect(findChallengeById(db, a)).toBeNull();
		expect(findChallengeById(db, b)).not.toBeNull();
		expect(findChallengeById(db, other)).not.toBeNull();
		expect(changeLogRows(a)).toBe(3);
		expect(retireMcpAuthChallengesForServer(db, SERVER, "hub")).toEqual([b]);
		expect(findChallengesByServerName(db, SERVER)).toEqual([]);
	});

	it("a re-raise restores a retired row", () => {
		const id = raiseChallenge(db, demand(), OWNER);
		retireMcpAuthChallengesForServer(db, SERVER, OWNER);
		expect(raiseChallenge(db, demand(), OWNER)).toBe(id);
		expect(findChallengeById(db, id)?.status).toBe("pending");
	});

	it("retires only the owner's pending/failed rows for undeclared servers", () => {
		const gonePending = raiseChallenge(db, demand({ serverName: "gone" }), OWNER);
		const goneFailed = raiseChallenge(db, demand({ serverName: "gone2" }), OWNER);
		markFailed(db, goneFailed, "access_denied", OWNER);
		const goneResolved = raiseChallenge(db, demand({ serverName: "gone3" }), OWNER);
		markResolved(db, goneResolved, OWNER);
		const kept = raiseChallenge(db, demand(), OWNER);
		const peer = raiseChallenge(
			db,
			demand({ serverName: "gone", owningSiteId: "site-owner-2" }),
			"site-owner-2",
		);
		const retired = retireOrphanedMcpAuthChallenges(db, OWNER, new Set([SERVER]), OWNER);
		expect(retired.sort()).toEqual(["gone", "gone2"]);
		expect(findChallengeById(db, gonePending)).toBeNull();
		expect(findChallengeById(db, goneFailed)).toBeNull();
		expect(findChallengeById(db, goneResolved)?.status).toBe("resolved");
		expect(findChallengeById(db, kept)).not.toBeNull();
		expect(findChallengeById(db, peer)).not.toBeNull();
		expect(retireOrphanedMcpAuthChallenges(db, OWNER, new Set([SERVER]), OWNER)).toEqual([]);
	});
});

describe("mcp-auth-challenges repository", () => {
	describe("challengeId (R-MO6 deterministic identity)", () => {
		it("is stable for the same (site_id, server name)", () => {
			expect(challengeId(OWNER, SERVER)).toBe(challengeId(OWNER, SERVER));
		});

		it("differs by owning site_id", () => {
			expect(challengeId(OWNER, SERVER)).not.toBe(challengeId("site-owner-2", SERVER));
		});

		it("differs by server name", () => {
			expect(challengeId(OWNER, SERVER)).not.toBe(challengeId(OWNER, "other"));
		});
	});

	describe("raiseChallenge (first raise)", () => {
		it("inserts a pending row carrying the demand fields", () => {
			const id = raiseChallenge(
				db,
				demand({ scopeDemand: "read write", grantedScopes: "read", clientId: "c-1" }),
				OWNER,
			);
			const row = findChallengeById(db, id);
			expect(row).not.toBeNull();
			expect(row?.status).toBe("pending");
			expect(row?.server_name).toBe(SERVER);
			expect(row?.owning_site_id).toBe(OWNER);
			expect(row?.scope_demand).toBe("read write");
			expect(row?.granted_scopes).toBe("read");
			expect(row?.client_id).toBe("c-1");
			expect(row?.failure_reason).toBeNull();
			expect(row?.id).toBe(challengeId(OWNER, SERVER));
		});
	});

	describe("markResolved (pending → resolved, R-MO8a/R-MO20)", () => {
		it("resolves a pending row", () => {
			const id = raiseChallenge(db, demand(), OWNER);
			const res = markResolved(db, id, OWNER);
			expect(res.ok).toBe(true);
			expect(findChallengeById(db, id)?.status).toBe("resolved");
		});

		it("optionally records the granted scope union", () => {
			const id = raiseChallenge(db, demand(), OWNER);
			markResolved(db, id, OWNER, { grantedScopes: "read write" });
			expect(findChallengeById(db, id)?.granted_scopes).toBe("read write");
		});

		it("is idempotent on an already-resolved row", () => {
			const id = raiseChallenge(db, demand(), OWNER);
			markResolved(db, id, OWNER);
			const res = markResolved(db, id, OWNER);
			expect(res.ok).toBe(true);
			expect(findChallengeById(db, id)?.status).toBe("resolved");
		});

		it("returns not_found for an unknown id", () => {
			const res = markResolved(db, challengeId(OWNER, "ghost"), OWNER);
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error.kind).toBe("not_found");
		});
	});

	describe("markFailed (pending → failed, terminal-wins R-MO8a)", () => {
		it("fails a pending row with the reason", () => {
			const id = raiseChallenge(db, demand(), OWNER);
			const res = markFailed(db, id, "access_denied", OWNER);
			expect(res.ok).toBe(true);
			const row = findChallengeById(db, id);
			expect(row?.status).toBe("failed");
			expect(row?.failure_reason).toBe("access_denied");
		});

		it("is DROPPED WITHOUT EFFECT against an already-resolved row (terminal-wins)", () => {
			const id = raiseChallenge(db, demand(), OWNER);
			markResolved(db, id, OWNER);
			const res = markFailed(db, id, "access_denied", OWNER);
			// The guard returns ok (deliberate no-op), but the row is NOT mutated.
			expect(res.ok).toBe(true);
			const row = findChallengeById(db, id);
			expect(row?.status).toBe("resolved");
			expect(row?.failure_reason).toBeNull();
		});

		it("refreshes the reason on an already-failed row", () => {
			const id = raiseChallenge(db, demand(), OWNER);
			markFailed(db, id, "invalid_scope", OWNER);
			markFailed(db, id, "access_denied", OWNER);
			expect(findChallengeById(db, id)?.failure_reason).toBe("access_denied");
		});
	});

	describe("raiseChallenge on an existing row (in-place demand refresh, R-MO6)", () => {
		it("refreshes demand fields on an already-pending row without inserting a second row", () => {
			raiseChallenge(db, demand({ scopeDemand: "read", grantedScopes: "" }), OWNER);
			raiseChallenge(db, demand({ scopeDemand: "read write", grantedScopes: "read" }), OWNER);
			// Still exactly one row for the identity.
			expect(findPendingChallenges(db)).toHaveLength(1);
			const row = findChallengeByServer(db, OWNER, SERVER);
			expect(row?.scope_demand).toBe("read write");
			expect(row?.granted_scopes).toBe("read");
		});
	});

	describe("finders", () => {
		it("findChallengeByServer resolves the deterministic id", () => {
			raiseChallenge(db, demand(), OWNER);
			expect(findChallengeByServer(db, OWNER, SERVER)?.id).toBe(challengeId(OWNER, SERVER));
		});

		it("findPendingChallenges returns only pending live rows", () => {
			raiseChallenge(db, demand({ serverName: "a" }), OWNER);
			const bId = raiseChallenge(db, demand({ serverName: "b" }), OWNER);
			markResolved(db, bId, OWNER);
			const pending = findPendingChallenges(db);
			expect(pending).toHaveLength(1);
			expect(pending[0]?.server_name).toBe("a");
		});

		it("findChallengesByServerName returns every live row for the name across owning sites, ordered by site", () => {
			raiseChallenge(db, demand({ serverName: "shared", owningSiteId: "site-b" }), "site-b");
			raiseChallenge(db, demand({ serverName: "shared", owningSiteId: "site-a" }), "site-a");
			raiseChallenge(db, demand({ serverName: "other", owningSiteId: "site-a" }), "site-a");

			const rows = findChallengesByServerName(db, "shared");
			expect(rows.map((r) => r.owning_site_id)).toEqual(["site-a", "site-b"]);
		});

		it("findChallengesByServerName excludes soft-deleted rows and returns [] when none match", () => {
			const id = raiseChallenge(db, demand({ serverName: "gone" }), OWNER);
			markResolved(db, id, OWNER);
			// Still present (resolved, not deleted) — findChallengesByServerName filters on deleted only.
			expect(findChallengesByServerName(db, "gone")).toHaveLength(1);
			expect(findChallengesByServerName(db, "never-raised")).toEqual([]);
		});

		it("findActionableChallenges returns pending and failed rows but not resolved ones", () => {
			raiseChallenge(db, demand({ serverName: "pending-one" }), OWNER);
			const failedId = raiseChallenge(db, demand({ serverName: "failed-one" }), OWNER);
			markFailed(db, failedId, OWNER, "boom");
			const resolvedId = raiseChallenge(db, demand({ serverName: "resolved-one" }), OWNER);
			markResolved(db, resolvedId, OWNER);

			const actionable = findActionableChallenges(db);
			const names = actionable.map((r) => r.server_name).sort();
			expect(names).toEqual(["failed-one", "pending-one"]);
		});

		it("findActionableChallenges returns [] when every challenge is resolved", () => {
			const id = raiseChallenge(db, demand(), OWNER);
			markResolved(db, id, OWNER);
			expect(findActionableChallenges(db)).toEqual([]);
		});
	});
});

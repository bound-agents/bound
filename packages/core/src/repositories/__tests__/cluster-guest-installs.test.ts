import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { CLUSTER_GUEST_INSTALLS_KEY } from "@bound/shared";
import { applySchema } from "../../schema";
import {
	addClusterGuestInstalls,
	getClusterGuestInstalls,
	removeClusterGuestInstalls,
	setClusterGuestInstalls,
} from "../cluster-guest-installs";

const SITE = "site-a";

describe("cluster guest install declaration repository (#817)", () => {
	let db: Database;
	const changeLogCount = () =>
		(
			db
				.query(
					"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config' AND row_id = ?",
				)
				.get(CLUSTER_GUEST_INSTALLS_KEY) as { n: number }
		).n;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	it("is unset until written, and removing from nothing writes nothing", () => {
		expect(getClusterGuestInstalls(db)).toEqual({ status: "unset" });
		expect(removeClusterGuestInstalls(db, { packages: ["jq"] }, SITE)).toEqual({
			packages: [],
			runtimes: [],
		});
		expect(changeLogCount()).toBe(0);
	});

	it("adds, dedupes and sorts names through the outbox", () => {
		addClusterGuestInstalls(db, { packages: ["ripgrep", "jq"], runtimes: ["node"] }, SITE);
		const stored = addClusterGuestInstalls(db, { packages: ["jq"], runtimes: ["bun"] }, SITE);
		expect(stored).toEqual({ packages: ["jq", "ripgrep"], runtimes: ["bun", "node"] });
		const state = getClusterGuestInstalls(db);
		expect(state.status).toBe("ok");
		if (state.status === "ok") expect(state.installs).toEqual(stored);
		expect(changeLogCount()).toBe(2);
	});

	it("clears the row when emptied and un-tombstones it on the next add", () => {
		addClusterGuestInstalls(db, { runtimes: ["bun"] }, SITE);
		removeClusterGuestInstalls(db, { runtimes: ["bun"] }, SITE);
		expect(getClusterGuestInstalls(db)).toEqual({ status: "unset" });
		expect(changeLogCount()).toBe(2);
		addClusterGuestInstalls(db, { packages: ["git"] }, SITE);
		const state = getClusterGuestInstalls(db);
		if (state.status === "ok") expect(state.installs.packages).toEqual(["git"]);
		const rows = db
			.query("SELECT COUNT(*) AS n FROM cluster_config WHERE key = ?")
			.get(CLUSTER_GUEST_INSTALLS_KEY) as { n: number };
		expect(rows.n).toBe(1);
		expect(changeLogCount()).toBe(3);
	});

	it("rejects invalid names and leaves the stored value alone", () => {
		addClusterGuestInstalls(db, { packages: ["jq"] }, SITE);
		expect(() => addClusterGuestInstalls(db, { packages: ["jq; rm -rf /"] }, SITE)).toThrow();
		expect(() =>
			setClusterGuestInstalls(
				db,
				{ packages: Array.from({ length: 65 }, (_, i) => `p${i}`), runtimes: [] },
				SITE,
			),
		).toThrow();
		const state = getClusterGuestInstalls(db);
		if (state.status === "ok") expect(state.installs.packages).toEqual(["jq"]);
	});

	it("reports a malformed replicated row as invalid, and an add replaces it", () => {
		db.run(
			'INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, \'{"packages":["BAD NAME"],"runtimes":[]}\', \'t\', 0)',
			[CLUSTER_GUEST_INSTALLS_KEY],
		);
		expect(getClusterGuestInstalls(db)).toEqual({ status: "invalid", modified_at: "t" });
		addClusterGuestInstalls(db, { packages: ["jq"] }, SITE);
		const state = getClusterGuestInstalls(db);
		if (state.status === "ok") expect(state.installs).toEqual({ packages: ["jq"], runtimes: [] });
	});
});

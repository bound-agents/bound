import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { CLUSTER_NETWORK_POLICY_KEY } from "@bound/shared";
import { applySchema } from "../../schema";
import {
	clearClusterNetworkPolicy,
	getClusterNetworkPolicy,
	setClusterNetworkPolicy,
} from "../cluster-network-policy";

const SITE = "site-a";

describe("cluster network policy repository (#590)", () => {
	let db: Database;
	const changeLogCount = () =>
		(
			db
				.query(
					"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config' AND row_id = ?",
				)
				.get(CLUSTER_NETWORK_POLICY_KEY) as { n: number }
		).n;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	it("is unset until written", () => {
		expect(getClusterNetworkPolicy(db)).toEqual({ status: "unset" });
		expect(clearClusterNetworkPolicy(db, SITE)).toBe(false);
	});

	it("writes, replaces, clears, and re-sets through the outbox", () => {
		setClusterNetworkPolicy(db, { jail: true }, SITE);
		const first = getClusterNetworkPolicy(db);
		expect(first.status).toBe("ok");
		if (first.status === "ok") expect(first.policy).toEqual({ jail: true });
		expect(changeLogCount()).toBe(1);

		setClusterNetworkPolicy(db, { jail: false, allowed_hosts: ["a.example"] }, SITE);
		const second = getClusterNetworkPolicy(db);
		if (second.status === "ok") expect(second.policy.allowed_hosts).toEqual(["a.example"]);
		expect(changeLogCount()).toBe(2);

		expect(clearClusterNetworkPolicy(db, SITE)).toBe(true);
		expect(getClusterNetworkPolicy(db)).toEqual({ status: "unset" });
		expect(changeLogCount()).toBe(3);

		setClusterNetworkPolicy(db, { jail: false }, SITE);
		expect(getClusterNetworkPolicy(db).status).toBe("ok");
		expect(changeLogCount()).toBe(4);
	});

	it("reports a malformed replicated row as invalid", () => {
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, '{\"jail\":\"yes\"}', 't', 0)",
			[CLUSTER_NETWORK_POLICY_KEY],
		);
		expect(getClusterNetworkPolicy(db)).toEqual({ status: "invalid", modified_at: "t" });
	});
});

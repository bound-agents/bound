import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import type { ClusterGuestLayer } from "@bound/shared";
import { applySchema } from "../../schema";
import {
	clearClusterGuestLayer,
	getClusterGuestLayer,
	publishClusterGuestLayer,
} from "../cluster-guest-layer";

const SITE = "site-a";
const KEY = "sandbox.guest_layer.alpine";
const LAYER: ClusterGuestLayer = {
	v: 1,
	generation: 1,
	manifest: "a".repeat(64),
	origin: "site-a",
	files: 11,
	bytes: 1034750,
	arch: "aarch64",
	image: "3.21-1",
};

describe("cluster guest layer repository (#817)", () => {
	let db: Database;
	const changeLogCount = () =>
		(
			db
				.query(
					"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config' AND row_id = ?",
				)
				.get(KEY) as { n: number }
		).n;
	const insertRaw = (value: string) =>
		db.run("INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, 't', 0)", [
			KEY,
			value,
		]);

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	it("is unset until published, and publishes through the outbox", () => {
		expect(getClusterGuestLayer(db, "alpine")).toEqual({ status: "unset" });
		expect(publishClusterGuestLayer(db, "alpine", LAYER, SITE)).toEqual(LAYER);
		const state = getClusterGuestLayer(db, "alpine");
		expect(state.status).toBe("ok");
		if (state.status === "ok") expect(state.layer).toEqual(LAYER);
		publishClusterGuestLayer(db, "alpine", { ...LAYER, generation: 2 }, SITE);
		const next = getClusterGuestLayer(db, "alpine");
		if (next.status === "ok") expect(next.layer.generation).toBe(2);
		expect(changeLogCount()).toBe(2);
		// Another distro is another row.
		expect(getClusterGuestLayer(db, "debian")).toEqual({ status: "unset" });
	});

	it("clears by soft delete and un-tombstones on the next publish", () => {
		expect(clearClusterGuestLayer(db, "alpine", SITE)).toBe(false);
		publishClusterGuestLayer(db, "alpine", LAYER, SITE);
		expect(clearClusterGuestLayer(db, "alpine", SITE)).toBe(true);
		expect(getClusterGuestLayer(db, "alpine")).toEqual({ status: "unset" });
		publishClusterGuestLayer(db, "alpine", { ...LAYER, generation: 3 }, SITE);
		const rows = db.query("SELECT COUNT(*) AS n FROM cluster_config WHERE key = ?").get(KEY) as {
			n: number;
		};
		expect(rows.n).toBe(1);
		expect(getClusterGuestLayer(db, "alpine").status).toBe("ok");
		expect(changeLogCount()).toBe(3);
	});

	it("rejects an invalid value or distro on write and leaves the row alone", () => {
		publishClusterGuestLayer(db, "alpine", LAYER, SITE);
		const bad: unknown[] = [
			{ ...LAYER, manifest: "../../etc/passwd" },
			{ ...LAYER, generation: 0 },
			{ ...LAYER, bytes: -1 },
			{ ...LAYER, v: 2 },
			{ ...LAYER, arch: "x86 64" },
			{ ...LAYER, extra: "bytes" },
		];
		for (const layer of bad) {
			expect(() =>
				publishClusterGuestLayer(db, "alpine", layer as ClusterGuestLayer, SITE),
			).toThrow();
		}
		expect(() => publishClusterGuestLayer(db, "../x", LAYER, SITE)).toThrow();
		expect(() => getClusterGuestLayer(db, "Alpine")).toThrow();
		const state = getClusterGuestLayer(db, "alpine");
		if (state.status === "ok") expect(state.layer).toEqual(LAYER);
		expect(changeLogCount()).toBe(1);
	});

	it("reports a malformed replicated row as invalid, and a publish replaces it", () => {
		insertRaw(JSON.stringify({ ...LAYER, manifest: "not-a-hash" }));
		expect(getClusterGuestLayer(db, "alpine")).toEqual({ status: "invalid", modified_at: "t" });
		db.run("UPDATE cluster_config SET value = '{oops' WHERE key = ?", [KEY]);
		expect(getClusterGuestLayer(db, "alpine").status).toBe("invalid");
		publishClusterGuestLayer(db, "alpine", LAYER, SITE);
		expect(getClusterGuestLayer(db, "alpine").status).toBe("ok");
	});
});

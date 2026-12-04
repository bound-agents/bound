import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { applySchema, recordRolloutStatus, setRolloutTarget } from "@bound/core";
import type { RolloutView } from "@bound/shared";
import { createRolloutRoutes } from "../rollout";

describe("GET /api/rollout (#344)", () => {
	it("returns an empty view without a target, then the target and canary order", async () => {
		const db = new Database(":memory:");
		applySchema(db);
		const app = createRolloutRoutes(db);

		const empty = (await (await app.request("/")).json()) as RolloutView;
		expect(empty).toEqual({ target: null, halt: null, hosts: [] });

		db.query(
			"INSERT INTO hosts (site_id, host_name, version, online_at, modified_at, deleted) VALUES ('site-a', 'spoke-a', '0.0.280', NULL, '2026-12-04T09:00:00.000Z', 0)",
		).run();
		setRolloutTarget(
			db,
			{
				version: "0.0.280",
				artifact_url_template: "https://example.test/{tag}/{asset}",
				sha256sums_url: "https://example.test/SHA256SUMS",
				set_at: "2026-12-04T10:00:00.000Z",
			},
			"site-a",
		);
		const pending = (await (await app.request("/")).json()) as RolloutView;
		// Running the target is not enough; the host has not reported its outcome.
		expect(pending.hosts[0]?.state).toBe("pending");
		recordRolloutStatus(
			db,
			{ site_id: "site-a", version: "0.0.280", state: "upgraded", at: "2026-12-04T10:01:00.000Z" },
			"site-a",
		);
		const res = await app.request("/");
		expect(res.status).toBe(200);
		const view = (await res.json()) as RolloutView;
		expect(view.target?.version).toBe("0.0.280");
		expect(view.hosts).toEqual([
			{
				site_id: "site-a",
				host_name: "spoke-a",
				version: "0.0.280",
				online_at: null,
				is_hub: false,
				state: "upgraded",
			},
		]);
		db.close();
	});

	it("returns 500 when the database is unusable", async () => {
		const db = new Database(":memory:");
		const res = await createRolloutRoutes(db).request("/");
		expect(res.status).toBe(500);
		db.close();
	});
});

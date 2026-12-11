import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type { NetworkConfig } from "@bound/shared";
import { createNetworkPolicyRoutes } from "../network-policy";

const SITE = "site-net";

describe("/api/network-policy (#590)", () => {
	let db: Database;
	let host: NetworkConfig | null | "invalid";

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", SITE);
		host = null;
	});

	const app = () => createNetworkPolicyRoutes(db, () => host);
	const put = (body: unknown) =>
		app().request("/", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: typeof body === "string" ? body : JSON.stringify(body),
		});

	it("reports an unset cluster policy and the host layer", async () => {
		host = { jail: false, allowed_hosts: ["a.example"] };
		const res = await app().request("/");
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.cluster).toEqual({ status: "unset", policy: null, modified_at: null });
		expect(body.host).toEqual({
			status: "ok",
			policy: { jail: false, allowed_hosts: ["a.example"] },
		});
		expect(body.effective).toEqual({ allowedHosts: ["a.example"] });
	});

	it("stores a cluster policy that a host cannot loosen, then clears it", async () => {
		host = { jail: false };
		const res = await put({ jail: true });
		expect(res.status).toBe(200);
		const body = (await res.json()) as { cluster: { status: string }; effective: unknown };
		expect(body.cluster.status).toBe("ok");
		expect(body.effective).toBe("deny");
		const row = db
			.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config'")
			.get() as { n: number };
		expect(row.n).toBe(1);

		const cleared = (await (await app().request("/", { method: "DELETE" })).json()) as {
			cluster: { status: string };
			effective: unknown;
		};
		expect(cleared.cluster.status).toBe("unset");
		expect(cleared.effective).toBe("allow");
	});

	it("reports an invalid host section as denying the network", async () => {
		host = "invalid";
		const body = (await (await app().request("/")).json()) as { host: unknown; effective: unknown };
		expect(body.host).toEqual({ status: "invalid", policy: null });
		expect(body.effective).toBe("deny");
	});

	it("rejects malformed bodies", async () => {
		expect((await put("{")).status).toBe(400);
		expect((await put({ jail: true, allowed_hosts: ["a.example"] })).status).toBe(400);
		expect((await put({ allowed_hosts: ["https://a.example/x"] })).status).toBe(400);
		expect((await put({ jail: false, url: "x" })).status).toBe(400);
	});
});

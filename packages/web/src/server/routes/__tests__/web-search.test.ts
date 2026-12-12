import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, setClusterNetworkPolicy } from "@bound/core";
import type { NetworkConfig } from "@bound/shared";
import { createWebSearchRoutes, type WebSearchProviderStatusRow } from "../web-search";

const SITE = "site-ws-route";

describe("/api/web-search (#169)", () => {
	let db: Database;
	let host: NetworkConfig | null | "invalid";
	let rows: WebSearchProviderStatusRow[] | null;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", SITE);
		host = null;
		rows = null;
	});

	const app = () =>
		createWebSearchRoutes(db, {
			hostNetwork: () => host,
			service: rows ? { status: () => rows ?? [] } : null,
		});
	const put = (body: unknown) =>
		app().request("/", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: typeof body === "string" ? body : JSON.stringify(body),
		});

	type Snapshot = {
		setting: { status: string; value: unknown; modified_at: string | null };
		effective: unknown;
		network_blocked: boolean;
		providers: Array<Record<string, unknown>>;
	};

	it("reports the random default and static provider capability when unset", async () => {
		const res = await app().request("/");
		expect(res.status).toBe(200);
		const body = (await res.json()) as Snapshot;
		expect(body.setting).toEqual({ status: "unset", value: null, modified_at: null });
		expect(body.effective).toBe("random");
		expect(body.network_blocked).toBe(false);
		const tavily = body.providers.find((p) => p.id === "tavily");
		expect(tavily).toMatchObject({
			name: "Tavily",
			keyless: false,
			eligible: false,
			env: "TAVILY_API_KEY",
			credential_id: "websearch:tavily:api_key",
		});
		expect(body.providers.find((p) => p.id === "exa")).toMatchObject({
			keyless: true,
			eligible: true,
		});
	});

	it("reports the live service's key sources and cooldowns", async () => {
		rows = [
			{
				id: "exa",
				keyless: true,
				key: "credential",
				eligible: true,
				cooldown_until: "2026-12-12T00:00:00.000Z",
			},
		];
		const body = (await (await app().request("/")).json()) as Snapshot;
		expect(body.providers).toEqual([
			expect.objectContaining({
				id: "exa",
				key: "credential",
				cooldown_until: "2026-12-12T00:00:00.000Z",
			}),
		]);
	});

	it("stores, replaces, and clears the selection through the outbox", async () => {
		const set = (await (await put({ provider: "tavily" })).json()) as Snapshot;
		expect(set.setting.status).toBe("ok");
		expect(set.effective).toBe("tavily");
		const off = (await (await put({ provider: false })).json()) as Snapshot;
		expect(off.effective).toBe(false);
		const row = db
			.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config'")
			.get() as { n: number };
		expect(row.n).toBe(2);
		const cleared = (await (await app().request("/", { method: "DELETE" })).json()) as Snapshot;
		expect(cleared.setting.status).toBe("unset");
		expect(cleared.effective).toBe("random");
		const again = (await (await put({ provider: "random" })).json()) as Snapshot;
		expect(again.setting.value).toBe("random");
	});

	it("flags a jailed effective network policy", async () => {
		setClusterNetworkPolicy(db, { jail: true }, SITE);
		expect(((await (await app().request("/")).json()) as Snapshot).network_blocked).toBe(true);
		setClusterNetworkPolicy(db, { jail: false }, SITE);
		host = "invalid";
		expect(((await (await app().request("/")).json()) as Snapshot).network_blocked).toBe(true);
	});

	it("reports an invalid stored value as off", async () => {
		db.prepare(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('websearch.provider', 'nope', '2026-01-01T00:00:00.000Z', 0)",
		).run();
		const body = (await (await app().request("/")).json()) as Snapshot;
		expect(body.setting.status).toBe("invalid");
		expect(body.effective).toBe(false);
	});

	it("rejects malformed bodies", async () => {
		expect((await put("{")).status).toBe(400);
		expect((await put({ provider: "bing" })).status).toBe(400);
		expect((await put({ provider: true })).status).toBe(400);
		expect((await put({ provider: "exa", extra: 1 })).status).toBe(400);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { createAgentNameRoutes } from "../agent-name";

const SITE = "test-site";

type GetBody = { agent_name: string | null; modified_at: string | null; max_length: number };

describe("agent-name routes (#339)", () => {
	let db: Database;
	let app: ReturnType<typeof createAgentNameRoutes>;

	const post = (body: unknown) =>
		app.request("/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: typeof body === "string" ? body : JSON.stringify(body),
		});
	const row = () =>
		db.query("SELECT value, deleted FROM cluster_config WHERE key = 'agent_name'").get() as {
			value: string;
			deleted: number;
		} | null;
	const changeLogCount = () =>
		(
			db
				.query(
					"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config' AND row_id = 'agent_name'",
				)
				.get() as { n: number }
		).n;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", SITE);
		app = createAgentNameRoutes(db);
	});

	afterEach(() => {
		db.close();
	});

	it("GET returns null when unset", async () => {
		const res = await app.request("/");
		expect(res.status).toBe(200);
		expect((await res.json()) as GetBody).toEqual({
			agent_name: null,
			modified_at: null,
			max_length: 64,
		});
	});

	it("POST sets the trimmed name through the outbox and GET reads it back", async () => {
		const res = await post({ agent_name: "  Polaris " });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, agent_name: "Polaris" });
		expect(row()).toEqual({ value: "Polaris", deleted: 0 });
		expect(changeLogCount()).toBe(1);

		const body = (await (await app.request("/")).json()) as GetBody;
		expect(body.agent_name).toBe("Polaris");
		expect(typeof body.modified_at).toBe("string");
	});

	it("POST null or empty clears via soft delete; a re-set un-tombstones", async () => {
		await post({ agent_name: "Polaris" });
		expect((await post({ agent_name: null })).status).toBe(200);
		expect(row()).toEqual({ value: "Polaris", deleted: 1 });
		expect(((await (await app.request("/")).json()) as GetBody).agent_name).toBeNull();

		// Clearing an already-cleared name writes nothing more.
		const before = changeLogCount();
		expect((await post({ agent_name: "  " })).status).toBe(200);
		expect(changeLogCount()).toBe(before);

		await post({ agent_name: "Vega" });
		expect(row()).toEqual({ value: "Vega", deleted: 0 });
	});

	it("POST clearing an unset name is a no-op", async () => {
		expect((await post({ agent_name: "" })).status).toBe(200);
		expect(row()).toBeNull();
	});

	it("POST rejects invalid bodies and names with 400 and writes nothing", async () => {
		expect((await post("{not json")).status).toBe(400);
		expect((await post({ agent_name: 42 })).status).toBe(400);
		expect((await post({})).status).toBe(400);
		expect((await post({ agent_name: "x".repeat(65) })).status).toBe(400);
		const res = await post({ agent_name: "Pol\naris" });
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("control");
		expect(row()).toBeNull();
	});

	it("GET and POST return 500 when the datastore fails", async () => {
		db.close();
		expect((await app.request("/")).status).toBe(500);
		expect((await post({ agent_name: "Polaris" })).status).toBe(500);
		db = new Database(":memory:");
	});
});

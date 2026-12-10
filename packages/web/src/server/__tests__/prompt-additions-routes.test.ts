import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, resolveModelPromptAdditionText } from "@bound/core";
import { createRoutingRoutes } from "../routes/routing";

// Settings › Models prompt additions + model groups (#568): replicated in
// cluster_config, family groups seeded from advertised `hosts.models[].family`.

let db: Database;
const siteId = "site-aaaa";

function seedHost(site: string, entries: unknown[]): void {
	const now = new Date().toISOString();
	db.prepare(
		"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, ?, 0, 1)",
	).run(site, site, JSON.stringify(entries), now, now);
}

function call(method: string, path: string, body?: unknown): Promise<Response> {
	const app = createRoutingRoutes(db, siteId, null);
	return Promise.resolve(
		app.fetch(
			new Request(`http://localhost${path}`, {
				method,
				...(body !== undefined
					? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
					: {}),
			}),
		),
	);
}

interface State {
	groups: Array<{ id: string; seeded: boolean; members: string[]; excluded: string[] }>;
	additions: Array<{ id: string; name: string; text: string; groups: string[]; models: string[] }>;
}

async function state(): Promise<State> {
	const res = await call("GET", "/prompt-additions");
	expect(res.status).toBe(200);
	return (await res.json()) as State;
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", siteId);
	seedHost(siteId, [
		{ id: "a", logical_model: "claude-opus-5-5", family: "claude-opus" },
		{ id: "b", logical_model: "claude-sonnet-5", family: "claude-sonnet" },
		{ id: "c", logical_model: "gpt-6-sol", family: "gpt" },
	]);
	seedHost("site-msi", [{ id: "d", logical_model: "claude-haiku-5-5", family: "claude-haiku" }]);
});

describe("prompt additions routes", () => {
	it("seeds family groups from every host's advertised families", async () => {
		const { groups, additions } = await state();
		expect(additions).toEqual([]);
		const claude = groups.find((g) => g.id === "claude");
		expect(claude?.seeded).toBe(true);
		expect(claude?.members).toEqual(["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5"]);
	});

	it("creates an addition, attaches it to a group and a model, and resolves it", async () => {
		expect(
			(
				await call("PUT", "/prompt-additions/terse", {
					name: "Terse",
					text: "Answer tersely.",
					groups: [],
					models: [],
				})
			).status,
		).toBe(200);
		expect((await call("POST", "/prompt-additions/terse/attach", { group: "claude" })).status).toBe(
			200,
		);
		expect(
			(await call("POST", "/prompt-additions/terse/attach", { model: "gpt-6-sol" })).status,
		).toBe(200);
		const { additions } = await state();
		expect(additions).toEqual([
			{
				id: "terse",
				name: "Terse",
				text: "Answer tersely.",
				groups: ["claude"],
				models: ["gpt-6-sol"],
			},
		]);
		// Writes went through the outbox.
		const log = db
			.prepare(
				"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config' AND row_id = 'routing.prompt_additions'",
			)
			.get() as { n: number };
		expect(log.n).toBeGreaterThanOrEqual(3);
		expect(resolveModelPromptAdditionText(db, "claude-haiku-5-5")).toBe("Answer tersely.");
		expect(resolveModelPromptAdditionText(db, "gpt-6-sol")).toBe("Answer tersely.");
		expect(resolveModelPromptAdditionText(db, "unrelated")).toBeUndefined();

		await call("POST", "/prompt-additions/terse/detach", { group: "claude" });
		expect(resolveModelPromptAdditionText(db, "claude-haiku-5-5")).toBeUndefined();
	});

	it("validates bodies, ids, and group targets", async () => {
		expect((await call("PUT", "/prompt-additions/Bad%20Id", { name: "x", text: "y" })).status).toBe(
			400,
		);
		expect((await call("PUT", "/prompt-additions/ok", { name: "", text: "y" })).status).toBe(400);
		expect(
			(await call("PUT", "/prompt-additions/ok", { name: "x", text: "y", groups: ["nope"] }))
				.status,
		).toBe(422);
		await call("PUT", "/prompt-additions/ok", { name: "x", text: "y" });
		expect((await call("POST", "/prompt-additions/ok/attach", {})).status).toBe(400);
		expect(
			(await call("POST", "/prompt-additions/ok/attach", { group: "claude", model: "m" })).status,
		).toBe(400);
		expect((await call("POST", "/prompt-additions/ok/attach", { group: "nope" })).status).toBe(422);
		expect((await call("POST", "/prompt-additions/missing/attach", { model: "m" })).status).toBe(
			404,
		);
	});

	it("edits a seeded group's membership and resets it", async () => {
		await call("PUT", "/model-groups/claude", {
			members: ["gpt-6-sol"],
			excluded: ["claude-haiku-5-5"],
		});
		let claude = (await state()).groups.find((g) => g.id === "claude");
		expect(claude?.members).toEqual(["claude-opus-5-5", "claude-sonnet-5", "gpt-6-sol"]);
		expect(claude?.excluded).toEqual(["claude-haiku-5-5"]);
		await call("DELETE", "/model-groups/claude");
		claude = (await state()).groups.find((g) => g.id === "claude");
		expect(claude?.members).toEqual(["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5"]);
	});

	it("deleting a custom group detaches it from additions", async () => {
		await call("PUT", "/model-groups/writers", { label: "Writers", members: ["gpt-6-sol"] });
		await call("PUT", "/prompt-additions/style", {
			name: "Style",
			text: "Write plainly.",
			groups: ["writers"],
		});
		expect(resolveModelPromptAdditionText(db, "gpt-6-sol")).toBe("Write plainly.");
		await call("DELETE", "/model-groups/writers");
		const s = await state();
		expect(s.groups.some((g) => g.id === "writers")).toBe(false);
		expect(s.additions[0]?.groups).toEqual([]);
		expect(resolveModelPromptAdditionText(db, "gpt-6-sol")).toBeUndefined();
	});

	it("deleting the last addition tombstones the row", async () => {
		await call("PUT", "/prompt-additions/a", { name: "A", text: "t" });
		await call("DELETE", "/prompt-additions/a");
		const row = db
			.prepare("SELECT deleted FROM cluster_config WHERE key = 'routing.prompt_additions'")
			.get() as { deleted: number };
		expect(row.deleted).toBe(1);
		expect((await state()).additions).toEqual([]);
	});
});

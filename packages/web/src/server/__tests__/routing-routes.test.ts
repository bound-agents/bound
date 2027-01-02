import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import type { BackendCapabilities } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { createRoutingRoutes, type RelayRouteHealth } from "../routes/routing";

// Exercises the Settings › Models server surface (2026-11-21-model-routing.md
// §9.3, 2026-11-21-model-catalog.md §9). The route assembles synced routing
// preferences (model_routing_rules / route_drains / model_aliases) against the
// per-host route supply advertised in hosts.models, folding in the local
// router's in-memory health snapshot, and mutates preferences through the
// change-log outbox (invariant #1). Health is NOT synced — it is read from the
// local ModelRouter only, so remote routes report health "unknown".

let db: Database;
let siteId: string;

const CAPS: BackendCapabilities = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	extended_thinking: false,
	max_context: 200000,
};

/** Seed a non-deleted host row advertising the given model entries. */
function seedHost(site: string, name: string, entries: unknown[]): void {
	const now = new Date().toISOString();
	db.prepare(
		"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, ?, 0, 1)",
	).run(site, name, JSON.stringify(entries), now, now);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	// A fixed, lexically-stable siteId so route-ordering assertions are deterministic.
	siteId = "site-aaaa";
	db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", siteId);
});

describe("route modality", () => {
	it("preserves full inventory while validating role and fallback targets by route", async () => {
		seedHost(siteId, "hub", [{ id: "legacy" }, { id: "chat-route", logical_model: "mixed" }]);
		seedHost("peer", "peer", [
			{ id: "decider", capabilities: { modality: "decision" } },
			{ id: "decision-route", logical_model: "mixed", capabilities: { modality: "decision" } },
		]);
		const app = createRoutingRoutes(db, siteId, null);
		const put = (path: string, body: unknown) =>
			app.request(path, { method: "PUT", body: JSON.stringify(body) });
		const { models } = await (await app.request("/models")).json();
		expect(
			models.find((m: { logical_model: string }) => m.logical_model === "mixed").routes,
		).toEqual([
			expect.objectContaining({ modality: "chat" }),
			expect.objectContaining({ modality: "decision" }),
		]);
		expect(models.map((m: { logical_model: string }) => m.logical_model)).toEqual([
			"decider",
			"legacy",
			"mixed",
		]);
		for (const name of ["default", "heavy", "fast"]) {
			expect((await put("/cluster-defaults", { roles: { [name]: "decider" } })).status).toBe(422);
		}
		expect((await put("/cluster-defaults", { roles: { decision: "legacy" } })).status).toBe(422);
		expect(
			(
				await put("/cluster-defaults", {
					roles: { decision: "mixed", default: "mixed", judge: "decider" },
				})
			).status,
		).toBe(200);
		expect(
			(await put("/cluster-defaults", { default_fallback_models: ["mixed", "legacy"] })).status,
		).toBe(200);
		expect((await put("/cluster-defaults", { default_fallback_models: ["decider"] })).status).toBe(
			422,
		);
		expect(
			(await put("/models/legacy/fallback-policy", { mode: "custom", models: ["decider"] })).status,
		).toBe(422);
		expect(
			(await put("/models/legacy/fallback-policy", { mode: "custom", models: ["mixed"] })).status,
		).toBe(200);
	});
});

describe("GET /models reasoning", () => {
	it("merges chat routes' reasoning per logical model and omits it when unknown", async () => {
		seedHost(siteId, "hub", [
			{ id: "a", logical_model: "m", reasoning: { supported: true, effort_values: ["high"] } },
			{ id: "legacy" },
		]);
		seedHost("peer", "peer", [
			{ id: "b", logical_model: "m", reasoning: { supported: true, effort_values: ["low"] } },
			{
				id: "judge",
				logical_model: "m",
				reasoning: { supported: true, effort_values: ["max"] },
				capabilities: { modality: "decision" },
			},
		]);
		const app = createRoutingRoutes(db, siteId, null);
		const { models } = await (await app.request("/models")).json();
		const find = (id: string) =>
			models.find((m: { logical_model: string }) => m.logical_model === id);
		expect(find("m").reasoning).toEqual({ supported: true, effort_values: ["low", "high"] });
		expect(find("legacy")).not.toHaveProperty("reasoning");
	});
});

describe("GET /models — Settings › Models assembly", () => {
	it("groups advertised routes under their logical model with supply fields", async () => {
		seedHost(siteId, "hub", [
			{ id: "gpt-5.6-sol", route_id: `${siteId}:codex:sol`, logical_model: "gpt-5.6-sol" },
		]);
		seedHost("site-msi", "MSI", [
			{ id: "gpt-5.6-sol", route_id: "site-msi:codex:sol", logical_model: "gpt-5.6-sol" },
		]);
		const app = createRoutingRoutes(db, siteId, null);

		const res = await app.fetch(new Request("http://localhost/models"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			models: Array<{
				logical_model: string;
				routes: Array<{ route_id: string; host_name: string; drained: boolean; health: string }>;
			}>;
		};
		const sol = body.models.find((m) => m.logical_model === "gpt-5.6-sol");
		expect(sol).toBeDefined();
		expect(sol?.routes.map((r) => r.route_id).sort()).toEqual([
			`${siteId}:codex:sol`,
			"site-msi:codex:sol",
		]);
		// No local router handle supplied → every route's health is "unknown".
		expect(sol?.routes.every((r) => r.health === "unknown")).toBe(true);
	});

	it("orders routes by the model's synced route_order, stale entries last", async () => {
		seedHost(siteId, "hub", [
			{ id: "opus", route_id: `${siteId}:anthropic:opus`, logical_model: "opus" },
		]);
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "opus",
				// A dead RouteId first, then the live one: the live route sorts by its
				// declared position, the dead one surfaces as a stale entry.
				route_order: JSON.stringify(["dead:anthropic:opus", `${siteId}:anthropic:opus`]),
				fallback_policy: null,
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			siteId,
		);
		const app = createRoutingRoutes(db, siteId, null);

		const res = await app.fetch(new Request("http://localhost/models"));
		const body = (await res.json()) as {
			models: Array<{
				logical_model: string;
				route_order: string[];
				routes: Array<{ route_id: string }>;
				stale_routes: Array<{ route_id: string }>;
			}>;
		};
		const opus = body.models.find((m) => m.logical_model === "opus");
		expect(opus?.route_order).toEqual(["dead:anthropic:opus", `${siteId}:anthropic:opus`]);
		expect(opus?.routes.map((r) => r.route_id)).toEqual([`${siteId}:anthropic:opus`]);
		expect(opus?.stale_routes.map((r) => r.route_id)).toEqual(["dead:anthropic:opus"]);
	});

	it("marks a drained route and reports the fallback policy", async () => {
		seedHost(siteId, "hub", [
			{ id: "haiku", route_id: `${siteId}:anthropic:haiku`, logical_model: "haiku" },
		]);
		insertRow(
			db,
			"route_drains",
			{
				route_id: `${siteId}:anthropic:haiku`,
				drained_at: "2026-01-01T00:00:00.000Z",
				reason: "manual",
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			siteId,
		);
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "haiku",
				route_order: null,
				fallback_policy: JSON.stringify({ mode: "never" }),
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			siteId,
		);
		const app = createRoutingRoutes(db, siteId, null);

		const res = await app.fetch(new Request("http://localhost/models"));
		const body = (await res.json()) as {
			models: Array<{
				logical_model: string;
				fallback_policy: { mode: string };
				routes: Array<{ route_id: string; drained: boolean }>;
			}>;
		};
		const haiku = body.models.find((m) => m.logical_model === "haiku");
		expect(haiku?.routes[0].drained).toBe(true);
		expect(haiku?.fallback_policy).toEqual({ mode: "never" });
	});

	it("reports local route health from the router snapshot", async () => {
		seedHost(siteId, "hub", [
			{ id: "opus", route_id: `${siteId}:anthropic:opus`, logical_model: "opus" },
		]);
		const router = new ModelRouter(new Map(), "opus");
		// Register a dynamic backend so the router can map backendId→RouteId.
		router.addDynamicBackend("opus", { capabilities: () => CAPS } as never, CAPS, undefined, {
			routeId: `${siteId}:anthropic:opus`,
			reasoningOrigin: `${siteId}:anthropic`,
		});
		const app = createRoutingRoutes(db, siteId, router);

		const res = await app.fetch(new Request("http://localhost/models"));
		const body = (await res.json()) as {
			models: Array<{ logical_model: string; routes: Array<{ route_id: string; health: string }> }>;
		};
		const opus = body.models.find((m) => m.logical_model === "opus");
		expect(opus?.routes[0].health).toBe("healthy");
	});
});

/** Advertise every model/route the preference-write tests reference. */
function seedSupply(): void {
	seedHost(siteId, "hub", [
		{ id: "opus", route_id: `${siteId}:anthropic:opus`, logical_model: "opus" },
		{ id: "opus-x", route_id: "a:x:1", logical_model: "opus" },
		{ id: "opus-y", route_id: "b:y:2", logical_model: "opus" },
		{ id: "haiku", route_id: `${siteId}:anthropic:haiku`, logical_model: "haiku" },
		{ id: "glm-5", route_id: `${siteId}:zai:glm-5`, logical_model: "glm-5" },
		{ id: "gpt-5.6-sol", route_id: `${siteId}:codex:sol`, logical_model: "gpt-5.6-sol" },
	]);
}

describe("PUT /models/:logical/route-order", () => {
	beforeEach(seedSupply);
	it("writes route_order through the outbox and round-trips", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(
			new Request("http://localhost/models/opus/route-order", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ route_order: ["a:x:1", "b:y:2"] }),
			}),
		);
		expect(res.status).toBe(200);
		const row = db
			.prepare(
				"SELECT route_order FROM model_routing_rules WHERE logical_model = ? AND deleted = 0",
			)
			.get("opus") as { route_order: string } | null;
		expect(JSON.parse(row?.route_order ?? "null")).toEqual(["a:x:1", "b:y:2"]);
		// The write must carry a change_log entry (synced; invariant #1).
		const cl = db
			.prepare("SELECT COUNT(*) as n FROM change_log WHERE table_name = 'model_routing_rules'")
			.get() as { n: number };
		expect(cl.n).toBeGreaterThan(0);
	});

	it("rejects a non-array payload with 400", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(
			new Request("http://localhost/models/opus/route-order", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ route_order: "nope" }),
			}),
		);
		expect(res.status).toBe(400);
	});
});

describe("POST/DELETE /routes/:routeId/drain", () => {
	beforeEach(seedSupply);
	it("drains then un-drains a route", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const routeId = `${siteId}:anthropic:opus`;
		const enc = encodeURIComponent(routeId);

		const drain = await app.fetch(
			new Request(`http://localhost/routes/${enc}/drain`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ reason: "incident" }),
			}),
		);
		expect(drain.status).toBe(200);
		let row = db
			.prepare("SELECT reason FROM route_drains WHERE route_id = ? AND deleted = 0")
			.get(routeId) as { reason: string } | null;
		expect(row?.reason).toBe("incident");

		const undrain = await app.fetch(
			new Request(`http://localhost/routes/${enc}/drain`, { method: "DELETE" }),
		);
		expect(undrain.status).toBe(200);
		row = db
			.prepare("SELECT reason FROM route_drains WHERE route_id = ? AND deleted = 0")
			.get(routeId) as { reason: string } | null;
		expect(row).toBeNull();
	});

	it("stores a long drain reason intact (no 200-char clamp)", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const routeId = `${siteId}:anthropic:opus`;
		const reason = `incident ${"x".repeat(500)}`;
		const drain = await app.fetch(
			new Request(`http://localhost/routes/${encodeURIComponent(routeId)}/drain`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ reason: `  ${reason}  ` }),
			}),
		);
		expect(drain.status).toBe(200);
		const row = db
			.prepare("SELECT reason FROM route_drains WHERE route_id = ? AND deleted = 0")
			.get(routeId) as { reason: string } | null;
		expect(row?.reason).toBe(reason);
	});
});

describe("PUT /models/:logical/fallback-policy", () => {
	beforeEach(seedSupply);
	it("stores a custom fallback list", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(
			new Request("http://localhost/models/opus/fallback-policy", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ mode: "custom", models: ["haiku", "glm-5"] }),
			}),
		);
		expect(res.status).toBe(200);
		const row = db
			.prepare(
				"SELECT fallback_policy FROM model_routing_rules WHERE logical_model = ? AND deleted = 0",
			)
			.get("opus") as { fallback_policy: string } | null;
		expect(JSON.parse(row?.fallback_policy ?? "null")).toEqual({
			mode: "custom",
			models: ["haiku", "glm-5"],
		});
	});

	it("rejects an unknown mode with 400", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(
			new Request("http://localhost/models/opus/fallback-policy", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ mode: "bogus" }),
			}),
		);
		expect(res.status).toBe(400);
	});
});

describe("PUT /cluster-defaults", () => {
	beforeEach(seedSupply);
	it("stores the default fallback list and model roles as cluster_config", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(
			new Request("http://localhost/cluster-defaults", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					default_fallback_models: ["opus", "haiku"],
					roles: { default: "opus", heavy: "opus", fast: "haiku" },
				}),
			}),
		);
		expect(res.status).toBe(200);
		const fb = db
			.prepare("SELECT value FROM cluster_config WHERE key = 'routing.default_fallback_models'")
			.get() as { value: string } | null;
		expect(JSON.parse(fb?.value ?? "null")).toEqual(["opus", "haiku"]);
		const roles = db
			.prepare("SELECT value FROM cluster_config WHERE key = 'routing.model_roles'")
			.get() as { value: string } | null;
		expect(JSON.parse(roles?.value ?? "null")).toEqual({
			default: "opus",
			heavy: "opus",
			fast: "haiku",
		});
	});

	it("reads back the stored fallback list and roles through GET", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		await app.fetch(
			new Request("http://localhost/cluster-defaults", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					default_fallback_models: ["opus", "haiku"],
					roles: { default: "opus" },
				}),
			}),
		);
		const res = await app.fetch(new Request("http://localhost/cluster-defaults"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			default_fallback_models: string[];
			roles: Record<string, string>;
		};
		expect(body.default_fallback_models).toEqual(["opus", "haiku"]);
		expect(body.roles).toEqual({ default: "opus" });
	});

	it("returns an empty list and empty roles when nothing is stored", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(new Request("http://localhost/cluster-defaults"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			default_fallback_models: string[];
			roles: Record<string, string>;
		};
		expect(body.default_fallback_models).toEqual([]);
		expect(body.roles).toEqual({});
	});

	it("stores operator-named aliases alongside the reserved roles", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(
			new Request("http://localhost/cluster-defaults", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					roles: { default: "opus", reviewer: "opus", "gpt-fast": "gpt-5.6-sol" },
				}),
			}),
		);
		expect(res.status).toBe(200);
		const roles = db
			.prepare("SELECT value FROM cluster_config WHERE key = 'routing.model_roles'")
			.get() as { value: string } | null;
		expect(JSON.parse(roles?.value ?? "null")).toEqual({
			default: "opus",
			reviewer: "opus",
			"gpt-fast": "gpt-5.6-sol",
		});
	});

	it("rejects a role/alias name carrying the @ RouteId-pin syntax", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(
			new Request("http://localhost/cluster-defaults", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ roles: { "opus@site:p:opus": "opus" } }),
			}),
		);
		expect(res.status).toBe(400);
		const nothing = db
			.prepare("SELECT value FROM cluster_config WHERE key = 'routing.model_roles'")
			.get() as { value: string } | null;
		expect(nothing).toBeNull();
	});

	it("rejects a role/alias whose target is not a string", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(
			new Request("http://localhost/cluster-defaults", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ roles: { default: 123 } }),
			}),
		);
		expect(res.status).toBe(400);
	});
});

describe("PUT/DELETE /aliases/:providerKey", () => {
	it("assigns and clears an alias", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const enc = encodeURIComponent("codex:gpt-5.6-sol-2026");

		const assign = await app.fetch(
			new Request(`http://localhost/aliases/${enc}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ logical_model: "gpt-5.6-sol" }),
			}),
		);
		expect(assign.status).toBe(200);
		let row = db
			.prepare("SELECT logical_model FROM model_aliases WHERE provider_key = ? AND deleted = 0")
			.get("codex:gpt-5.6-sol-2026") as { logical_model: string | null } | null;
		expect(row?.logical_model).toBe("gpt-5.6-sol");

		const clear = await app.fetch(
			new Request(`http://localhost/aliases/${enc}`, { method: "DELETE" }),
		);
		expect(clear.status).toBe(200);
		row = db
			.prepare("SELECT logical_model FROM model_aliases WHERE provider_key = ? AND deleted = 0")
			.get("codex:gpt-5.6-sol-2026") as { logical_model: string | null } | null;
		expect(row).toBeNull();
	});
});

describe("GET /models — display-name disambiguation", () => {
	it("appends the snapshot only when two logical models share a display name", async () => {
		const e = (id: string, name: string) => ({
			id,
			route_id: `${siteId}:copilot:copilot-${id}`,
			logical_model: id,
			display_name: name,
			provider_model_id: id,
		});
		seedHost(siteId, "hub", [
			e("gpt-4o", "GPT-4o"),
			e("gpt-4o-2024-08-06", "GPT-4o"),
			e("gpt-4o-2024-11-20", "GPT-4o"),
			e("gpt-4-o-preview", "GPT-4o"),
			e("gpt-4o-mini", "GPT-4o mini"),
			e("gpt-6-luna", "GPT-6 Luna"),
		]);
		const app = createRoutingRoutes(db, siteId, null);
		const body = (await (await app.fetch(new Request("http://localhost/models"))).json()) as {
			models: Array<{ logical_model: string; display_name: string }>;
		};
		const names = Object.fromEntries(body.models.map((m) => [m.logical_model, m.display_name]));
		expect(names).toEqual({
			"gpt-4o": "GPT-4o",
			"gpt-4o-2024-08-06": "GPT-4o (2024-08-06)",
			"gpt-4o-2024-11-20": "GPT-4o (2024-11-20)",
			"gpt-4-o-preview": "GPT-4o (preview)",
			"gpt-4o-mini": "GPT-4o mini",
			"gpt-6-luna": "GPT-6 Luna",
		});
		expect(new Set(Object.values(names)).size).toBe(6);
	});
});

describe("GET /models — cluster-wide route health from peer snapshots", () => {
	type Body = {
		models: Array<{
			logical_model: string;
			routes: Array<{
				route_id: string;
				health: string;
				next_trial_at: number | null;
				health_source: string | null;
				health_observed_at: number | null;
			}>;
		}>;
	};
	const MSI_ROUTE = "site-msi:bedrock:opus";

	function seedMsi(
		onlineAt: string = new Date().toISOString(),
		modifiedAt: string = onlineAt,
	): void {
		db.prepare(
			"INSERT INTO hosts (site_id, host_name, models, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, ?, 0, 1)",
		).run(
			"site-msi",
			"MSI",
			JSON.stringify([{ id: "opus", route_id: MSI_ROUTE, logical_model: "opus" }]),
			onlineAt,
			modifiedAt,
		);
	}

	async function msiRoute(app: ReturnType<typeof createRoutingRoutes>) {
		const res = await app.fetch(new Request("http://localhost/models"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as Body;
		return body.models.find((m) => m.logical_model === "opus")?.routes[0];
	}

	it("reports a remote route healthy from the serving host's snapshot", async () => {
		seedMsi();
		const asked: Array<{ site: string; timeout: number }> = [];
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => 1_000_000,
			relayRouteHealth: async (site, timeout) => {
				asked.push({ site, timeout });
				return { routes: [{ route_id: MSI_ROUTE, status: "healthy", next_trial_in_ms: null }] };
			},
		});
		const route = await msiRoute(app);
		expect(asked).toEqual([{ site: "site-msi", timeout: 4_000 }]);
		expect(route?.health).toBe("healthy");
		expect(route?.health_source).toBe("remote");
		expect(route?.health_observed_at).toBe(1_000_000);
	});

	it("converts a remote backoff to this host's clock", async () => {
		seedMsi();
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => 5_000,
			relayRouteHealth: async () => ({
				routes: [{ route_id: MSI_ROUTE, status: "backoff", next_trial_in_ms: 30_000 }],
			}),
		});
		const route = await msiRoute(app);
		expect(route?.health).toBe("backoff");
		expect(route?.next_trial_at).toBe(35_000);
	});

	it("keeps a route unknown when the peer does not answer", async () => {
		seedMsi();
		const app = createRoutingRoutes(db, siteId, null, {
			relayRouteHealth: async () => {
				throw new Error("Timeout waiting for platform_request response from site-msi");
			},
		});
		const route = await msiRoute(app);
		expect(route?.health).toBe("unknown");
		expect(route?.health_source).toBeNull();
	});

	it("keeps a route unknown when the peer's snapshot omits it", async () => {
		seedMsi();
		const app = createRoutingRoutes(db, siteId, null, {
			relayRouteHealth: async () => ({ routes: [] }),
		});
		expect((await msiRoute(app))?.health).toBe("unknown");
	});

	it("never asks, and never infers health from, a stale heartbeat", async () => {
		seedMsi(new Date(Date.now() - 10 * 60_000).toISOString());
		let asked = 0;
		const app = createRoutingRoutes(db, siteId, null, {
			relayRouteHealth: async () => {
				asked++;
				return { routes: [{ route_id: MSI_ROUTE, status: "healthy", next_trial_in_ms: null }] };
			},
		});
		expect((await msiRoute(app))?.health).toBe("unknown");
		expect(asked).toBe(0);
	});

	it("asks a peer that started long ago but whose heartbeat is fresh", async () => {
		// online_at is written once at startup; the heartbeat advances modified_at.
		seedMsi(new Date(Date.now() - 60 * 60_000).toISOString(), new Date().toISOString());
		let asked = 0;
		const app = createRoutingRoutes(db, siteId, null, {
			relayRouteHealth: async () => {
				asked++;
				return { routes: [{ route_id: MSI_ROUTE, status: "healthy", next_trial_in_ms: null }] };
			},
		});
		const route = await msiRoute(app);
		expect(asked).toBe(1);
		expect(route?.health).toBe("healthy");
		expect(route?.health_source).toBe("remote");
	});

	it("never asks a peer whose startup time and heartbeat are both stale", async () => {
		seedMsi(
			new Date(Date.now() - 60 * 60_000).toISOString(),
			new Date(Date.now() - 10 * 60_000).toISOString(),
		);
		let asked = 0;
		const app = createRoutingRoutes(db, siteId, null, {
			relayRouteHealth: async () => {
				asked++;
				return { routes: [{ route_id: MSI_ROUTE, status: "healthy", next_trial_in_ms: null }] };
			},
		});
		const route = await msiRoute(app);
		expect(asked).toBe(0);
		expect(route?.health).toBe("unknown");
		expect(route?.health_source).toBeNull();
	});

	it("reuses a fresh snapshot, then keeps serving it past 60s while the heartbeat is fresh", async () => {
		seedMsi();
		let now = 0;
		let calls = 0;
		let fail = false;
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => now,
			snapshotReuseMs: 15_000,
			hostLivenessMs: Number.POSITIVE_INFINITY,
			relayRouteHealth: async () => {
				calls++;
				if (fail) throw new Error("unreachable");
				return { routes: [{ route_id: MSI_ROUTE, status: "healthy", next_trial_in_ms: null }] };
			},
		});
		expect((await msiRoute(app))?.health).toBe("healthy");
		now = 10_000;
		expect((await msiRoute(app))?.health).toBe("healthy");
		expect(calls).toBe(1);
		fail = true;
		now = 30_000;
		// Refresh fails in the background; the cached observation keeps serving.
		expect((await msiRoute(app))?.health).toBe("healthy");
		expect(calls).toBe(2);
		now = 61_000;
		const route = await msiRoute(app);
		expect(route?.health).toBe("healthy");
		// The observation's age stays visible to the UI.
		expect(route?.health_observed_at).toBe(0);
		expect(route?.health_unknown_reason).toBeNull();
	});

	it("asks a failing peer once per retry window, starting at clock zero", async () => {
		seedMsi();
		let now = 0;
		let calls = 0;
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => now,
			snapshotReuseMs: 15_000,
			snapshotMaxAgeMs: 60_000,
			hostLivenessMs: Number.POSITIVE_INFINITY,
			relayRouteHealth: async () => {
				calls++;
				throw new Error("no handler for route_health");
			},
		});
		for (let i = 0; i < 5; i++) expect((await msiRoute(app))?.health).toBe("unknown");
		expect(calls).toBe(1);
		now = 14_999;
		expect((await msiRoute(app))?.health).toBe("unknown");
		expect(calls).toBe(1);
		now = 15_000;
		expect((await msiRoute(app))?.health).toBe("unknown");
		expect(calls).toBe(2);
		for (let i = 0; i < 3; i++) await msiRoute(app);
		expect(calls).toBe(2);
	});

	it("gates a timed-out peer the same way and shares the in-flight attempt", async () => {
		seedMsi();
		let now = 0;
		let calls = 0;
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => now,
			remoteTimeoutMs: 0,
			snapshotReuseMs: 15_000,
			hostLivenessMs: Number.POSITIVE_INFINITY,
			relayRouteHealth: () => {
				calls++;
				return new Promise(() => {});
			},
		});
		const concurrent = await Promise.all([msiRoute(app), msiRoute(app)]);
		expect(concurrent.map((r) => r?.health)).toEqual(["unknown", "unknown"]);
		expect(calls).toBe(1);
		now = 10_000;
		expect((await msiRoute(app))?.health).toBe("unknown");
		expect(calls).toBe(1);
		now = 15_000;
		expect((await msiRoute(app))?.health).toBe("unknown");
		expect(calls).toBe(2);
	});

	it("keeps serving a cached observation while retries stay gated", async () => {
		seedMsi();
		let now = 0;
		let calls = 0;
		let fail = false;
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => now,
			snapshotReuseMs: 15_000,
			hostLivenessMs: Number.POSITIVE_INFINITY,
			relayRouteHealth: async () => {
				calls++;
				if (fail) throw new Error("unreachable");
				return { routes: [{ route_id: MSI_ROUTE, status: "healthy", next_trial_in_ms: null }] };
			},
		});
		expect((await msiRoute(app))?.health).toBe("healthy");
		fail = true;
		now = 61_000;
		expect((await msiRoute(app))?.health).toBe("healthy");
		expect(calls).toBe(2);
		now = 70_000;
		const route = await msiRoute(app);
		expect(route?.health).toBe("healthy");
		expect(route?.health_source).toBe("remote");
		expect(route?.health_observed_at).toBe(0);
		expect(calls).toBe(2);
	});

	it("serves the cached snapshot without waiting on a slow refresh", async () => {
		seedMsi();
		let now = 0;
		let calls = 0;
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => now,
			snapshotReuseMs: 15_000,
			hostLivenessMs: Number.POSITIVE_INFINITY,
			relayRouteHealth: () => {
				calls++;
				if (calls === 1) {
					return Promise.resolve({
						routes: [{ route_id: MSI_ROUTE, status: "healthy" as const, next_trial_in_ms: null }],
					});
				}
				// The revalidation never answers.
				return new Promise(() => {});
			},
		});
		expect((await msiRoute(app))?.health).toBe("healthy");
		now = 20_000;
		const started = Date.now();
		const route = await msiRoute(app);
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(calls).toBe(2);
		expect(route?.health).toBe("healthy");
		expect(route?.health_observed_at).toBe(0);
	});

	it("drops a cached snapshot once the peer's heartbeat goes stale", async () => {
		seedMsi();
		let calls = 0;
		const app = createRoutingRoutes(db, siteId, null, {
			relayRouteHealth: async () => {
				calls++;
				return { routes: [{ route_id: MSI_ROUTE, status: "healthy", next_trial_in_ms: null }] };
			},
		});
		expect((await msiRoute(app))?.health).toBe("healthy");
		const stale = new Date(Date.now() - 10 * 60_000).toISOString();
		db.prepare("UPDATE hosts SET online_at = ?, modified_at = ? WHERE site_id = 'site-msi'").run(
			stale,
			stale,
		);
		const route = await msiRoute(app);
		expect(route?.health).toBe("unknown");
		expect(route?.health_unknown_reason).toBe("heartbeat_stale");
		expect(calls).toBe(1);
		// Fresh again: the dropped snapshot is not resurrected; the peer is asked anew.
		const fresh = new Date().toISOString();
		db.prepare("UPDATE hosts SET online_at = ?, modified_at = ? WHERE site_id = 'site-msi'").run(
			fresh,
			fresh,
		);
		expect((await msiRoute(app))?.health).toBe("healthy");
		expect(calls).toBe(2);
	});

	it("reports a structured reason for every unknown route", async () => {
		seedMsi();
		const reasonFor = async (
			relay: RelayRouteHealth | undefined,
			extra: Record<string, unknown> = {},
		) => {
			const app = createRoutingRoutes(db, siteId, null, { relayRouteHealth: relay, ...extra });
			const route = await msiRoute(app);
			expect(route?.health).toBe("unknown");
			expect(route?.health_source).toBeNull();
			return route?.health_unknown_reason;
		};
		expect(await reasonFor(undefined)).toBe("peer_health_unavailable");
		expect(
			await reasonFor(async () => {
				throw new Error("no handler for route_health");
			}),
		).toBe("fetch_failed");
		expect(
			await reasonFor(async () => {
				throw new Error("Timeout waiting for platform_request response from site-msi");
			}),
		).toBe("fetch_timed_out");
		expect(await reasonFor(() => new Promise(() => {}), { remoteTimeoutMs: 0 })).toBe(
			"fetch_timed_out",
		);
		expect(await reasonFor(async () => ({ routes: [] }))).toBe("route_not_in_snapshot");
	});

	it("keeps reporting the last failure reason while retries are gated", async () => {
		seedMsi();
		let now = 0;
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => now,
			hostLivenessMs: Number.POSITIVE_INFINITY,
			remoteTimeoutMs: 0,
			snapshotReuseMs: 15_000,
			relayRouteHealth: () => new Promise(() => {}),
		});
		// First read times out its bounded wait; the second read is gated and
		// keeps reporting why the route is unknown.
		expect((await msiRoute(app))?.health_unknown_reason).toBe("fetch_timed_out");
		now = 1_000;
		expect((await msiRoute(app))?.health_unknown_reason).toBe("fetch_timed_out");
	});

	it("marks an unserved local route with no_local_backend", async () => {
		seedHost(siteId, "hub", [
			{ id: "opus", route_id: `${siteId}:anthropic:opus`, logical_model: "opus" },
		]);
		const route = await msiRoute(createRoutingRoutes(db, siteId, null));
		expect(route?.health).toBe("unknown");
		expect(route?.health_unknown_reason).toBe("no_local_backend");
	});

	it("records a late route_health reply and serves it without another round-trip", async () => {
		seedMsi();
		let now = 0;
		let calls = 0;
		let late:
			| ((s: {
					routes: Array<{ route_id: string; status: "healthy"; next_trial_in_ms: null }>;
			  }) => void)
			| undefined;
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => now,
			hostLivenessMs: Number.POSITIVE_INFINITY,
			snapshotReuseMs: 15_000,
			relayRouteHealth: async (_site, _timeout, opts) => {
				calls++;
				late = opts?.onLateReply;
				throw new Error("Timeout waiting for platform_request response from site-msi");
			},
		});
		expect((await msiRoute(app))?.health_unknown_reason).toBe("fetch_timed_out");
		expect(late).toBeDefined();
		now = 5_000;
		late?.({ routes: [{ route_id: MSI_ROUTE, status: "healthy", next_trial_in_ms: null }] });
		now = 6_000;
		const route = await msiRoute(app);
		expect(route?.health).toBe("healthy");
		expect(route?.health_source).toBe("remote");
		expect(route?.health_observed_at).toBe(5_000);
		expect(route?.health_unknown_reason).toBeNull();
		expect(calls).toBe(1);
	});

	it("ignores a late reply when a newer request already produced an observation", async () => {
		seedMsi();
		let now = 0;
		let calls = 0;
		const lates: Array<
			| ((s: {
					routes: Array<{
						route_id: string;
						status: "healthy" | "backoff";
						next_trial_in_ms: number | null;
					}>;
			  }) => void)
			| undefined
		> = [];
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => now,
			hostLivenessMs: Number.POSITIVE_INFINITY,
			snapshotReuseMs: 15_000,
			relayRouteHealth: async (_site, _timeout, opts) => {
				calls++;
				lates.push(opts?.onLateReply);
				if (calls === 1) throw new Error("Timeout waiting for platform_request response");
				return { routes: [{ route_id: MSI_ROUTE, status: "healthy", next_trial_in_ms: null }] };
			},
		});
		await msiRoute(app);
		now = 15_000;
		expect((await msiRoute(app))?.health).toBe("healthy");
		now = 16_000;
		// The first (older) request's reply lands after the newer one: discarded.
		lates[0]?.({ routes: [{ route_id: MSI_ROUTE, status: "backoff", next_trial_in_ms: 1_000 }] });
		const route = await msiRoute(app);
		expect(route?.health).toBe("healthy");
		expect(route?.health_observed_at).toBe(15_000);
	});

	it("logs a peer fetch failure with peer identity and reason, once per retry window", async () => {
		seedMsi();
		let now = 0;
		let mode: "timeout" | "error" = "timeout";
		const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
		const logger = {
			debug() {},
			info() {},
			warn(message: string, context?: Record<string, unknown>) {
				warnings.push({ message, context });
			},
			error() {},
			isLevelEnabled: () => true,
		};
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => now,
			hostLivenessMs: Number.POSITIVE_INFINITY,
			remoteTimeoutMs: 0,
			snapshotReuseMs: 15_000,
			logger,
			relayRouteHealth: () =>
				mode === "timeout"
					? new Promise(() => {})
					: Promise.reject(new Error("no handler for route_health")),
		});
		await msiRoute(app);
		await msiRoute(app);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.context).toMatchObject({
			peerSiteId: "site-msi",
			timeoutMs: 0,
			reason: "fetch_timed_out",
			servingCachedSnapshot: false,
		});
		expect(String(warnings[0]?.context?.error)).toMatch(/timeout/i);
		mode = "error";
		now = 15_000;
		await msiRoute(app);
		expect(warnings).toHaveLength(2);
		expect(warnings[1]?.context).toMatchObject({
			peerSiteId: "site-msi",
			reason: "fetch_failed",
			error: "no handler for route_health",
		});
	});

	it("tracks a peer's recovery across reads (backoff, then healthy)", async () => {
		seedMsi();
		let now = 0;
		let status: "backoff" | "healthy" = "backoff";
		const app = createRoutingRoutes(db, siteId, null, {
			clock: () => now,
			hostLivenessMs: Number.POSITIVE_INFINITY,
			relayRouteHealth: async () => ({
				routes: [
					{
						route_id: MSI_ROUTE,
						status,
						next_trial_in_ms: status === "backoff" ? 20_000 : null,
					},
				],
			}),
		});
		expect((await msiRoute(app))?.health).toBe("backoff");
		status = "healthy";
		now = 20_000;
		// Stale-while-revalidate: this read serves the cached backoff and
		// refreshes in the background; the next read sees the recovery.
		expect((await msiRoute(app))?.health).toBe("backoff");
		await new Promise((r) => setTimeout(r, 0));
		const route = await msiRoute(app);
		expect(route?.health).toBe("healthy");
		expect(route?.next_trial_at).toBeNull();
	});

	it("does not ask peers for local routes and marks local health as local", async () => {
		seedHost(siteId, "hub", [
			{ id: "opus", route_id: `${siteId}:anthropic:opus`, logical_model: "opus" },
		]);
		const router = new ModelRouter(new Map(), "opus");
		router.addDynamicBackend("opus", { capabilities: () => CAPS } as never, CAPS, undefined, {
			routeId: `${siteId}:anthropic:opus`,
			reasoningOrigin: `${siteId}:anthropic`,
		});
		let asked = 0;
		const app = createRoutingRoutes(db, siteId, router, {
			relayRouteHealth: async () => {
				asked++;
				return { routes: [] };
			},
		});
		const route = await msiRoute(app);
		expect(route?.health).toBe("healthy");
		expect(route?.health_source).toBe("local");
		expect(asked).toBe(0);
	});
});

describe("Wave 3 validation (422)", () => {
	beforeEach(seedSupply);
	const put = (app: ReturnType<typeof createRoutingRoutes>, path: string, body: unknown) =>
		app.fetch(
			new Request(`http://localhost${path}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);

	it("rejects an unknown RouteId in route_order", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await put(app, "/models/opus/route-order", { route_order: ["ghost:x:1"] });
		expect(res.status).toBe(422);
		expect(((await res.json()) as { error: string }).error).toContain("ghost:x:1");
	});

	it("allows removing a stale RouteId already in route_order", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "opus",
				route_order: JSON.stringify(["dead:a:b", "a:x:1"]),
				fallback_policy: null,
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			siteId,
		);
		const res = await put(app, "/models/opus/route-order", { route_order: ["dead:a:b"] });
		expect(res.status).toBe(200);
	});

	it("rejects self-fallback and unknown fallback targets", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const self = await put(app, "/models/opus/fallback-policy", {
			mode: "custom",
			models: ["opus"],
		});
		expect(self.status).toBe(422);
		const ghost = await put(app, "/models/opus/fallback-policy", {
			mode: "custom",
			models: ["ghost"],
		});
		expect(ghost.status).toBe(422);
		expect(((await ghost.json()) as { error: string }).error).toContain("ghost");
	});

	it("normalizes an empty custom fallback list to never", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await put(app, "/models/opus/fallback-policy", { mode: "custom", models: [] });
		expect(res.status).toBe(200);
		const row = db
			.prepare("SELECT fallback_policy FROM model_routing_rules WHERE logical_model = 'opus'")
			.get() as { fallback_policy: string };
		expect(JSON.parse(row.fallback_policy)).toEqual({ mode: "never" });
	});

	it("rejects an indirect two-model fallback cycle with 400", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const first = await put(app, "/models/opus/fallback-policy", {
			mode: "custom",
			models: ["haiku"],
		});
		expect(first.status).toBe(200);
		const back = await put(app, "/models/haiku/fallback-policy", {
			mode: "custom",
			models: ["opus"],
		});
		expect(back.status).toBe(400);
		expect(((await back.json()) as { error: string }).error).toBe(
			"Fallback cycle detected: haiku -> opus -> haiku",
		);
		const row = db
			.prepare("SELECT fallback_policy FROM model_routing_rules WHERE logical_model = 'haiku'")
			.get();
		expect(row).toBeNull();
	});

	it("rejects a longer fallback cycle through persisted policies", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "haiku",
				route_order: null,
				fallback_policy: JSON.stringify({ mode: "custom", models: ["sonnet"] }),
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			siteId,
		);
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "sonnet",
				route_order: null,
				fallback_policy: JSON.stringify({ mode: "custom", models: ["opus"] }),
				deleted: 0,
				modified_at: "2026-01-01T00:00:00.000Z",
			},
			siteId,
		);
		const res = await put(app, "/models/opus/fallback-policy", {
			mode: "custom",
			models: ["haiku"],
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toBe(
			"Fallback cycle detected: opus -> haiku -> sonnet -> opus",
		);
	});

	it("allows an acyclic chain and replacing a model's own list", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		expect(
			(await put(app, "/models/opus/fallback-policy", { mode: "custom", models: ["haiku"] }))
				.status,
		).toBe(200);
		// opus -> haiku already exists; haiku -> (nothing back to opus) is fine.
		expect((await put(app, "/models/opus/fallback-policy", { mode: "never" })).status).toBe(200);
		// With opus no longer custom, haiku -> opus is not a cycle.
		expect(
			(await put(app, "/models/haiku/fallback-policy", { mode: "custom", models: ["opus"] }))
				.status,
		).toBe(200);
	});

	it("reads malformed persisted fallback policies without throwing", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const rows: Array<[string, string]> = [
			["opus", JSON.stringify({ mode: "custom", models: "haiku" })],
			["haiku", JSON.stringify({ mode: "custom", models: ["opus", 7, null] })],
			["ghost-a", JSON.stringify({ mode: "bogus" })],
			["ghost-b", "not json"],
			["ghost-c", JSON.stringify(42)],
		];
		for (const [logical, policy] of rows) {
			insertRow(
				db,
				"model_routing_rules",
				{
					logical_model: logical,
					route_order: null,
					fallback_policy: policy,
					deleted: 0,
					modified_at: "2026-01-01T00:00:00.000Z",
				},
				siteId,
			);
		}
		const res = await app.fetch(new Request("http://localhost/models"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			models: Array<{ logical_model: string; fallback_policy: unknown }>;
		};
		const policy = (m: string) => body.models.find((x) => x.logical_model === m)?.fallback_policy;
		expect(policy("opus")).toEqual({ mode: "custom", models: [] });
		expect(policy("haiku")).toEqual({ mode: "custom", models: ["opus"] });
		expect(policy("ghost-a")).toEqual({ mode: "auto" });
		expect(policy("ghost-b")).toEqual({ mode: "auto" });
		expect(policy("ghost-c")).toEqual({ mode: "auto" });
	});

	it("rejects a role targeting an unadvertised model but allows clearing and unchanged dangling roles", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const bad = await put(app, "/cluster-defaults", { roles: { default: "ghost" } });
		expect(bad.status).toBe(422);
		expect(((await bad.json()) as { error: string }).error).toContain("ghost");
		insertRow(
			db,
			"cluster_config",
			{
				key: "routing.model_roles",
				value: JSON.stringify({ heavy: "gone" }),
				modified_at: "2026-01-01T00:00:00.000Z",
				deleted: 0,
			},
			siteId,
		);
		const keep = await put(app, "/cluster-defaults", { roles: { heavy: "gone", fast: "haiku" } });
		expect(keep.status).toBe(200);
		const clear = await put(app, "/cluster-defaults", { roles: { fast: "haiku" } });
		expect(clear.status).toBe(200);
	});

	it("rejects an unknown default fallback model", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await put(app, "/cluster-defaults", { default_fallback_models: ["ghost"] });
		expect(res.status).toBe(422);
	});

	it("rejects draining an unadvertised route", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(
			new Request(`http://localhost/routes/${encodeURIComponent("ghost:x:1")}/drain`, {
				method: "POST",
			}),
		);
		expect(res.status).toBe(422);
	});

	it("sorts GET /models by display name case-insensitively", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const res = await app.fetch(new Request("http://localhost/models"));
		const body = (await res.json()) as { models: Array<{ display_name: string }> };
		const names = body.models.map((m) => m.display_name);
		expect(names).toEqual(
			[...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })),
		);
	});
});

describe("runtime effort controls on /cluster-defaults (§5.6)", () => {
	beforeEach(seedSupply);
	const put = (app: ReturnType<typeof createRoutingRoutes>, body: unknown) =>
		app.fetch(
			new Request("http://localhost/cluster-defaults", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
	const get = async (app: ReturnType<typeof createRoutingRoutes>) =>
		(await (await app.fetch(new Request("http://localhost/cluster-defaults"))).json()) as Record<
			string,
			unknown
		> & {
			model_efforts: Record<string, string>;
		};
	const row = (key: string) =>
		db.prepare("SELECT value, deleted FROM cluster_config WHERE key = ?").get(key) as {
			value: string;
			deleted: number;
		} | null;

	it("reports unset per-model controls as {} and has no default_effort field", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		const body = await get(app);
		expect(body).toMatchObject({ model_efforts: {} });
		expect(body).not.toHaveProperty("default_effort");
	});

	it("ignores a stored routing.default_effort row on GET", async () => {
		db.prepare(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('routing.default_effort', '\"high\"', ?, 0)",
		).run(new Date().toISOString());
		const app = createRoutingRoutes(db, siteId, null);
		const body = await get(app);
		expect(body).not.toHaveProperty("default_effort");
		expect(body.model_efforts).toEqual({});
	});

	it("sets, patches, and clears per-model rows through the outbox", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		expect((await put(app, { model_efforts: { opus: "low" } })).status).toBe(200);
		// A patch adds one entry and keeps the other.
		expect((await put(app, { model_efforts: { haiku: "minimal" } })).status).toBe(200);
		expect(await get(app)).toMatchObject({ model_efforts: { opus: "low", haiku: "minimal" } });
		// null clears one entry.
		expect((await put(app, { model_efforts: { opus: null } })).status).toBe(200);
		expect(await get(app)).toMatchObject({ model_efforts: { haiku: "minimal" } });
		const logged = db
			.prepare("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config'")
			.get() as { n: number };
		expect(logged.n).toBeGreaterThan(0);
	});

	it("rejects default_effort with 400 naming model_efforts, and writes nothing", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		for (const value of ["high", null, "turbo"]) {
			const res = await put(app, { default_effort: value, model_efforts: { opus: "low" } });
			expect(res.status).toBe(400);
			expect(((await res.json()) as { error: string }).error).toContain("model_efforts");
		}
		expect(row("routing.default_effort")).toBeNull();
		expect(row("routing.model_efforts")).toBeNull();
	});

	it("rejects invalid levels and shapes with 400", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		expect((await put(app, { model_efforts: ["opus"] })).status).toBe(400);
		expect((await put(app, { model_efforts: { opus: "HIGH" } })).status).toBe(400);
		expect((await put(app, { model_efforts: { "": "high" } })).status).toBe(400);
		expect(row("routing.model_efforts")).toBeNull();
	});

	it("rejects an unadvertised logical model with 422", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		expect((await put(app, { model_efforts: { ghost: "high" } })).status).toBe(422);
		expect(row("routing.model_efforts")).toBeNull();
	});

	it("rejects a non-object body (null, array, primitive) with 400 and writes nothing", async () => {
		const app = createRoutingRoutes(db, siteId, null);
		for (const body of [null, [], "bad"]) {
			const res = await put(app, body);
			expect(res.status).toBe(400);
		}
		const rows = db.prepare("SELECT COUNT(*) AS n FROM cluster_config").get() as { n: number };
		expect(rows.n).toBe(0);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import type { ForceSyncReconnect, RefreshModelsDev } from "../../lib/handler-types";
import { createStatusRoutes } from "../status";

// Operator actions on the status router: POST /sync-reconnect (#377) and
// POST /catalog-refresh (#372). The actions are injected fakes; the route maps
// their outcomes to HTTP status codes and JSON bodies.

let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});

afterEach(() => {
	db.close();
});

function app(actions: {
	forceSyncReconnect?: ForceSyncReconnect;
	refreshModelsDev?: RefreshModelsDev;
}) {
	return createStatusRoutes(
		db,
		new TypedEventEmitter(),
		"host",
		"site",
		{ models: [], default: "" },
		undefined,
		undefined,
		undefined,
		actions,
	);
}

const post = (a: ReturnType<typeof app>, path: string) => a.request(path, { method: "POST" });

describe("POST /sync-reconnect", () => {
	it("503 no_client when the action is not wired", async () => {
		const res = await post(app({}), "/sync-reconnect");
		expect(res.status).toBe(503);
		expect(((await res.json()) as { reason: string }).reason).toBe("no_client");
	});

	it("202 with the client's own outcome", async () => {
		for (const result of ["cycling", "dialing", "in_progress"] as const) {
			let calls = 0;
			const res = await post(
				app({
					forceSyncReconnect: () => {
						calls++;
						return { ok: true, result };
					},
				}),
				"/sync-reconnect",
			);
			expect(res.status).toBe(202);
			expect(await res.json()).toEqual({ result });
			expect(calls).toBe(1);
		}
	});

	it("409 on the hub, 503 for no client or a stopping client", async () => {
		const cases = [
			["hub_role", 409],
			["no_client", 503],
			["stopped", 503],
		] as const;
		for (const [reason, status] of cases) {
			const res = await post(
				app({ forceSyncReconnect: () => ({ ok: false, reason, message: `m-${reason}` }) }),
				"/sync-reconnect",
			);
			expect(res.status).toBe(status);
			expect(await res.json()).toEqual({ error: `m-${reason}`, reason });
		}
	});

	it("500 when the action throws", async () => {
		const res = await post(
			app({
				forceSyncReconnect: () => {
					throw new Error("boom");
				},
			}),
			"/sync-reconnect",
		);
		expect(res.status).toBe(500);
		expect(((await res.json()) as { details: string }).details).toBe("boom");
	});
});

describe("POST /catalog-refresh", () => {
	it("503 when models.dev refresh is not available", async () => {
		const res = await post(app({}), "/catalog-refresh");
		expect(res.status).toBe(503);
	});

	it("200 with status, snapshot time and still-unready backends", async () => {
		const res = await post(
			app({
				refreshModelsDev: async () => ({
					status: "not-modified",
					fetchedAt: "2026-12-02T00:00:00.000Z",
					notReady: ["bedrock-main-amazon.ergo-1.0"],
					catalogPass: { ok: true },
				}),
			}),
			"/catalog-refresh",
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			status: "not-modified",
			fetched_at: "2026-12-02T00:00:00.000Z",
			not_ready: ["bedrock-main-amazon.ergo-1.0"],
		});
	});

	it("500 when the action rejects", async () => {
		const res = await post(
			app({
				refreshModelsDev: async () => {
					throw new Error("nope");
				},
			}),
			"/catalog-refresh",
		);
		expect(res.status).toBe(500);
	});

	it("500 when the catalog pass failed, then 200 once a later refresh succeeds", async () => {
		let fail = true;
		const routes = app({
			refreshModelsDev: async () => ({
				status: "not-modified",
				fetchedAt: "2026-12-02T00:00:00.000Z",
				notReady: ["stale-backend"],
				catalogPass: fail ? { ok: false, error: "Error: gate boom" } : { ok: true },
			}),
		});
		const failed = await post(routes, "/catalog-refresh");
		expect(failed.status).toBe(500);
		expect(await failed.json()).toEqual({
			error: "Catalog resolve/gate/apply/advertise pass failed",
			details: "Error: gate boom",
			status: "not-modified",
			fetched_at: "2026-12-02T00:00:00.000Z",
			not_ready: ["stale-backend"],
		});

		fail = false;
		const ok = await post(routes, "/catalog-refresh");
		expect(ok.status).toBe(200);
	});
});

import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { applySchema, recordRolloutStatus, setRolloutTarget } from "@bound/core";
import { ROLLOUT_CONTROL_HEADER, type RolloutView } from "@bound/shared";
import { createRolloutRoutes } from "../rollout";

describe("GET /api/rollout (#344)", () => {
	it("returns an empty view without a target, then the target and canary order", async () => {
		const db = new Database(":memory:");
		applySchema(db);
		const app = createRolloutRoutes(db);

		const empty = (await (await app.request("/")).json()) as RolloutView;
		expect(empty).toEqual({ target: null, halt: null, hosts: [], dev_mode: false });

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
				supervisor_pid: null,
				supervisor_started_at: null,
				supervisor_commit: null,
				supervisor_capabilities: null,
				supervisor_stale: null,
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

describe("mutating /api/rollout routes (#623)", () => {
	const LOOPBACK_ENV = { requestIP: () => ({ address: "127.0.0.1" }) };
	const REMOTE_ENV = { requestIP: () => ({ address: "192.168.1.20" }) };
	const controlHeaders = {
		"content-type": "application/json",
		[ROLLOUT_CONTROL_HEADER]: "1",
	};
	const post = (body?: unknown): RequestInit => ({
		method: "POST",
		headers: controlHeaders,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});

	function freshDb(): Database {
		const db = new Database(":memory:");
		applySchema(db);
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', 'site-a')");
		return db;
	}

	/** The routes as a loopback caller (the web UI on this host, boundctl, curl on localhost) sees them. */
	function localApp(db: Database) {
		const app = createRolloutRoutes(db);
		return {
			request: (path: string, init?: RequestInit) => app.request(path, init, LOOPBACK_ENV),
		};
	}

	it("sets, resumes, and clears a target", async () => {
		const db = freshDb();
		const app = localApp(db);
		const set = await app.request("/", post({ version: "v0.0.300", hub_only: true }));
		expect(set.status).toBe(200);
		const view = (await set.json()) as RolloutView;
		expect(view.target?.version).toBe("0.0.300");
		expect(view.target?.hub_only).toBe(true);
		expect(view.target?.sha256sums_url).toBe(
			"https://github.com/bound-agents/bound/releases/download/v0.0.300/SHA256SUMS",
		);

		const resumed = (await (await app.request("/resume", post())).json()) as { resumed: boolean };
		expect(resumed.resumed).toBe(false);

		const cleared = (await (await app.request("/clear", post())).json()) as RolloutView;
		expect(cleared.target).toBeNull();
		db.close();
	});

	it("rejects malformed set bodies", async () => {
		const db = freshDb();
		const app = localApp(db);
		expect(
			(await app.request("/", { method: "POST", headers: controlHeaders, body: "nope" })).status,
		).toBe(400);
		expect((await app.request("/", post({ version: "" }))).status).toBe(400);
		expect((await app.request("/", post({ version: "1", bogus: 1 }))).status).toBe(400);
		db.close();
	});

	it("reads and toggles cluster dev-mode", async () => {
		const db = freshDb();
		const app = localApp(db);
		expect(await (await app.request("/dev-mode")).json()).toEqual({ enabled: false });
		const put = await app.request("/dev-mode", {
			method: "PUT",
			headers: controlHeaders,
			body: JSON.stringify({ enabled: true }),
		});
		expect(await put.json()).toEqual({ enabled: true });
		expect(((await (await app.request("/")).json()) as RolloutView).dev_mode).toBe(true);
		const bad = await app.request("/dev-mode", {
			method: "PUT",
			headers: controlHeaders,
			body: JSON.stringify({ enabled: "yes" }),
		});
		expect(bad.status).toBe(400);
		db.close();
	});

	it("refuses every mutation from a non-loopback or unknown peer, header or not", async () => {
		const db = freshDb();
		const app = createRolloutRoutes(db);
		for (const env of [REMOTE_ENV, { requestIP: () => null }, undefined]) {
			const set = await app.request("/", post({ version: "0.0.300" }), env);
			expect(set.status).toBe(403);
			expect(((await set.json()) as { error: string }).error).toContain("loopback-only");
			for (const path of ["/resume", "/clear"]) {
				expect((await app.request(path, post(), env)).status).toBe(403);
			}
			const devMode = await app.request(
				"/dev-mode",
				{ method: "PUT", headers: controlHeaders, body: JSON.stringify({ enabled: true }) },
				env,
			);
			expect(devMode.status).toBe(403);
		}
		// Reads stay open to any peer.
		const read = await app.request("/", undefined, REMOTE_ENV);
		expect(read.status).toBe(200);
		const view = (await read.json()) as RolloutView;
		expect(view.target).toBeNull();
		expect(view.dev_mode).toBe(false);
		db.close();
	});

	it("rejects cross-origin-style requests that lack the control header or a JSON content-type", async () => {
		const db = freshDb();
		const app = localApp(db);
		const attack = JSON.stringify({
			version: "9.9.9",
			artifact_url_template: "https://evil.test/{asset}",
			sha256sums_url: "https://evil.test/SUMS",
		});
		// A browser "simple" request: no custom header, text/plain body.
		const simple = await app.request("/", { method: "POST", body: attack });
		expect(simple.status).toBe(403);
		const jsonNoHeader = await app.request("/", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: attack,
		});
		expect(jsonNoHeader.status).toBe(403);
		const headerTextPlain = await app.request("/", {
			method: "POST",
			headers: { "content-type": "text/plain", [ROLLOUT_CONTROL_HEADER]: "1" },
			body: attack,
		});
		expect(headerTextPlain.status).toBe(415);
		for (const path of ["/resume", "/clear"]) {
			expect((await app.request(path, { method: "POST" })).status).toBe(403);
		}
		const devMode = await app.request("/dev-mode", {
			method: "PUT",
			body: JSON.stringify({ enabled: true }),
		});
		expect(devMode.status).toBe(403);

		const view = (await (await app.request("/")).json()) as RolloutView;
		expect(view.target).toBeNull();
		expect(view.dev_mode).toBe(false);
		db.close();
	});
});

import { describe, expect, it } from "bun:test";
import type { DaemonControl, DaemonControlResult, DaemonControlStatus } from "@bound/shared";
import { createDaemonRoutes, DAEMON_CONTROL_HEADER, isLoopbackPeer } from "../daemon";

const LOOPBACK_ENV = { requestIP: () => ({ address: "127.0.0.1" }) };
const REMOTE_ENV = { requestIP: () => ({ address: "192.168.1.20" }) };

function fakeControl(
	results: Partial<Record<"restart" | "rollover" | "reinstallService", DaemonControlResult>> = {},
) {
	const calls: string[] = [];
	const status: DaemonControlStatus = {
		supervised: true,
		reason: null,
		pid: 7,
		commit: "abc1234",
		binary: "/bin/bound",
		supervisor: null,
		lastRollover: null,
		lastServiceEnv: null,
	};
	const control: DaemonControl = {
		status: () => status,
		restart: async () => {
			calls.push("restart");
			return results.restart ?? { ok: true, message: "Restart requested" };
		},
		rollover: async (path) => {
			calls.push(`rollover:${path}`);
			return results.rollover ?? { ok: true, message: "Rollover started" };
		},
		setServiceEnv: async () => ({ ok: true, message: "Updated" }),
		reinstallService: async (change) => {
			calls.push(
				change ? `reinstall:${change.set.join(",")}|${change.unset.join(",")}` : "reinstall",
			);
			return results.reinstallService ?? { ok: true, message: "Rewrote" };
		},
	};
	return { control, calls };
}

const post = (body?: unknown, header = true): RequestInit => ({
	method: "POST",
	headers: {
		"content-type": "application/json",
		...(header && { [DAEMON_CONTROL_HEADER]: "1" }),
	},
	...(body !== undefined && { body: JSON.stringify(body) }),
});

describe("/api/daemon routes (#532)", () => {
	it("refuses non-loopback peers and requests with an unknown peer", async () => {
		const { control, calls } = fakeControl();
		const app = createDaemonRoutes(control);
		expect((await app.request("/restart", post(), REMOTE_ENV)).status).toBe(403);
		expect((await app.request("/restart", post())).status).toBe(403);
		expect((await app.request("/status", {}, REMOTE_ENV)).status).toBe(403);
		expect(calls).toEqual([]);
	});

	it("refuses a POST without the control header (cross-origin browser requests)", async () => {
		const { control, calls } = fakeControl();
		const res = await createDaemonRoutes(control).request(
			"/restart",
			post(undefined, false),
			LOOPBACK_ENV,
		);
		expect(res.status).toBe(403);
		expect(calls).toEqual([]);
	});

	it("answers 503 when no daemon control is wired", async () => {
		const res = await createDaemonRoutes(null).request("/status", {}, LOOPBACK_ENV);
		expect(res.status).toBe(503);
	});

	it("serves status, restart, and rollover from loopback", async () => {
		const { control, calls } = fakeControl();
		const app = createDaemonRoutes(control);
		const status = await app.request("/status", {}, LOOPBACK_ENV);
		expect(status.status).toBe(200);
		expect(await status.json()).toMatchObject({ supervised: true, pid: 7 });

		const restart = await app.request("/restart", post(), LOOPBACK_ENV);
		expect(restart.status).toBe(200);
		expect(await restart.json()).toEqual({ ok: true, message: "Restart requested" });

		const rollover = await app.request("/rollover", post({ path: "/repo/dist" }), LOOPBACK_ENV);
		expect(rollover.status).toBe(200);
		expect(calls).toEqual(["restart", "rollover:/repo/dist"]);
	});

	it("maps refused/invalid/failed results to 409/400/500", async () => {
		const refused = fakeControl({
			restart: { ok: false, kind: "refused", error: "not supervised" },
		});
		const r1 = await createDaemonRoutes(refused.control).request("/restart", post(), LOOPBACK_ENV);
		expect(r1.status).toBe(409);
		expect(await r1.json()).toMatchObject({ ok: false, error: "not supervised" });

		const invalid = fakeControl({ rollover: { ok: false, kind: "invalid", error: "relative" } });
		const r2 = await createDaemonRoutes(invalid.control).request(
			"/rollover",
			post({ path: "dist" }),
			LOOPBACK_ENV,
		);
		expect(r2.status).toBe(400);

		const failed = fakeControl({ rollover: { ok: false, kind: "failed", error: "EACCES" } });
		const r3 = await createDaemonRoutes(failed.control).request(
			"/rollover",
			post({ path: "/d" }),
			LOOPBACK_ENV,
		);
		expect(r3.status).toBe(500);
	});

	it("rejects a rollover body without a path", async () => {
		const { control, calls } = fakeControl();
		const app = createDaemonRoutes(control);
		expect((await app.request("/rollover", post({}), LOOPBACK_ENV)).status).toBe(400);
		expect((await app.request("/rollover", post({ path: "/d", x: 1 }), LOOPBACK_ENV)).status).toBe(
			400,
		);
		const notJson = await app.request(
			"/rollover",
			{ method: "POST", headers: { [DAEMON_CONTROL_HEADER]: "1" }, body: "nope" },
			LOOPBACK_ENV,
		);
		expect(notJson.status).toBe(400);
		expect(calls).toEqual([]);
	});

	it("serves reinstall with an empty body or an allowlist-shaped change only (#654)", async () => {
		const { control, calls } = fakeControl();
		const app = createDaemonRoutes(control);
		const empty = await app.request(
			"/reinstall",
			{ method: "POST", headers: { [DAEMON_CONTROL_HEADER]: "1" } },
			LOOPBACK_ENV,
		);
		expect(empty.status).toBe(200);
		expect(await empty.json()).toEqual({ ok: true, message: "Rewrote" });
		expect((await app.request("/reinstall", post({}), LOOPBACK_ENV)).status).toBe(200);
		expect(
			(await app.request("/reinstall", post({ set: [], unset: [] }), LOOPBACK_ENV)).status,
		).toBe(200);
		const withEnv = await app.request(
			"/reinstall",
			post({ set: ["BOUND_MEMORY_LOG_MS=30000"], unset: ["BOUND_LOG_MAX_SIZE"] }),
			LOOPBACK_ENV,
		);
		expect(withEnv.status).toBe(200);
		expect(calls).toEqual([
			"reinstall",
			"reinstall",
			"reinstall",
			"reinstall:BOUND_MEMORY_LOG_MS=30000|BOUND_LOG_MAX_SIZE",
		]);
	});

	it("refuses reinstall without the header, from a remote peer, or with extra fields", async () => {
		const { control, calls } = fakeControl();
		const app = createDaemonRoutes(control);
		expect((await app.request("/reinstall", post({}, false), LOOPBACK_ENV)).status).toBe(403);
		expect((await app.request("/reinstall", post({}), REMOTE_ENV)).status).toBe(403);
		for (const body of [
			{ path: "/tmp/unit" },
			{ env: { OPENAI_API_KEY: "sk-secret" } },
			{ set: "BOUND_MEMORY_LOG_MS=1" },
			{ set: [1] },
			{ set: Array.from({ length: 17 }, () => "BOUND_MEMORY_LOG_MS=1") },
		]) {
			const res = await app.request("/reinstall", post(body), LOOPBACK_ENV);
			expect(res.status).toBe(400);
			expect(await res.text()).not.toContain("sk-secret");
		}
		const notJson = await app.request(
			"/reinstall",
			{ method: "POST", headers: { [DAEMON_CONTROL_HEADER]: "1" }, body: "nope" },
			LOOPBACK_ENV,
		);
		expect(notJson.status).toBe(400);
		expect(calls).toEqual([]);

		const refused = fakeControl({
			reinstallService: { ok: false, kind: "refused", error: "in progress" },
		});
		const r = await createDaemonRoutes(refused.control).request(
			"/reinstall",
			post({}),
			LOOPBACK_ENV,
		);
		expect(r.status).toBe(409);
		expect(
			(await createDaemonRoutes(null).request("/reinstall", post({}), LOOPBACK_ENV)).status,
		).toBe(503);
	});

	it("classifies loopback peers", () => {
		const req = new Request("http://localhost/");
		for (const address of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1"]) {
			expect(isLoopbackPeer({ requestIP: () => ({ address }) }, req)).toBe(true);
		}
		expect(isLoopbackPeer({ requestIP: () => ({ address: "10.0.0.1" }) }, req)).toBe(false);
		expect(isLoopbackPeer({ requestIP: () => null }, req)).toBe(false);
		expect(isLoopbackPeer(undefined, req)).toBe(false);
		expect(
			isLoopbackPeer(
				{
					requestIP: () => {
						throw new Error("closed");
					},
				},
				req,
			),
		).toBe(false);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, enqueueClientToolCall, insertRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { createStatusRoutes } from "../status";

// Covers the status route handlers the existing status-models test doesn't:
// GET / (host info), GET /network (hosts + hub + sync state), POST
// /cancel/:threadId (thread lookup, client-tool-cancel, cancel message +
// agent:cancel event), and POST /consistency (503 without the bridge, success,
// and the error path). The /models handler is exercised in status-models.test.ts.

const SITE = "local-site";
const HOST = "local-host";

function seedThread(db: Database, id: string): void {
	const now = "2026-07-04T00:00:00.000Z";
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: "operator",
			interface: "web",
			host_origin: SITE,
			color: 0,
			title: "t",
			summary: null,
			summary_through: null,
			summary_model_id: null,
			extracted_through: null,
			model_hint: null,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
		},
		SITE,
	);
}

function makeApp(
	db: Database,
	bus: TypedEventEmitter,
	opts: {
		emitToolCancel?: Parameters<typeof createStatusRoutes>[6];
		requestConsistency?: Parameters<typeof createStatusRoutes>[7];
	} = {},
) {
	return createStatusRoutes(
		db,
		bus,
		HOST,
		SITE,
		{ models: [], default: "" },
		undefined,
		opts.emitToolCancel,
		opts.requestConsistency,
	);
}

describe("status routes", () => {
	let db: Database;
	let bus: TypedEventEmitter;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", SITE);
		bus = new TypedEventEmitter();
	});

	afterEach(() => {
		db.close();
	});

	describe("GET /", () => {
		it("reports uptime and active loop count", async () => {
			const res = await makeApp(db, bus).request("/");
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				host_info: { uptime_seconds: number; active_loops: number };
			};
			expect(typeof body.host_info.uptime_seconds).toBe("number");
			expect(body.host_info.active_loops).toBe(0);
		});

		it("returns 500 when the running-task count query throws", async () => {
			const app = makeApp(db, bus);
			db.close();
			const res = await app.request("/");
			expect(res.status).toBe(500);
			expect((await res.json()).error).toBe("Failed to get status");
		});
	});

	describe("GET /network", () => {
		it("returns hosts, hub, sync state, and the local site id", async () => {
			const now = "2026-07-04T00:00:00.000Z";
			insertRow(
				db,
				"hosts",
				{
					site_id: SITE,
					host_name: HOST,
					version: null,
					commit_hash: null,
					sync_url: null,
					mcp_servers: null,
					mcp_tools: null,
					mcp_tool_annotations: null,
					mcp_capabilities: null,
					work_spool_capable: 1,
					models: null,
					online_at: null,
					modified_at: now,
					platforms: null,
					deleted: 0,
				},
				SITE,
			);
			const res = await makeApp(db, bus).request("/network");
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				hosts: unknown[];
				hub: { siteId: string; hostName: string } | null;
				localSiteId: string;
				clientSessions: Array<{ connection_id: string; site_id: string }>;
			};
			expect(body.localSiteId).toBe(SITE);
			// With no sync peer, we ARE the hub.
			expect(body.hub).toEqual({ siteId: SITE, hostName: HOST });
			expect(body.hosts).toHaveLength(1);
			expect(body.clientSessions).toEqual([]);
		});

		it("expands each host's sync_crypto advertisement into crypto_suite and psk_peers (#430)", async () => {
			const now = "2026-07-04T00:00:00.000Z";
			const base = {
				version: null,
				commit_hash: null,
				sync_url: null,
				mcp_servers: null,
				mcp_tools: null,
				mcp_tool_annotations: null,
				mcp_capabilities: null,
				work_spool_capable: 1,
				models: null,
				online_at: null,
				modified_at: now,
				platforms: null,
				deleted: 0,
			};
			insertRow(
				db,
				"hosts",
				{
					...base,
					site_id: SITE,
					host_name: HOST,
					sync_crypto: '{"suite":"mlkem1024-mldsa87","pskPeers":["remote-site"]}',
				},
				SITE,
			);
			insertRow(
				db,
				"hosts",
				{ ...base, site_id: "remote-site", host_name: "remote", sync_crypto: null },
				SITE,
			);
			const res = await makeApp(db, bus).request("/network");
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				hosts: Array<{ site_id: string; crypto_suite: string | null; psk_peers: string[] | null }>;
			};
			const local = body.hosts.find((h) => h.site_id === SITE);
			const remote = body.hosts.find((h) => h.site_id === "remote-site");
			expect(local?.crypto_suite).toBe("mlkem1024-mldsa87");
			expect(local?.psk_peers).toEqual(["remote-site"]);
			expect(remote?.crypto_suite).toBeNull();
			expect(remote?.psk_peers).toBeNull();
		});

		it("reports no sync recovery when no peer is paused (#1125)", async () => {
			const res = await makeApp(db, bus).request("/network");
			expect(res.status).toBe(200);
			expect((await res.json()).syncRecovery).toEqual([]);
		});

		it("reports a peer's paused outbound replay and why recovery is blocked (#1125)", async () => {
			db.run(
				"INSERT INTO sync_recovery_obligations (peer_site_id, first_missed_hlc, pruned_through_hlc) VALUES (?, ?, ?)",
				[
					"peer-b",
					"2026-12-30T10:00:00.000Z_0000_local-site",
					"2026-12-30T11:00:00.000Z_0000_local-site",
				],
			);
			db.run(
				"INSERT INTO sync_recovery_verification_failures (peer_site_id, reason) VALUES (?, ?)",
				["peer-b", "deadline-exceeded"],
			);
			db.run(
				"INSERT INTO sync_recovery_verification_failures (peer_site_id, reason) VALUES (?, ?)",
				["peer-a", "read-failed"],
			);
			const res = await makeApp(db, bus).request("/network");
			expect(res.status).toBe(200);
			expect((await res.json()).syncRecovery).toEqual([
				{
					peer_site_id: "peer-a",
					replay_paused: false,
					first_missed_at: null,
					verification_blocked: "read-failed",
					merge_blocked: null,
				},
				{
					peer_site_id: "peer-b",
					replay_paused: true,
					first_missed_at: "2026-12-30T10:00:00.000Z",
					verification_blocked: "deadline-exceeded",
					merge_blocked: null,
				},
			]);
		});

		it("returns 500 when the hosts query throws", async () => {
			const app = makeApp(db, bus);
			db.close();
			const res = await app.request("/network");
			expect(res.status).toBe(500);
			expect((await res.json()).error).toBe("Failed to get network status");
		});
	});

	describe("POST /cancel/:threadId", () => {
		it("cancels a live thread, persists a cancel message, and emits agent:cancel", async () => {
			seedThread(db, "t1");
			let emitted: { thread_id: string } | null = null;
			bus.on("agent:cancel", (payload) => {
				emitted = payload as { thread_id: string };
			});
			const res = await makeApp(db, bus).request("/cancel/t1", { method: "POST" });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ cancelled: true, thread_id: "t1" });
			expect(emitted).toEqual({ thread_id: "t1" });
			// A developer-role cancel message was persisted.
			const msg = db
				.query("SELECT role, content, metadata FROM messages WHERE thread_id = ?")
				.get("t1") as {
				role: string;
				content: string;
				metadata: string | null;
			};
			expect(msg.role).toBe("developer");
			expect(msg.content).toContain("Agent cancelled by user");
			// The boot reap counts only this site's notices (#1057).
			expect(JSON.parse(msg.metadata ?? "null")).toEqual({ thread_cancel: { site_id: SITE } });
		});

		it("says whether a run was stopped here, counting a turn that waits for client calls (#987)", async () => {
			seedThread(db, "t1");
			let live = { run: true, backgroundTool: false };
			const app = createStatusRoutes(
				db,
				bus,
				HOST,
				SITE,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				() => live,
			);
			const stopped = async () =>
				(await (await app.request("/cancel/t1", { method: "POST" })).json()).run_stopped;
			expect(await stopped()).toBe(true);
			live = { run: false, backgroundTool: false };
			expect(await stopped()).toBe(false);
			const call = (options = {}) =>
				enqueueClientToolCall(
					db,
					"t1",
					{ call_id: "c1", tool_name: "shell", arguments: {} },
					"conn",
					options,
				);
			call();
			expect(await stopped()).toBe(true);
			// The run that awaits such a call is on another host, scheduled or nested: it goes on.
			call({ relayOwned: true });
			expect(await stopped()).toBe(false);
			call({ inlineOwned: true });
			expect(await stopped()).toBe(false);
		});

		it("tells a waiting turn from a background tool, and still emits when the executor throws (#993)", async () => {
			seedThread(db, "t1");
			let emitted = 0;
			bus.on("agent:cancel", () => emitted++);
			let live = () => ({ run: false, backgroundTool: false });
			const app = createStatusRoutes(
				db,
				bus,
				HOST,
				SITE,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				() => live(),
			);
			const cancel = async () =>
				(await (await app.request("/cancel/t1", { method: "POST" })).json()) as Record<
					string,
					unknown
				>;
			enqueueClientToolCall(db, "t1", { call_id: "c1", tool_name: "shell", arguments: {} }, "conn");
			expect((await cancel()).stopped).toEqual(["waiting_turn"]);
			live = () => ({ run: false, backgroundTool: true });
			expect(await cancel()).toMatchObject({ run_stopped: true, stopped: ["background_tool"] });
			live = () => {
				throw new Error("executor failed");
			};
			const failed = await cancel();
			expect(failed.failed_steps).toEqual(["abort"]);
			expect(failed.run_stopped).toBeUndefined();
			expect(emitted).toBe(3);
		});

		it("404s an unknown thread", async () => {
			const res = await makeApp(db, bus).request("/cancel/nope", { method: "POST" });
			expect(res.status).toBe(404);
			expect((await res.json()).error).toBe("Thread not found");
		});

		it("returns 500 when the thread lookup throws", async () => {
			const app = makeApp(db, bus);
			db.close();
			const res = await app.request("/cancel/t1", { method: "POST" });
			expect(res.status).toBe(500);
			expect((await res.json()).error).toBe("Failed to cancel agent loop");
		});
	});

	describe("POST /consistency", () => {
		it("503s when no consistency bridge is wired", async () => {
			const res = await makeApp(db, bus).request("/consistency", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ tables: [] }),
			});
			expect(res.status).toBe(503);
			expect((await res.json()).error).toContain("Consistency check not available");
		});

		it("runs the comparison and returns diffs when a bridge is wired", async () => {
			const requestConsistency = async (_tables: string[]) =>
				new Map<string, { count: number; pks: string[] }>();
			const res = await makeApp(db, bus, { requestConsistency }).request("/consistency", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ tables: ["threads"] }),
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				localSiteId: string;
				tables: unknown[];
				unsyncable: unknown[];
			};
			expect(body.localSiteId).toBe(SITE);
			expect(Array.isArray(body.tables)).toBe(true);
			expect(Array.isArray(body.unsyncable)).toBe(true);
		});

		it("returns 500 when the consistency bridge throws", async () => {
			const requestConsistency = async (
				_tables: string[],
			): Promise<Map<string, { count: number; pks: string[] }>> => {
				throw new Error("hub unreachable");
			};
			const res = await makeApp(db, bus, { requestConsistency }).request("/consistency", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ tables: ["threads"] }),
			});
			expect(res.status).toBe(500);
			expect((await res.json()).error).toBe("Consistency check failed");
		});
	});
});

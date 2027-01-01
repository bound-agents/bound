import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resolveClientSessionHost } from "@bound/agent";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler, parseClientTools } from "../websocket";

const LOCAL = "site-local";
const REMOTE = "site-remote";

class MockWebSocket {
	readyState = 1;
	messages: unknown[] = [];
	send(message: string) {
		this.messages.push(JSON.parse(message));
	}
}

const tool = (name: string) => ({
	type: "function" as const,
	function: { name, description: name, parameters: { type: "object" } },
});

let db: Database;
let handler: ReturnType<typeof createWebSocketHandler>;

function seedRemoteSession(threadId: string, tools: string): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"hosts",
		{
			site_id: REMOTE,
			host_name: "remote",
			online_at: now,
			modified_at: now,
			work_spool_capable: 0,
			deleted: 0,
		},
		REMOTE,
	);
	insertRow(
		db,
		"client_sessions",
		{
			id: `conn-r::${threadId}`,
			connection_id: "conn-r",
			thread_id: threadId,
			site_id: REMOTE,
			client_tools: tools,
			created_at: now,
			deleted: 0,
			modified_at: now,
		},
		REMOTE,
	);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	handler = createWebSocketHandler({
		eventBus: new TypedEventEmitter(),
		db,
		siteId: LOCAL,
		defaultUserId: "u",
		hostOrigin: "localhost:3000",
	});
});

afterEach(() => {
	handler.cleanup();
	db.close();
});

describe("cross-host client tool discovery", () => {
	it("returns tools synced from a remote session when no local client holds them", () => {
		seedRemoteSession("t1", JSON.stringify([tool("boundless_read")]));
		const tools = handler.registry.getClientToolsForThread("t1");
		expect([...tools.keys()]).toEqual(["boundless_read"]);
		// No local connection: calls fall through to the session-host relay.
		expect(handler.registry.getConnectionForTool("t1", "boundless_read")).toBeUndefined();
		// ...and the relay resolver targets the host whose tools were offered.
		expect(resolveClientSessionHost(db, "t1", LOCAL)?.site_id).toBe(REMOTE);
	});

	it("prefers local client tools over synced ones", () => {
		seedRemoteSession("t1", JSON.stringify([tool("remote_tool")]));
		const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
		handler.open(ws);
		handler.message(ws, JSON.stringify({ type: "thread:subscribe", thread_id: "t1" }));
		handler.message(ws, JSON.stringify({ type: "session:configure", tools: [tool("local_tool")] }));
		expect([...handler.registry.getClientToolsForThread("t1").keys()]).toEqual(["local_tool"]);
	});

	it("tolerates malformed synced JSON", () => {
		seedRemoteSession("t1", "{not json");
		expect(handler.registry.getClientToolsForThread("t1").size).toBe(0);
		expect(parseClientTools('[{"type":"function"},1]')).toEqual([]);
	});

	it("session:configure persists client_tools through the outbox", () => {
		const ws = new MockWebSocket() as unknown as ServerWebSocket<unknown>;
		handler.open(ws);
		handler.message(ws, JSON.stringify({ type: "thread:subscribe", thread_id: "t2" }));
		handler.message(ws, JSON.stringify({ type: "session:configure", tools: [tool("a")] }));
		const row = db
			.query("SELECT client_tools FROM client_sessions WHERE thread_id = 't2' AND deleted = 0")
			.get() as { client_tools: string };
		expect(parseClientTools(row.client_tools).map((d) => d.function.name)).toEqual(["a"]);
		handler.message(
			ws,
			JSON.stringify({ type: "session:configure", tools: [tool("a"), tool("b")] }),
		);
		const updated = db
			.query("SELECT client_tools FROM client_sessions WHERE thread_id = 't2' AND deleted = 0")
			.get() as { client_tools: string };
		expect(parseClientTools(updated.client_tools)).toHaveLength(2);
		const log = db
			.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'client_sessions'")
			.get() as { n: number };
		expect(log.n).toBeGreaterThanOrEqual(2);
	});
});

describe("satellite tools for a thread with no satellite of its own (#805)", () => {
	function seedThread(id: string, userId: string): void {
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: userId,
				interface: "web",
				host_origin: LOCAL,
				color: 0,
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			},
			LOCAL,
		);
	}

	function seedSatellite(threadId: string, ref: string, tools: string[], ageMs = 0): void {
		const at = new Date(Date.now() - ageMs).toISOString();
		const site = `site-${ref}`;
		insertRow(
			db,
			"hosts",
			{
				site_id: site,
				host_name: ref.split("@")[1] ?? ref,
				online_at: at,
				modified_at: at,
				work_spool_capable: 1,
				deleted: 0,
			},
			site,
		);
		insertRow(
			db,
			"client_sessions",
			{
				id: `${ref}::${threadId}`,
				connection_id: `${ref}-conn`,
				thread_id: threadId,
				site_id: site,
				client_tools: JSON.stringify(tools.map(tool)),
				satellite_ref: ref,
				created_at: at,
				modified_at: at,
				deleted: 0,
			},
			site,
		);
	}

	it("offers the user's live satellites' boundless tools and nothing else", () => {
		seedThread("web", "u");
		seedThread("tui", "u");
		seedThread("theirs", "other");
		seedSatellite("tui", "bound@MSI", ["boundless_shell", "boundless_read", "external_tool"]);
		seedSatellite("tui", "old@gone", ["boundless_edit"], 60 * 60 * 1000);
		seedSatellite("theirs", "mine@not", ["boundless_write"]);
		expect([...handler.registry.getClientToolsForThread("web").keys()]).toEqual([
			"boundless_read",
			"boundless_shell",
		]);
		// No local connection: a targeted call relays to the satellite's host.
		expect(handler.registry.getConnectionForTool("web", "boundless_read")).toBeUndefined();
	});

	it("offers nothing when the user runs no live satellite", () => {
		seedThread("web", "u");
		seedThread("theirs", "other");
		seedSatellite("theirs", "bound@MSI", ["boundless_read"]);
		expect(handler.registry.getClientToolsForThread("web").size).toBe(0);
	});

	// #1110: a system-owned connector thread advertises the batch sender's
	// satellites, matching its roster and `target` routing.
	describe("connector thread attached by the operator (#1110)", () => {
		function seedConnectorThread(senders: string[]): void {
			const now = new Date().toISOString();
			for (const [id, discord] of [
				["u", "u-discord"],
				["other", "other-discord"],
			]) {
				db.run(
					"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
					[id, id, JSON.stringify({ discord }), now, now],
				);
			}
			seedThread("dc", "system");
			db.run(
				"INSERT INTO tasks (id, type, status, trigger_spec, created_at, modified_at, deleted, thread_id, owner_user_id, allow_fallback) VALUES ('t-dc', 'event', 'pending', 'connector:event:h', ?, ?, 0, 'dc', 'system', 0)",
				[now, now],
			);
			db.run(
				"INSERT INTO connector_handles (id, server_name, event_name, event_args, delivery_mode, task_id, created_at, deleted, modified_at) VALUES ('h', 'discord', 'message.received', '{}', 'push', 't-dc', ?, 0, ?)",
				[now, now],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted, metadata) VALUES ('w', 'dc', 'developer', 'x', ?, ?, ?, 0, ?)",
				[
					now,
					now,
					LOCAL,
					JSON.stringify({
						source: "scheduler",
						connector_senders: senders.map((id) => ({ platform: "discord", id })),
					}),
				],
			);
			seedThread("tui", "u");
			seedThread("sched", "system");
			seedSatellite("tui", "GitHub@MSI", ["boundless_read"]);
			seedSatellite("sched", "bound@WIN", ["boundless_shell"]);
		}

		it("offers the mapped sender's satellite tools, not the system owner's", () => {
			seedConnectorThread(["u-discord"]);
			expect([...handler.registry.getClientToolsForThread("dc").keys()]).toEqual([
				"boundless_read",
			]);
		});

		it("offers nothing to an unmapped sender or a mixed batch", () => {
			seedConnectorThread(["guild-member"]);
			expect(handler.registry.getClientToolsForThread("dc").size).toBe(0);
			db.run("UPDATE messages SET metadata = ? WHERE id = 'w'", [
				JSON.stringify({
					source: "scheduler",
					connector_senders: [
						{ platform: "discord", id: "u-discord" },
						{ platform: "discord", id: "other-discord" },
					],
				}),
			]);
			expect(handler.registry.getClientToolsForThread("dc").size).toBe(0);
		});
	});
});

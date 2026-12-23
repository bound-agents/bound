import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resolveClientSessionHost } from "@bound/agent";
import {
	advertiseWorkspaceSession,
	applyMetricsSchema,
	applySchema,
	insertRow,
	listRemoteWorkspaceSessionsForThreads,
	setThreadWorkspaceBinding,
	softDelete,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

const LOCAL = "site-local";
const REMOTE = "site-remote";

class MockWebSocket {
	readyState = 1;
	messages: Array<Record<string, unknown>> = [];
	send(message: string) {
		this.messages.push(JSON.parse(message));
	}
	frames(type: string) {
		return this.messages.filter((m) => m.type === type);
	}
}

const tool = (name: string) => ({
	type: "function" as const,
	function: { name, description: name, parameters: { type: "object" } },
});

let db: Database;
let eventBus: TypedEventEmitter;
let handler: ReturnType<typeof createWebSocketHandler>;

function seedHost(siteId: string, hostName: string): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"hosts",
		{
			site_id: siteId,
			host_name: hostName,
			online_at: now,
			modified_at: now,
			work_spool_capable: 1,
			deleted: 0,
		},
		siteId,
	);
}

function seedThread(id: string): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: "u",
			interface: "scheduler",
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

function liveSessions(threadId: string): Array<{ connection_id: string; site_id: string }> {
	return db
		.query("SELECT connection_id, site_id FROM client_sessions WHERE thread_id = ? AND deleted = 0")
		.all(threadId) as Array<{ connection_id: string; site_id: string }>;
}

function openWorkspace(name: string, tools = [tool("boundless_read")]): MockWebSocket {
	const ws = new MockWebSocket();
	const sws = ws as unknown as ServerWebSocket<unknown>;
	handler.open(sws);
	handler.message(sws, JSON.stringify({ type: "session:configure", tools }));
	handler.message(sws, JSON.stringify({ type: "workspace:register", name }));
	return ws;
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	seedHost(LOCAL, "laptop");
	eventBus = new TypedEventEmitter();
	handler = createWebSocketHandler({
		eventBus,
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

describe("headless workspace sessions (#342)", () => {
	it("attaches a registered workspace to threads bound to its name", () => {
		seedThread("t1");
		setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
		const ws = openWorkspace("bound");

		expect(liveSessions("t1")).toHaveLength(1);
		expect(liveSessions("t1")[0]?.site_id).toBe(LOCAL);
		expect(ws.frames("workspace:thread_bound")).toEqual([
			{ type: "workspace:thread_bound", thread_id: "t1" },
		]);
		// A thread with no TUI now gets the workspace's client tools.
		expect([...handler.registry.getClientToolsForThread("t1").keys()]).toEqual(["boundless_read"]);
		expect(handler.registry.getConnectionForTool("t1", "boundless_read")).toBeDefined();
	});

	it("dispatches a bound thread's client tool call to the workspace connection", () => {
		seedThread("t1");
		setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
		const ws = openWorkspace("bound");
		eventBus.emit("client_tool_call:created", {
			threadId: "t1",
			callId: "call-1",
			entryId: "entry-1",
			toolName: "boundless_read",
			arguments: { file_path: "README.md" },
		});
		expect(ws.frames("tool:call")).toMatchObject([
			{ call_id: "call-1", thread_id: "t1", tool_name: "boundless_read" },
		]);
	});

	it("ignores bindings to other names and to other hosts", () => {
		seedThread("t1");
		seedThread("t2");
		seedThread("t3");
		setThreadWorkspaceBinding(db, "t1", "other", LOCAL);
		setThreadWorkspaceBinding(db, "t2", "bound@desktop", LOCAL);
		setThreadWorkspaceBinding(db, "t3", "bound@laptop", LOCAL);
		openWorkspace("bound");
		expect(liveSessions("t1")).toHaveLength(0);
		expect(liveSessions("t2")).toHaveLength(0);
		expect(liveSessions("t3")).toHaveLength(1);
	});

	it("picks up a binding written after registration", async () => {
		openWorkspace("bound");
		seedThread("t1");
		setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
		// The outbox announces the write; the handler coalesces a reconcile onto
		// the microtask queue.
		eventBus.emit("changelog:written", { hlc: "h", tableName: "cluster_config", siteId: LOCAL });
		expect(liveSessions("t1")).toHaveLength(0);
		await Promise.resolve();
		expect(liveSessions("t1")).toHaveLength(1);
	});

	it("detaches on unbind and on thread deletion", () => {
		seedThread("t1");
		seedThread("t2");
		setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
		setThreadWorkspaceBinding(db, "t2", "bound", LOCAL);
		const ws = openWorkspace("bound");
		expect(liveSessions("t1")).toHaveLength(1);
		expect(liveSessions("t2")).toHaveLength(1);

		setThreadWorkspaceBinding(db, "t1", null, LOCAL);
		softDelete(db, "threads", "t2", LOCAL);
		handler.reconcileWorkspaceSessions();

		expect(liveSessions("t1")).toHaveLength(0);
		expect(liveSessions("t2")).toHaveLength(0);
		expect(
			ws
				.frames("workspace:thread_unbound")
				.map((f) => f.thread_id)
				.sort(),
		).toEqual(["t1", "t2"]);
		// Unbound, t1 holds no session; it still sees the live workspace's tools
		// through the cluster roster (#805), with no connection of its own.
		expect(handler.registry.getConnectionForTool("t1", "boundless_read")).toBeUndefined();
	});

	it("defers to an interactive session holding the same satellite ref and resumes after it leaves", () => {
		seedThread("t1");
		setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
		const tui = new MockWebSocket();
		const tuiWs = tui as unknown as ServerWebSocket<unknown>;
		handler.open(tuiWs);
		handler.message(tuiWs, JSON.stringify({ type: "thread:subscribe", thread_id: "t1" }));
		handler.message(
			tuiWs,
			JSON.stringify({
				type: "session:configure",
				tools: [tool("boundless_read")],
				satellite: { name: "bound" },
			}),
		);
		const ws = openWorkspace("bound");
		expect(ws.frames("workspace:thread_bound")).toHaveLength(0);
		expect(liveSessions("t1")).toHaveLength(1);

		handler.close(tuiWs);
		handler.reconcileWorkspaceSessions();
		expect(ws.frames("workspace:thread_bound")).toHaveLength(1);
		expect(liveSessions("t1")).toHaveLength(1);
	});

	for (const order of ["subscribe-then-configure", "configure-then-subscribe"] as const) {
		it(`evicts an already-attached workspace when an interactive session attaches (${order})`, () => {
			seedThread("t1");
			setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
			const ws = openWorkspace("bound");
			const workspaceConn = handler.registry.getConnectionForTool("t1", "boundless_read");
			expect(workspaceConn).toBeDefined();

			const tui = new MockWebSocket();
			const tuiWs = tui as unknown as ServerWebSocket<unknown>;
			handler.open(tuiWs);
			const subscribe = JSON.stringify({ type: "thread:subscribe", thread_id: "t1" });
			const configure = JSON.stringify({
				type: "session:configure",
				tools: [tool("boundless_read")],
				satellite: { name: "bound" },
			});
			const frames =
				order === "subscribe-then-configure" ? [subscribe, configure] : [configure, subscribe];
			for (const frame of frames) handler.message(tuiWs, frame);

			// Tool calls now route to the terminal, not the workspace worktree.
			const tuiConn = handler.registry.getConnectionForTool("t1", "boundless_read");
			expect(tuiConn).toBeDefined();
			expect(tuiConn).not.toBe(workspaceConn);
			expect(liveSessions("t1")).toHaveLength(1);
			expect(liveSessions("t1")[0]?.connection_id).toBe(tuiConn as string);
			expect(ws.frames("session:evicted")).toMatchObject([{ thread_id: "t1" }]);
			// Eviction is not an unbind: the worker keeps the thread's worktree.
			expect(ws.frames("workspace:thread_unbound")).toHaveLength(0);

			// A reconcile while the terminal holds the thread does not reclaim it.
			handler.reconcileWorkspaceSessions();
			expect(handler.registry.getConnectionForTool("t1", "boundless_read")).toBe(tuiConn);

			handler.close(tuiWs);
			handler.reconcileWorkspaceSessions();
			expect(handler.registry.getConnectionForTool("t1", "boundless_read")).toBe(workspaceConn);
			expect(liveSessions("t1")).toHaveLength(1);
		});
	}

	it("serves a workspace and an interactive session with different refs side by side (#547)", () => {
		seedThread("t1");
		setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
		const ws = openWorkspace("bound");
		const tui = new MockWebSocket();
		const tuiWs = tui as unknown as ServerWebSocket<unknown>;
		handler.open(tuiWs);
		handler.message(tuiWs, JSON.stringify({ type: "thread:subscribe", thread_id: "t1" }));
		handler.message(
			tuiWs,
			JSON.stringify({
				type: "session:configure",
				tools: [tool("boundless_read")],
				satellite: { name: "w2-m1", cwd: "/src/w2-m1" },
			}),
		);
		expect(ws.frames("session:evicted")).toHaveLength(0);
		const refs = db
			.query(
				"SELECT satellite_ref FROM client_sessions WHERE thread_id = 't1' AND deleted = 0 ORDER BY satellite_ref",
			)
			.all() as Array<{ satellite_ref: string }>;
		expect(refs.map((r) => r.satellite_ref)).toEqual(["bound@laptop", "w2-m1@laptop"]);
		const workspaceConn = handler.registry.getConnectionForTool(
			"t1",
			"boundless_read",
			undefined,
			"bound@laptop",
		);
		const tuiConn = handler.registry.getConnectionForTool(
			"t1",
			"boundless_read",
			undefined,
			"w2-m1@laptop",
		);
		expect(workspaceConn).toBeDefined();
		expect(tuiConn).toBeDefined();
		expect(tuiConn).not.toBe(workspaceConn);

		eventBus.emit("client_tool_call:created", {
			threadId: "t1",
			callId: "c-tui",
			entryId: "e-tui",
			toolName: "boundless_read",
			arguments: { target: "w2-m1@laptop", file_path: "a" },
		});
		eventBus.emit("client_tool_call:created", {
			threadId: "t1",
			callId: "c-ws",
			entryId: "e-ws",
			toolName: "boundless_read",
			arguments: { target: "bound@laptop", file_path: "b" },
		});
		eventBus.emit("client_tool_call:created", {
			threadId: "t1",
			callId: "c-gone",
			entryId: "e-gone",
			toolName: "boundless_read",
			arguments: { target: "other@laptop", file_path: "c" },
		});
		expect(tui.frames("tool:call").map((f) => f.call_id)).toEqual(["c-tui"]);
		expect(ws.frames("tool:call").map((f) => f.call_id)).toEqual(["c-ws"]);
	});

	it("drops the session and reaps pending calls when the worker disconnects", () => {
		seedThread("t1");
		setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
		const ws = openWorkspace("bound");
		const sws = ws as unknown as ServerWebSocket<unknown>;
		expect(liveSessions("t1")).toHaveLength(1);
		handler.close(sws);
		expect(liveSessions("t1")).toHaveLength(0);
	});

	it("is reachable cross-host through the synced session row (invariant #21)", () => {
		seedThread("t1");
		setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
		openWorkspace("bound");
		// A loop host elsewhere sees this host as the thread's session host.
		expect(resolveClientSessionHost(db, "t1", REMOTE)?.site_id).toBe(LOCAL);
	});

	it("rejects an invalid workspace name", () => {
		const ws = new MockWebSocket();
		const sws = ws as unknown as ServerWebSocket<unknown>;
		handler.open(sws);
		handler.message(sws, JSON.stringify({ type: "workspace:register", name: "bad name" }));
		expect(ws.frames("error")).toHaveLength(1);
	});

	describe("cross-host workspace advertisement", () => {
		function liveAdvertisements(): Array<{ key: string; value: string }> {
			return db
				.query(
					"SELECT key, value FROM cluster_config WHERE key LIKE 'workspace_session:%' AND deleted = 0",
				)
				.all() as Array<{ key: string; value: string }>;
		}

		/** Stub the synced advertisement a workspace on REMOTE ("desktop") publishes. */
		function remoteWorkspace(name: string, tools = [tool("boundless_read")]): void {
			seedHost(REMOTE, "desktop");
			advertiseWorkspaceSession(db, {
				siteId: REMOTE,
				connectionId: "remote-conn",
				name,
				hostName: "desktop",
				clientTools: JSON.stringify(tools),
			});
		}

		it("advertises the workspace at register and withdraws it on disconnect", () => {
			const ws = openWorkspace("bound");
			const ads = liveAdvertisements();
			expect(ads).toHaveLength(1);
			expect(JSON.parse(ads[0]?.value ?? "{}")).toMatchObject({
				name: "bound",
				site_id: LOCAL,
				host_name: "laptop",
			});
			handler.close(ws as unknown as ServerWebSocket<unknown>);
			expect(liveAdvertisements()).toHaveLength(0);
		});

		it("refreshes the advertised tools when the workspace reconfigures", () => {
			const ws = openWorkspace("bound");
			const sws = ws as unknown as ServerWebSocket<unknown>;
			handler.message(
				sws,
				JSON.stringify({ type: "session:configure", tools: [tool("boundless_bash")] }),
			);
			const value = JSON.parse(liveAdvertisements()[0]?.value ?? "{}");
			expect(JSON.parse(value.client_tools)[0].function.name).toBe("boundless_bash");
		});

		it("reaps advertisements orphaned by an unclean restart", () => {
			advertiseWorkspaceSession(db, {
				siteId: LOCAL,
				connectionId: "dead-conn",
				name: "bound",
				hostName: "laptop",
				clientTools: JSON.stringify([tool("boundless_read")]),
			});
			openWorkspace("bound");
			expect(liveAdvertisements()).toHaveLength(2);
			handler.reapStaleSessions();
			expect(liveAdvertisements()).toHaveLength(1);
		});

		it("gives a remote-workspace-bound thread its tools and relay target on turn one", () => {
			// Task fired here (LOCAL); the workspace runs on REMOTE. No per-thread
			// client_sessions row exists anywhere yet.
			remoteWorkspace("bound");
			seedThread("t1");
			setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
			expect(liveSessions("t1")).toHaveLength(0);

			expect([...handler.registry.getClientToolsForThread("t1").keys()]).toEqual([
				"boundless_read",
			]);
			// No local connection serves it: the call relays to the workspace host.
			expect(handler.registry.getConnectionForTool("t1", "boundless_read")).toBeUndefined();
			expect(resolveClientSessionHost(db, "t1", LOCAL)?.site_id).toBe(REMOTE);
		});

		it("honors a host-pinned binding and skips stale or withdrawn workspace hosts", () => {
			remoteWorkspace("bound");
			seedThread("pinned");
			seedThread("other-name");
			setThreadWorkspaceBinding(db, "pinned", "bound@laptop", LOCAL);
			setThreadWorkspaceBinding(db, "other-name", "elsewhere", LOCAL);
			expect(handler.registry.getClientToolsForThread("pinned").size).toBe(0);
			expect(resolveClientSessionHost(db, "other-name", LOCAL)).toBeNull();

			seedThread("t1");
			setThreadWorkspaceBinding(db, "t1", "bound@desktop", LOCAL);
			expect(resolveClientSessionHost(db, "t1", LOCAL)?.site_id).toBe(REMOTE);

			const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
			// Heartbeat aged out (raw write: updateRow would re-stamp modified_at).
			db.run("UPDATE hosts SET modified_at = ?, online_at = ? WHERE site_id = ?", [
				stale,
				stale,
				REMOTE,
			]);
			expect(listRemoteWorkspaceSessionsForThreads(db, ["t1"], LOCAL)).toHaveLength(0);
			expect(resolveClientSessionHost(db, "t1", LOCAL)).toBeNull();
		});

		it("serves a relayed call whose binding synced in without a changelog event", () => {
			// On the workspace host, the binding arrives by sync (no
			// `changelog:written`), then the producer's relayed client_tool asks
			// for the connection before the periodic reconcile has run.
			const ws = openWorkspace("bound");
			seedThread("t1");
			setThreadWorkspaceBinding(db, "t1", "bound", REMOTE);
			expect(liveSessions("t1")).toHaveLength(0);
			expect(handler.registry.getConnectionForTool("t1", "boundless_read")).toBeDefined();
			expect(liveSessions("t1")).toHaveLength(1);
			expect(ws.frames("workspace:thread_bound")).toHaveLength(1);
		});

		it("attaches on demand for a relayed call whose binding has not synced (#421)", () => {
			const ws = openWorkspace("bound");
			seedThread("t1");
			// No workspace_binding row on this host yet: plain lookup finds nothing.
			expect(handler.registry.getConnectionForTool("t1", "boundless_read")).toBeUndefined();
			// A ref naming another workspace or another host does not attach.
			expect(
				handler.registry.getConnectionForTool("t1", "boundless_read", "other"),
			).toBeUndefined();
			expect(
				handler.registry.getConnectionForTool("t1", "boundless_read", "bound@desktop"),
			).toBeUndefined();

			const conn = handler.registry.getConnectionForTool("t1", "boundless_read", "bound@laptop");
			expect(conn).toBeDefined();
			expect(liveSessions("t1")).toEqual([{ connection_id: conn as string, site_id: LOCAL }]);
			expect(ws.frames("workspace:thread_bound")).toEqual([
				{ type: "workspace:thread_bound", thread_id: "t1" },
			]);

			// The first attempt executes: the call dispatches to the worker now.
			eventBus.emit("client_tool_call:created", {
				threadId: "t1",
				callId: "call-1",
				entryId: "entry-1",
				toolName: "boundless_read",
				arguments: { file_path: "README.md" },
			});
			expect(ws.frames("tool:call")).toMatchObject([{ call_id: "call-1", thread_id: "t1" }]);

			// Reconcile before the binding syncs holds the on-demand attach.
			handler.reconcileWorkspaceSessions();
			expect(ws.frames("workspace:thread_unbound")).toHaveLength(0);
			expect(handler.registry.getConnectionForTool("t1", "boundless_read")).toBe(conn);

			// Once the binding arrives the attach is an ordinary bound one.
			setThreadWorkspaceBinding(db, "t1", "bound", REMOTE);
			handler.reconcileWorkspaceSessions();
			expect(ws.frames("workspace:thread_bound")).toHaveLength(1);
			setThreadWorkspaceBinding(db, "t1", null, REMOTE);
			handler.reconcileWorkspaceSessions();
			expect(ws.frames("workspace:thread_unbound")).toHaveLength(1);
		});
	});
});

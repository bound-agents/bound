import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import type { MCPClient } from "@bound/agent";
import { applySchema } from "@bound/core";
import { PlatformMcpRegistry } from "@bound/platforms";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { McpEventServerSync, mcpEventsLeaderPlatform } from "../mcp-events.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;
const bus = { on() {}, off() {}, emit() {} } as unknown as TypedEventEmitter;

function fakeClient(supports: boolean): MCPClient {
	return {
		supportsEvents: () => supports,
		getSdkClient: () => undefined,
		onEventsNotification: () => () => {},
	} as unknown as MCPClient;
}

describe("McpEventServerSync (#517)", () => {
	const dbs: Database[] = [];
	afterEach(() => {
		for (const db of dbs.splice(0)) db.close();
	});

	function setup() {
		const db = new Database(":memory:");
		applySchema(db);
		dbs.push(db);
		const registry = new PlatformMcpRegistry({ db, siteId: "s1", eventBus: bus, logger });
		const elections: Array<{
			platform: string;
			started: boolean;
			stopped: boolean;
			connect: () => Promise<void>;
			disconnect: () => Promise<void>;
		}> = [];
		const sync = new McpEventServerSync({
			registry,
			db,
			siteId: "s1",
			logger,
			createElection: (connector) => {
				const e = { ...connector, started: false, stopped: false };
				elections.push(e);
				return {
					start: async () => {
						e.started = true;
						await connector.connect();
					},
					stop: () => {
						e.stopped = true;
					},
				};
			},
		});
		return { registry, sync, elections };
	}

	it("registers only event-capable clients and elects per server", async () => {
		const { registry, sync, elections } = setup();
		await sync.sync(
			new Map([
				["gh", fakeClient(true)],
				["plain", fakeClient(false)],
			]),
		);
		expect(registry.getExternalEventServerNames()).toEqual(["gh"]);
		expect(elections.map((e) => e.platform)).toEqual([mcpEventsLeaderPlatform("gh")]);
		expect(elections[0]?.started).toBe(true);
		expect(registry.isExternalEventLeader("gh")).toBe(true);
	});

	it("is idempotent and drops servers removed or replaced by a reload", async () => {
		const { registry, sync, elections } = setup();
		const gh = fakeClient(true);
		await sync.sync(new Map([["gh", gh]]));
		await sync.sync(new Map([["gh", gh]]));
		expect(elections).toHaveLength(1);

		// A reload built a fresh client: old election stops, a new one starts.
		await sync.sync(new Map([["gh", fakeClient(true)]]));
		expect(elections[0]?.stopped).toBe(true);
		expect(elections).toHaveLength(2);

		await sync.sync(new Map());
		expect(elections[1]?.stopped).toBe(true);
		expect(registry.isExternalEventServer("gh")).toBe(false);
	});

	it("stop() tears down every election", async () => {
		const { registry, sync, elections } = setup();
		await sync.sync(
			new Map([
				["a", fakeClient(true)],
				["b", fakeClient(true)],
			]),
		);
		sync.stop();
		expect(elections.every((e) => e.stopped)).toBe(true);
		expect(registry.getExternalEventServerNames()).toEqual([]);
	});

	it("disconnects leadership, logs election start failures, and tolerates default election factory", async () => {
		const { registry, sync, elections } = setup();
		await sync.sync(new Map([["gh", fakeClient(true)]]));
		await elections[0]?.disconnect();
		expect(registry.isExternalEventLeader("gh")).toBe(false);

		const db = new Database(":memory:");
		applySchema(db);
		dbs.push(db);
		const reg2 = new PlatformMcpRegistry({ db, siteId: "s2", eventBus: bus, logger });
		const failingSync = new McpEventServerSync({
			registry: reg2,
			db,
			siteId: "s2",
			logger,
			createElection: () => ({
				start: async () => {
					throw new Error("boom");
				},
				stop: () => {},
			}),
		});
		await failingSync.sync(new Map([["err", fakeClient(true)]]));
		failingSync.stop();

		// Default election factory exercises PlatformLeaderElection wiring.
		const defaultSync = new McpEventServerSync({
			registry: reg2,
			db,
			siteId: "s2",
			logger,
		});
		await defaultSync.sync(new Map([["live", fakeClient(true)]]));
		defaultSync.stop();

		// Reconcile error path (e.g. client.supportsEvents throws) is caught and logged.
		const throwingClient = {
			supportsEvents: () => {
				throw new Error("bad client");
			},
		} as unknown as MCPClient;
		await failingSync.sync(new Map([["bad", throwingClient]]));
	});

	it("clears this host's seat when an events server disappears, but not on stop() or a replaced client (R-ET59)", async () => {
		const { sync } = setup();
		const seat = (name: string) =>
			dbs[0]
				?.query("SELECT value, deleted FROM cluster_config WHERE key = ?")
				.get(`platform_leader:${mcpEventsLeaderPlatform(name)}`);
		const put = (name: string, owner: string) =>
			dbs[0]?.run(
				"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, ?, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value, deleted = 0",
				[`platform_leader:${mcpEventsLeaderPlatform(name)}`, owner, new Date().toISOString()],
			);
		await sync.sync(
			new Map([
				["gone", fakeClient(true)],
				["rivals", fakeClient(true)],
				["swapped", fakeClient(true)],
				["kept", fakeClient(true)],
			]),
		);
		put("gone", "s1");
		put("rivals", "other");
		put("swapped", "s1");
		put("kept", "s1");
		await sync.sync(new Map([["swapped", fakeClient(true)]]));
		expect(seat("gone")).toEqual({ value: "s1", deleted: 1 });
		expect(seat("kept")).toEqual({ value: "s1", deleted: 1 });
		expect(seat("rivals")).toEqual({ value: "other", deleted: 0 });
		expect(seat("swapped")).toEqual({ value: "s1", deleted: 0 });
		// Shutdown keeps the seat so a restart reclaims it.
		sync.stop();
		expect(seat("swapped")).toEqual({ value: "s1", deleted: 0 });
	});
});

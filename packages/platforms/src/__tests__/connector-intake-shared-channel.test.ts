// #843: two users subscribe to the same channel event. Each handle must get
// each event exactly once whether the hub or a spoke leads the platform, and
// detaching one subscription must leave the other delivering.

import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, softDelete } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { createConnectorHandle } from "../connector-handle.js";
import { PlatformMcpRegistry } from "../mcp-registry.js";

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const eventBus = { emit: () => {}, on: () => {}, off: () => {} } as unknown as TypedEventEmitter;

interface McpEvent {
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
	cursor: string;
}

interface Sub {
	handleId: string;
	serverName: string;
	eventName: string;
	params: Record<string, unknown>;
	deliveryMode: "push";
	taskId: string;
	threadId: string;
	buffer: McpEvent[];
	flushTimer: null;
	deduplicationSet: Set<string>;
	persistedCursor: string | null;
	stream: null;
	reconnectTimer: null;
	reconnectAttempts: number;
	rediscovered: boolean;
}

const SITE = "site-leader";

function event(id: string, seq: number): McpEvent {
	return {
		eventId: id,
		name: "message.received",
		timestamp: new Date().toISOString(),
		data: { channel_id: "shared", text: id },
		cursor: `c-${seq}`,
	};
}

for (const mode of ["hub", "spoke"] as const) {
	describe(`two subscriptions on one channel, ${mode} leading`, () => {
		let db: Database;
		let registry: PlatformMcpRegistry;

		beforeEach(() => {
			db = new Database(":memory:");
			applySchema(db);
			db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [SITE]);
			registry = new PlatformMcpRegistry({
				db,
				siteId: SITE,
				hubSiteId: mode === "spoke" ? "hub-site" : undefined,
				eventBus,
				logger,
				pollIntervalSeconds: 0.001,
			});
		});

		afterEach(async () => {
			await registry.shutdown();
			db.close();
		});

		function subscribe(owner: string): Sub {
			const taskId = `task-${owner}`;
			const handleId = createConnectorHandle(db, SITE, {
				serverName: "discord",
				eventName: "message.received",
				eventArgs: { channel_id: "shared" },
				deliveryMode: "push",
				taskId,
				ownerUserId: owner,
			});
			return {
				handleId,
				serverName: "discord",
				eventName: "message.received",
				params: { channel_id: "shared" },
				deliveryMode: "push",
				taskId,
				threadId: `thread-${owner}`,
				buffer: [],
				flushTimer: null,
				deduplicationSet: new Set(),
				persistedCursor: null,
				stream: null,
				reconnectTimer: null,
				reconnectAttempts: 0,
				rediscovered: false,
			};
		}

		function deliver(sub: Sub, events: McpEvent[]): void {
			(registry as unknown as { deliverBatch: (s: Sub, e: McpEvent[]) => void }).deliverBatch(
				sub,
				events,
			);
		}

		/** Deliveries of `eventId` that reached `sub`'s thread. */
		function deliveries(sub: Sub, eventId: string): number {
			if (mode === "hub") {
				const row = db
					.query(
						"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'connector_intake' AND ref_id = ? AND payload LIKE ?",
					)
					.get(sub.threadId, `%"text":"${eventId}"%`) as { n: number };
				return row.n;
			}
			const intake = db
				.query("SELECT payload FROM durable_work WHERE kind = 'intake'")
				.all() as Array<{ payload: string }>;
			const routed = intake.filter((r) => {
				const p = JSON.parse(r.payload) as { thread_id: string; platform_event_id: string };
				return p.thread_id === sub.threadId && p.platform_event_id === eventId;
			}).length;
			const messages = db
				.query("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND content LIKE ?")
				.get(sub.threadId, `%"text":"${eventId}"%`) as { n: number };
			expect(messages.n).toBe(routed);
			return routed;
		}

		it("delivers each event to each handle exactly once and survives a detach", () => {
			const alice = subscribe("user-alice");
			const bob = subscribe("user-bob");
			expect(alice.handleId).not.toBe(bob.handleId);

			const e1 = event("evt-1", 1);
			deliver(alice, [e1]);
			deliver(bob, [e1]);
			// A crash-replay (in-memory dedupe lost) must not duplicate either delivery.
			alice.deduplicationSet.clear();
			bob.deduplicationSet.clear();
			deliver(alice, [e1]);
			deliver(bob, [e1]);
			expect(deliveries(alice, "evt-1")).toBe(1);
			expect(deliveries(bob, "evt-1")).toBe(1);

			// Bob detaches: the registry stops his stream and tombstones the handle.
			registry.stopSubscription(bob.handleId);
			softDelete(db, "connector_handles", bob.handleId, SITE);

			deliver(alice, [event("evt-2", 2)]);
			expect(deliveries(alice, "evt-2")).toBe(1);
			expect(deliveries(bob, "evt-2")).toBe(0);
		});
	});
}

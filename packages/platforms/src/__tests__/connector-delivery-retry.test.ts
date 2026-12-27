// #1007: an event is seen only once its rows are committed, and a failed write
// is retried without losing or repeating an event.

import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { applySchema, insertDurableWork, insertRow } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import type { Client } from "@modelcontextprotocol/client";
import { createConnectorHandle, getConnectorHandle } from "../connector-handle.js";
import { EVENTS_EXTENSION_ID, SUBSCRIPTION_ID_META } from "../events-protocol.js";
import { type McpEvent, PlatformMcpRegistry } from "../mcp-registry.js";

const siteId = "site-leader";

interface Internals {
	deliverBatch(sub: unknown, events: McpEvent[], cursor?: string | null): void;
	activeSubscriptions: Map<string, { buffer: McpEvent[]; flushTimer: unknown; stream: unknown }>;
}

function event(id: number, withCursor = true): McpEvent {
	return {
		eventId: `e${id}`,
		name: "x",
		timestamp: "2026-01-01T00:00:00.000Z",
		data: { text: `event-${id}` },
		...(withCursor ? { cursor: String(id) } : {}),
	};
}

for (const relayed of [false, true]) {
	describe(`failed event writes, ${relayed ? "relayed to a hub" : "leader-local"} (#1007)`, () => {
		let db: Database;
		let registry: PlatformMcpRegistry;
		let internals: Internals;
		let handleId: string;
		let wakes: number;
		let errors: string[];
		let notify: (method: string, params: unknown) => void;
		/** Ids of the events the polled server holds. */
		let polls: number[];
		let requestedCursors: unknown[];
		let streams: number;

		beforeEach(() => {
			jest.useFakeTimers();
			db = new Database(":memory:");
			applySchema(db);
			db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
			wakes = 0;
			errors = [];
			polls = [];
			requestedCursors = [];
			streams = 0;
			registry = new PlatformMcpRegistry({
				db,
				siteId,
				...(relayed ? { hubSiteId: "hub" } : {}),
				eventBus: {
					on: () => {},
					off: () => {},
					emit: (name: string) => {
						if (name === "connector:event") wakes++;
					},
				} as unknown as TypedEventEmitter,
				logger: {
					debug: () => {},
					info: () => {},
					warn: () => {},
					error: (message: unknown) => errors.push(String(message)),
				},
				pollIntervalSeconds: 1,
				routeRelayRequest: (params) => ({
					path: "durable",
					id: params.idempotencyKey,
					inserted: insertDurableWork(db, {
						id: params.idempotencyKey,
						target_site_id: params.targetSiteId,
						kind: "intake",
						payload: params.payload,
						idempotency_key: params.idempotencyKey,
					}),
				}),
			});
			internals = registry as unknown as Internals;
			const now = new Date().toISOString();
			// New enough to forward relayed intake, so a relayed event wakes nothing here.
			insertRow(
				db,
				"hosts",
				{ site_id: "hub", host_name: "hub", version: "99.0.0", modified_at: now, deleted: 0 },
				"hub",
			);
			insertRow(
				db,
				"threads",
				{
					id: "thread",
					user_id: "u",
					interface: "mcp",
					host_origin: siteId,
					last_message_at: now,
					created_at: now,
					modified_at: now,
					deleted: 0,
				},
				siteId,
			);
			insertRow(
				db,
				"tasks",
				{
					id: "task",
					type: "event",
					status: "pending",
					trigger_spec: "connector:event:task",
					thread_id: "thread",
					created_at: now,
					modified_at: now,
					deleted: 0,
				},
				siteId,
			);
			const client = {
				getDiscoverResult: () => undefined,
				getServerCapabilities: () => ({ extensions: { [EVENTS_EXTENSION_ID]: {} } }),
				request: async (
					request: { method: string; params: { cursor: unknown } },
					_schema: unknown,
					options?: { signal?: AbortSignal },
				) => {
					requestedCursors.push(request.params.cursor);
					if (request.method === "events/poll") {
						// Replays everything after the requested cursor, as a server must.
						const after = Number(request.params.cursor ?? 0);
						const ids = polls.filter((id) => id > after);
						return {
							events: ids.map((id) => event(id, false)),
							cursor: String(ids.at(-1) ?? after),
						};
					}
					const id = ++streams;
					queueMicrotask(() =>
						notify("notifications/events/active", {
							cursor: request.params.cursor ?? "0",
							heartbeatMs: 10_000_000,
							_meta: { [SUBSCRIPTION_ID_META]: id },
						}),
					);
					return new Promise((_resolve, reject) => {
						options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
					});
				},
			};
			registry.registerExternalEventServer("server", {
				getClient: () => client as unknown as Client,
				onEventsNotification: (listener) => {
					notify = listener as typeof notify;
					return () => {};
				},
			});
		});

		afterEach(() => {
			registry.unregisterExternalEventServer("server");
			jest.useRealTimers();
			db.close();
		});

		async function subscribe(deliveryMode: "push" | "poll") {
			handleId = createConnectorHandle(db, siteId, {
				serverName: "server",
				eventName: "x",
				eventArgs: {},
				deliveryMode,
				taskId: "task",
			});
			await registry.setExternalEventLeadership("server", true);
			const sub = internals.activeSubscriptions.get(handleId);
			if (!sub) throw new Error("not subscribed");
			return sub;
		}

		/** Refuse one event's last row, or every event's. The relay row precedes the message. */
		function refuse(id?: number | string) {
			const [table, column] = relayed ? ["messages", "content"] : ["durable_work", "payload"];
			const match = id === undefined ? "%" : `%event-${id}"%`;
			db.run(
				`CREATE TRIGGER refuse BEFORE INSERT ON ${table} WHEN NEW.${column} LIKE '${match}' BEGIN SELECT RAISE(ABORT, 'refused'); END`,
			);
		}
		const accept = () => db.run("DROP TRIGGER refuse");

		function stored(): string[] {
			const sql = relayed
				? "SELECT content AS body FROM messages ORDER BY rowid"
				: "SELECT payload AS body FROM durable_work ORDER BY rowid";
			const bodies = (db.query(sql).all() as Array<{ body: string }>).map(
				(row) => (JSON.parse(row.body) as Array<{ text: string }>)[0]?.text ?? "",
			);
			expect(db.query("SELECT COUNT(*) AS n FROM durable_work").get()).toEqual({
				n: bodies.length,
			});
			return bodies;
		}
		const cursor = () => getConnectorHandle(db, handleId)?.cursor ?? null;
		const push = (...ids: number[]) => {
			for (const id of ids) pushAt(id, String(id));
		};
		/** Pushes one event whose cursor need not follow its arrival order. */
		const pushAt = (id: number, at: string) =>
			notify("notifications/events/event", {
				...event(id),
				cursor: at,
				_meta: { [SUBSCRIPTION_ID_META]: streams },
			});
		/** Fake time, in steps so that awaited requests settle between timers. */
		async function advance(ms: number) {
			for (let left = ms; left > 0; left -= 2_000) {
				jest.advanceTimersByTime(Math.min(left, 2_000));
				for (let i = 0; i < 20; i++) await Promise.resolve();
			}
		}

		it("does not mark an event as seen when its write fails", async () => {
			const sub = await subscribe("push");
			refuse();
			expect(() => internals.deliverBatch(sub, [event(1)])).toThrow("refused");
			accept();
			internals.deliverBatch(sub, [event(1)]);
			internals.deliverBatch(sub, [event(1)]);
			expect(stored()).toEqual(["event-1"]);
			expect(wakes).toBe(relayed ? 0 : 1);
		});

		it("stores an event once when deliveries overlap", async () => {
			const sub = await subscribe("push");
			internals.deliverBatch(sub, [event(1), event(1)]);
			internals.deliverBatch(sub, [event(1), event(2)]);
			expect(stored()).toEqual(["event-1", "event-2"]);
		});

		it("push: a failed flush keeps every event in order and retries", async () => {
			const sub = await subscribe("push");
			refuse();
			push(1, 2);
			await advance(2_000);
			expect(stored()).toEqual([]);
			expect(cursor()).toBe("0");
			expect(errors.join()).toContain("refused");
			push(3);
			accept();
			await advance(2_000);
			expect(stored()).toEqual(["event-1", "event-2", "event-3"]);
			expect(cursor()).toBe("3");
			expect(sub.flushTimer).toBeNull();
			expect(wakes).toBe(relayed ? 0 : 1);
			await advance(120_000);
			expect(stored()).toHaveLength(3);
		});

		it("push: a locked database ends the pass at the first event and keeps the order", async () => {
			await subscribe("push");
			let tries = 0;
			db.transaction = (() => {
				tries++;
				throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
			}) as unknown as typeof db.transaction;
			push(1, 2, 3);
			await advance(2_000);
			expect(tries).toBe(1);
			Reflect.deleteProperty(db, "transaction");
			await advance(2_000);
			expect(stored()).toEqual(["event-1", "event-2", "event-3"]);
		});

		it("push: later events pass a failing one, and the cursor waits for it", async () => {
			await subscribe("push");
			refuse(2);
			push(1, 2, 3);
			await advance(2_000);
			expect(stored()).toEqual(["event-1", "event-3"]);
			expect(cursor()).toBe("1");
			accept();
			await advance(60_000);
			expect(stored()).toEqual(["event-1", "event-3", "event-2"]);
			expect(cursor()).toBe("3");
			expect(wakes).toBe(relayed ? 0 : 2);
		});

		it("push: gives up on an event that keeps failing while others are stored", async () => {
			const sub = await subscribe("push");
			refuse(1);
			push(1);
			for (let id = 2; id < 20; id++) {
				push(id);
				await advance(60_000);
			}
			expect(stored()).toHaveLength(18);
			expect(errors.join()).toContain("giving up on event e1");
			expect(sub.buffer).toEqual([]);
			expect(cursor()).toBe("19");
		});

		it("push: keeps every event through a long outage", async () => {
			const sub = await subscribe("push");
			refuse();
			push(1, 2);
			await advance(3_600_000);
			expect(sub.buffer).toHaveLength(2);
			// The delay is bounded: at most one attempt per 30 s once it has grown.
			expect(errors.length).toBeLessThan(130);
			accept();
			await advance(30_000);
			expect(stored()).toEqual(["event-1", "event-2"]);
		});

		it("push: a full buffer closes the stream and replays from the stored cursor", async () => {
			const sub = await subscribe("push");
			refuse();
			const ids = Array.from({ length: 501 }, (_, i) => i + 1);
			push(...ids);
			expect(sub.buffer).toHaveLength(500);
			push(502);
			expect(sub.buffer).toHaveLength(500);
			accept();
			await advance(60_000);
			expect(cursor()).toBe("500");
			expect(streams).toBe(2);
			expect(requestedCursors.at(-1)).toBe("500");
			push(501, 502);
			await advance(2_000);
			expect(stored()).toEqual([...ids, 502].map((id) => `event-${id}`));
		});

		it("push: a burst larger than the buffer is stored without a reconnect", async () => {
			await subscribe("push");
			push(...Array.from({ length: 700 }, (_, i) => i + 1));
			await advance(2_000);
			expect(stored()).toHaveLength(700);
			expect(streams).toBe(1);
		});

		it("push: a full buffer with one refused event reopens the stream and gives the event up", async () => {
			const sub = await subscribe("push");
			refuse();
			const ids = Array.from({ length: 500 }, (_, i) => i + 1);
			push(...ids);
			await advance(2_000);
			push(501);
			expect(sub.buffer).toHaveLength(500);
			accept();
			refuse(1);
			await advance(60_000);
			expect(stored()).toEqual(ids.slice(1).map((id) => `event-${id}`));
			expect(sub.buffer.map((e) => e.eventId)).toEqual(["e1"]);
			// Reopened once, from the position before the refused event.
			expect(streams).toBe(2);
			expect(requestedCursors.at(-1)).toBe("0");
			expect(cursor()).toBe("0");
			push(...ids, 501);
			for (let id = 502; id < 515; id++) {
				await advance(60_000);
				push(id);
			}
			await advance(60_000);
			expect(errors.join()).toContain("giving up on event e1 ");
			expect(stored()).toEqual(Array.from({ length: 513 }, (_, i) => `event-${i + 2}`));
			expect(sub.buffer).toEqual([]);
			expect(cursor()).toBe("514");
			expect(streams).toBe(2);
		});

		it("push: the stream stays closed while a full buffer cannot be stored", async () => {
			const sub = await subscribe("push");
			refuse();
			push(...Array.from({ length: 501 }, (_, i) => i + 1));
			await advance(600_000);
			expect(sub.buffer).toHaveLength(500);
			expect(streams).toBe(1);
		});
		it("push: a nearly full buffer of refused events still makes progress, one reconnect per flush", async () => {
			const sub = await subscribe("push");
			refuse("1___");
			push(...Array.from({ length: 499 }, (_, i) => i + 1000));
			for (let id = 5000; id < 5015; id++) {
				push(id);
				await advance(60_000);
			}
			expect(stored()).toEqual(Array.from({ length: 15 }, (_, i) => `event-${i + 5000}`));
			expect(errors.filter((e) => e.includes("giving up on"))).toHaveLength(499);
			expect(sub.buffer).toEqual([]);
			expect(cursor()).toBe("5014");
			expect(streams).toBeLessThanOrEqual(11);
		});

		it("push: the stream closes as the buffer fills, so no received event is dropped", async () => {
			const sub = await subscribe("push");
			refuse();
			const ids = Array.from({ length: 499 }, (_, i) => i + 10);
			push(...ids);
			expect(sub.stream).not.toBeNull();
			push(9);
			expect(sub.stream).toBeNull();
			accept();
			await advance(60_000);
			expect(stored()).toEqual([...ids, 9].map((id) => `event-${id}`));
		});

		for (const [name, first, second] of [
			["lower", "10", "9"],
			["equal", "10", "10"],
			["opaque, sorting lower", "c9", "c10"],
		] as const) {
			it(`push: a failed event with a cursor that is ${name} is retried, not dropped`, async () => {
				const sub = await subscribe("push");
				refuse(2);
				pushAt(1, first);
				pushAt(2, second);
				await advance(2_000);
				expect(stored()).toEqual(["event-1"]);
				expect(sub.buffer).toHaveLength(1);
				expect(cursor()).toBe("0");
				await advance(60_000);
				expect(sub.buffer).toHaveLength(1);
				accept();
				await advance(60_000);
				expect(stored()).toEqual(["event-1", "event-2"]);
				expect(cursor()).toBe(second);
			});
		}

		it("push: the cursor stays below every waiting event, not only the first", async () => {
			await subscribe("push");
			db.run(
				`CREATE TRIGGER also BEFORE INSERT ON ${relayed ? "messages" : "durable_work"} WHEN NEW.${relayed ? "content" : "payload"} LIKE '%event-9"%' BEGIN SELECT RAISE(ABORT, 'refused'); END`,
			);
			refuse(12);
			push(8, 10, 12, 9);
			await advance(2_000);
			expect(stored()).toEqual(["event-8", "event-10"]);
			expect(cursor()).toBe("8");
		});

		it("push: an event at or before the stored cursor is still not accepted", async () => {
			await subscribe("push");
			push(5);
			await advance(2_000);
			push(4);
			pushAt(6, "5");
			await advance(2_000);
			expect(stored()).toEqual(["event-5"]);
			expect(cursor()).toBe("5");
		});

		it("push: a replay after a reconnect adds nothing while an event waits", async () => {
			const sub = await subscribe("push");
			refuse(1);
			push(1, 2);
			await advance(2_000);
			push(1, 2);
			expect(sub.buffer).toHaveLength(1);
			accept();
			await advance(60_000);
			expect(stored()).toEqual(["event-2", "event-1"]);
			expect(wakes).toBe(relayed ? 0 : 2);
		});

		it("poll: the stored cursor waits for a failed event while later ones are stored", async () => {
			await subscribe("poll");
			await advance(2_000);
			expect(cursor()).toBe("0");
			refuse(1);
			polls.push(1, 2);
			await advance(40_000);
			polls.push(3);
			await advance(60_000);
			expect(stored()).toEqual(["event-2", "event-3"]);
			expect(cursor()).toBe("0");
			accept();
			await advance(60_000);
			expect(stored()).toEqual(["event-2", "event-3", "event-1"]);
			expect(cursor()).toBe("3");
			expect(wakes).toBe(relayed ? 0 : 3);
		});

		it("poll: a later fault that hits every write costs no event that was never singled out", async () => {
			await subscribe("poll");
			refuse(1);
			polls.push(1, 2);
			await advance(4_000);
			expect(stored()).toEqual(["event-2"]);
			accept();
			refuse();
			polls.push(3, 4);
			await advance(3_600_000);
			expect(errors.join()).not.toMatch(/giving up on event e[34]/);
			accept();
			await advance(120_000);
			expect(stored()).toEqual(expect.arrayContaining(["event-3", "event-4"]));
			expect(cursor()).toBe("4");
		});

		it("poll: still gives up on a refused event after a restart, when the others are already stored", async () => {
			await subscribe("poll");
			refuse(1);
			await advance(2_000);
			polls.push(1, 2);
			await advance(4_000);
			expect(stored()).toEqual(["event-2"]);
			await registry.setExternalEventLeadership("server", false);
			await registry.setExternalEventLeadership("server", true);
			await advance(900_000);
			expect(errors.join()).toContain("giving up on event e1 ");
			expect(stored()).toEqual(["event-2"]);
			expect(cursor()).toBe("2");
		});

		it("poll: gives up on an event that keeps failing, so the cursor moves on", async () => {
			await subscribe("poll");
			refuse(1);
			polls.push(1, 2);
			await advance(900_000);
			expect(stored()).toEqual(["event-2"]);
			expect(errors.join()).toContain("giving up on event e1");
			expect(cursor()).toBe("2");
		});

		if (relayed) {
			it("a replay after the hub acknowledged the relay row adds no second message", async () => {
				const sub = await subscribe("push");
				internals.deliverBatch(sub, [event(1)]);
				const before = db.query("SELECT id FROM messages").all();
				db.run("DELETE FROM durable_work");
				db.run("UPDATE connector_handles SET cursor = NULL");
				registry.stopSubscription(handleId);
				await registry.setExternalEventLeadership("server", true);
				internals.deliverBatch(internals.activeSubscriptions.get(handleId), [event(1)]);
				expect(before).toHaveLength(1);
				expect(db.query("SELECT id FROM messages").all()).toEqual(before);
				expect(wakes).toBe(0);
			});
		}

		it("a failed cursor write neither repeats nor loses an event", async () => {
			await subscribe("push");
			db.run(
				"CREATE TRIGGER stuck BEFORE UPDATE ON connector_handles BEGIN SELECT RAISE(ABORT, 'stuck'); END",
			);
			push(1);
			await advance(2_000);
			expect(stored()).toEqual(["event-1"]);
			expect(wakes).toBe(relayed ? 0 : 1);
			db.run("DROP TRIGGER stuck");
			push(2);
			await advance(2_000);
			expect(stored()).toEqual(["event-1", "event-2"]);
			expect(cursor()).toBe("2");
			expect(wakes).toBe(relayed ? 0 : 2);
		});

		it("a replayed event whose row was already consumed wakes nothing", async () => {
			const first = await subscribe("push");
			internals.deliverBatch(first, [event(1)]);
			db.run("UPDATE durable_work SET claim_state = 'consumed'");
			db.run("UPDATE connector_handles SET cursor = NULL");
			registry.stopSubscription(handleId);
			await registry.setExternalEventLeadership("server", true);
			internals.deliverBatch(internals.activeSubscriptions.get(handleId), [event(1)]);
			expect(stored()).toEqual(["event-1"]);
			expect(wakes).toBe(relayed ? 0 : 1);
		});

		for (const how of ["stop", "lose leadership", "unregister", "delete the handle"] as const) {
			it(`${how} during a retry ends it and leaves the cursor for the next leader`, async () => {
				const sub = await subscribe("push");
				refuse();
				push(1);
				await advance(2_000);
				const before = errors.length;
				if (how === "stop") registry.stopSubscription(handleId);
				if (how === "lose leadership") await registry.setExternalEventLeadership("server", false);
				if (how === "unregister") registry.unregisterExternalEventServer("server");
				if (how === "delete the handle") db.run("UPDATE connector_handles SET deleted = 1");
				accept();
				await advance(120_000);
				expect(stored()).toEqual([]);
				expect(errors).toHaveLength(before);
				expect(sub.buffer).toEqual([]);
				expect(sub.flushTimer).toBeNull();
				if (how === "lose leadership") {
					await registry.setExternalEventLeadership("server", true);
					expect(requestedCursors.at(-1)).toBe("0");
					push(1);
					await advance(2_000);
					expect(stored()).toEqual(["event-1"]);
				}
			});
		}
	});
}

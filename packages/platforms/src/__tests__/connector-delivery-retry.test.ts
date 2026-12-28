// #1007: an event is seen only once its rows are committed, and a failed write
// is retried without losing or repeating an event.

import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { applySchema, insertDurableWork, insertRow, pruneConsumedDurableWork } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import type { Client } from "@modelcontextprotocol/client";
import { createConnectorHandle, getConnectorHandle } from "../connector-handle.js";
import { EVENTS_EXTENSION_ID, SUBSCRIPTION_ID_META } from "../events-protocol.js";
import { type McpEvent, PlatformMcpRegistry } from "../mcp-registry.js";

const siteId = "site-leader";

interface Internals {
	deliverBatch(sub: unknown, events: McpEvent[], cursor?: string | null): void;
	activeSubscriptions: Map<
		string,
		{
			buffer: McpEvent[];
			flushTimer: unknown;
			stream: unknown;
			deduplicationSet: Set<string>;
		}
	>;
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
		let emitted: string[];
		let notify: (method: string, params: unknown) => void;
		/** Ids of the events the polled server holds. */
		let polls: number[];
		let requestedCursors: unknown[];
		let streams: number;
		/** Events per poll response; the rest is announced with `hasMore`. */
		let pageSize: number;
		/** Poll interval the server asks for; unset leaves it to the client. */
		let nextPollMs: number | undefined;
		/** Fake seconds from the subscription to each poll. */
		let pollTimes: number[];
		let startedAt: number;
		/** Cursor of an empty poll page; unset repeats the requested one. */
		let emptyCursor: string | undefined;
		/** Ids the polled server lists whatever cursor it is asked for. */
		let listed: number[] | undefined;
		/** Answers a poll instead of the lists above. */
		let answer: (() => { ids: number[]; cursor: string | null; hasMore: boolean }) | undefined;

		beforeEach(() => {
			jest.useFakeTimers();
			db = new Database(":memory:");
			applySchema(db);
			db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
			wakes = 0;
			errors = [];
			emitted = [];
			polls = [];
			requestedCursors = [];
			streams = 0;
			pageSize = 1_000;
			nextPollMs = undefined;
			pollTimes = [];
			startedAt = Date.now();
			emptyCursor = undefined;
			listed = undefined;
			answer = undefined;
			registry = new PlatformMcpRegistry({
				db,
				siteId,
				...(relayed ? { hubSiteId: "hub" } : {}),
				eventBus: {
					on: () => {},
					off: () => {},
					emit: (name: string) => {
						emitted.push(name);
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
						pollTimes.push(Math.round((Date.now() - startedAt) / 1_000));
						if (answer) {
							const { ids, ...page } = answer();
							return { events: ids.map((id) => event(id, false)), ...page };
						}
						// Replays everything after the requested cursor, as a server must.
						const after = Number(request.params.cursor ?? 0);
						const newer = listed ?? polls.filter((id) => id > after);
						const ids = newer.slice(0, pageSize);
						return {
							events: ids.map((id) => event(id, false)),
							cursor: String(ids.at(-1) ?? emptyCursor ?? after),
							hasMore: newer.length > ids.length,
							...(nextPollMs === undefined ? {} : { nextPollMs }),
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
		/** Refuse every row that is not stored yet; a duplicate still commits. */
		function refuseNew() {
			if (relayed) return refuse();
			db.run(
				"CREATE TRIGGER refuse BEFORE INSERT ON durable_work WHEN NOT EXISTS (SELECT 1 FROM durable_work WHERE idempotency_key = NEW.idempotency_key) BEGIN SELECT RAISE(ABORT, 'refused'); END",
			);
		}
		/** Make every transaction fail as a locked database does; returns the number of tries. */
		function lock() {
			let tries = 0;
			db.transaction = (() => {
				tries++;
				throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
			}) as unknown as typeof db.transaction;
			return () => tries;
		}
		const unlock = () => Reflect.deleteProperty(db, "transaction");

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
		async function advance(ms: number, step = 2_000) {
			for (let left = ms; left > 0; left -= step) {
				jest.advanceTimersByTime(Math.min(left, step));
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

		it("poll: gives up on a refused event that is alone in its page (#1009)", async () => {
			pageSize = 1;
			await subscribe("poll");
			await advance(2_000);
			refuse(1);
			polls.push(1, 2);
			await advance(900_000);
			expect(errors.join()).toContain("giving up on event e1 ");
			expect(stored()).toEqual(["event-2"]);
			expect(cursor()).toBe("2");
		});

		it("poll: a full page with a waiting event is not requested in a tight loop (#1009)", async () => {
			pageSize = 1;
			await subscribe("poll");
			await advance(2_000);
			refuse(1);
			polls.push(1, 2);
			const before = requestedCursors.length;
			await advance(60_000);
			expect(requestedCursors.length - before).toBeLessThanOrEqual(31);
		});

		it("poll: a fault that refuses every new row costs no event, across a restart too (#1009)", async () => {
			await subscribe("poll");
			await advance(2_000);
			refuse(1);
			polls.push(1, 2);
			await advance(4_000);
			expect(stored()).toEqual(["event-2"]);
			accept();
			refuseNew();
			await registry.setExternalEventLeadership("server", false);
			await registry.setExternalEventLeadership("server", true);
			polls.push(3);
			await advance(3_600_000);
			expect(errors.join()).not.toContain("giving up");
			expect(stored()).toEqual(["event-2"]);
			expect(cursor()).toBe("0");
			accept();
			await advance(60_000);
			expect(stored()).toEqual(["event-2", "event-1", "event-3"]);
			expect(cursor()).toBe("3");
		});

		it("poll: a new event does not wait for another event's retry (#1009)", async () => {
			await subscribe("poll");
			await advance(2_000);
			refuse(1);
			polls.push(1);
			await advance(70_000);
			polls.push(2);
			await advance(4_000);
			expect(stored()).toEqual(["event-2"]);
			expect(cursor()).toBe("0");
		});

		for (const more of [false, true]) {
			const name = `a server interval of an hour, ${more ? "with" : "without"} hasMore`;

			it(`poll: a brief refusal costs seconds, not ${name} (#1009)`, async () => {
				pageSize = more ? 1 : 1_000;
				nextPollMs = 3_600_000;
				polls.push(1, 2);
				await subscribe("poll");
				refuse(1);
				await advance(2_000, 100);
				accept();
				await advance(120_000, 100);
				// Then nothing waits, and the server's interval holds again.
				expect(pollTimes).toEqual(more ? [1, 3, 3] : [1, 3]);
				expect(stored()).toEqual(more ? ["event-1", "event-2"] : ["event-2", "event-1"]);
				expect(cursor()).toBe("2");
			});

			it(`poll: a permanent refusal is retried on its own delay despite ${name} (#1009)`, async () => {
				pageSize = more ? 1 : 1_000;
				nextPollMs = 3_600_000;
				polls.push(1, 2);
				await subscribe("poll");
				refuse(1);
				await advance(1_800_000, 100);
				const retries = [1, 3, 7, 15, 31, 61, 91, 121, 151, 181];
				expect(pollTimes).toEqual(more ? [...retries, 181] : retries);
				expect(errors.join()).toContain("giving up on event e1 ");
				expect(stored()).toEqual(["event-2"]);
				expect(cursor()).toBe("2");
			});
		}

		it("poll: the server's interval stands while nothing waits (#1009)", async () => {
			nextPollMs = 600_000;
			polls.push(1);
			await subscribe("poll");
			await advance(1_300_000, 500);
			expect(pollTimes).toEqual([1, 601, 1_201]);
		});

		it("poll: a waiting event does not make a locked database be tried more often (#1009)", async () => {
			nextPollMs = 3_600_000;
			polls.push(1, 2);
			await subscribe("poll");
			refuse(1);
			await advance(2_000, 100);
			const tries = lock();
			await advance(600_000, 100);
			expect(tries()).toBeGreaterThan(3);
			expect(tries()).toBeLessThanOrEqual(15);
			unlock();
			accept();
			await advance(60_000, 100);
			expect(stored()).toEqual(["event-2", "event-1"]);
		});

		it("push: gives up on a refused event with no other traffic, and the check leaves nothing (#1009)", async () => {
			const sub = await subscribe("push");
			await advance(2_000);
			refuse(1);
			const count = (table: string) => db.query(`SELECT COUNT(*) AS n FROM ${table}`).get();
			const tables = ["durable_work", "messages", "files"];
			const before = tables.map(count);
			push(1);
			await advance(900_000);
			expect(errors.filter((e) => e.includes("giving up on event e1 "))).toHaveLength(1);
			expect(sub.buffer).toEqual([]);
			expect(cursor()).toBe("1");
			expect(tables.map(count)).toEqual(before);
			expect(
				db.query("SELECT 1 FROM change_log WHERE table_name IN ('files', 'messages')").all(),
			).toEqual([]);
			expect(emitted.filter((name) => name !== "connector:handle_synced")).toEqual([]);
		});

		describe("trial write with an image (#1009)", () => {
			const pushImage = () =>
				notify("notifications/events/event", {
					...event(1),
					data: {
						text: "event-1",
						image: {
							type: "image",
							source: { type: "base64", media_type: "image/png", data: "AA==" },
						},
					},
					_meta: { [SUBSCRIPTION_ID_META]: streams },
				});

			it("leaves no row, file, emitted event or seen mark", async () => {
				const sub = await subscribe("push");
				await advance(2_000);
				refuse(1);
				const tables = ["durable_work", "messages", "files"];
				const counts = () =>
					tables.map((table) => db.query(`SELECT COUNT(*) AS n FROM ${table}`).get());
				const before = counts();
				pushImage();
				await advance(900_000);
				expect(errors.filter((e) => e.includes("giving up on event e1 "))).toHaveLength(1);
				expect(counts()).toEqual(before);
				expect(
					db.query("SELECT 1 FROM change_log WHERE table_name IN ('files', 'messages')").all(),
				).toEqual([]);
				expect(emitted.filter((name) => name !== "connector:handle_synced")).toEqual([]);
				expect([...sub.deduplicationSet]).toEqual(["e1"]);
			});

			it("writes a file, so a fault in `files` costs no event", async () => {
				await subscribe("push");
				db.run(
					"CREATE TRIGGER refuse BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'refused'); END",
				);
				pushImage();
				await advance(900_000);
				expect(errors.join()).not.toContain("giving up");
				accept();
				await advance(30_000);
				expect(stored()).toEqual(["event-1"]);
				expect(db.query("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 1 });
			});
		});

		/** Runs `then` right after the first trial write was rolled back. */
		function afterTrial(then: () => void) {
			const target = registry as unknown as { canStoreEvents: (...args: unknown[]) => boolean };
			const original = target.canStoreEvents.bind(registry);
			target.canStoreEvents = (...args) => {
				const writable = original(...args);
				target.canStoreEvents = original;
				then();
				return writable;
			};
		}

		for (const mode of ["push", "poll"] as const) {
			it(`${mode}: a fault that ends just before the trial write costs no event (#1009)`, async () => {
				await subscribe(mode);
				await advance(2_000);
				refuse(1);
				afterTrial(accept);
				if (mode === "push") push(1, 2);
				else polls.push(1, 2);
				await advance(900_000);
				expect(errors.join()).not.toContain("giving up");
				expect(stored()).toEqual(["event-2", "event-1"]);
				expect(cursor()).toBe("2");
				expect(wakes).toBe(relayed ? 0 : 2);
			});

			it(`${mode}: a database that locks after the trial write costs no event (#1009)`, async () => {
				await subscribe(mode);
				await advance(2_000);
				refuse();
				// Only the trial event can be written.
				let tries = () => 0;
				if (mode === "push") push(1, 2);
				else polls.push(1, 2);
				await advance(2_000);
				accept();
				refuse("_");
				afterTrial(() => {
					tries = lock();
				});
				await advance(240_000);
				expect(errors.join()).not.toContain("giving up");
				expect(tries()).toBeGreaterThan(1);
				expect(tries()).toBeLessThanOrEqual(8);
				unlock();
				accept();
				await advance(60_000);
				expect(stored()).toEqual(["event-1", "event-2"]);
				expect(cursor()).toBe("2");
			});
		}

		it("push: a retry that falls due during a burst leaves the cursor to the timed flush (#1009)", async () => {
			await subscribe("push");
			refuse(1);
			push(1);
			await advance(3_000, 1_000);
			push(...Array.from({ length: 499 }, (_, i) => i + 2));
			expect(stored()).toHaveLength(499);
			accept();
			await advance(1_000);
			expect(cursor()).toBe("0");
			pushAt(600, "3");
			await advance(1_000);
			expect(stored().slice(-2)).toEqual(["event-1", "event-600"]);
			push(601);
			await advance(2_000);
			expect(cursor()).toBe("601");
		});

		it("push: a new event does not wait for another event's retry (#1009)", async () => {
			const sub = await subscribe("push");
			refuse(1);
			push(1);
			await advance(64_000);
			push(2);
			await advance(2_000);
			expect(stored()).toEqual(["event-2"]);
			expect(cursor()).toBe("0");
			// Traffic does not use up the waiting event's attempts.
			for (let id = 3; id < 15; id++) {
				push(id);
				await advance(2_000);
			}
			expect(stored()).toHaveLength(13);
			expect(sub.buffer.map((e) => e.eventId)).toEqual(["e1"]);
			accept();
			await advance(30_000);
			expect(stored().at(-1)).toBe("event-1");
			expect(cursor()).toBe("14");
		});

		it("push: healthy traffic beside a waiting event does not close the stream (#1009)", async () => {
			const sub = await subscribe("push");
			refuse(1);
			push(1);
			await advance(64_000);
			push(...Array.from({ length: 1_200 }, (_, i) => i + 2));
			expect(sub.stream).not.toBeNull();
			await advance(2_000);
			expect(stored()).toHaveLength(1_200);
			expect(streams).toBe(1);
			expect(cursor()).toBe("0");
		});

		it("push: events held by a fault that has ended go before a newer one (#1009)", async () => {
			await subscribe("push");
			refuse();
			push(1, 2);
			await advance(64_000);
			accept();
			push(3);
			await advance(2_000);
			expect(stored()).toEqual(["event-1", "event-2", "event-3"]);
			expect(cursor()).toBe("3");
		});

		it("push: new events do not make a locked database be tried more often (#1009)", async () => {
			await subscribe("push");
			refuse(1);
			push(1);
			await advance(2_000);
			const tries = lock();
			for (let id = 2; id < 62; id++) {
				push(id);
				await advance(2_000);
			}
			expect(tries()).toBeGreaterThan(3);
			expect(tries()).toBeLessThanOrEqual(9);
			unlock();
			await advance(30_000);
			expect(stored()).toEqual(Array.from({ length: 60 }, (_, i) => `event-${i + 2}`));
		});

		it("push: a short lock costs a new event 2 s, not a waiting event's delay (#1009)", async () => {
			await subscribe("push");
			refuse(1);
			push(1);
			await advance(64_000);
			lock();
			push(2);
			await advance(2_000);
			unlock();
			await advance(2_000);
			expect(stored()).toEqual(["event-2"]);
		});

		it("push: a burst over the buffer keeps events with equal or lower cursors (#1009)", async () => {
			await subscribe("push");
			push(...Array.from({ length: 500 }, (_, i) => i + 1));
			pushAt(501, "3");
			pushAt(502, "500");
			expect(cursor()).toBe("0");
			await advance(2_000);
			expect(stored()).toEqual(Array.from({ length: 502 }, (_, i) => `event-${i + 1}`));
			expect(cursor()).toBe("500");
			expect(streams).toBe(1);
		});

		/** No waiting event may be at or below the stored cursor, or a restart would lose it. */
		function expectNonePassed(sub: { buffer: McpEvent[] }) {
			const at = Number(cursor() ?? 0);
			expect(sub.buffer.filter((e) => Number(e.cursor) <= at)).toEqual([]);
		}

		it("push: repeated refusals beside steady traffic hold the cursor for minutes at most (#1011)", async () => {
			const sub = await subscribe("push");
			// One event a second, and every hundredth can never be stored.
			refuse("%00");
			let lag = 0;
			for (let id = 1; id <= 2_000; id++) {
				push(id);
				await advance(1_000);
				expectNonePassed(sub);
				lag = Math.max(lag, id - Number(cursor()));
			}
			// Ten attempts at most 30 s apart, and two flushes.
			expect(lag).toBeLessThanOrEqual(305);
			expect(sub.buffer.length).toBeGreaterThan(0);

			// A restart asks for minutes of events, and what was waiting is among them.
			const waiting = sub.buffer.map((e) => Number(e.cursor));
			await registry.setExternalEventLeadership("server", false);
			await registry.setExternalEventLeadership("server", true);
			const from = Number(requestedCursors.at(-1));
			expect(from).toBeGreaterThanOrEqual(1_695);
			expect(from).toBeLessThan(Math.min(...waiting));
			push(...Array.from({ length: 2_000 - from }, (_, i) => from + 1 + i));
			await advance(900_000);
			const good = Array.from({ length: 2_000 }, (_, i) => i + 1).filter((id) => id % 100 !== 0);
			expect(stored()).toEqual(good.map((id) => `event-${id}`));
			expect(cursor()).toBe("2000");
		});

		it("push: giving up on an event moves the cursor up to the next waiting one (#1011)", async () => {
			const sub = await subscribe("push");
			refuse("_0");
			push(10, 11, 12);
			await advance(100_000);
			push(13);
			await advance(4_000);
			push(20, 21);
			await advance(4_000);
			expect(cursor()).toBe("0");
			await advance(100_000);
			expect(errors.join()).toContain("giving up on event e10 ");
			expect(sub.buffer.map((e) => e.eventId)).toEqual(["e20"]);
			expect(cursor()).toBe("13");
			accept();
			await advance(30_000);
			expect(stored().at(-1)).toBe("event-20");
			expect(cursor()).toBe("21");
		});

		it("push: a refusal right after a burst does not hold the cursor before the burst (#1011)", async () => {
			const sub = await subscribe("push");
			refuse(501);
			push(...Array.from({ length: 501 }, (_, i) => i + 1));
			expect(cursor()).toBe("0");
			await advance(2_000);
			expect(sub.buffer.map((e) => e.eventId)).toEqual(["e501"]);
			expect(cursor()).toBe("500");
		});

		it("push: a waiting event with a lower cursor holds back what was stored before it (#1011)", async () => {
			const sub = await subscribe("push");
			refuse("_0");
			push(10, 30, 31);
			await advance(100_000);
			push(20);
			await advance(110_000);
			// 10 and 30 are given up on and 31 is stored, but 20 still waits.
			expect(sub.buffer.map((e) => e.eventId)).toEqual(["e20"]);
			expectNonePassed(sub);
			accept();
			await advance(30_000);
			expect(stored()).toEqual(["event-31", "event-20"]);
		});

		it("push: no waiting event is passed when cursors do not follow arrival order (#1011)", async () => {
			const sub = await subscribe("push");
			refuse("%7");
			const accepted: number[] = [];
			let seed = 1011;
			for (let n = 1; n <= 1_500; n++) {
				seed = (seed * 48_271) % 2_147_483_647;
				const at = Math.max(1, n + (seed % 9) - 4);
				if (at > Number(cursor())) accepted.push(n);
				pushAt(n, String(at));
				await advance(1_000 * (1 + (seed % 3)), 1_000);
				expectNonePassed(sub);
			}
			expect(Number(cursor())).toBeGreaterThan(1_100);
			await advance(900_000);
			expect(sub.buffer).toEqual([]);
			const good = accepted.filter((id) => id % 10 !== 7).map((id) => `event-${id}`);
			expect(stored()).toEqual(good);
			const lost = accepted.filter((id) => id % 10 === 7);
			expect(errors.filter((e) => e.includes("giving up on"))).toHaveLength(lost.length);
		});

		it("poll: repeated refusals beside steady traffic hold the cursor for minutes at most (#1011)", async () => {
			await subscribe("poll");
			await advance(2_000);
			refuse("%0");
			// An event every ten seconds, and every tenth can never be stored.
			let lag = 0;
			for (let id = 1; id <= 300; id++) {
				polls.push(id);
				await advance(10_000);
				const at = Number(cursor());
				lag = Math.max(lag, id - at);
				// Everything up to the cursor is stored or was given up on.
				const settled = stored().length + errors.filter((e) => e.includes("giving up on")).length;
				expect(settled).toBeGreaterThanOrEqual(at);
				if (at >= 10) {
					expect(errors.join()).toContain(`giving up on event e${Math.floor(at / 10) * 10} `);
				}
			}
			expect(lag).toBeLessThanOrEqual(35);
			await advance(900_000);
			expect(stored()).toHaveLength(270);
			expect(cursor()).toBe("300");
		});

		it("poll: a refused event listed before known ones is never passed (#1011)", async () => {
			const sub = await subscribe("poll");
			await advance(2_000);
			refuse("_0");
			polls.push(10, 30);
			await advance(100_000);
			// The server now lists 20, which the position after 30 would skip.
			polls.splice(1, 0, 20);
			await advance(110_000);
			expect(errors.join()).toContain("giving up on event e10 ");
			expect(sub.deduplicationSet.has("e20")).toBe(false);
			expect(cursor()).toBe("0");
			accept();
			await advance(60_000);
			expect(stored()).toEqual(["event-20"]);
			expect(cursor()).toBe("30");
		});

		for (const change of [false, true]) {
			it(`poll: a page that omits the last known event drops the older positions${change ? ", also across a leadership change" : ""} (#1011)`, async () => {
				const sub = await subscribe("poll");
				await advance(2_000);
				refuse("_0");
				polls.push(10, 25);
				await advance(4_000);
				polls.push(30, 31);
				await advance(4_000);
				polls = [10];
				await advance(90_000);
				// The position after 25 would skip 20.
				polls = [10, 20];
				await advance(110_000);
				expect(errors.join()).toContain("giving up on event e10 ");
				expect(sub.deduplicationSet.has("e20")).toBe(false);
				expect(cursor()).toBe("0");
				if (change) {
					await registry.setExternalEventLeadership("server", false);
					await registry.setExternalEventLeadership("server", true);
				}
				accept();
				await advance(60_000);
				expect(stored()).toContain("event-20");
				expect(cursor()).toBe("20");
			});
		}

		it("poll: a waiting event that moves before a known one is never passed (#1011)", async () => {
			const sub = await subscribe("poll");
			await advance(2_000);
			refuse("_0");
			polls.push(10, 25);
			await advance(100_000);
			polls = [10, 25, 20];
			await advance(4_000);
			// Nothing is new and nothing is missing, but the position after 25 now covers 20.
			polls = [10, 20, 25];
			await advance(106_000);
			expect(errors.join()).toContain("giving up on event e10 ");
			expect(sub.deduplicationSet.has("e20")).toBe(false);
			expect(cursor()).toBe("0");
			accept();
			await advance(60_000);
			expect(stored()).toEqual(["event-25", "event-20"]);
		});

		it("poll: waiting events the server no longer lists stay few and are each settled (#1011, #1023)", async () => {
			const sub = await subscribe("poll");
			refuse("%00");
			const page = (...ids: number[]) => ids.map((id) => event(id, false));
			for (let id = 1; id <= 1_100; id++) {
				// Each page lists one more refused event, and none of the earlier ones.
				expect(() => internals.deliverBatch(sub, page(id * 100), String(id))).toThrow();
			}
			const state = sub as unknown as { trail: unknown[]; eventFailures: Map<string, number> };
			expect(sub.buffer).toHaveLength(9);
			expect(state.eventFailures.size).toBe(9);
			expect(state.trail.length).toBeLessThanOrEqual(27);
			expect(givenUp()).toBe(1_091);
			expect(cursor()).toBeNull();
			accept();
			internals.deliverBatch(sub, page(200_000), "2000");
			expect(stored()).toHaveLength(10);
			expect(state.trail).toEqual([]);
			expect(cursor()).toBe("2000");
		});

		it("push: a lower cursor stored behind a waiting event does not move the position back (#1011)", async () => {
			const sub = await subscribe("push");
			refuse("_0");
			push(12, 20, 9);
			await advance(100_000);
			expect(cursor()).toBe("12");
			push(30);
			await advance(110_000);
			expect(sub.buffer.map((e) => e.eventId)).toEqual(["e30"]);
			expect(cursor()).toBe("20");
		});

		it("push: opaque cursors keep their arrival order (#1011)", async () => {
			const sub = await subscribe("push");
			refuse("_0");
			pushAt(12, "m");
			pushAt(20, "t");
			pushAt(9, "k");
			await advance(100_000);
			expect(cursor()).toBe("m");
			pushAt(30, "x");
			await advance(110_000);
			expect(sub.buffer.map((e) => e.eventId)).toEqual(["e30"]);
			expect(cursor()).toBe("k");
		});

		it("poll: an empty page that moves the cursor is not undone by an older position (#1011)", async () => {
			await subscribe("poll");
			await advance(2_000);
			refuse("_0");
			polls.push(1, 2);
			await advance(4_000);
			polls.push(10);
			await advance(4_000);
			polls.push(11);
			await advance(40_000);
			expect(cursor()).toBe("2");
			// The server drops its history and answers with a newer position.
			polls.length = 0;
			emptyCursor = "15";
			await advance(40_000);
			expect(cursor()).toBe("2");
			await advance(260_000);
			expect(givenUp()).toBe(1);
			expect(cursor()).toBe("15");
			// It lists the old events once more, and a new one is refused.
			accept();
			refuse(20);
			listed = [10, 11, 20];
			await advance(40_000);
			expect(stored()).toEqual(["event-1", "event-2", "event-11"]);
			expect(cursor()).toBe("15");
		});

		it("push: the kept positions stay few however long an event waits (#1011)", async () => {
			const sub = await subscribe("push");
			refuse(1);
			push(1);
			for (let id = 2; id <= 80; id++) {
				push(id);
				await advance(2_000);
			}
			expect(sub.buffer.map((e) => e.eventId)).toEqual(["e1"]);
			expect((sub as unknown as { trail: unknown[] }).trail.length).toBeLessThanOrEqual(3);
			accept();
			await advance(30_000);
			expect((sub as unknown as { trail: unknown[] }).trail).toEqual([]);
			expect(cursor()).toBe("80");
		});

		it("poll: a waiting event that one page leaves out is not passed (#1011)", async () => {
			await subscribe("poll");
			await advance(2_000);
			refuse("_0");
			polls.push(10, 11);
			await advance(4_000);
			// Treating 10 as settled would move the cursor to the position after 11.
			polls = [11, 20, 21];
			await advance(40_000);
			expect(stored()).toEqual(["event-11", "event-21"]);
			expect(cursor()).toBe("0");
			polls.unshift(10);
			accept();
			await advance(60_000);
			expect(stored()).toEqual(["event-11", "event-21", "event-10", "event-20"]);
			expect(cursor()).toBe("21");
		});

		it("poll: a refused event in a shorter page is not passed by an older position (#1011)", async () => {
			const sub = await subscribe("poll");
			await advance(2_000);
			refuse("_0");
			polls.push(10, 31);
			await advance(100_000);
			// The page now ends before 31, so only 20 shows that the position is too far.
			pageSize = 2;
			polls.splice(1, 0, 20);
			await advance(110_000);
			expect(errors.join()).toContain("giving up on event e10 ");
			expect(sub.deduplicationSet.has("e20")).toBe(false);
			expect(cursor()).toBe("0");
			accept();
			await advance(60_000);
			expect(stored()).toEqual(["event-31", "event-20"]);
			expect(cursor()).toBe("31");
		});

		const givenUp = () => errors.filter((e) => e.includes("giving up on event ")).length;

		for (const more of [false, true]) {
			it(`poll: a page with more refused events than are remembered is left behind once${more ? ", with more pages after it" : ""} (#1011)`, async () => {
				await subscribe("poll");
				await advance(2_000);
				refuse("%");
				pageSize = 1_001;
				polls = Array.from({ length: more ? 1_003 : 1_001 }, (_, i) => i + 1);
				await advance(100_000);
				expect(givenUp()).toBe(0);
				expect(cursor()).toBe("0");
				await advance(200_000);
				expect(cursor()).toBe("1001");
				expect(givenUp()).toBe(1_001);
				accept();
				polls.push(1_004);
				await advance(60_000);
				expect(stored()).toEqual(
					more ? ["event-1002", "event-1003", "event-1004"] : ["event-1004"],
				);
				expect(cursor()).toBe("1004");
			});
		}

		it("poll: a page above the limit is not tried again when its cursor cannot be written (#1011)", async () => {
			const sub = await subscribe("poll");
			await advance(2_000);
			refuse("%");
			db.run(
				"CREATE TRIGGER stuck BEFORE UPDATE ON connector_handles BEGIN SELECT RAISE(ABORT, 'stuck'); END",
			);
			pageSize = 1_001;
			polls = Array.from({ length: 1_001 }, (_, i) => i + 1);
			await advance(300_000);
			expect(givenUp()).toBe(1_001);
			expect(cursor()).toBe("0");
			db.run("DROP TRIGGER stuck");
			await advance(120_000);
			expect(cursor()).toBe("1001");
			expect(givenUp()).toBe(1_001);
			expect(sub.deduplicationSet.size).toBe(500);
		});

		it("poll: above the limit, a waiting event that one page leaves out is not passed (#1011)", async () => {
			const sub = await subscribe("poll");
			await advance(2_000);
			refuse("%");
			const page = Array.from({ length: 600 }, (_, i) => event(i + 1, false));
			// The last event joins later, so it still waits when the others are given up on.
			for (let i = 0; i < 10; i++) {
				const all = i > 1 && i < 9;
				const part = all ? page : page.slice(0, -1);
				expect(() => internals.deliverBatch(sub, part, all ? "600" : "599")).toThrow();
			}
			expect(givenUp()).toBe(599);
			// 600 joined after this position, so it is not passed.
			expect(cursor()).toBe("599");
			expect(() => internals.deliverBatch(sub, page, "600")).toThrow();
			expect(cursor()).not.toBe("600");
			accept();
			internals.deliverBatch(sub, page, "600");
			expect(stored()).toEqual(["event-600"]);
			expect(givenUp()).toBe(599);
			expect(cursor()).toBe("600");
		});

		it("poll: the ids of a page are kept while an event it does not list waits (#1011, #1023)", async () => {
			const sub = await subscribe("poll");
			await advance(2_000);
			refuse(5_000);
			expect(() => internals.deliverBatch(sub, [event(5_000, false)], "1")).toThrow();
			const page = Array.from({ length: 600 }, (_, i) => event(i + 1, false));
			expect(() => internals.deliverBatch(sub, page, "600")).toThrow();
			expect(cursor()).toBe("0");
			expect(sub.deduplicationSet.size).toBe(600);
			accept();
			internals.deliverBatch(sub, page, "600");
			expect(stored()).toHaveLength(601);
			expect(cursor()).toBe("600");
			expect(sub.deduplicationSet.size).toBe(500);
		});

		for (const bulk of [false, true]) {
			it(`poll: no listed event is passed, whatever the pages look like${bulk ? ", above the limit" : ""} (#1011)`, async () => {
				let seed = 1011;
				const random = (n: number) => {
					seed = (seed * 48271) % 2147483647;
					return seed % n;
				};
				const violations: string[] = [];
				let moves = 0;
				await subscribe("poll");
				await advance(2_000);
				refuse(bulk ? "%" : "%0");
				let log = Array.from({ length: bulk ? 600 : 0 }, (_, i) => i + 1);
				let nextId = log.length + 1;
				const pages: number[][] = [];
				let before = cursor();
				let locked = false;
				let full = false;
				let eased = !bulk;
				// Events that must not be passed, with the page that listed them first.
				const open = new Map<number, number>();
				const done = new Set<number>();
				let errorsRead = 0;
				const first = 1_000;
				const check = () => {
					for (const text of stored()) done.add(Number(text.slice(6)));
					for (; errorsRead < errors.length; errorsRead++) {
						const id = /giving up on event e(\d+) /.exec(errors[errorsRead] ?? "")?.[1];
						if (id) done.add(Number(id));
					}
					for (const id of open.keys()) if (done.has(id)) open.delete(id);
					const sub = internals.activeSubscriptions.get(handleId);
					full ||= (sub?.buffer.length ?? 0) > 500;
					const page = pages.at(-1) ?? [];
					const now = cursor();
					if (now === before) return;
					before = now;
					moves++;
					const at = Number(now) - first;
					for (const [id, listedAt] of open) {
						if (listedAt <= at) violations.push(`${now} passed ${id}`);
					}
					const end = page.lastIndexOf(pages[at]?.at(-1) ?? -1);
					for (const id of page.slice(0, Math.max(end, 0))) {
						if (!done.has(id)) violations.push(`${now} covers ${id}`);
					}
				};
				answer = () => {
					if (locked) unlock();
					check();
					// Once the first 600 are given up on, only some of the new events are refused.
					if (!eased && givenUp() >= 600) {
						eased = true;
						accept();
						refuse("%0");
					}
					locked = random(12) === 0;
					if (locked) lock();
					if (random(3) === 0) log.push(nextId++);
					// Every other stretch of pages is in order and complete, so the cursor must recover.
					const calm = Math.floor(pages.length / 200) % 2 === 1;
					if (!calm && random(60) === 0) log = log.slice(random(log.length + 1));
					let ids = [...log];
					if (random(30) === 0) ids = [];
					if (!calm && random(8) === 0) ids = ids.filter(() => random(4) > 0);
					if (!calm && random(10) === 0) ids.sort(() => random(3) - 1);
					if (!calm && random(10) === 0) ids = ids.concat(ids.slice(random(ids.length + 1)));
					const cut = !calm && random(10) === 0;
					if (cut) ids = ids.slice(0, random(ids.length + 1));
					const page = pages.push(ids) - 1;
					for (const id of ids) if (!open.has(id)) open.set(id, page);
					return { ids, cursor: String(first + page), hasMore: cut };
				};
				await advance(7_200_000);
				if (locked) unlock();
				check();
				expect(violations).toEqual([]);
				expect(moves).toBeGreaterThan(20);
				expect(givenUp()).toBeGreaterThan(0);
				expect(full).toBe(bulk);
			});
		}

		it("poll: an empty page keeps the positions between waiting events (#1023)", async () => {
			await subscribe("poll");
			await advance(2_000);
			refuse("_0");
			polls.push(10, 11);
			await advance(100_000);
			polls.push(20);
			await advance(4_000);
			listed = [];
			await advance(4_000);
			listed = undefined;
			await advance(102_000);
			expect(givenUp()).toBe(1);
			expect(cursor()).toBe("11");
		});

		it("poll: a refused event the server stops listing is given up on and logged as lost (#1023)", async () => {
			await subscribe("poll");
			await advance(2_000);
			refuse("_0");
			polls.push(10, 11);
			await advance(4_000);
			polls = [11];
			await advance(300_000);
			expect(errors.join()).toContain("giving up on event e10 ");
			expect(givenUp()).toBe(1);
			expect(cursor()).toBe("11");
		});

		it("poll: a delisted refused event is stored once the fault ends (#1023)", async () => {
			await subscribe("poll");
			await advance(2_000);
			refuse("_0");
			polls.push(10, 11);
			await advance(4_000);
			polls = [11];
			await advance(20_000);
			accept();
			await advance(60_000);
			expect(stored()).toEqual(["event-11", "event-10"]);
			expect(givenUp()).toBe(0);
			expect(cursor()).toBe("11");
		});

		it("poll: an empty page does not lose a waiting event (#1023)", async () => {
			await subscribe("poll");
			await advance(2_000);
			refuse("_0");
			polls.push(10);
			await advance(4_000);
			polls = [];
			emptyCursor = "15";
			await advance(20_000);
			// A restart now would ask for the event again.
			expect(cursor()).toBe("0");
			accept();
			await advance(60_000);
			expect(stored()).toEqual(["event-10"]);
			expect(cursor()).toBe("15");
		});

		it("poll: one page that omits a waiting event neither loses it nor restarts its attempts (#1023)", async () => {
			const sub = await subscribe("poll");
			await advance(2_000);
			refuse(1);
			const page = [event(1, false), event(2, false)];
			for (let i = 0; i < 5; i++) {
				expect(() => internals.deliverBatch(sub, page, "2")).toThrow();
			}
			expect(() => internals.deliverBatch(sub, [event(2, false)], "2")).toThrow();
			for (let i = 0; i < 3; i++) {
				expect(() => internals.deliverBatch(sub, page, "2")).toThrow();
			}
			expect(givenUp()).toBe(0);
			expect(cursor()).toBe("0");
			expect(() => internals.deliverBatch(sub, page, "2")).toThrow();
			expect(givenUp()).toBe(1);
			internals.deliverBatch(sub, page, "2");
			expect(givenUp()).toBe(1);
			expect(cursor()).toBe("2");
		});

		for (const count of [501, 1_001, 1_500]) {
			for (const more of [false, true]) {
				it(`poll: ${count} refused events that are delisted together are each given up on once${more ? ", with more pages" : ""} (#1023)`, async () => {
					const sub = await subscribe("poll");
					await advance(2_000);
					refuse("%");
					db.run(
						"CREATE TRIGGER stuck BEFORE UPDATE ON connector_handles BEGIN SELECT RAISE(ABORT, 'stuck'); END",
					);
					pageSize = count;
					polls = Array.from({ length: count + (more ? 2 : 0) }, (_, i) => i + 1);
					await advance(4_000);
					const requests = pollTimes.length;
					polls = more ? [count + 1, count + 2] : [];
					await advance(60_000);
					expect(sub.buffer.length).toBeLessThanOrEqual(count + 2);
					// The buffer is full, so at most the page that showed the loss was requested.
					expect(pollTimes.length - requests).toBeLessThanOrEqual(1);
					await advance(540_000);
					expect(givenUp()).toBe(count + (more ? 2 : 0));
					expect(cursor()).toBe("0");
					db.run("DROP TRIGGER stuck");
					accept();
					polls.push(2_000);
					await advance(120_000);
					expect(stored()).toEqual(["event-2000"]);
					expect(cursor()).toBe("2000");
					expect(givenUp()).toBe(count + (more ? 2 : 0));
					expect(sub.buffer).toEqual([]);
				});
			}
		}

		it("poll: without a stored cursor, a delisted event does not make later ones be missed (#1023)", async () => {
			const sub = await subscribe("poll");
			refuse(1);
			expect(() => internals.deliverBatch(sub, [event(1, false)], "1")).toThrow();
			expect(cursor()).toBeNull();
			expect(() => internals.deliverBatch(sub, [event(2, false)], "2")).toThrow();
			expect(cursor()).toBe("2");
			accept();
			internals.deliverBatch(sub, [event(3, false)], "3");
			expect(stored()).toEqual(["event-2", "event-1", "event-3"]);
			expect(cursor()).toBe("3");
		});

		const dropped = () => errors.filter((e) => e.includes("dropping waiting event "));

		for (const how of ["stop", "lose leadership", "unregister", "delete the handle"] as const) {
			it(`poll: ${how} logs each delisted waiting event once, and no listed one (#1026)`, async () => {
				const sub = await subscribe("poll");
				await advance(2_000);
				refuse("_0");
				polls.push(10, 11, 20, 30);
				await advance(4_000);
				polls = [11, 30];
				await advance(4_000);
				expect(sub.buffer.map((e) => e.eventId)).toEqual(["e10", "e20", "e30"]);
				if (how === "stop") registry.stopSubscription(handleId);
				if (how === "lose leadership") await registry.setExternalEventLeadership("server", false);
				if (how === "unregister") registry.unregisterExternalEventServer("server");
				if (how === "delete the handle") db.run("UPDATE connector_handles SET deleted = 1");
				await advance(120_000);
				expect(dropped()).toHaveLength(2);
				registry.stopSubscription(handleId);
				expect(dropped()).toHaveLength(2);
				expect(dropped()[0]).toContain("event e10 ");
				expect(dropped()[1]).toContain("event e20 ");
				expect(dropped().join()).not.toContain("event-");
				expect(sub.buffer).toEqual([]);
			});
		}

		it("poll: a listed event is not logged as dropped after a pass that requested nothing (#1026)", async () => {
			const sub = await subscribe("poll");
			await advance(2_000);
			refuse();
			polls = Array.from({ length: 501 }, (_, i) => i + 1);
			await advance(4_000);
			polls = [600];
			await advance(8_000);
			const requests = pollTimes.length;
			await advance(20_000);
			expect(pollTimes).toHaveLength(requests);
			expect(sub.buffer).toHaveLength(502);
			registry.stopSubscription(handleId);
			expect(dropped()).toHaveLength(501);
			expect(dropped().join()).not.toContain("event e600 ");
		});

		it("poll: without a stored cursor, a listed waiting event is logged as dropped too (#1026)", async () => {
			answer = () => ({ ids: [1, 2], cursor: null, hasMore: false });
			await subscribe("poll");
			refuse(1);
			await advance(2_000);
			expect(cursor()).toBeNull();
			registry.stopSubscription(handleId);
			expect(dropped()).toHaveLength(1);
			expect(dropped()[0]).toContain("event e1 ");
		});

		it("push: a stop logs only the waiting events that have no cursor (#1026)", async () => {
			await subscribe("push");
			refuse();
			push(1);
			notify("notifications/events/event", {
				...event(2, false),
				_meta: { [SUBSCRIPTION_ID_META]: streams },
			});
			await advance(2_000);
			registry.stopSubscription(handleId);
			expect(dropped()).toHaveLength(1);
			expect(dropped()[0]).toContain("event e2 ");
		});

		// States the limit in web-and-discord.md: the local fence is pruned after an hour. The
		// relayed message keeps its id and date, and the hub does not answer one that old.
		it("poll: after a hold of over an hour, a new leader repeats only local events (#1026)", async () => {
			await subscribe("poll");
			await advance(2_000);
			refuse(1);
			polls.push(1, 2);
			await advance(4_000);
			const storedAt = new Date().toISOString();
			db.run("UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?", [storedAt]);
			const message = db.query("SELECT id, created_at FROM messages").all();
			accept();
			// Every write fails, the trial too, so nothing is given up on.
			refuse();
			await advance(3_700_000);
			expect(cursor()).toBe("0");
			const cutoff = new Date(Date.now() - 3_600_000).toISOString();
			expect(pruneConsumedDurableWork(db, cutoff)).toBe(1);
			await registry.setExternalEventLeadership("server", false);
			accept();
			const wakesBefore = wakes;
			await registry.setExternalEventLeadership("server", true);
			await advance(4_000);
			expect(cursor()).toBe("2");
			expect(wakes - wakesBefore).toBe(relayed ? 0 : 1);
			const rows = db.query("SELECT payload FROM durable_work").all();
			expect(rows).toHaveLength(2);
			if (relayed) {
				expect(message).toHaveLength(1);
				expect(db.query("SELECT id, created_at FROM messages").all()).toHaveLength(2);
				expect(db.query("SELECT id, created_at FROM messages").all()).toContainEqual(message[0]);
			}
		});

		it("poll: a large page without a cursor is not delivered again when it repeats (#1026)", async () => {
			const sub = await subscribe("poll");
			await advance(2_000);
			let ids = Array.from({ length: 600 }, (_, i) => i + 1);
			answer = () => ({ ids, cursor: null, hasMore: false });
			await advance(4_000);
			expect(stored()).toHaveLength(600);
			const wakesBefore = wakes;
			// Consumed rows are pruned after an hour, and relay rows once the hub has them.
			db.run("DELETE FROM durable_work");
			await advance(60_000);
			expect(db.query("SELECT COUNT(*) AS n FROM durable_work").get()).toEqual({ n: 0 });
			expect(wakes).toBe(wakesBefore);
			// The ids stay bounded although no cursor ever comes.
			for (let page = 1; page <= 5; page++) {
				ids = ids.map((id) => id + 600);
				await advance(10_000);
				expect(sub.deduplicationSet.has(`e${ids[599]}`)).toBe(true);
				expect(sub.deduplicationSet.size).toBeLessThanOrEqual(1_100);
			}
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

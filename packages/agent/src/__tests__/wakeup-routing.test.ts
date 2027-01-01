import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applyMetricsSchema,
	applySchema,
	beginDurableWorkTransfer,
	classifyExternalWake,
	deadLetterExpiredDurableWork,
	insertDurableWork,
	publishConnectedPeers,
	queueExternalWake,
	readExternalWakeSend,
	recordTurn,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { WsTransport, type WsTransportConfig } from "@bound/sync";
import type { NotifyWakeupPayload } from "../wakeup-routing";
import {
	deliverNotificationWakeup,
	rerouteStrandedNotifyWakeups,
	routeNotificationWakeup,
} from "../wakeup-routing";

/**
 * Wakeup routing (#91 regression under unified delegation): the local dispatch spool is
 * local-only, so a notify/introspect wakeup enqueued on host A runs a loop on
 * host A even when the thread's live boundless session (and typically its
 * active loop) is on host B — two hosts, two loops, one thread, no cross-host
 * lock. The router sends the WAKEUP to the session host over the relay
 * (kind "notify_wakeup") instead of delegating the loop, so exactly one host
 * ever wakes the thread. No live remote session → current local behavior.
 */

function insertHost(db: Database, siteId: string, hostName: string, modifiedAt: string) {
	db.prepare(
		"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, 0, 1)",
	).run(siteId, hostName, modifiedAt, modifiedAt);
}

function insertSession(db: Database, threadId: string, siteId: string) {
	const now = new Date().toISOString();
	db.prepare(
		"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, deleted, modified_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
	).run(`conn-${siteId}::${threadId}`, `conn-${siteId}`, threadId, siteId, now, now);
}

/** The hub's published set of connected peers (#1042), written as a peer would receive it. */
function insertConnectedPeers(
	db: Database,
	hubSiteId: string,
	peers: string[],
	at = new Date().toISOString(),
) {
	const until = Object.fromEntries(
		peers.map((p) => [p, new Date(Date.parse(at) + 5 * 60_000).toISOString()]),
	);
	db.prepare(
		"INSERT OR REPLACE INTO cluster_config (key, value, modified_at, deleted) VALUES ('sync.connected_peers', ?, ?, 0)",
	).run(JSON.stringify({ hub: hubSiteId, at, until }), at);
}

function getDispatchRows(db: Database, threadId: string): Array<{ event_payload: string }> {
	return db
		.prepare(
			"SELECT json_extract(payload, '$.event_payload') AS event_payload FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
		)
		.all(threadId) as Array<{ event_payload: string }>;
}

// Post-N+1 the relay path is durable-only: routeNotificationWakeup writes a
// peer-targeted durable_work row (kind "notify_wakeup") that transfers to the
// session host. The legacy relay_outbox is gone; assertions read durable_work.
function getOutboxRows(db: Database): Array<{
	kind: string;
	target_site_id: string;
	payload: string;
	idempotency_key: string | null;
}> {
	return db
		.prepare(
			"SELECT kind, target_site_id, payload, idempotency_key FROM durable_work WHERE kind = 'notify_wakeup'",
		)
		.all() as Array<{
		kind: string;
		target_site_id: string;
		payload: string;
		idempotency_key: string | null;
	}>;
}

describe("routeNotificationWakeup", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	let notifyEvents: Array<{ thread_id: string }>;
	const localSite = "local-site";
	const threadId = "thread-1";
	const payload = { type: "proactive", content: "hello", source_thread: null };

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		eventBus = new TypedEventEmitter();
		notifyEvents = [];
		eventBus.on("notify:enqueued", (e: { thread_id: string }) => notifyEvents.push(e));
	});

	afterEach(() => {
		db.close();
	});

	it("enqueues locally when the thread has no client session", () => {
		const result = routeNotificationWakeup(db, eventBus, localSite, threadId, payload);
		expect(result.delivery).toBe("local");
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
		expect(getOutboxRows(db)).toHaveLength(0);
		expect(notifyEvents).toEqual([{ thread_id: threadId }]);
	});

	it("enqueues locally when the live session is on THIS host", () => {
		insertHost(db, localSite, "local-host", new Date().toISOString());
		insertSession(db, threadId, localSite);
		const result = routeNotificationWakeup(db, eventBus, localSite, threadId, payload);
		expect(result.delivery).toBe("local");
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
		expect(getOutboxRows(db)).toHaveLength(0);
	});

	it("relays the wakeup to a live remote session host instead of enqueueing locally", () => {
		insertHost(db, "remote-site", "remote-host", new Date().toISOString());
		insertSession(db, threadId, "remote-site");

		const result = routeNotificationWakeup(db, eventBus, localSite, threadId, payload);

		expect(result.delivery).toBe("relayed");
		expect(result.targetHostName).toBe("remote-host");
		// The whole point: NO local loop wakeup.
		expect(getDispatchRows(db, threadId)).toHaveLength(0);
		expect(notifyEvents).toHaveLength(0);

		const outbox = getOutboxRows(db);
		expect(outbox).toHaveLength(1);
		expect(outbox[0]?.kind).toBe("notify_wakeup");
		expect(outbox[0]?.target_site_id).toBe("remote-site");
		const shipped = JSON.parse(outbox[0]?.payload ?? "{}") as {
			thread_id: string;
			payload: Record<string, unknown>;
		};
		expect(shipped.thread_id).toBe(threadId);
		expect(shipped.payload).toEqual(payload);
	});

	it("uses one sender-derived key through relay and receiver dispatch fences", () => {
		insertHost(db, "remote-site", "remote-host", new Date().toISOString());
		insertSession(db, threadId, "remote-site");
		const identifiedPayload = { ...payload, notification_id: "notification-1" };
		routeNotificationWakeup(db, eventBus, localSite, threadId, identifiedPayload);
		const [outbox] = getOutboxRows(db);
		expect(outbox?.idempotency_key).toBe("notify:notification-1");
		const wire = JSON.parse(outbox?.payload ?? "{}") as NotifyWakeupPayload;
		deliverNotificationWakeup(db, eventBus, wire);
		deliverNotificationWakeup(db, eventBus, wire);
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
	});

	it("delivers identical notifications with distinct producer IDs while fencing redelivery", () => {
		insertHost(db, "remote-site", "remote-host", new Date().toISOString());
		insertSession(db, threadId, "remote-site");
		const firstId = randomUUID();
		const secondId = randomUUID();
		const firstPayload = { ...payload, notification_id: firstId };
		const secondPayload = { ...payload, notification_id: secondId };

		routeNotificationWakeup(db, eventBus, localSite, threadId, firstPayload);
		routeNotificationWakeup(db, eventBus, localSite, threadId, secondPayload);

		const outbox = getOutboxRows(db);
		expect(outbox).toHaveLength(2);
		expect(outbox.map((row) => row.idempotency_key).sort()).toEqual(
			[`notify:${firstId}`, `notify:${secondId}`].sort(),
		);
		expect(outbox.every((row) => row.idempotency_key !== null)).toBe(true);

		const wirePayloads = outbox.map((row) => JSON.parse(row.payload) as NotifyWakeupPayload);
		for (const wirePayload of wirePayloads) {
			deliverNotificationWakeup(db, eventBus, wirePayload);
		}
		expect(getDispatchRows(db, threadId)).toHaveLength(2);

		const [redeliveryPayload] = wirePayloads;
		if (!redeliveryPayload) throw new Error("expected a relay payload to redeliver");
		deliverNotificationWakeup(db, eventBus, redeliveryPayload);
		expect(getDispatchRows(db, threadId)).toHaveLength(2);
	});

	it("falls back to local when the remote session host is stale", () => {
		const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
		insertHost(db, "remote-site", "remote-host", stale);
		insertSession(db, threadId, "remote-site");

		const result = routeNotificationWakeup(db, eventBus, localSite, threadId, payload);
		expect(result.delivery).toBe("local");
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
		expect(getOutboxRows(db)).toHaveLength(0);
	});
});

/**
 * #818: a web or platform thread has no client session, so the session check
 * alone let a notify run on host B enqueue on B and start a second loop while
 * the thread's loop was live on host A. The loop host is the site that
 * recorded the thread's latest turn.
 */
describe("routeNotificationWakeup to the thread's loop host", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	const localSite = "local-site";
	const threadId = "thread-818";
	const payload = { type: "proactive", content: "hello", source_thread: null };

	function turnOn(siteId: string, createdAt = new Date().toISOString()) {
		recordTurn(
			db,
			{ thread_id: threadId, model_id: "m", tokens_in: 1, tokens_out: 1, created_at: createdAt },
			siteId,
		);
	}

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		eventBus = new TypedEventEmitter();
	});

	afterEach(() => {
		db.close();
	});

	it("relays to the live remote host that recorded the latest turn", () => {
		insertHost(db, "loop-site", "loop-host", new Date().toISOString());
		turnOn(localSite, new Date(Date.now() - 60_000).toISOString());
		turnOn("loop-site");

		const result = routeNotificationWakeup(db, eventBus, localSite, threadId, payload);

		expect(result).toMatchObject({ delivery: "relayed", targetSiteId: "loop-site" });
		expect(getDispatchRows(db, threadId)).toHaveLength(0);
		expect(getOutboxRows(db).map((r) => r.target_site_id)).toEqual(["loop-site"]);
	});

	it("enqueues locally when this host recorded the latest turn", () => {
		insertHost(db, "loop-site", "loop-host", new Date().toISOString());
		turnOn("loop-site", new Date(Date.now() - 60_000).toISOString());
		turnOn(localSite);

		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
			"local",
		);
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
	});

	it("enqueues locally when the loop host is stale", () => {
		insertHost(db, "loop-site", "loop-host", new Date(Date.now() - 60 * 60_000).toISOString());
		turnOn("loop-site");

		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
			"local",
		);
		expect(getOutboxRows(db)).toHaveLength(0);
	});

	it("a session on this host wins over a remote loop host", () => {
		insertHost(db, localSite, "local-host", new Date().toISOString());
		insertHost(db, "loop-site", "loop-host", new Date().toISOString());
		insertSession(db, threadId, localSite);
		turnOn("loop-site");

		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
			"local",
		);
	});
});

/**
 * #1094: a scheduled run's loop lives on the host that claimed its task, while the
 * thread's client session can be on another host. A notify routed to the session host
 * started a second loop there beside the running one.
 */
describe("routeNotificationWakeup to a running task's claim host (#1094)", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	const localSite = "local-site";
	const threadId = "thread-1094";
	const payload = { type: "proactive", content: "hello", source_thread: null };

	function runningTask(claimedBy: string, status = "running") {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO tasks (id, type, status, trigger_spec, thread_id, claimed_by, heartbeat_at,
			  created_at, modified_at, deleted, allow_fallback)
			 VALUES (?, 'deferred', ?, '{}', ?, ?, ?, ?, ?, 0, 0)`,
		).run(randomUUID(), status, threadId, claimedBy, now, now, now);
	}

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		eventBus = new TypedEventEmitter();
		insertHost(db, "session-site", "session-host", new Date().toISOString());
		insertSession(db, threadId, "session-site");
	});

	afterEach(() => {
		db.close();
	});

	it("relays to the live host running the task, not the session host", () => {
		insertHost(db, "run-site", "run-host", new Date().toISOString());
		runningTask("run-site");

		const result = routeNotificationWakeup(db, eventBus, localSite, threadId, payload);

		expect(result).toMatchObject({ delivery: "relayed", targetSiteId: "run-site" });
		expect(getOutboxRows(db).map((r) => r.target_site_id)).toEqual(["run-site"]);
	});

	it("enqueues locally when this host runs the task, although the session is remote", () => {
		runningTask(localSite);

		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
			"local",
		);
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
		expect(getOutboxRows(db)).toHaveLength(0);
	});

	it("falls back to the session host when the task's host is gone", () => {
		insertHost(db, "run-site", "run-host", new Date(Date.now() - 60 * 60_000).toISOString());
		runningTask("run-site");

		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload)).toMatchObject({
			delivery: "relayed",
			targetSiteId: "session-site",
		});
	});

	it("ignores a task that is no longer running", () => {
		insertHost(db, "run-site", "run-host", new Date().toISOString());
		runningTask("run-site", "completed");

		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload)).toMatchObject({
			delivery: "relayed",
			targetSiteId: "session-site",
		});
	});
});

/**
 * Step 9 (R-ET74): a wakeup for a thread whose external message turn may be running on
 * its route host goes there first, before every other rule. Without such a record every
 * rule gives today's answer.
 */
describe("routeNotificationWakeup to a running external turn's route host (R-ET74)", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	const localSite = "local-site";
	const threadId = "thread-et74";
	const payload = { type: "proactive", content: "hello", source_thread: null };

	function sendRecord(
		state: string,
		opts: { kind?: string; route?: string | null; createdAt?: string } = {},
	) {
		const now = opts.createdAt ?? new Date().toISOString();
		db.prepare(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, route_site_id, created_at, modified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			randomUUID(),
			threadId,
			opts.kind ?? "message",
			opts.kind && opts.kind !== "message" ? "owner-1" : null,
			state,
			opts.route === undefined ? "route-site" : opts.route,
			now,
			now,
		);
	}

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		eventBus = new TypedEventEmitter();
		insertHost(db, localSite, "local-host", new Date().toISOString());
		insertHost(db, "route-site", "route-host", new Date().toISOString());
		// A session on this host: today's rule 2 would enqueue locally.
		insertSession(db, threadId, localSite);
	});

	afterEach(() => {
		db.close();
	});

	for (const state of ["accepted", "uncertain"]) {
		it(`relays to the route host of a ${state} message turn before the session rule`, () => {
			sendRecord(state);
			const result = routeNotificationWakeup(db, eventBus, localSite, threadId, payload);
			expect(result).toMatchObject({ delivery: "relayed", targetSiteId: "route-site" });
			expect(getDispatchRows(db, threadId)).toHaveLength(0);
			expect(getOutboxRows(db).map((r) => r.target_site_id)).toEqual(["route-site"]);
		});
	}

	// R-ET81: a `sending` wake may still be refused and redirected, so its notification
	// stays with this host's own run instead of starting a turn on the route host.
	for (const state of [
		"sending",
		"queued",
		"result_received",
		"refused",
		"withdrawn",
		"stopped",
		"interrupted",
	]) {
		it(`keeps today's answer for a ${state} message record`, () => {
			sendRecord(state);
			expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
				"local",
			);
			expect(getOutboxRows(db)).toHaveLength(0);
		});
	}

	it("keeps today's answer for a task or aux record", () => {
		sendRecord("accepted", { kind: "task" });
		sendRecord("accepted", { kind: "aux" });
		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
			"local",
		);
	});

	it("keeps today's answer when the route host is this host or has no route", () => {
		sendRecord("accepted", { route: localSite });
		sendRecord("accepted", { route: null });
		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
			"local",
		);
	});

	it("falls through to today's rules when the route host is not live", () => {
		db.prepare("UPDATE hosts SET modified_at = ?, online_at = ? WHERE site_id = 'route-site'").run(
			new Date(Date.now() - 60 * 60_000).toISOString(),
			new Date(Date.now() - 60 * 60_000).toISOString(),
		);
		sendRecord("accepted");
		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
			"local",
		);
	});

	it("another thread's running turn does not move this thread's wakeup", () => {
		sendRecord("accepted");
		expect(routeNotificationWakeup(db, eventBus, localSite, "other-thread", payload).delivery).toBe(
			"local",
		);
	});

	it("a newest record without a route host does not hide an older live one", () => {
		sendRecord("accepted", { createdAt: "2027-01-01T00:00:00.000Z" });
		sendRecord("accepted", { route: null, createdAt: "2027-01-01T00:00:01.000Z" });
		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload)).toMatchObject({
			delivery: "relayed",
			targetSiteId: "route-site",
		});
	});

	it("the newest of two unsettled message records wins", () => {
		insertHost(db, "older-route-site", "older-route-host", new Date().toISOString());
		sendRecord("uncertain", { route: "older-route-site", createdAt: "2027-01-01T00:00:00.000Z" });
		sendRecord("accepted", { createdAt: "2027-01-01T00:00:01.000Z" });
		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload)).toMatchObject({
			delivery: "relayed",
			targetSiteId: "route-site",
		});
	});

	it("wins over a live client session on a third host", () => {
		insertHost(db, "session-site", "session-host", new Date().toISOString());
		insertSession(db, threadId, "session-site");
		sendRecord("accepted");
		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload)).toMatchObject({
			delivery: "relayed",
			targetSiteId: "route-site",
		});
	});

	it("looks the record up through the partial message-thread index", () => {
		const plan = db
			.prepare(
				`EXPLAIN QUERY PLAN SELECT route_site_id FROM external_wake_sends
				 WHERE thread_id = ? AND turn_kind = 'message'
				   AND state IN ('sending', 'accepted', 'uncertain') AND route_site_id IS NOT NULL
				 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
			)
			.all(threadId) as Array<{ detail: string }>;
		expect(plan.map((p) => p.detail).join("\n")).toContain(
			"idx_external_wake_sends_message_thread",
		);
	});
});

describe("routeNotificationWakeup without the metrics schema", () => {
	it("enqueues locally when the database has no turns table", () => {
		const bare = new Database(":memory:");
		try {
			applySchema(bare);
			const bus = new TypedEventEmitter();
			const result = routeNotificationWakeup(bare, bus, "local-site", "thread-818", {
				type: "proactive",
				content: "hello",
				source_thread: null,
			});
			expect(result.delivery).toBe("local");
			expect(getDispatchRows(bare, "thread-818")).toHaveLength(1);
		} finally {
			bare.close();
		}
	});

	it("enqueues locally when the database has no external_wake_sends table", () => {
		const bare = new Database(":memory:");
		try {
			applySchema(bare);
			applyMetricsSchema(bare);
			bare.run("DROP TABLE external_wake_sends");
			const result = routeNotificationWakeup(bare, new TypedEventEmitter(), "local-site", "t-1", {
				type: "proactive",
				content: "hello",
				source_thread: null,
			});
			expect(result.delivery).toBe("local");
			expect(getDispatchRows(bare, "t-1")).toHaveLength(1);
		} finally {
			bare.close();
		}
	});

	it("does not swallow any other error reading the send records", () => {
		const bare = new Database(":memory:");
		try {
			applySchema(bare);
			applyMetricsSchema(bare);
			bare.run("DROP TABLE external_wake_sends");
			bare.run("CREATE TABLE external_wake_sends (wake_id TEXT PRIMARY KEY, thread_id TEXT)");
			expect(() =>
				routeNotificationWakeup(bare, new TypedEventEmitter(), "local-site", "t-1", {
					type: "proactive",
				}),
			).toThrow(/no such column/);
			expect(getDispatchRows(bare, "t-1")).toHaveLength(0);
		} finally {
			bare.close();
		}
	});
});

describe("rerouteStrandedNotifyWakeups", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	const localSite = "local-site";
	const threadId = "thread-818";

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		eventBus = new TypedEventEmitter();
		insertHost(db, "loop-site", "loop-host", new Date().toISOString());
		recordTurn(
			db,
			{
				thread_id: threadId,
				model_id: "m",
				tokens_in: 1,
				tokens_out: 1,
				created_at: new Date().toISOString(),
			},
			"loop-site",
		);
		const routed = routeNotificationWakeup(db, eventBus, localSite, threadId, {
			type: "proactive",
			content: "hello",
			source_thread: null,
			notification_id: "n-1",
		});
		expect(routed.delivery).toBe("relayed");
	});

	afterEach(() => {
		db.close();
	});

	const claimState = () =>
		(
			db.prepare("SELECT claim_state FROM durable_work WHERE kind = 'notify_wakeup'").get() as {
				claim_state: string;
			}
		).claim_state;

	const lastError = () =>
		(
			db.prepare("SELECT last_error FROM durable_work WHERE kind = 'notify_wakeup'").get() as {
				last_error: string | null;
			}
		).last_error;

	it("leaves a wakeup bound for a live host alone", () => {
		expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite)).toBe(0);
		expect(claimState()).toBe("pending");
		expect(getDispatchRows(db, threadId)).toHaveLength(0);
	});

	it.each(["pending", "transferring"])(
		"delivers a %s wakeup locally once its target host goes stale, exactly once",
		(state) => {
			db.prepare("UPDATE durable_work SET claim_state = ? WHERE kind = 'notify_wakeup'").run(state);
			const later = Date.now() + 10 * 60_000;

			expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, later)).toBe(1);
			expect(claimState()).toBe("dead_letter");
			const rows = getDispatchRows(db, threadId);
			expect(rows).toHaveLength(1);
			expect(JSON.parse(rows[0]?.event_payload ?? "{}")).toMatchObject({ content: "hello" });

			expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, later)).toBe(0);
			expect(getDispatchRows(db, threadId)).toHaveLength(1);
		},
	);

	it("delivers a wakeup the expiry sweep dead-lettered before its host read as stale", () => {
		const expiry = Date.now() + 6 * 60_000;
		// The host heartbeats up to the moment the sweep dead-letters the row.
		db.prepare("UPDATE hosts SET modified_at = ? WHERE site_id = 'loop-site'").run(
			new Date(expiry).toISOString(),
		);
		expect(deadLetterExpiredDurableWork(db, new Date(expiry).toISOString())).toBe(1);
		expect(claimState()).toBe("dead_letter");
		// The host is still live at the sweep, so nothing reroutes yet.
		expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, expiry)).toBe(0);

		const later = expiry + 6 * 60_000;
		expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, later)).toBe(1);
		const rows = getDispatchRows(db, threadId);
		expect(rows).toHaveLength(1);
		expect(JSON.parse(rows[0]?.event_payload ?? "{}")).toMatchObject({ content: "hello" });
		expect(lastError()).toBe("rerouted: target host stale");

		expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, later)).toBe(0);
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
	});

	it("leaves an expiry dead letter older than the recovery window alone", () => {
		const expiry = Date.now() + 6 * 60_000;
		deadLetterExpiredDurableWork(db, new Date(expiry).toISOString());
		const muchLater = expiry + 11 * 60_000;
		expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, muchLater)).toBe(0);
		expect(getDispatchRows(db, threadId)).toHaveLength(0);
		expect(lastError()).toBe("expired");
	});

	it("does not revive a row dead-lettered for another reason", () => {
		db.prepare(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = 'boom', dead_lettered_at = ? WHERE kind = 'notify_wakeup'",
		).run(new Date().toISOString());
		const later = Date.now() + 10 * 60_000;
		expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, later)).toBe(0);
		expect(getDispatchRows(db, threadId)).toHaveLength(0);
	});

	it("leaves a wakeup alone while the hub reports its late-heartbeat target connected (#1042)", () => {
		const later = Date.now() + 10 * 60_000;
		insertHost(db, "hub-site", "hub", new Date(later).toISOString());
		insertConnectedPeers(db, "hub-site", ["loop-site"], new Date(later).toISOString());
		expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, later)).toBe(0);
		expect(claimState()).toBe("pending");
		expect(getDispatchRows(db, threadId)).toHaveLength(0);
	});

	// Antigravity piece 13: an external wake is never run on the sending host, even when
	// it also carries a notification. What happens to the row is a later step's work.
	it.each(["pending", "transferring"])(
		"never delivers a %s external wake locally, whatever its fields",
		(state) => {
			insertDurableWork(db, {
				id: "external-1",
				target_site_id: "loop-site",
				kind: "notify_wakeup",
				payload: JSON.stringify({
					thread_id: threadId,
					route_id: "loop-site:antigravity:gemini-4-neon",
					payload: { type: "proactive", content: "external" },
				}),
				idempotency_key: "external-1",
			});
			db.prepare("UPDATE durable_work SET claim_state = ? WHERE id = 'external-1'").run(state);
			const later = Date.now() + 10 * 60_000;

			expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, later)).toBe(1);
			const rows = getDispatchRows(db, threadId);
			expect(rows).toHaveLength(1);
			expect(JSON.parse(rows[0]?.event_payload ?? "{}")).toMatchObject({ content: "hello" });
			expect(
				db.prepare("SELECT claim_state FROM durable_work WHERE id = 'external-1'").get(),
			).toEqual({ claim_state: state });
		},
	);

	it.each([
		["queued", false, "withdrawn", "not_accepted"],
		["sending", true, "uncertain", "uncertain"],
	] as const)(
		"takes a stranded %s external wake from the ledger and never delivers it here",
		(_label, begin, ledgerState, outcome) => {
			db.run(
				"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('loop-site', 'loop-site', '0.0.391', ?, 0, 1) ON CONFLICT(site_id) DO UPDATE SET version = excluded.version",
				[new Date().toISOString()],
			);
			expect(
				queueExternalWake(
					db,
					{
						id: "external-2",
						target_site_id: "loop-site",
						kind: "notify_wakeup",
						payload: JSON.stringify({ thread_id: threadId, route_id: "loop-site:agy:m" }),
						idempotency_key: "external-2",
					},
					{ thread_id: threadId, turn_kind: "message", owner_id: null },
					{ hubSiteId: null, minVersion: "0.0.391" },
				),
			).toBe(true);
			if (begin) expect(beginDurableWorkTransfer(db, "external-2")).not.toBeNull();
			const later = Date.now() + 10 * 60_000;

			// Only the native wake from beforeEach is delivered.
			expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, later)).toBe(1);
			expect(getDispatchRows(db, threadId)).toHaveLength(1);
			expect(
				db.prepare("SELECT claim_state FROM durable_work WHERE id = 'external-2'").get(),
			).toEqual({ claim_state: "dead_letter" });
			expect(readExternalWakeSend(db, "external-2")?.state).toBe(ledgerState);
			expect(classifyExternalWake(db, "external-2")).toBe(outcome);

			expect(rerouteStrandedNotifyWakeups(db, eventBus, localSite, undefined, later)).toBe(0);
			expect(getDispatchRows(db, threadId)).toHaveLength(1);
		},
	);
});

/**
 * #1042: heartbeats ride the changelog, so a host whose changelog is backlogged
 * looks offline to its peers while it is connected and running turns. The hub
 * publishes the peers it holds sockets for; a host it lists still receives the
 * thread's wakeups while the hub's own heartbeat is fresh.
 */
describe("routeNotificationWakeup to a connected host with a late heartbeat (#1042)", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	const localSite = "local-site";
	const threadId = "thread-1042";
	const payload = { type: "proactive", content: "hello", source_thread: null };
	const late = () => new Date(Date.now() - 2 * 60 * 60_000).toISOString();

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		eventBus = new TypedEventEmitter();
		insertHost(db, "hub-site", "hub", new Date().toISOString());
	});

	afterEach(() => {
		db.close();
	});

	it("relays to the session host the hub reports connected", () => {
		insertHost(db, "session-site", "session-host", late());
		insertSession(db, threadId, "session-site");
		insertConnectedPeers(db, "hub-site", ["session-site"]);

		const result = routeNotificationWakeup(db, eventBus, localSite, threadId, payload);

		expect(result).toMatchObject({ delivery: "relayed", targetSiteId: "session-site" });
		expect(getDispatchRows(db, threadId)).toHaveLength(0);
	});

	it("relays to the loop host the hub reports connected", () => {
		insertHost(db, "loop-site", "loop-host", late());
		recordTurn(
			db,
			{
				thread_id: threadId,
				model_id: "m",
				tokens_in: 1,
				tokens_out: 1,
				created_at: new Date().toISOString(),
			},
			"loop-site",
		);
		insertConnectedPeers(db, "hub-site", ["loop-site"]);

		const result = routeNotificationWakeup(db, eventBus, localSite, threadId, payload);

		expect(result).toMatchObject({ delivery: "relayed", targetSiteId: "loop-site" });
	});

	it("enqueues locally when the hub does not list the late host (#818)", () => {
		insertHost(db, "session-site", "session-host", late());
		insertSession(db, threadId, "session-site");
		insertConnectedPeers(db, "hub-site", ["other-site"]);

		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
			"local",
		);
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
		expect(getOutboxRows(db)).toHaveLength(0);
	});

	it("keeps relaying to a listed host while the hub's own heartbeat is late, as in a hub freeze", () => {
		db.prepare("UPDATE hosts SET modified_at = ? WHERE site_id = 'hub-site'").run(late());
		insertHost(db, "session-site", "session-host", late());
		insertSession(db, threadId, "session-site");
		insertConnectedPeers(db, "hub-site", ["session-site"]);

		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
			"relayed",
		);
	});

	it("enqueues locally when the hub keeps heartbeating but stopped refreshing the list", () => {
		// A hub rolled back to a build that does not maintain the list.
		insertHost(db, "session-site", "session-host", late());
		insertSession(db, threadId, "session-site");
		insertConnectedPeers(
			db,
			"hub-site",
			["session-site"],
			new Date(Date.now() - 6 * 60_000).toISOString(),
		);

		expect(routeNotificationWakeup(db, eventBus, localSite, threadId, payload).delivery).toBe(
			"local",
		);
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
	});
});

/**
 * #1042 review: the hub must not drop a peer from its connected set the moment
 * its socket closes, a freeze must not unlist a connected peer on the hub, and
 * restarts must not extend a departed peer's listing. Each test drives the real
 * transport, publish and reroute functions on one controlled clock.
 */
describe("a wakeup relayed to a connected peer whose socket drops before the ack (#1042)", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	let transport: WsTransport | undefined;
	const hubSite = "hub-site";
	const threadId = "thread-flap";
	const KEY = new Uint8Array(32).fill(7);
	const GRACE = 5 * 60_000;
	const clock = { now: 0 };
	const payload = {
		type: "proactive",
		content: "hello",
		source_thread: null,
		notification_id: "n",
	};

	/** The horizons `hub` last published, read as a restarted hub reads them. */
	function publishedBy(hub: string): Record<string, number> {
		const row = db
			.prepare(
				"SELECT value FROM cluster_config WHERE key = 'sync.connected_peers' AND deleted = 0",
			)
			.get() as { value: string } | null;
		const value = row
			? (JSON.parse(row.value) as { hub: string; until: Record<string, string> })
			: null;
		if (value?.hub !== hub) return {};
		return Object.fromEntries(Object.entries(value.until).map(([p, t]) => [p, Date.parse(t)]));
	}

	function startHub(): WsTransport {
		transport?.stop();
		const config = {
			db,
			siteId: hubSite,
			eventBus,
			isHub: true,
			connectedPeerGraceMs: GRACE,
			// Ticks never fire on their own here: a freeze holds them all back.
			connectedPeersRefreshMs: 3_600_000,
			now: () => clock.now,
			onConnectedPeersChange: (horizons: Record<string, number>, nowMs: number) =>
				publishConnectedPeers(db, hubSite, horizons, nowMs),
			previouslyConnectedPeers: () => publishedBy(hubSite),
		} as WsTransportConfig;
		transport = new WsTransport(config);
		transport.start();
		return transport;
	}

	/** Relay the wakeup to the connected peer and leave it sent but unacknowledged. */
	function relayUnacked(hub: WsTransport) {
		hub.addPeer("loop-site", () => true, KEY);
		const routed = routeNotificationWakeup(db, eventBus, hubSite, threadId, payload);
		expect(routed).toMatchObject({ delivery: "relayed", targetSiteId: "loop-site" });
		db.prepare(
			"UPDATE durable_work SET claim_state = 'transferring' WHERE kind = 'notify_wakeup'",
		).run();
	}

	const claimState = () =>
		(
			db.prepare("SELECT claim_state FROM durable_work WHERE kind = 'notify_wakeup'").get() as {
				claim_state: string;
			}
		).claim_state;
	const reroute = () => rerouteStrandedNotifyWakeups(db, eventBus, hubSite, undefined, clock.now);

	beforeEach(() => {
		clock.now = Date.now();
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		eventBus = new TypedEventEmitter();
		insertHost(db, hubSite, "hub", new Date(clock.now).toISOString());
		insertHost(db, "loop-site", "loop-host", new Date(clock.now - 2 * 60 * 60_000).toISOString());
		recordTurn(
			db,
			{
				thread_id: threadId,
				model_id: "m",
				tokens_in: 1,
				tokens_out: 1,
				created_at: new Date().toISOString(),
			},
			"loop-site",
		);
	});

	afterEach(() => {
		transport?.stop();
		transport = undefined;
		db.close();
	});

	it("leaves the wakeup with its target through a brief disconnect", () => {
		const hub = startHub();
		relayUnacked(hub);
		hub.removePeer("loop-site");
		expect(reroute()).toBe(0);
		hub.addPeer("loop-site", () => true, KEY);
		expect(reroute()).toBe(0);
		expect(claimState()).toBe("transferring");
		expect(getDispatchRows(db, threadId)).toHaveLength(0);
	});

	it.each([
		["just past the old 121 s margin", 179_000 + 130_000],
		["past the whole grace period", GRACE + 60_000],
		["of 20 minutes", 20 * 60_000],
	])("leaves a connected peer's wakeup alone after a hub freeze %s", (_label, freezeMs) => {
		// Defect 1: the reroute pass read the set before the overdue refresh rewrote it.
		const hub = startHub();
		relayUnacked(hub);
		clock.now += freezeMs;
		expect(reroute()).toBe(0);
		expect(claimState()).toBe("transferring");
		expect(getDispatchRows(db, threadId)).toHaveLength(0);
	});

	it("delivers locally once the target stays away to its horizon, and not before", () => {
		const hub = startHub();
		relayUnacked(hub);
		const departed = clock.now;
		hub.removePeer("loop-site");
		clock.now = departed + GRACE - 1;
		expect(reroute()).toBe(0);
		clock.now = departed + GRACE;
		expect(reroute()).toBe(1);
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
	});

	it("keeps a listed peer across one hub restart only until its horizon, then falls back", () => {
		const seen = clock.now;
		relayUnacked(startHub());
		transport?.stop(); // the peer's socket dies with the hub
		clock.now = seen + 60_000;
		startHub();
		expect(reroute()).toBe(0);
		clock.now = seen + GRACE;
		expect(reroute()).toBe(1);
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
	});

	it("does not let repeated hub restarts extend an offline peer's listing", () => {
		// Defect 2: each start re-held the previous peers for a fresh grace period.
		const seen = clock.now;
		relayUnacked(startHub());
		transport?.stop();
		for (const at of [240_000, 290_000, 299_000]) {
			clock.now = seen + at;
			startHub();
			expect(reroute()).toBe(0);
		}
		clock.now = seen + GRACE;
		startHub();
		expect(reroute()).toBe(1);
		expect(getDispatchRows(db, threadId)).toHaveLength(1);
	});
});

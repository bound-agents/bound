import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applyMetricsSchema,
	applySchema,
	deadLetterExpiredDurableWork,
	recordTurn,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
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
});

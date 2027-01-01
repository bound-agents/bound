/**
 * Piece 13 (R-ET74, R-ET157) across connected hosts: a starting host S, the hub and a route
 * host R over real WebSocket sync, each running its RelayProcessor. While R runs an external
 * turn for thread T, notifications for T are held on R; when the turn's link settles they
 * are routed again so they run in exactly one place. The provider does not exist yet, so the
 * turn is opened and ended directly with openExternalTurn / endExternalTurn.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	claimLocalDurableWork,
	claimPending,
	deadLetterDurableWork,
	endExternalTurn,
	enqueueNotification,
	hasPending,
	openExternalTurn,
	queueExternalWake,
	readExternalWakeSend,
	readExternalWakeTurn,
	recoverOpenExternalTurns,
	setChangelogEventBus,
} from "@bound/core";
import type { Logger } from "@bound/shared";
import { createWsTestCluster, type WsTestCluster } from "../../../sync/src/__tests__/test-harness";
import { waitFor } from "../../../sync/src/__tests__/wait-helpers";
import { RelayProcessor } from "../relay-processor";
import { deliverNotificationWakeup, routeNotificationWakeup } from "../wakeup-routing";

const MIN_VERSION = "0.0.391";
const WAKE = "wake-p13held";
const T = "t-1";
const T0 = "2026-01-01T00:00:00.000Z";
const WAIT = { timeoutMs: 10_000, intervalMs: 5 };
const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const prompts = [{ outcome: "resolved" as const, usage: { tokens_in: 1, tokens_out: 1 } }];

type Node = WsTestCluster["spokes"][number];
type Hub = WsTestCluster["hub"];

let cluster: WsTestCluster | null = null;
const stops: Array<() => void> = [];
afterEach(async () => {
	for (const stop of stops.splice(0).reverse()) stop();
	await cluster?.cleanup();
	cluster = null;
});

function seed(db: Database, siteId: string): void {
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	db.run("UPDATE hosts SET version = ?", [MIN_VERSION]);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, 'u1', 'web', 'seed', 0, ?, ?, ?, 0)",
		[T, T0, T0, T0],
	);
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m-1', ?, 'user', 'hello', ?, ?, 'seed', 0)",
		[T, T0, T0],
	);
}

async function start(): Promise<{ hub: Hub; origin: Node; route: Node }> {
	cluster = await createWsTestCluster({
		spokeCount: 2,
		basePort: 0,
		testRunId: `p13h-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		inMemoryDb: true,
		initializeDb: (db) => {
			applySchema(db);
			applyMetricsSchema(db);
		},
	});
	setChangelogEventBus(cluster.hub.eventBus);
	const [origin, route] = cluster.spokes;
	for (const node of [cluster.hub, origin, route]) seed(node.db, node.siteId);
	return { hub: cluster.hub, origin, route };
}

function run(node: Node): () => void {
	const handle = new RelayProcessor(
		node.db,
		node.siteId,
		new Map(),
		null,
		logger,
		node.eventBus,
	).start(20);
	let stopped = false;
	const stop = () => {
		if (stopped) return;
		stopped = true;
		handle.stop();
	};
	stops.push(stop);
	return stop;
}

function queue(hub: Hub, origin: Node, route: Node): void {
	const payload = {
		thread_id: T,
		route_id: "route:agy:m",
		triggers: [{ message_id: "m-1" }],
		trigger_count: 1,
		repeated: { known: true, keys: [] },
		context: { history_sources: [] },
	};
	expect(
		queueExternalWake(
			origin.db,
			{
				id: WAKE,
				target_site_id: route.siteId,
				kind: "notify_wakeup",
				payload: JSON.stringify(payload),
				idempotency_key: `notify:${WAKE}`,
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				source_site: origin.siteId,
			},
			{ thread_id: T, turn_kind: "message", owner_id: null },
			{ hubSiteId: hub.siteId, minVersion: MIN_VERSION },
		),
	).toBe(true);
}

async function wakeOnRoute(hub: Hub, origin: Node, route: Node) {
	queue(hub, origin, route);
	await waitFor({
		description: "the wake to reach the route host",
		observe: () =>
			route.db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(WAKE) as {
				claim_state: string;
			} | null,
		isReady: (row) => row?.claim_state === "pending",
		...WAIT,
	});
	const claimed = claimLocalDurableWork(route.db, route.siteId, "notify_wakeup");
	expect(claimed?.id).toBe(WAKE);
	return claimed as NonNullable<typeof claimed>;
}

/** Queue, claim the wake on R and open its turn; wait until S records it accepted. */
async function openTurn(hub: Hub, origin: Node, route: Node): Promise<string> {
	const claimed = await wakeOnRoute(hub, origin, route);
	const turnId = openExternalTurn(
		route.db,
		[{ id: WAKE, claimToken: claimed.claim_token ?? "" }],
		{ thread_id: T, model_id: "agy-model", route_id: "route:agy:m", session_id: "s-1" },
		route.siteId,
	);
	expect(turnId).not.toBeNull();
	await waitFor({
		description: "the starting host to record the wake accepted",
		observe: () => readExternalWakeSend(origin.db, WAKE)?.state ?? null,
		isReady: (state) => state === "accepted",
		...WAIT,
	});
	return turnId as string;
}

const held = (db: Database) =>
	db
		.query(
			"SELECT json_extract(payload, '$.after_external_turn') AS wake, claim_state FROM durable_work WHERE kind = 'dispatch_message'",
		)
		.all() as Array<{ wake: string | null; claim_state: string }>;
const openTurns = (db: Database) =>
	(
		db.query("SELECT COUNT(*) AS n FROM turns WHERE thread_id = ? AND status = 'open'").get(T) as {
			n: number;
		}
	).n;
const alerts = (db: Database) =>
	(
		db
			.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert' AND thread_id = ?")
			.get(T) as {
			n: number;
		}
	).n;

async function waitHeld(route: Node, count: number): Promise<void> {
	await waitFor({
		description: "the notification to be held on the route host",
		observe: () => held(route.db).filter((r) => r.wake === WAKE).length,
		isReady: (n) => n === count,
		...WAIT,
	});
}

function notifyFromOrigin(origin: Node, id: string) {
	return routeNotificationWakeup(origin.db, origin.eventBus, origin.siteId, T, {
		type: "proactive",
		content: id,
		notification_id: id,
	});
}

/** Local view only: `siteId` was just heard from. */
function setHostSeen(node: Node, siteId: string): void {
	const at = new Date().toISOString();
	node.db.run("UPDATE hosts SET modified_at = ?, online_at = ? WHERE site_id = ?", [
		at,
		at,
		siteId,
	]);
}

describe("notifications held for an external turn across connected hosts (piece 13)", () => {
	it("1: a relayed notification from S is held on R and starts no native turn", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		await openTurn(hub, origin, route);
		run(route);
		expect(notifyFromOrigin(origin, "n-1").delivery).toBe("relayed");
		await waitHeld(route, 1);
		expect(hasPending(route.db, T)).toBe(false);
		expect(claimPending(route.db, T, "c")).toHaveLength(0);
		expect(openTurns(route.db)).toBe(1);
		expect(hasPending(origin.db, T)).toBe(false);
	}, 30_000);

	it("2: a local notification produced on R is held too", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		await openTurn(hub, origin, route);
		run(route);
		expect(
			routeNotificationWakeup(route.db, route.eventBus, route.siteId, T, { type: "proactive" }),
		).toEqual({ delivery: "local" });
		expect(held(route.db)).toEqual([{ wake: WAKE, claim_state: "pending" }]);
		expect(hasPending(route.db, T)).toBe(false);
		expect(openTurns(route.db)).toBe(1);
	}, 30_000);

	it("3: on release a held row goes to the session host S and runs there once", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		const turnId = await openTurn(hub, origin, route);
		run(route);
		expect(notifyFromOrigin(origin, "n-3").delivery).toBe("relayed");
		await waitHeld(route, 1);
		// T has a live session on S, as R sees it, and S has its own queued work for T.
		const now = new Date().toISOString();
		route.db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, deleted, modified_at) VALUES ('cs-1', 'conn-1', ?, ?, ?, 0, ?)",
			[T, origin.siteId, now, now],
		);
		setHostSeen(route, origin.siteId);
		enqueueNotification(origin.db, T, { type: "proactive", content: "already on S" });
		expect(
			endExternalTurn(
				route.db,
				turnId,
				{ status: "ok", prompts, final_message_id: null },
				route.siteId,
			),
		).toBe(true);
		await waitFor({
			description: "the released notification to reach S",
			observe: () =>
				(
					origin.db
						.query(
							"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND idempotency_key LIKE 'released:%'",
						)
						.get() as { n: number }
				).n,
			isReady: (n) => n === 1,
			...WAIT,
		});
		expect(held(route.db)).toEqual([{ wake: WAKE, claim_state: "consumed" }]);
		expect(hasPending(route.db, T)).toBe(false);
		// One run on S takes both; nothing is left for a second run anywhere.
		expect(claimPending(origin.db, T, "s-run")).toHaveLength(2);
		expect(claimPending(origin.db, T, "s-run-2")).toHaveLength(0);
		expect(claimPending(route.db, T, "r-run")).toHaveLength(0);
		expect(openTurns(route.db) + openTurns(origin.db)).toBe(0);
	}, 30_000);

	it("4: a restart of R with the turn open interrupts it once and the held row runs once", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		await openTurn(hub, origin, route);
		enqueueNotification(route.db, T, { type: "proactive" }, "notify:n-4");
		expect(hasPending(route.db, T)).toBe(false);
		// R's process died with the turn open; its startup step runs, then the processor.
		expect(recoverOpenExternalTurns(route.db, route.siteId)).toEqual({ aborted: 1, answered: 1 });
		run(route);
		expect(readExternalWakeTurn(route.db, WAKE)?.state).toBe("finished");
		expect(alerts(route.db)).toBe(1);
		expect(recoverOpenExternalTurns(route.db, route.siteId)).toEqual({ aborted: 0, answered: 0 });
		expect(claimPending(route.db, T, "boot")).toHaveLength(1);
		expect(claimPending(route.db, T, "again")).toHaveLength(0);
		expect(alerts(route.db)).toBe(1);
	}, 30_000);

	it("5: a claimed wake dead-lettered without a settle releases its held row with no nudge", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		await wakeOnRoute(hub, origin, route);
		run(route);
		expect(readExternalWakeTurn(route.db, WAKE)?.state).toBe("claimed");
		enqueueNotification(route.db, T, { type: "proactive" }, "notify:n-5");
		expect(hasPending(route.db, T)).toBe(false);
		const woken: string[] = [];
		route.eventBus.on("notify:enqueued", (e) => woken.push(e.thread_id));
		expect(deadLetterDurableWork(route.db, WAKE, "boom")).toBe(true);
		expect(readExternalWakeTurn(route.db, WAKE)?.state).toBe("refused");
		await waitFor({
			description: "the released thread to be woken",
			observe: () => woken,
			isReady: (w) => w.includes(T),
			...WAIT,
		});
		expect(claimPending(route.db, T, "c")).toHaveLength(1);
	}, 30_000);

	it("6: a notification while S's wake is `sending` stays on S", async () => {
		const { hub, origin, route } = await start();
		queue(hub, origin, route);
		origin.db.run("UPDATE external_wake_sends SET state = 'sending' WHERE wake_id = ?", [WAKE]);
		expect(notifyFromOrigin(origin, "n-6")).toEqual({ delivery: "local" });
		expect(claimPending(origin.db, T, "s-run")).toHaveLength(1);
		expect(held(route.db)).toEqual([]);
		expect(openTurns(route.db)).toBe(0);
	}, 30_000);

	it("7: a resend under the same notify:<id> key adds no held row and no turn", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		await openTurn(hub, origin, route);
		run(route);
		notifyFromOrigin(origin, "n-7");
		await waitHeld(route, 1);
		notifyFromOrigin(origin, "n-7");
		deliverNotificationWakeup(route.db, route.eventBus, {
			thread_id: T,
			payload: { type: "proactive", content: "n-7", notification_id: "n-7" },
			idempotency_key: "notify:n-7",
		});
		await new Promise((r) => setTimeout(r, 200));
		expect(held(route.db)).toHaveLength(1);
		expect(openTurns(route.db)).toBe(1);
	}, 30_000);
});

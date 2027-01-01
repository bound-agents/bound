/**
 * Piece 13 step 6 across connected hosts: a starting host, the hub and a route
 * host over real WebSocket sync, each running its RelayProcessor. The provider
 * does not exist yet, so the route host's turn is opened and ended directly with
 * openExternalTurn / endExternalTurn, and the gate gets an injected minimum.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	awaitExternalWakeOutcome,
	claimLocalDurableWork,
	ExternalWakeMessageSweep,
	endExternalTurn,
	externalTurnInterruptedNoticeId,
	insertDurableWork,
	insertMessageRow,
	openExternalTurn,
	queueExternalWake,
	readExternalWakeSend,
	readExternalWakeTurn,
	recoverOpenExternalTurns,
	setChangelogEventBus,
	updateRow,
} from "@bound/core";
import type { Logger } from "@bound/shared";
import { createWsTestCluster, type WsTestCluster } from "../../../sync/src/__tests__/test-harness";
import { waitFor } from "../../../sync/src/__tests__/wait-helpers";
import { RelayProcessor } from "../relay-processor";

const MIN_VERSION = "0.0.391";
const WAKE = "wake-p13e2e";
const T0 = "2026-01-01T00:00:00.000Z";
const WAIT = { timeoutMs: 10_000, intervalMs: 5 };
const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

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
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u1', 'web', 'seed', 0, ?, ?, ?, 0)",
		[T0, T0, T0],
	);
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m-1', 't-1', 'user', 'hello', ?, ?, 'seed', 0)",
		[T0, T0],
	);
}

async function start(): Promise<{ hub: Hub; origin: Node; route: Node }> {
	cluster = await createWsTestCluster({
		spokeCount: 2,
		basePort: 0,
		testRunId: `p13e-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

/** Starts a host's relay processor; the returned stop is also run after the test. */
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

function queue(hub: Hub, origin: Node, route: Node, turnKind: "message" | "task"): void {
	const payload = {
		thread_id: "t-1",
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
			{ thread_id: "t-1", turn_kind: turnKind, owner_id: turnKind === "task" ? "task-1" : null },
			{ hubSiteId: hub.siteId, minVersion: MIN_VERSION },
		),
	).toBe(true);
}

const sendState = (db: Database) => readExternalWakeSend(db, WAKE)?.state ?? null;
const alerts = (db: Database) =>
	(db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get() as { n: number }).n;
const turns = (db: Database) =>
	(db.query("SELECT COUNT(*) AS n FROM turns").get() as { n: number }).n;
const pendingAnswers = (db: Database) =>
	(
		db
			.query(
				"SELECT COUNT(*) AS n FROM durable_work WHERE ref_id = ? AND kind IN ('result', 'error') AND claim_state = 'pending'",
			)
			.get(WAKE) as { n: number }
	).n;

/** Queue, wait for the wake on the route host, claim it there and open its turn. */
async function openTurn(
	hub: Hub,
	origin: Node,
	route: Node,
	kind: "message" | "task",
): Promise<string> {
	queue(hub, origin, route, kind);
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
	const turnId = openExternalTurn(
		route.db,
		[{ id: WAKE, claimToken: claimed?.claim_token ?? "" }],
		{ thread_id: "t-1", model_id: "agy-model", route_id: "route:agy:m", session_id: "s-1" },
		route.siteId,
	);
	expect(turnId).not.toBeNull();
	expect(readExternalWakeTurn(route.db, WAKE)?.state).toBe("open");
	return turnId as string;
}

const prompts = [{ outcome: "resolved" as const, usage: { tokens_in: 1, tokens_out: 1 } }];

function finalMessage(route: Node, id: string, text: string): void {
	const now = new Date().toISOString();
	insertMessageRow(
		route.db,
		{
			id,
			thread_id: "t-1",
			role: "assistant",
			content: text,
			model_id: "agy-model",
			tool_name: null,
			created_at: now,
			modified_at: now,
			host_origin: route.siteId,
			deleted: 0,
			exit_code: null,
			metadata: null,
		},
		route.siteId,
	);
}

describe("external wake answers across connected hosts (step 6)", () => {
	it("a normal end: the answer arrives first, the final message syncs after it", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		const turnId = await openTurn(hub, origin, route, "task");
		run(route);

		expect(
			endExternalTurn(
				route.db,
				turnId,
				{ status: "ok", prompts, final_message_id: "fm-1" },
				route.siteId,
			),
		).toBe(true);
		await waitFor({
			description: "the starting host to accept the answer",
			observe: () => readExternalWakeSend(origin.db, WAKE),
			isReady: (entry) => entry?.state === "result_received",
			...WAIT,
		});
		const entry = readExternalWakeSend(origin.db, WAKE);
		expect(entry).toMatchObject({
			answer_kind: "result",
			turn_id: turnId,
			answer_status: "ok",
			final_message_id: "fm-1",
		});
		expect(origin.db.query("SELECT id FROM messages WHERE id = 'fm-1'").get()).toBeNull();

		const outcome = awaitExternalWakeOutcome(origin.db, WAKE, origin.siteId, logger, {
			leaderLive: () => true,
			pollMs: 10,
			messageWaitMs: 10_000,
		});
		finalMessage(route, "fm-1", "the final text");
		expect(await outcome).toEqual({
			outcome: "result",
			turnId,
			status: "ok",
			message: { state: "present", id: "fm-1", text: "the final text" },
		});
		expect(alerts(origin.db)).toBe(0);
	}, 30_000);

	it("a repeated wake gives no second turn and no alert", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		const turnId = await openTurn(hub, origin, route, "message");
		run(route);
		endExternalTurn(
			route.db,
			turnId,
			{ status: "ok", prompts, final_message_id: null },
			route.siteId,
		);
		await waitFor({
			description: "the starting host to accept the answer",
			observe: () => sendState(origin.db),
			isReady: (state) => state === "result_received",
			...WAIT,
		});
		const accepted = readExternalWakeSend(origin.db, WAKE)?.modified_at;

		// The same wake again, as a redrive: the route host's inbox row was pruned.
		const payload = (
			origin.db.query("SELECT payload FROM durable_work WHERE id = ?").get(WAKE) as {
				payload: string;
			} | null
		)?.payload;
		route.db.run("DELETE FROM durable_work WHERE id = ? OR ref_id = ?", [WAKE, WAKE]);
		route.db.run(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, ref_id, source_site)
			 VALUES (?, ?, 'notify_wakeup', ?, ?, 'pending', 0, ?, ?, NULL, ?)`,
			[
				WAKE,
				route.siteId,
				payload ??
					JSON.stringify({
						thread_id: "t-1",
						route_id: "route:agy:m",
						triggers: [{ message_id: "m-1" }],
						trigger_count: 1,
						repeated: { known: true, keys: [] },
						context: { history_sources: [] },
					}),
				`notify:${WAKE}`,
				new Date().toISOString(),
				new Date(Date.now() + 60_000).toISOString(),
				origin.siteId,
			],
		);
		route.eventBus.emit("relay:inbox", { ref_id: WAKE, kind: "notify_wakeup" });
		await waitFor({
			description: "the route host to answer the repeat",
			observe: () =>
				route.db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(WAKE) as {
					claim_state: string;
				} | null,
			isReady: (row) => row === null || row.claim_state === "consumed",
			...WAIT,
		});
		await waitFor({
			description: "the resent answer to be consumed or dropped on the starting host",
			observe: () => pendingAnswers(origin.db) + pendingAnswers(hub.db) + pendingAnswers(route.db),
			isReady: (n) => n === 0,
			...WAIT,
		});
		expect(turns(route.db)).toBe(1);
		expect(readExternalWakeTurn(route.db, WAKE)?.state).toBe("finished");
		expect(sendState(origin.db)).toBe("result_received");
		expect(readExternalWakeSend(origin.db, WAKE)?.modified_at).toBe(accepted);
		expect(alerts(origin.db)).toBe(0);
		expect(alerts(route.db)).toBe(0);
	}, 30_000);

	it("a refusal: the route host refuses, the starting host settles refused with one alert", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		run(route);
		queue(hub, origin, route, "message");
		await waitFor({
			description: "the refusal to settle the starting host's record",
			observe: () => ({ state: sendState(origin.db), alerts: alerts(origin.db) }),
			isReady: (s) => s.state === "refused" && s.alerts >= 1,
			...WAIT,
		});
		expect(readExternalWakeTurn(route.db, WAKE)?.state).toBe("refused");
		expect(turns(route.db)).toBe(0);
		expect(alerts(origin.db)).toBe(1);
		// The starting host's alert may sync to the route host; the route host writes none.
		expect(
			(
				route.db
					.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert' AND host_origin = ?")
					.get(route.siteId) as { n: number }
			).n,
		).toBe(0);
	}, 30_000);

	it("a route host restart mid-turn: one notice and an interrupted outcome", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		const turnId = await openTurn(hub, origin, route, "message");
		// The route host's process died with the turn open; its startup step runs, then the processor.
		expect(recoverOpenExternalTurns(route.db, route.siteId)).toEqual({ aborted: 1, answered: 1 });
		run(route);
		await waitFor({
			description: "the interrupted answer and the notice to reach the starting host",
			observe: () => ({ entry: readExternalWakeSend(origin.db, WAKE), alerts: alerts(origin.db) }),
			isReady: (s) => s.entry?.state === "result_received" && s.alerts >= 1,
			...WAIT,
		});
		expect(readExternalWakeSend(origin.db, WAKE)).toMatchObject({
			answer_status: "interrupted",
			turn_id: turnId,
			final_message_id: null,
		});
		expect(
			(route.db.query("SELECT status FROM turns WHERE id = ?").get(turnId) as { status: string })
				.status,
		).toBe("aborted");
		expect(alerts(origin.db)).toBe(1);
		expect(alerts(route.db)).toBe(1);
		expect(recoverOpenExternalTurns(route.db, route.siteId)).toEqual({ aborted: 0, answered: 0 });
	}, 30_000);

	it("a starting host down when the answer was sent reads it at startup", async () => {
		const { hub, origin, route } = await start();
		const stopOrigin = run(origin);
		const turnId = await openTurn(hub, origin, route, "task");
		stopOrigin();
		run(route);
		endExternalTurn(
			route.db,
			turnId,
			{ status: "ok", prompts, final_message_id: null },
			route.siteId,
		);
		await waitFor({
			description: "the answer to be stored, unread, on the starting host",
			observe: () => pendingAnswers(origin.db),
			isReady: (n) => n === 1,
			...WAIT,
		});
		expect(sendState(origin.db)).toBe("accepted");
		run(origin);
		expect(sendState(origin.db)).toBe("result_received");
		expect(pendingAnswers(origin.db)).toBe(0);
		expect(
			await awaitExternalWakeOutcome(origin.db, WAKE, origin.siteId, logger, {
				leaderLive: () => true,
				pollMs: 10,
			}),
		).toEqual({ outcome: "result", turnId, status: "ok", message: { state: "none" } });
	}, 30_000);

	it("a final message redacted before the waiter reads it: the erased state, no old text", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		const turnId = await openTurn(hub, origin, route, "task");
		run(route);
		finalMessage(route, "fm-2", "the secret final text");
		updateRow(route.db, "messages", "fm-2", { content: "[redacted]" } as never, route.siteId);
		endExternalTurn(
			route.db,
			turnId,
			{ status: "ok", prompts, final_message_id: "fm-2" },
			route.siteId,
		);
		await waitFor({
			description: "the redacted final message and the answer on the starting host",
			observe: () => ({
				state: sendState(origin.db),
				content: (
					origin.db.query("SELECT content FROM messages WHERE id = 'fm-2'").get() as {
						content: string;
					} | null
				)?.content,
			}),
			isReady: (s) => s.state === "result_received" && s.content === "[redacted]",
			...WAIT,
		});
		const outcome = await awaitExternalWakeOutcome(origin.db, WAKE, origin.siteId, logger, {
			leaderLive: () => true,
			pollMs: 10,
		});
		expect(outcome).toEqual({
			outcome: "result",
			turnId,
			status: "ok",
			message: { state: "redacted", id: "fm-2" },
		});
		expect(JSON.stringify(outcome)).not.toContain("secret");
	}, 30_000);

	it("the starting host's sync link is down when the answer is sent; it takes it after reconnecting", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		const turnId = await openTurn(hub, origin, route, "task");
		await waitFor({
			description: "the starting host to record the wake accepted",
			observe: () => sendState(origin.db),
			isReady: (state) => state === "accepted",
			...WAIT,
		});
		run(route);
		await offline(hub, origin);
		endExternalTurn(
			route.db,
			turnId,
			{ status: "ok", prompts, final_message_id: null },
			route.siteId,
		);
		await waitFor({
			description: "the answer to leave the route host",
			observe: () => pendingAnswers(route.db) + pendingAnswers(hub.db),
			isReady: (n) => n >= 1,
			...WAIT,
		});
		expect(sendState(origin.db)).toBe("accepted");
		await online(hub, origin);
		await waitFor({
			description: "the starting host to accept the answer after reconnecting",
			observe: () => sendState(origin.db),
			isReady: (state) => state === "result_received",
			...WAIT,
		});
		expect(readExternalWakeSend(origin.db, WAKE)).toMatchObject({
			turn_id: turnId,
			answer_status: "ok",
		});
		expect(alerts(origin.db)).toBe(0);
	}, 30_000);

	it("a route host down past the threshold, then restarted: one visible notice everywhere, no second turn", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		await openTurn(hub, origin, route, "message");
		await offline(hub, route);
		// The starting host sees the hub alive and the route host's row stale.
		const now0 = Date.now();
		nameHub(origin, hub);
		setHostSeen(origin, hub.siteId, new Date(now0 + 100 * STALE_MS).toISOString());
		setHostSeen(origin, route.siteId, T0);
		expect(sweepPasses(origin, now0)).toBe(1);
		expect(sendState(origin.db)).toBe("interrupted");

		// The route host's process restarts: its startup step, then the processor.
		expect(recoverOpenExternalTurns(route.db, route.siteId)).toEqual({ aborted: 1, answered: 1 });
		run(route);
		await online(hub, route);
		await waitFor({
			description: "one notice on every host and the late answer dropped",
			observe: () => ({
				notices: [hub, origin, route].map((n) => visibleNotices(n.db)),
				pending: pendingAnswers(origin.db) + pendingAnswers(hub.db) + pendingAnswers(route.db),
			}),
			isReady: (s) => s.notices.every((n) => n === 1) && s.pending === 0,
			...WAIT,
		});
		for (const node of [hub, origin, route]) expect(alerts(node.db)).toBe(1);
		expect(turns(route.db)).toBe(1);
		expect(sendState(origin.db)).toBe("interrupted");
		expect(readExternalWakeTurn(route.db, WAKE)?.state).toBe("finished");
	}, 30_000);

	it("a starting host cut off from the hub past the threshold: no interruption, the answer is accepted after", async () => {
		const { hub, origin, route } = await start();
		const stopOrigin = run(origin);
		const turnId = await openTurn(hub, origin, route, "message");
		await waitFor({
			description: "the starting host to record the wake accepted",
			observe: () => sendState(origin.db),
			isReady: (state) => state === "accepted",
			...WAIT,
		});
		stopOrigin();
		run(route);
		await offline(hub, origin);
		// Cut off, the starting host sees every row stale, the hub's included.
		nameHub(origin, hub);
		setHostSeen(origin, hub.siteId, T0);
		setHostSeen(origin, route.siteId, T0);
		expect(sweepPasses(origin, Date.now())).toBe(0);
		expect(sendState(origin.db)).toBe("accepted");
		endExternalTurn(
			route.db,
			turnId,
			{ status: "ok", prompts, final_message_id: null },
			route.siteId,
		);
		await online(hub, origin);
		run(origin);
		await waitFor({
			description: "the starting host to accept the answer after reconnecting",
			observe: () => sendState(origin.db),
			isReady: (state) => state === "result_received",
			...WAIT,
		});
		expect(alerts(origin.db)).toBe(0);
		expect(visibleNotices(origin.db)).toBe(0);
	}, 30_000);
});

const STALE_MS = 60_000;

/** Passes of the message sweep on an injected clock, on time, for two thresholds. */
function sweepPasses(node: Node, now0: number): number {
	const sweep = new ExternalWakeMessageSweep(node.db, node.siteId, logger, STALE_MS);
	let interrupted = 0;
	for (let t = now0; t <= now0 + 2 * STALE_MS; t += sweep.intervalMs) interrupted += sweep.run(t);
	return interrupted;
}

function nameHub(node: Node, hub: Hub): void {
	const name = (
		node.db.query("SELECT host_name FROM hosts WHERE site_id = ?").get(hub.siteId) as {
			host_name: string;
		}
	).host_name;
	node.db.run(
		"INSERT OR REPLACE INTO cluster_config (key, value, modified_at, deleted) VALUES ('cluster_hub', ?, ?, 0)",
		[name, T0],
	);
}

/** Local view only (no change-log entry): when this host last heard from `siteId`. */
function setHostSeen(node: Node, siteId: string, at: string): void {
	node.db.run("UPDATE hosts SET modified_at = ?, online_at = ? WHERE site_id = ?", [
		at,
		at,
		siteId,
	]);
}

const visibleNotices = (db: Database) =>
	(
		db
			.query("SELECT COUNT(*) AS n FROM messages WHERE id = ? AND deleted = 0")
			.get(externalTurnInterruptedNoticeId(WAKE)) as { n: number }
	).n;

async function offline(hub: Hub, node: Node): Promise<void> {
	node.wsClient.close();
	await waitFor({
		description: "the hub to lose the host",
		observe: () => hub.wsTransport.hasPeer(node.siteId),
		isReady: (connected) => !connected,
		...WAIT,
	});
}

/** `close()` stops the client for good; clear that flag and dial again. */
async function online(hub: Hub, node: Node): Promise<void> {
	(node.wsClient as unknown as { stopped: boolean }).stopped = false;
	await node.wsClient.connect();
	await waitFor({
		description: "the host and the hub to reconnect",
		observe: () => [hub.wsTransport.hasPeer(node.siteId), node.wsTransport.hasPeer(hub.siteId)],
		isReady: (links) => links.every(Boolean),
		...WAIT,
	});
}

/** A thread_cancel for one wake, as the scoped forwarder writes it, delivered to `node`. */
function deliverStop(node: Node, sender: string, wakeId: string): string {
	const id = `stop-${Math.random().toString(36).slice(2)}`;
	insertDurableWork(node.db, {
		id,
		target_site_id: node.siteId,
		kind: "thread_cancel",
		payload: JSON.stringify({
			cancel_id: id,
			thread_id: "t-1",
			wake_id: wakeId,
			issued_at: new Date().toISOString(),
			deadline: new Date(Date.now() + 15_000).toISOString(),
		}),
		idempotency_key: `thread-cancel:${id}:${node.siteId}`,
		source_site: sender,
		expires_at: new Date(Date.now() + 60_000).toISOString(),
		received_at: new Date().toISOString(),
	});
	node.eventBus.emit("relay:inbox", { ref_id: id, kind: "thread_cancel" });
	return id;
}

const stopAnswer = (db: Database, id: string) => {
	const row = db
		.query("SELECT payload FROM durable_work WHERE ref_id = ? AND kind = 'result'")
		.get(id) as { payload: string } | null;
	return row ? JSON.parse(JSON.parse(row.payload).stdout) : null;
};

// Piece 13 step 7 (R-ET73): a stop for one external wake across connected hosts.
describe("a stop for one external wake across connected hosts (step 7)", () => {
	it("a stop while the wake waits on the hub: the wake arrives and no turn starts", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		await offline(hub, route);
		queue(hub, origin, route, "task");
		await waitFor({
			description: "the starting host to record the wake accepted by the hub",
			observe: () => sendState(origin.db),
			isReady: (state) => state === "accepted",
			...WAIT,
		});
		expect(route.db.query("SELECT 1 FROM durable_work WHERE id = ?").get(WAKE)).toBeNull();
		run(route);
		const stopId = deliverStop(route, origin.siteId, WAKE);
		await waitFor({
			description: "the route host to confirm the stop",
			observe: () => stopAnswer(route.db, stopId),
			isReady: (answer) => answer !== null,
			...WAIT,
		});
		expect(stopAnswer(route.db, stopId)).toMatchObject({ status: "applied", run_stopped: true });
		await online(hub, route);
		await waitFor({
			description: "the wake to reach the route host and be refused",
			observe: () =>
				route.db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(WAKE) as {
					claim_state: string;
				} | null,
			isReady: (row) => row?.claim_state === "consumed",
			...WAIT,
		});
		expect(readExternalWakeTurn(route.db, WAKE)).toMatchObject({
			state: "refused",
			source_site: origin.siteId,
		});
		expect(turns(route.db)).toBe(0);
	}, 30_000);

	it("another turn on the same thread keeps running after a stop", async () => {
		const { hub, route, origin } = await start();
		run(route);
		const now = new Date().toISOString();
		route.db.run(
			"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, host_origin, deleted, status) VALUES ('native-1', 't-1', 'm', 1, 1, ?, ?, 0, 'open')",
			[now, route.siteId],
		);
		const stopId = deliverStop(route, origin.siteId, WAKE);
		// The route host is online: its answer may already have moved on to the hub or the sender.
		const anywhere = () =>
			stopAnswer(route.db, stopId) ?? stopAnswer(hub.db, stopId) ?? stopAnswer(origin.db, stopId);
		await waitFor({
			description: "the route host to confirm the stop",
			observe: anywhere,
			isReady: (answer) => answer !== null,
			...WAIT,
		});
		expect(anywhere()).toMatchObject({ status: "applied", run_stopped: true });
		expect(route.db.query("SELECT status FROM turns WHERE id = 'native-1'").get()).toEqual({
			status: "open",
		});
		expect(readExternalWakeTurn(route.db, WAKE)?.state).toBe("refused");
	}, 30_000);
});

// Piece 13 (expired message turns): the sweep asks the route host, only if not started.
describe("an expired message wake across connected hosts", () => {
	function ask(hub: Hub, origin: Node, route: Node) {
		return async () => {
			const id = `ask-${Math.random().toString(36).slice(2)}`;
			insertDurableWork(route.db, {
				id,
				target_site_id: route.siteId,
				kind: "thread_cancel",
				payload: JSON.stringify({
					cancel_id: id,
					thread_id: "t-1",
					wake_id: WAKE,
					only_if_unstarted: true,
					issued_at: new Date().toISOString(),
					deadline: new Date(Date.now() + 15_000).toISOString(),
				}),
				idempotency_key: `thread-cancel:${id}:${route.siteId}`,
				source_site: origin.siteId,
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				received_at: new Date().toISOString(),
			});
			route.eventBus.emit("relay:inbox", { ref_id: id, kind: "thread_cancel" });
			const anywhere = () =>
				stopAnswer(route.db, id) ?? stopAnswer(hub.db, id) ?? stopAnswer(origin.db, id);
			await waitFor({
				description: "the route host to answer the question",
				observe: anywhere,
				isReady: (a) => a !== null,
				...WAIT,
			});
			return (anywhere() as { wake?: "void" | "ended" | "refused" | "running" }).wake ?? null;
		};
	}
	const expire = (origin: Node) =>
		origin.db.run("UPDATE external_wake_sends SET expires_at = ? WHERE wake_id = ?", [
			new Date(Date.now() - 1_000).toISOString(),
			WAKE,
		]);

	it("the hub dead-letters the wake: the route host voids it, one notice everywhere, a late copy starts nothing", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		await offline(hub, route);
		queue(hub, origin, route, "message");
		await waitFor({
			description: "the hub to acknowledge the wake",
			observe: () => sendState(origin.db),
			isReady: (s) => s === "accepted",
			...WAIT,
		});
		hub.db.run(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = 'expired' WHERE id = ?",
			[WAKE],
		);
		expire(origin);
		run(route);
		const sweep = new ExternalWakeMessageSweep(origin.db, origin.siteId, logger, undefined, {
			probe: () => ask(hub, origin, route),
			probeEveryMs: 0,
		});
		sweep.run(Date.now());
		await waitFor({
			description: "the starting host to settle the wake interrupted",
			observe: () => sendState(origin.db),
			isReady: (s) => s === "interrupted",
			...WAIT,
		});
		expect(readExternalWakeTurn(route.db, WAKE)?.state).toBe("refused");
		await online(hub, route);
		for (const db of [origin.db, hub.db, route.db])
			await waitFor({
				description: "one notice on every host",
				observe: () => visibleNotices(db),
				isReady: (n) => n === 1,
				...WAIT,
			});
		// A late copy of the wake is refused as stopped: no turn.
		insertDurableWork(route.db, {
			id: WAKE,
			target_site_id: route.siteId,
			kind: "notify_wakeup",
			payload: JSON.stringify({
				thread_id: "t-1",
				route_id: "route:agy:m",
				triggers: [{ message_id: "m-1" }],
				trigger_count: 1,
				repeated: { known: true, keys: [] },
				context: { history_sources: [] },
			}),
			idempotency_key: `notify:${WAKE}`,
			source_site: origin.siteId,
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		});
		route.eventBus.emit("relay:inbox", { ref_id: WAKE, kind: "notify_wakeup" });
		await waitFor({
			description: "the late copy to be handled",
			observe: () =>
				route.db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(WAKE) as {
					claim_state: string;
				} | null,
			isReady: (row) => row?.claim_state === "consumed",
			...WAIT,
		});
		expect(turns(route.db)).toBe(0);
		expect(visibleNotices(origin.db)).toBe(1);
		expect(sendState(origin.db)).toBe("interrupted");
	}, 30_000);

	it("the turn ended and its answer was lost: the question recovers it", async () => {
		const { hub, origin, route } = await start();
		run(origin);
		const turnId = await openTurn(hub, origin, route, "message");
		await offline(hub, route);
		expect(
			endExternalTurn(
				route.db,
				turnId,
				{ status: "ok", prompts, final_message_id: null },
				route.siteId,
			),
		).toBe(true);
		route.db.run("DELETE FROM durable_work WHERE ref_id = ? AND kind IN ('result', 'error')", [
			WAKE,
		]);
		// Item 1: the hub holds a dead-lettered, expired copy under the old key response:<wake id>.
		// One transaction, so the copy is never announced and delivered while still pending.
		hub.db.transaction(() => {
			insertDurableWork(hub.db, {
				id: "dead-copy",
				target_site_id: origin.siteId,
				kind: "result",
				payload: JSON.stringify({ wake_id: WAKE, turn_id: turnId, status: "ok" }),
				idempotency_key: `response:${WAKE}`,
				ref_id: WAKE,
				source_site: route.siteId,
			});
			hub.db.run(
				"UPDATE durable_work SET claim_state = 'dead_letter', last_error = 'expired' WHERE id = 'dead-copy'",
			);
		})();
		expire(origin);
		await online(hub, route);
		run(route);
		// Nothing has answered yet: only the question can recover the answer.
		await waitFor({
			description: "the starting host to hold an accepted, unanswered record",
			observe: () => sendState(origin.db),
			isReady: (state) => state === "accepted",
			...WAIT,
		});
		expect(
			hub.db.query("SELECT claim_state FROM durable_work WHERE id = 'dead-copy'").get(),
		).toEqual({ claim_state: "dead_letter" });
		const sweep = new ExternalWakeMessageSweep(origin.db, origin.siteId, logger, undefined, {
			probe: () => ask(hub, origin, route),
			probeEveryMs: 0,
		});
		sweep.run(Date.now());
		await waitFor({
			description: "the starting host to accept the recovered answer",
			observe: () => readExternalWakeSend(origin.db, WAKE),
			isReady: (e) => e?.state === "result_received",
			...WAIT,
		});
		expect(readExternalWakeSend(origin.db, WAKE)).toMatchObject({
			turn_id: turnId,
			answer_status: "ok",
		});
		expect(visibleNotices(origin.db)).toBe(0);
		expect(turns(route.db)).toBe(1);
	}, 30_000);
});

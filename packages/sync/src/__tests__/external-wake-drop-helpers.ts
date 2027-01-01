/**
 * Shared fixture for the piece 13 step 9 transport tests (S7, C10): an external
 * wake over real WebSocket sync, with the connection dropped at a named point.
 */
import type { Database } from "bun:sqlite";
import { expect } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	queueExternalWake,
	readExternalWakeSend,
	setChangelogEventBus,
} from "@bound/core";
import { WsMessageType } from "../ws-frames.js";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

// EXTERNAL_WAKE_MIN_VERSION is null: the gate gets this minimum, and every host
// row in the fixture advertises it.
const MIN_VERSION = "0.0.391";
const T0 = "2026-01-01T00:00:00.000Z";
export const WAIT = { timeoutMs: 20_000, intervalMs: 5 };

export type Node = WsTestCluster["spokes"][number];
export type Hub = WsTestCluster["hub"];
export type Frame = (frame: Uint8Array) => boolean;

function seed(db: Database, siteId: string): void {
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	db.run("UPDATE hosts SET version = ?", [MIN_VERSION]);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u1', 'web', 'seed', 0, ?, ?, ?, 0)",
		[T0, T0, T0],
	);
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m-1', 't-1', 'user', 'hi', ?, ?, 'seed', 0)",
		[T0, T0],
	);
}

export async function startCluster(
	tag: string,
): Promise<{ cluster: WsTestCluster; hub: Hub; origin: Node; route: Node }> {
	const cluster = await createWsTestCluster({
		spokeCount: 2,
		basePort: 0,
		testRunId: `${tag}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		inMemoryDb: true,
		initializeDb: (db) => {
			applySchema(db);
			applyMetricsSchema(db);
		},
	});
	setChangelogEventBus(cluster.hub.eventBus);
	const [origin, route] = cluster.spokes;
	for (const node of [cluster.hub, origin, route]) seed(node.db, node.siteId);
	return { cluster, hub: cluster.hub, origin, route };
}

export function queue(origin: Node, route: Node, hub: Hub, wakeId: string): void {
	expect(
		queueExternalWake(
			origin.db,
			{
				id: wakeId,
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
				idempotency_key: `notify:${wakeId}`,
				expires_at: new Date(Date.now() + 120_000).toISOString(),
				source_site: origin.siteId,
			},
			{ thread_id: "t-1", turn_kind: "message", owner_id: null },
			{ hubSiteId: hub.siteId, minVersion: MIN_VERSION },
		),
	).toBe(true);
}

export interface WakeRow {
	claim_state: string;
	claim_token: string | null;
	last_error: string | null;
}

export const wakeRow = (db: Database, id: string): WakeRow | null =>
	db
		.query<WakeRow, [string]>(
			"SELECT claim_state, claim_token, last_error FROM durable_work WHERE id = ?",
		)
		.get(id);

export const rowCount = (db: Database, id: string): number =>
	(
		db.query("SELECT COUNT(*) AS n FROM durable_work WHERE id = ?").get(id) as {
			n: number;
		}
	).n;

export const record = (db: Database, id: string) => {
	const r = readExternalWakeSend(db, id);
	return r ? { state: r.state, left_host: r.left_host, transfer_token: r.transfer_token } : null;
};

/** The spoke's live client socket (the real one, not a stub). */
export function socketOf(node: Node): WebSocket {
	const ws = (node.wsClient as unknown as { ws: WebSocket | null }).ws;
	if (!ws) throw new Error("spoke has no socket");
	return ws;
}

/**
 * Wrap the spoke client's real `send` (the transport's sendFrame calls it, so
 * the wrapper survives a reconnect). Returns a restore function.
 */
export function wrapClientSend(
	node: Node,
	wrap: (frame: Uint8Array, real: Frame) => boolean,
): () => void {
	const client = node.wsClient as unknown as { send: Frame };
	const real = client.send.bind(client);
	client.send = (frame) => wrap(frame, real);
	return () => {
		delete (client as Partial<{ send: Frame }>).send;
	};
}

/** Wrap the hub's current sendFrame toward `siteId` (replaced on that peer's next connect). */
function wrapHubSend(
	hub: Hub,
	siteId: string,
	wrap: (frame: Uint8Array, real: Frame) => boolean,
): void {
	const peers = (
		hub.wsTransport as unknown as { peerConnections: Map<string, { sendFrame: Frame }> }
	).peerConnections;
	const peer = peers.get(siteId);
	if (!peer) throw new Error("hub has no peer for the spoke");
	const real = peer.sendFrame;
	peer.sendFrame = (frame) => wrap(frame, real);
}

export const isSpoolTransfer = (frame: Uint8Array) => frame[0] === WsMessageType.SPOOL_TRANSFER;
const isSpoolAck = (frame: Uint8Array) => frame[0] === WsMessageType.SPOOL_TRANSFER_ACK;

export async function linked(hub: Hub, node: Node): Promise<void> {
	await waitFor({
		description: "the spoke and the hub to be connected",
		observe: () => [hub.wsTransport.hasPeer(node.siteId), node.wsTransport.hasPeer(hub.siteId)],
		isReady: (links) => links.every(Boolean),
		...WAIT,
	});
}

export async function unlinked(hub: Hub, node: Node): Promise<void> {
	await waitFor({
		description: "the hub to lose the spoke",
		observe: () => hub.wsTransport.hasPeer(node.siteId) || node.wsTransport.hasPeer(hub.siteId),
		isReady: (connected) => !connected,
		...WAIT,
	});
}

/** `close()` stops the client for good; clear that flag and dial again. */
export async function online(hub: Hub, node: Node): Promise<void> {
	(node.wsClient as unknown as { stopped: boolean }).stopped = false;
	await node.wsClient.connect();
	await linked(hub, node);
}

/**
 * Queue a wake whose frame reaches the hub, then drop the connection as the
 * hub's acknowledgement is about to leave: the frame left, no ack came back.
 */
export async function sendThenDropBeforeAck(
	hub: Hub,
	origin: Node,
	route: Node,
	wakeId: string,
): Promise<void> {
	let armed = true;
	wrapHubSend(hub, origin.siteId, (frame, real) => {
		if (armed && isSpoolAck(frame)) {
			armed = false;
			origin.wsClient.close();
			return false;
		}
		return real(frame);
	});
	queue(origin, route, hub, wakeId);
	await unlinked(hub, origin);
	await waitFor({
		description: "the wake to reach the route host through the hub",
		observe: () => rowCount(route.db, wakeId),
		isReady: (n) => n === 1,
		...WAIT,
	});
	expect(armed).toBe(false);
}

// #596 follow-up: a sustained changelog backlog must not starve the durable
// relay spool across repeated backpressure recoveries. After a socket becomes
// writable, latency-sensitive spool work writes before bulk replication, an
// armed spool backoff is overridden rather than folded into, and one changelog
// drain pass cannot monopolize the writable window.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { insertDurableWork, setDurableWorkEventBus } from "@bound/core";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import { getPeerCursor } from "../peer-cursor.js";
import type { ChangelogPushPayload, SpoolTransferPayload } from "../ws-frames.js";
import { decodeFrame, WsMessageType } from "../ws-frames.js";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";
import { WsTransport, type WsTransportConfig } from "../ws-transport.js";

const KEY = new Uint8Array(32).fill(9);
const HUB = "hub";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createDb(): Database {
	const db = new Database(":memory:");
	db.exec(`
		CREATE TABLE change_log (
			hlc TEXT PRIMARY KEY, table_name TEXT NOT NULL, row_id TEXT NOT NULL,
			site_id TEXT NOT NULL, timestamp TEXT NOT NULL, row_data TEXT NOT NULL
		);
		CREATE TABLE sync_state (
			peer_site_id TEXT PRIMARY KEY,
			last_received TEXT NOT NULL DEFAULT '${HLC_ZERO}',
			last_sent TEXT NOT NULL DEFAULT '${HLC_ZERO}',
			last_confirmed TEXT NOT NULL DEFAULT '${HLC_ZERO}',
			sync_errors INTEGER DEFAULT 0,
			last_sync_at TEXT
		);
		CREATE TABLE durable_work (
			id TEXT PRIMARY KEY, target_site_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
			idempotency_key TEXT NOT NULL,
			claim_state TEXT NOT NULL DEFAULT 'pending' CHECK (claim_state IN ('pending', 'processing', 'transferring', 'consumed', 'dead_letter')),
			claim_token TEXT, claimed_at TEXT, attempt_count INTEGER NOT NULL DEFAULT 0, last_error TEXT,
			created_at TEXT NOT NULL, expires_at TEXT, dead_lettered_at TEXT, consumed_at TEXT,
			ref_id TEXT, source_site TEXT, received_at TEXT, stream_id TEXT, trace_context TEXT, reclassify_count INTEGER NOT NULL DEFAULT 0
		) STRICT;
		CREATE TABLE hosts (
			site_id TEXT PRIMARY KEY, host_name TEXT NOT NULL, version TEXT NOT NULL,
			online_at TEXT NOT NULL, modified_at TEXT NOT NULL,
			work_spool_capable INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0
		) STRICT;
	`);
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO hosts (site_id, host_name, version, online_at, modified_at, work_spool_capable)
		 VALUES (?, ?, '0', ?, ?, 1)`,
		[HUB, HUB, now, now],
	);
	return db;
}

function insertRow(
	node: { db: Database; bus: TypedEventEmitter },
	row: { id: string; kind: string; target: string; source: string; push?: boolean },
): void {
	setDurableWorkEventBus(row.push === false ? null : node.bus);
	try {
		insertDurableWork(node.db, {
			id: row.id,
			target_site_id: row.target,
			kind: row.kind,
			payload: JSON.stringify({ id: row.id }),
			idempotency_key: `key-${row.id}`,
			expires_at: new Date(Date.now() + 60_000).toISOString(),
			ref_id: null,
			source_site: row.source,
			received_at: null,
			stream_id: `stream-${row.id}`,
			trace_context: null,
		});
	} finally {
		setDurableWorkEventBus(null);
	}
}

/**
 * One host whose single socket to the hub is a byte-budgeted pipe: frames
 * queue into `buffered`, a network tick flushes `rateBytes` of them, and Bun's
 * `drain(ws)` fires when the buffer falls back under the limit. Recovery runs
 * through the real ws-server handlers and the real WsTransport.
 */
interface SimNode {
	siteId: string;
	db: Database;
	bus: TypedEventEmitter;
	transport: WsTransport;
	buffered: number;
	drains: number;
	changelogFramesDelivered: number;
	tick(): void;
	stop(): void;
}

function createSimNode(
	siteId: string,
	opts: {
		limit: number;
		rateBytes: number;
		rowsPerTick: number;
		onSpool: (payload: SpoolTransferPayload) => void;
		transport?: Partial<WsTransportConfig>;
	},
): SimNode {
	const db = createDb();
	const bus = new TypedEventEmitter();
	const transport = new WsTransport({
		db,
		siteId,
		eventBus: bus,
		spoolBackoffInitialMs: 20,
		spoolBackoffMaxMs: 200,
		...opts.transport,
	});
	transport.start();
	const handlers = createWsHandlers({
		connectionManager: new WsConnectionManager(),
		keyManager: {} as never,
		sendRetryMs: 60_000,
		backpressureLimit: opts.limit,
		wsTransport: {
			addPeer: transport.addPeer.bind(transport),
			removePeer: transport.removePeer.bind(transport),
			handleChangelogPush: () => {},
			handleChangelogAck: transport.handleChangelogAck.bind(transport),
			drainChangelog: transport.drainChangelog.bind(transport),
			resumeChangelogDrain: transport.resumeChangelogDrain.bind(transport),
			handleRelaySend: () => {},
			handleRelayAck: () => {},
			handleSpoolTransfer: () => {},
			handleSpoolTransferAck: () => {},
			drainDurableWorkSpool: (peer, reason) =>
				transport.drainDurableWorkSpool(peer, reason as never),
			seedNewPeer: () => {},
			handleSnapshotAck: () => {},
			continueSnapshotSeed: () => {},
			handleReseedRequest: () => {},
			handleConsistencyRequest: () => {},
			handleRowPullRequest: () => {},
			handleRowPullAck: () => {},
			continueRowPull: () => {},
			continueConsistencyStream: () => {},
		},
	});

	const queue: Uint8Array[] = [];
	let hlcCounter = 0;
	const rowData = JSON.stringify({ blob: "c".repeat(300) });
	const node: SimNode = {
		siteId,
		db,
		bus,
		transport,
		buffered: 0,
		drains: 0,
		changelogFramesDelivered: 0,
		tick: () => {},
		stop: () => {
			transport.stop();
			db.close();
		},
	};
	const ws = {
		data: {
			siteId: HUB,
			symmetricKey: KEY,
			fingerprint: "fp",
			sendState: "ready" as "ready" | "pressured",
			phase: "authenticated",
		},
		readyState: 1,
		send: (frame: Uint8Array) => {
			queue.push(frame);
			node.buffered += frame.byteLength;
			return node.buffered >= opts.limit ? -1 : frame.byteLength;
		},
		getBufferedAmount: () => node.buffered,
		close: () => {},
		ping: () => {},
	};
	handlers.websocket.open?.(ws as never);

	let credit = 0;
	node.tick = () => {
		// The link moves `rateBytes` per tick; a frame leaves once enough credit
		// has accrued for all of it.
		credit = Math.min(credit + opts.rateBytes, opts.limit);
		while (queue.length > 0 && credit >= (queue[0] as Uint8Array).byteLength) {
			const frame = queue.shift() as Uint8Array;
			node.buffered -= frame.byteLength;
			credit -= frame.byteLength;
			const decoded = decodeFrame(frame, KEY);
			if (!decoded.ok) continue;
			if (decoded.value.type === WsMessageType.SPOOL_TRANSFER) {
				opts.onSpool(decoded.value.payload as SpoolTransferPayload);
			} else if (decoded.value.type === WsMessageType.CHANGELOG_PUSH) {
				node.changelogFramesDelivered++;
				const entries = (decoded.value.payload as ChangelogPushPayload).entries;
				const last = entries[entries.length - 1];
				if (last) transport.handleChangelogAck(HUB, { cursor: last.hlc });
			}
		}
		if (ws.data.sendState === "pressured" && node.buffered < opts.limit) {
			node.drains++;
			handlers.websocket.drain?.(ws as never);
		}
		// Sustained local writes: more changelog bytes per tick than the link moves.
		for (let i = 0; i < opts.rowsPerTick; i++) {
			const hlc = `2026-12-15T00:00:00.000Z_${String(++hlcCounter).padStart(8, "0")}_${siteId}`;
			db.run(
				`INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data)
				 VALUES (?, 'semantic_memory', ?, ?, ?, ?)`,
				[hlc, `mem-${hlcCounter}`, siteId, new Date().toISOString(), rowData],
			);
			bus.emit("changelog:written", { hlc, tableName: "semantic_memory", siteId });
		}
	};
	return node;
}

describe("durable spool vs sustained changelog backlog (#596 follow-up)", () => {
	const nodes: SimNode[] = [];
	let ticker: ReturnType<typeof setInterval> | null = null;

	afterEach(() => {
		if (ticker) clearInterval(ticker);
		ticker = null;
		for (const node of nodes.splice(0)) node.stop();
		setDurableWorkEventBus(null);
	});
	it("delivers an inference request and its terminal response within a bounded interval", async () => {
		const sim = { limit: 64 * 1024, rateBytes: 8 * 1024, rowsPerTick: 30 };
		let requestDeliveredAt: number | null = null;
		let responseDeliveredAt: number | null = null;

		const executor: SimNode = createSimNode("executor", {
			...sim,
			onSpool: (payload) => {
				executor.transport.handleSpoolTransferAck(HUB, {
					entries: payload.entries.map((e) => ({ id: e.id, token: e.token })),
				});
				if (payload.entries.some((e) => e.id === "resp-1")) responseDeliveredAt ??= Date.now();
			},
		});
		const requester: SimNode = createSimNode("requester", {
			...sim,
			onSpool: (payload) => {
				requester.transport.handleSpoolTransferAck(HUB, {
					entries: payload.entries.map((e) => ({ id: e.id, token: e.token })),
				});
				if (payload.entries.some((e) => e.id === "req-1") && requestDeliveredAt === null) {
					requestDeliveredAt = Date.now();
					// The hub hands the request to the executor; its terminal response
					// leaves on the executor's equally backlogged socket.
					insertRow(executor, {
						id: "resp-1",
						kind: "stream_end",
						target: "requester",
						source: "executor",
					});
				}
			},
		});
		nodes.push(requester, executor);
		ticker = setInterval(() => {
			requester.tick();
			executor.tick();
		}, 5);
		await sleep(150);
		// Reach steady state: both sockets backlogged and cycling through recovery.
		await sleep(150);
		expect(requester.drains).toBeGreaterThan(2);
		expect(executor.drains).toBeGreaterThan(2);
		const drainsBefore = requester.drains + executor.drains;
		const changelogBefore = requester.changelogFramesDelivered;

		const startedAt = Date.now();
		insertRow(requester, {
			id: "req-1",
			kind: "inference",
			target: "executor",
			source: "requester",
		});

		const BOUND_MS = 2_000;
		while (responseDeliveredAt === null && Date.now() - startedAt < BOUND_MS) await sleep(10);

		expect(requestDeliveredAt).not.toBeNull();
		expect(responseDeliveredAt).not.toBeNull();
		expect((responseDeliveredAt ?? Number.POSITIVE_INFINITY) - startedAt).toBeLessThan(BOUND_MS);
		// The backlog and repeated pressure recovery persisted throughout, and bulk
		// replication kept moving rather than being starved in the other direction.
		expect(requester.drains + executor.drains).toBeGreaterThan(drainsBefore);
		await sleep(50);
		expect(requester.changelogFramesDelivered).toBeGreaterThan(changelogBefore);
		expect(requester.db.query("SELECT id FROM durable_work WHERE id = 'req-1'").get()).toBeNull();
		expect(executor.db.query("SELECT id FROM durable_work WHERE id = 'resp-1'").get()).toBeNull();
	}, 15_000);
});

describe("writable recovery overrides an armed spool backoff (#596 follow-up)", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	let transport: WsTransport;
	let accepting: boolean;
	let spoolSends: number;

	function setup(): void {
		db = createDb();
		bus = new TypedEventEmitter();
		// A long backoff: only an override can send within the test window.
		transport = new WsTransport({
			db,
			siteId: "spoke",
			eventBus: bus,
			spoolBackoffInitialMs: 60_000,
			spoolBackoffMaxMs: 60_000,
		});
		transport.start();
		accepting = false;
		spoolSends = 0;
		transport.addPeer(
			HUB,
			(frame) => {
				if (frame[0] === WsMessageType.SPOOL_TRANSFER) spoolSends++;
				return accepting;
			},
			KEY,
		);
	}

	afterEach(() => {
		transport.stop();
		db.close();
		setDurableWorkEventBus(null);
	});

	it("a sweep still folds into the armed backoff, but a writable drain sends now", () => {
		setup();
		insertRow({ db, bus }, { id: "w-1", kind: "inference", target: "far", source: "spoke" });
		expect(spoolSends).toBe(1);
		expect(transport.pendingSpoolBackoffCount()).toBe(1);

		accepting = true;
		transport.drainDurableWorkSpool(HUB);
		expect(spoolSends).toBe(1);

		transport.drainDurableWorkSpool(HUB, "writable");
		expect(spoolSends).toBe(2);
		const row = db.query("SELECT claim_state FROM durable_work WHERE id = 'w-1'").get() as {
			claim_state: string;
		};
		expect(row.claim_state).toBe("transferring");
		expect(transport.pendingSpoolBackoffCount()).toBe(0);
	});

	it("a refused writable drain keeps backing off instead of resetting the ladder", () => {
		setup();
		insertRow({ db, bus }, { id: "w-2", kind: "inference", target: "far", source: "spoke" });
		transport.drainDurableWorkSpool(HUB, "writable");
		expect(spoolSends).toBe(2);
		expect(transport.pendingSpoolBackoffCount()).toBe(1);
		const row = db.query("SELECT claim_state FROM durable_work WHERE id = 'w-2'").get() as {
			claim_state: string;
		};
		expect(row.claim_state).toBe("pending");
	});

	it("resumePeerWrites drains the spool before the refused changelog range", () => {
		setup();
		const order: string[] = [];
		transport.removePeer(HUB);
		transport.addPeer(
			HUB,
			(frame) => {
				if (frame[0] === WsMessageType.SPOOL_TRANSFER) order.push("spool");
				if (frame[0] === WsMessageType.CHANGELOG_PUSH) order.push("changelog");
				return accepting;
			},
			KEY,
		);
		db.run(
			`INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data)
			 VALUES ('2026-12-15T00:00:00.000Z_0001_spoke', 'semantic_memory', 'm', 'spoke', ?, '{}')`,
			[new Date().toISOString()],
		);
		transport.drainChangelog(HUB);
		insertRow({ db, bus }, { id: "w-3", kind: "inference", target: "far", source: "spoke" });
		order.length = 0;

		accepting = true;
		transport.resumePeerWrites(HUB);
		expect(order).toEqual(["spool", "changelog"]);
	});
});

describe("changelog drain slices yield the socket (#596 follow-up)", () => {
	let db: Database;
	let transport: WsTransport;
	let delivered: string[];

	afterEach(() => {
		transport.stop();
		db.close();
	});

	it("a large backlog drains across slices, in HLC order, with the gap protection held", async () => {
		db = createDb();
		transport = new WsTransport({
			db,
			siteId: "spoke",
			eventBus: new TypedEventEmitter(),
			changelogDrainSliceBytes: 1,
		});
		transport.start();
		delivered = [];
		let drainCompletes = 0;
		transport.addPeer(
			HUB,
			(frame) => {
				const decoded = decodeFrame(frame, KEY);
				if (decoded.ok && decoded.value.type === WsMessageType.CHANGELOG_PUSH) {
					for (const e of (decoded.value.payload as ChangelogPushPayload).entries) {
						delivered.push(e.hlc);
					}
				}
				if (decoded.ok && decoded.value.type === WsMessageType.DRAIN_COMPLETE) drainCompletes++;
				return true;
			},
			KEY,
		);
		const hlcs = Array.from({ length: 250 }, (_, i) => {
			const hlc = `2026-12-15T00:00:00.000Z_${String(i + 1).padStart(4, "0")}_spoke`;
			db.run(
				`INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data)
				 VALUES (?, 'semantic_memory', ?, 'spoke', ?, '{}')`,
				[hlc, `m-${i}`, new Date().toISOString()],
			);
			return hlc;
		});

		transport.drainChangelog(HUB);
		// One frame per pass: the rest waits for the next turn.
		expect(delivered).toEqual(hlcs.slice(0, 100));
		// An ACK past last_sent is clamped while the slice is outstanding.
		transport.handleChangelogAck(HUB, { cursor: hlcs[249] as string });
		expect(getPeerCursor(db, HUB)?.last_confirmed).toBe(hlcs[99]);

		for (let i = 0; i < 10 && drainCompletes === 0; i++) await sleep(5);
		expect(delivered).toEqual(hlcs);
		expect(drainCompletes).toBe(1);
		expect(getPeerCursor(db, HUB)?.last_sent).toBe(hlcs[249]);
	});
});

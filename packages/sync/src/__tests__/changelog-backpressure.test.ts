import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import { getConfirmedSyncWatermark, getPeerCursor, updatePeerCursor } from "../peer-cursor.js";
import type { ChangelogPushPayload } from "../ws-frames.js";
import { decodeFrame, WsMessageType } from "../ws-frames.js";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";
import { WsTransport } from "../ws-transport.js";
import { addRecoveryFixtureSchema } from "./recovery-fixture.js";

/**
 * #305: a refused (backpressured) changelog push must never be skipped by a
 * later accepted push. The cumulative cursors (`last_sent`, `last_confirmed`)
 * may only cover a contiguous delivered prefix, and backpressure recovery must
 * re-drain the refused range in HLC order.
 */
describe("changelog backpressure ordering (#305)", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	let transport: WsTransport;
	const key = new Uint8Array(32).fill(7);
	const PEER = "peer-1";

	/** Accepted CHANGELOG_PUSH entries, in wire order. */
	let delivered: string[];
	let accept: boolean | ((frameIndex: number) => boolean);
	let frameIndex: number;

	function sendFrame(frame: Uint8Array): boolean {
		const index = frameIndex++;
		const ok = typeof accept === "function" ? accept(index) : accept;
		if (!ok) return false;
		const decoded = decodeFrame(frame, key);
		if (decoded.ok && decoded.value.type === WsMessageType.CHANGELOG_PUSH) {
			const payload = decoded.value.payload as ChangelogPushPayload;
			for (const entry of payload.entries) delivered.push(entry.hlc);
		}
		return true;
	}

	function hlc(n: number): string {
		return `2026-11-25T10:00:00.000Z_${String(n).padStart(4, "0")}_hub`;
	}

	function persist(n: number, rowData = "{}"): string {
		const h = hlc(n);
		db.run(
			`INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data)
			VALUES (?, 'semantic_memory', ?, 'hub', ?, ?)`,
			[h, `mem-${n}`, new Date().toISOString(), rowData],
		);
		return h;
	}

	async function writeLive(...ns: number[]): Promise<string[]> {
		const hlcs = ns.map((n) => persist(n));
		for (const h of hlcs) {
			eventBus.emit("changelog:written", { hlc: h, tableName: "semantic_memory", siteId: "hub" });
		}
		await new Promise((resolve) => setTimeout(resolve, 0));
		return hlcs;
	}

	beforeEach(() => {
		db = new Database(":memory:");
		addRecoveryFixtureSchema(db);
		db.run(`
			CREATE TABLE change_log (
				hlc TEXT PRIMARY KEY,
				table_name TEXT NOT NULL,
				row_id TEXT NOT NULL,
				site_id TEXT NOT NULL,
				timestamp TEXT NOT NULL,
				row_data TEXT NOT NULL
			)
		`);
		db.run(`
			CREATE TABLE sync_state (
				peer_site_id TEXT PRIMARY KEY,
				last_received TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_sent TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_confirmed TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				sync_errors INTEGER DEFAULT 0,
				last_sync_at TEXT
			)
		`);
		eventBus = new TypedEventEmitter();
		transport = new WsTransport({ db, siteId: "hub", eventBus });
		transport.start();
		delivered = [];
		accept = true;
		frameIndex = 0;
		transport.addPeer(PEER, sendFrame, key);
	});

	afterEach(() => {
		transport.stop();
		db.close();
	});

	it("refuse A, accept B, ACK B: cursors never cover A and recovery delivers A before B", async () => {
		accept = false;
		const [a] = await writeLive(1);
		accept = true;
		const [b] = await writeLive(2);

		// B must not reach the wire ahead of the refused A.
		expect(delivered).not.toContain(b);

		// Even an ACK for B (what the receiver sends for its highest HLC) must not
		// advance either cursor past the never-delivered A.
		transport.handleChangelogAck(PEER, { cursor: b });
		expect((getPeerCursor(db, PEER)?.last_sent ?? HLC_ZERO) < a).toBe(true);
		expect(getConfirmedSyncWatermark(db, PEER) < a).toBe(true);

		// Backpressure clears: the refused range re-drains in HLC order.
		transport.resumeChangelogDrain(PEER);
		expect(delivered).toEqual([a, b]);
		expect(getPeerCursor(db, PEER)?.last_sent).toBe(b);

		transport.handleChangelogAck(PEER, { cursor: b });
		expect(getConfirmedSyncWatermark(db, PEER)).toBe(b);

		// Once recovered, live pushes flow again.
		const [c] = await writeLive(3);
		expect(delivered).toEqual([a, b, c]);
	});

	it("a partially accepted multi-frame live batch re-sends the refused tail", async () => {
		// ~400 KB rows: four of them exceed the 1 MiB frame cap and split into
		// [e1,e2] + [e3,e4]. Accept the first frame, refuse the second.
		const big = JSON.stringify({ blob: "x".repeat(400_000) });
		const hlcs = [1, 2, 3, 4].map((n) => persist(n, big));
		accept = (i) => i === 0;
		for (const h of hlcs) {
			eventBus.emit("changelog:written", { hlc: h, tableName: "semantic_memory", siteId: "hub" });
		}
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(delivered).toEqual([hlcs[0], hlcs[1]]);

		// The receiver acks the prefix it got; the watermark must stay below e3.
		transport.handleChangelogAck(PEER, { cursor: hlcs[1] });
		expect(getConfirmedSyncWatermark(db, PEER) < hlcs[2]).toBe(true);
		expect((getPeerCursor(db, PEER)?.last_sent ?? HLC_ZERO) < hlcs[2]).toBe(true);

		accept = true;
		delivered = [];
		transport.resumeChangelogDrain(PEER);
		// e3 and e4 arrive, in order (the acked prefix may be re-sent idempotently).
		expect(delivered.slice(-2)).toEqual([hlcs[2], hlcs[3]]);
		transport.handleChangelogAck(PEER, { cursor: hlcs[3] });
		expect(getConfirmedSyncWatermark(db, PEER)).toBe(hlcs[3]);
	});

	it("a backpressured reconnect drain holds later live writes until recovery re-drains", async () => {
		const drained = Array.from({ length: 150 }, (_, i) => persist(i + 1));
		accept = (i) => i === 0; // first 100-entry batch accepted, second refused
		transport.drainChangelog(PEER);
		expect(delivered).toEqual(drained.slice(0, 100));
		expect(getPeerCursor(db, PEER)?.last_sent).toBe(drained[99]);

		accept = true;
		const [late] = await writeLive(500);
		expect(delivered).not.toContain(late);
		transport.handleChangelogAck(PEER, { cursor: late });
		expect(getConfirmedSyncWatermark(db, PEER) <= drained[99]).toBe(true);

		transport.resumeChangelogDrain(PEER);
		expect(delivered).toEqual([...drained, late]);
	});

	it("resumeChangelogDrain is a no-op when nothing was refused", async () => {
		await writeLive(1);
		const before = [...delivered];
		const framesBefore = frameIndex;
		transport.resumeChangelogDrain(PEER);
		expect(delivered).toEqual(before);
		expect(frameIndex).toBe(framesBefore);
	});
	it("a multi-frame drain batch advances last_sent per accepted frame instead of livelocking", () => {
		// ~400 KB rows: four of them exceed the 1 MiB frame cap and split into
		// [e1,e2] + [e3,e4]. Accept frame 0, refuse frame 1.
		const big = JSON.stringify({ blob: "x".repeat(400_000) });
		const hlcs = [1, 2, 3, 4].map((n) => persist(n, big));
		accept = (i) => i === 0;
		transport.drainChangelog(PEER);
		expect(delivered).toEqual([hlcs[0], hlcs[1]]);
		expect(getPeerCursor(db, PEER)?.last_sent).toBe(hlcs[1]);

		// On resume, only the refused tail [e3,e4] is sent — frame 0 is not re-sent.
		accept = true;
		delivered = [];
		transport.resumeChangelogDrain(PEER);
		expect(delivered).toEqual([hlcs[2], hlcs[3]]);
		expect(getPeerCursor(db, PEER)?.last_sent).toBe(hlcs[3]);
	});

	it("a replacement connection replays the sent-but-unacknowledged suffix", () => {
		const first = persist(1);
		const unacknowledged = persist(2);
		transport.drainChangelog(PEER);
		transport.handleChangelogAck(PEER, { cursor: first });
		expect(getPeerCursor(db, PEER)?.last_sent).toBe(unacknowledged);

		transport.removePeer(PEER);
		delivered = [];
		transport.addPeer(PEER, sendFrame, key);
		transport.drainChangelog(PEER, { reconnect: true });
		expect(delivered).toEqual([unacknowledged]);
		expect(getConfirmedSyncWatermark(db, PEER)).toBe(first);
	});

	it("a delayed ACK for an earlier frame never rewinds last_sent (#602)", () => {
		const drained = Array.from({ length: 250 }, (_, i) => persist(i + 1));
		accept = (i) => i < 2; // two 100-entry batches accepted, third refused
		transport.drainChangelog(PEER);
		expect(getPeerCursor(db, PEER)?.last_sent).toBe(drained[199]);

		// The ACK for the first frame lands after the drain moved past it.
		transport.handleChangelogAck(PEER, { cursor: drained[99] });
		expect(getPeerCursor(db, PEER)?.last_sent).toBe(drained[199]);
		expect(getConfirmedSyncWatermark(db, PEER)).toBe(drained[99]);

		// Resume re-sends only the refused tail, not the already-sent second frame.
		accept = true;
		delivered = [];
		transport.resumeChangelogDrain(PEER);
		expect(delivered).toEqual(drained.slice(200));
		expect(getPeerCursor(db, PEER)?.last_sent).toBe(drained[249]);

		// Out-of-order ACKs keep both cursors monotonic.
		transport.handleChangelogAck(PEER, { cursor: drained[249] });
		transport.handleChangelogAck(PEER, { cursor: drained[199] });
		expect(getPeerCursor(db, PEER)?.last_sent).toBe(drained[249]);
		expect(getConfirmedSyncWatermark(db, PEER)).toBe(drained[249]);
	});
});

/**
 * #603: in a star topology a spoke's remote-authored change_log entries all
 * arrived from the hub. A spoke must ship only its own writes back; the hub
 * keeps forwarding spoke A's entries to spoke B.
 */
describe("changelog echo suppression by topology role (#603)", () => {
	const key = new Uint8Array(32).fill(7);
	let db: Database;
	let eventBus: TypedEventEmitter;
	let transport: WsTransport;
	let delivered: Array<{ hlc: string; site_id: string }>;

	function sendFrame(frame: Uint8Array): boolean {
		const decoded = decodeFrame(frame, key);
		if (decoded.ok && decoded.value.type === WsMessageType.CHANGELOG_PUSH) {
			const payload = decoded.value.payload as ChangelogPushPayload;
			for (const entry of payload.entries)
				delivered.push({ hlc: entry.hlc, site_id: entry.site_id });
		}
		return true;
	}

	function persist(n: number, siteId: string): string {
		const h = `2026-12-11T10:00:00.000Z_${String(n).padStart(4, "0")}_${siteId}`;
		db.run(
			`INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data)
			VALUES (?, 'semantic_memory', ?, ?, ?, '{}')`,
			[h, `mem-${n}`, siteId, new Date().toISOString()],
		);
		return h;
	}

	function setup(siteId: string, isHub: boolean): void {
		db = new Database(":memory:");
		addRecoveryFixtureSchema(db);
		db.run(`
			CREATE TABLE change_log (
				hlc TEXT PRIMARY KEY, table_name TEXT NOT NULL, row_id TEXT NOT NULL,
				site_id TEXT NOT NULL, timestamp TEXT NOT NULL, row_data TEXT NOT NULL
			)
		`);
		db.run(`
			CREATE TABLE sync_state (
				peer_site_id TEXT PRIMARY KEY,
				last_received TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_sent TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_confirmed TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				sync_errors INTEGER DEFAULT 0,
				last_sync_at TEXT
			)
		`);
		eventBus = new TypedEventEmitter();
		transport = new WsTransport({ db, siteId, eventBus, isHub });
		transport.start();
		delivered = [];
	}

	async function emitWritten(hlcs: string[], siteId: string): Promise<void> {
		for (const hlc of hlcs) {
			eventBus.emit("changelog:written", { hlc, tableName: "semantic_memory", siteId });
		}
		await new Promise((resolve) => setTimeout(resolve, 0));
	}

	afterEach(() => {
		transport.stop();
		db.close();
	});

	it("a spoke's reconnect drain sends only locally authored entries to the hub", () => {
		setup("spoke-a", false);
		transport.addPeer("hub", sendFrame, key);
		const own1 = persist(1, "spoke-a");
		persist(2, "spoke-b");
		persist(3, "hub");
		const own2 = persist(4, "spoke-a");

		transport.drainChangelog("hub");
		expect(delivered.map((e) => e.hlc)).toEqual([own1, own2]);
	});

	it("a spoke's live push does not echo another spoke's replayed entries to the hub", async () => {
		setup("spoke-a", false);
		transport.addPeer("hub", sendFrame, key);
		const replayed = persist(1, "spoke-b");
		const own = persist(2, "spoke-a");
		await emitWritten([replayed], "spoke-b");
		expect(delivered).toEqual([]);
		await emitWritten([own], "spoke-a");
		expect(delivered).toEqual([{ hlc: own, site_id: "spoke-a" }]);
	});

	it("the hub still fans spoke A's entries out to spoke B, but never back to A", async () => {
		setup("hub", true);
		const toB: string[] = [];
		const toA: string[] = [];
		const capture = (sink: string[]) => (frame: Uint8Array) => {
			const decoded = decodeFrame(frame, key);
			if (decoded.ok && decoded.value.type === WsMessageType.CHANGELOG_PUSH) {
				for (const entry of (decoded.value.payload as ChangelogPushPayload).entries) {
					sink.push(entry.hlc);
				}
			}
			return true;
		};
		transport.addPeer("spoke-a", capture(toA), key);
		transport.addPeer("spoke-b", capture(toB), key);
		const fromA = persist(1, "spoke-a");
		const fromHub = persist(2, "hub");

		await emitWritten([fromA, fromHub], "spoke-a");
		expect(toB).toEqual([fromA, fromHub]);
		expect(toA).toEqual([fromHub]);

		toB.length = 0;
		updatePeerCursor(db, "spoke-b", { last_sent: HLC_ZERO });
		transport.drainChangelog("spoke-b");
		expect(toB).toEqual([fromA, fromHub]);
	});
});

/**
 * #305 on the hub: a `ws.send` that throws queues nothing, so Bun never fires
 * `drain()` for it. The hub must leave the refused state on its own and
 * re-drain in HLC order without a reconnect.
 *
 * The hub's retry is a wall-clock timer, so this suite runs on fake timers:
 * with real ones, any stall longer than the retry delay between the refused
 * write and the follow-up write (coverage instrumentation, a loaded runner)
 * lets the retry recover first and flips the "held" assertion.
 */
describe("hub send throw recovery (#305)", () => {
	const key = new Uint8Array(32).fill(7);
	const PEER = "spoke-1";
	let db: Database;
	let eventBus: TypedEventEmitter;
	let transport: WsTransport;

	function hlc(n: number): string {
		return `2026-11-25T11:00:00.000Z_${String(n).padStart(4, "0")}_hub`;
	}

	const SEND_RETRY_MS = 5;

	/** Let the transport's microtask coalescer flush without advancing timers. */
	async function flushMicrotasks(): Promise<void> {
		for (let i = 0; i < 5; i++) await Promise.resolve();
	}

	async function writeLive(n: number): Promise<string> {
		const h = hlc(n);
		db.run(
			`INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data)
			VALUES (?, 'semantic_memory', ?, 'hub', ?, '{}')`,
			[h, `mem-${n}`, new Date().toISOString()],
		);
		eventBus.emit("changelog:written", { hlc: h, tableName: "semantic_memory", siteId: "hub" });
		await flushMicrotasks();
		return h;
	}

	beforeEach(() => {
		jest.useFakeTimers();
		db = new Database(":memory:");
		addRecoveryFixtureSchema(db);
		db.run(`
			CREATE TABLE change_log (
				hlc TEXT PRIMARY KEY,
				table_name TEXT NOT NULL,
				row_id TEXT NOT NULL,
				site_id TEXT NOT NULL,
				timestamp TEXT NOT NULL,
				row_data TEXT NOT NULL
			)
		`);
		db.run(`
			CREATE TABLE sync_state (
				peer_site_id TEXT PRIMARY KEY,
				last_received TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_sent TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_confirmed TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				sync_errors INTEGER DEFAULT 0,
				last_sync_at TEXT
			)
		`);
		eventBus = new TypedEventEmitter();
		transport = new WsTransport({ db, siteId: "hub", eventBus });
		transport.start();
	});

	afterEach(() => {
		transport.stop();
		db.close();
		jest.useRealTimers();
	});

	it("a thrown send followed by a later write resumes in order without a reconnect", async () => {
		// Real transport for the changelog path; snapshot seeding and the
		// durable-work spool need tables this hermetic DB does not carry.
		const wsTransport = {
			addPeer: transport.addPeer.bind(transport),
			removePeer: transport.removePeer.bind(transport),
			handleChangelogAck: transport.handleChangelogAck.bind(transport),
			drainChangelog: transport.drainChangelog.bind(transport),
			resumeChangelogDrain: transport.resumeChangelogDrain.bind(transport),
			seedNewPeer: () => {},
			drainDurableWorkSpool: () => {},
			continueSnapshotSeed: () => {},
			continueRowPull: () => {},
			continueConsistencyStream: () => {},
		} as any;
		const handlers = createWsHandlers({
			connectionManager: new WsConnectionManager(),
			keyManager: {} as any,
			wsTransport,
			sendRetryMs: SEND_RETRY_MS,
		});

		const delivered: string[] = [];
		let throwNext = false;
		const ws = {
			data: {
				siteId: PEER,
				symmetricKey: key,
				fingerprint: "fp",
				sendState: "ready",
				phase: "authenticated",
			},
			send: (frame: Uint8Array) => {
				if (throwNext) {
					throwNext = false;
					throw new Error("socket write failed");
				}
				const decoded = decodeFrame(frame, key);
				if (decoded.ok && decoded.value.type === WsMessageType.CHANGELOG_PUSH) {
					for (const entry of (decoded.value.payload as ChangelogPushPayload).entries) {
						delivered.push(entry.hlc);
					}
				}
				return 1;
			},
			close: () => {},
			ping: () => {},
		} as any;
		handlers.websocket.open(ws);

		throwNext = true;
		const a = await writeLive(1);
		expect(delivered).toEqual([]);
		const b = await writeLive(2);
		// B is held behind the refused A; an ACK for it must not skip A.
		expect(delivered).not.toContain(b);
		transport.handleChangelogAck(PEER, { cursor: b });
		expect(getConfirmedSyncWatermark(db, PEER) < a).toBe(true);

		// No drain() arrives for a thrown send; the hub's own retry recovers,
		// and only once its delay has elapsed.
		jest.advanceTimersByTime(SEND_RETRY_MS - 1);
		await flushMicrotasks();
		expect(delivered).toEqual([]);
		jest.advanceTimersByTime(1);
		await flushMicrotasks();
		expect(delivered).toEqual([a, b]);
		expect(getPeerCursor(db, PEER)?.last_sent).toBe(b);

		const c = await writeLive(3);
		expect(delivered).toEqual([a, b, c]);
	});
});

// #1031: the spoke's client WebSocket has no `drain` event. A refused changelog
// drain must resume soon after the socket buffer falls back under the limit,
// not on the next receive-liveness tick (up to 60s later), and the resume poll
// must not outlive the refusal, the socket, or the client.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, jest } from "bun:test";
import { randomBytes } from "node:crypto";
import { applyDurableWorkSchema } from "@bound/core";
import { HLC_ZERO, type Logger, TypedEventEmitter } from "@bound/shared";
import { getPeerCursor } from "../peer-cursor.js";
import { WsSyncClient } from "../ws-client.js";
import type { ChangelogPushPayload } from "../ws-frames.js";
import { decodeFrame, WsMessageType } from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";
import { addRecoveryFixtureSchema } from "./recovery-fixture.js";

const KEY = new Uint8Array(32).fill(7);
const HUB = "hub";
const SPOKE = "spoke";

function createDb(): Database {
	const db = new Database(":memory:");
	applyDurableWorkSchema(db);
	addRecoveryFixtureSchema(db);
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

interface LogEntry {
	level: string;
	msg: string;
}

function captureLogger(entries: LogEntry[]): Logger {
	const at = (level: string) => (msg: string) => {
		entries.push({ level, msg });
	};
	return {
		debug: at("debug"),
		info: at("info"),
		warn: at("warn"),
		error: at("error"),
	} as unknown as Logger;
}

/** A client socket whose buffer only empties when the test moves bytes. */
interface FakeWs {
	readyState: number;
	bufferedAmount: number;
	throwNext: boolean;
	bufferReads: number;
	queue: Uint8Array[];
	closed: boolean;
	onClose: (() => void) | null;
	send(b: Uint8Array): void;
	close(): void;
}

function fakeWs(initialBuffered = 0): FakeWs {
	let buffered = initialBuffered;
	const ws: FakeWs = {
		readyState: WebSocket.OPEN,
		get bufferedAmount() {
			ws.bufferReads++;
			return buffered;
		},
		set bufferedAmount(value: number) {
			buffered = value;
		},
		throwNext: false,
		bufferReads: 0,
		queue: [],
		closed: false,
		onClose: null,
		send(b: Uint8Array) {
			if (ws.throwNext) {
				ws.throwNext = false;
				throw new Error("socket write failed");
			}
			ws.queue.push(new Uint8Array(b));
			buffered += b.byteLength;
		},
		close() {
			ws.closed = true;
			ws.readyState = WebSocket.CLOSED;
			ws.onClose?.();
		},
	};
	return ws;
}

interface ClientInternals {
	ws: FakeWs | null;
	sendState: "ready" | "pressured";
	refusedSendResumeTimer: unknown;
	lastStuckBufferedAmount: number | null;
	send(frame: Uint8Array): boolean;
	handleClose(): void;
	checkDeadButOpenSocket(): void;
}

function stubTransport(calls: string[]) {
	return {
		addPeer: () => {},
		removePeer: () => {},
		handleChangelogPush: () => {},
		handleChangelogAck: () => {},
		drainChangelog: () => {},
		resumeChangelogDrain: () => {
			calls.push("changelog");
		},
		handleRelayDeliver: () => {},
		handleRelayAck: () => {},
		handleSpoolTransfer: () => {},
		handleSpoolTransferAck: () => {},
		drainDurableWorkSpool: (_peer: string, reason?: string) => {
			calls.push(`spool:${reason}`);
		},
		applySnapshotChunk: () => 0,
		applyColumnChunk: () => {},
	} as never;
}

function makeClient(opts: { limit: number; wsTransport: unknown; logger?: Logger }): {
	client: WsSyncClient;
	internal: ClientInternals;
} {
	const client = new WsSyncClient({
		hubUrl: "http://localhost:1",
		privateKey: {} as CryptoKey,
		siteId: SPOKE,
		keyManager: {} as never,
		hubSiteId: HUB,
		backpressureLimit: opts.limit,
		wsTransport: opts.wsTransport as never,
		logger: opts.logger,
	});
	return { client, internal: client as unknown as ClientInternals };
}

describe("refused changelog drain resumes without the liveness tick (#1031)", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		jest.useRealTimers();
	});

	it("drains a backlog many times the buffer limit within seconds of simulated time", () => {
		jest.useFakeTimers();
		const LIMIT = 64 * 1024;
		const RATE_PER_STEP = 16 * 1024; // bytes the link moves per 10 ms step
		const ROWS = 3000;
		const logs: LogEntry[] = [];
		const logger = captureLogger(logs);

		const db = createDb();
		const transport = new WsTransport({
			db,
			siteId: SPOKE,
			eventBus: new TypedEventEmitter(),
			changelogDrainSliceBytes: 8 * 1024,
			logger,
		});
		transport.start();
		const { client, internal } = makeClient({ limit: LIMIT, wsTransport: transport, logger });
		cleanups.push(() => {
			client.close();
			transport.stop();
			db.close();
		});

		const hlcs: string[] = [];
		for (let i = 0; i < ROWS; i++) {
			const hlc = `2026-12-27T07:00:00.000Z_${String(i + 1).padStart(6, "0")}_${SPOKE}`;
			hlcs.push(hlc);
			db.run(
				`INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data)
				 VALUES (?, 'semantic_memory', ?, ?, ?, ?)`,
				[
					hlc,
					`m-${i}`,
					SPOKE,
					new Date().toISOString(),
					JSON.stringify({ v: randomBytes(160).toString("hex") }),
				],
			);
		}

		// No handleOpen(): no liveness or dead-socket timer is armed at all, so any
		// progress past the first refused window comes from the resume path.
		const ws = fakeWs();
		internal.ws = ws;
		transport.addPeer(HUB, (frame) => client.send(frame), KEY);

		const delivered: string[] = [];
		let credit = 0;
		const flush = (): void => {
			credit = Math.min(credit + RATE_PER_STEP, LIMIT);
			while (ws.queue.length > 0 && credit >= (ws.queue[0] as Uint8Array).byteLength) {
				const frame = ws.queue.shift() as Uint8Array;
				ws.bufferedAmount -= frame.byteLength;
				credit -= frame.byteLength;
				const decoded = decodeFrame(frame, KEY);
				if (!decoded.ok || decoded.value.type !== WsMessageType.CHANGELOG_PUSH) continue;
				const entries = (decoded.value.payload as ChangelogPushPayload).entries;
				for (const e of entries) delivered.push(e.hlc);
				const last = entries[entries.length - 1];
				if (last) transport.handleChangelogAck(HUB, { cursor: last.hlc });
			}
		};

		transport.drainChangelog(HUB, { reconnect: true });
		// 5 s of simulated time in 10 ms steps — well inside one 60 s liveness interval.
		for (let step = 0; step < 500 && delivered.length < ROWS; step++) {
			flush();
			jest.advanceTimersByTime(10);
		}
		flush();
		jest.advanceTimersByTime(10);

		const stats = transport.getOutboundFrameStats(HUB).changelog;
		// Many refused windows, each resumed without a liveness tick.
		expect(stats?.refusedFrames ?? 0).toBeGreaterThan(5);
		expect(stats?.bytes ?? 0).toBeGreaterThan(10 * LIMIT);
		expect(delivered).toEqual(hlcs);
		expect(getPeerCursor(db, HUB)?.last_sent).toBe(hlcs[ROWS - 1]);
		expect(getPeerCursor(db, HUB)?.last_confirmed).toBe(hlcs[ROWS - 1]);

		// Caught up and idle: no resume timer stays armed.
		jest.advanceTimersByTime(5_000);
		expect(internal.refusedSendResumeTimer).toBeNull();

		// Refusal logging stays a transition, not a storm (#596).
		const warns = (msg: string) =>
			logs.filter((e) => e.level === "warn" && e.msg.startsWith(msg)).length;
		expect(warns("WsTransport drain backpressured")).toBeLessThanOrEqual(1);
		expect(warns("WsSyncClient: send backpressured")).toBeLessThanOrEqual(1);
		expect(warns("WsSyncClient: backpressure")).toBeLessThanOrEqual(1);
	});

	it("polls with backoff while full, then gives the spool the first write before the changelog", () => {
		jest.useFakeTimers();
		const calls: string[] = [];
		const { client, internal } = makeClient({ limit: 100, wsTransport: stubTransport(calls) });
		cleanups.push(() => client.close());
		const ws = fakeWs(200);
		internal.ws = ws;

		expect(internal.send(new Uint8Array([1, 2, 3]))).toBe(false);
		expect(internal.refusedSendResumeTimer).not.toBeNull();

		// Still full for 10 s: nothing resumes, and the poll backs off (no busy loop).
		ws.bufferReads = 0;
		jest.advanceTimersByTime(10_000);
		expect(calls).toEqual([]);
		expect(ws.bufferReads).toBeLessThan(30);
		expect(internal.refusedSendResumeTimer).not.toBeNull();

		// The buffer drains: the next poll resumes, spool first (#734).
		ws.bufferedAmount = 0;
		jest.advanceTimersByTime(1_000);
		expect(calls).toEqual(["spool:writable", "changelog"]);
		expect(internal.refusedSendResumeTimer).toBeNull();

		// Nothing refused again: idle, no further resumes.
		jest.advanceTimersByTime(60_000);
		expect(calls).toEqual(["spool:writable", "changelog"]);
	});

	it("a thrown send arms the resume too", () => {
		jest.useFakeTimers();
		const calls: string[] = [];
		const { client, internal } = makeClient({ limit: 100, wsTransport: stubTransport(calls) });
		cleanups.push(() => client.close());
		const ws = fakeWs(0);
		internal.ws = ws;
		ws.throwNext = true;
		expect(internal.send(new Uint8Array([1]))).toBe(false);
		expect(internal.sendState).toBe("ready");
		jest.advanceTimersByTime(1_000);
		expect(calls).toEqual(["spool:writable", "changelog"]);
	});

	it("a send that keeps throwing backs off instead of retrying at the initial delay", () => {
		jest.useFakeTimers();
		const transport = stubTransport([]) as unknown as { resumeChangelogDrain: () => void };
		const { client, internal } = makeClient({ limit: 100, wsTransport: transport });
		cleanups.push(() => client.close());
		const ws = fakeWs(0);
		internal.ws = ws;
		let attempts = 0;
		const failSend = (): void => {
			attempts++;
			ws.throwNext = true;
			expect(internal.send(new Uint8Array([1]))).toBe(false);
		};
		transport.resumeChangelogDrain = failSend;

		failSend();
		jest.advanceTimersByTime(10_000);
		// A fixed 25 ms retry would make about 400 attempts.
		expect(attempts).toBeGreaterThan(5);
		expect(attempts).toBeLessThan(20);

		// A successful send ends the episode; the next failure starts fast again.
		transport.resumeChangelogDrain = () => {};
		jest.advanceTimersByTime(1_000);
		expect(internal.send(new Uint8Array([1]))).toBe(true);
		transport.resumeChangelogDrain = failSend;
		attempts = 0;
		failSend();
		jest.advanceTimersByTime(25);
		expect(attempts).toBe(2);
	});

	it("disconnect and close clear a pending resume", () => {
		jest.useFakeTimers();
		const calls: string[] = [];
		const { client, internal } = makeClient({ limit: 100, wsTransport: stubTransport(calls) });
		cleanups.push(() => client.close());
		internal.ws = fakeWs(200);
		expect(internal.send(new Uint8Array([1]))).toBe(false);
		expect(internal.refusedSendResumeTimer).not.toBeNull();
		internal.handleClose();
		expect(internal.refusedSendResumeTimer).toBeNull();

		const second = makeClient({ limit: 100, wsTransport: stubTransport(calls) });
		cleanups.push(() => second.client.close());
		second.internal.ws = fakeWs(200);
		expect(second.internal.send(new Uint8Array([1]))).toBe(false);
		second.client.close();
		expect(second.internal.refusedSendResumeTimer).toBeNull();
		jest.advanceTimersByTime(10_000);
		expect(calls).toEqual([]);
	});

	it("a dead-but-open socket is still force-closed while a resume is pending", () => {
		jest.useFakeTimers();
		const calls: string[] = [];
		const { client, internal } = makeClient({ limit: 100, wsTransport: stubTransport(calls) });
		cleanups.push(() => client.close());
		const ws = fakeWs(50); // under the limit, never flushes
		ws.onClose = () => internal.handleClose();
		internal.ws = ws;
		ws.throwNext = true;
		expect(internal.send(new Uint8Array([1]))).toBe(false);
		expect(internal.refusedSendResumeTimer).not.toBeNull();

		internal.checkDeadButOpenSocket();
		expect(internal.lastStuckBufferedAmount).toBe(50);
		jest.advanceTimersByTime(1_000); // the resume fires; the buffer stays stuck
		expect(calls).toEqual(["spool:writable", "changelog"]);
		internal.checkDeadButOpenSocket();
		expect(ws.closed).toBe(true);
		expect(internal.refusedSendResumeTimer).toBeNull();
	});
});

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { WsTransport } from "../ws-transport.js";
import { waitFor } from "./wait-helpers.js";

const KEY = new Uint8Array(32).fill(7);
const GRACE = 300_000;
let db: Database | undefined;
let transport: WsTransport | undefined;

afterEach(() => {
	transport?.stop();
	transport = undefined;
	db?.close();
	db = undefined;
});

interface Harness {
	hub: WsTransport;
	bus: TypedEventEmitter;
	calls: Array<Record<string, number>>;
	clock: { now: number };
}

/** A hub on a controlled clock; ticks are driven through `connected_peers:refresh`. */
function create(
	options: {
		isHub?: boolean;
		previous?: Record<string, number>;
		clock?: { now: number };
		bus?: TypedEventEmitter;
		calls?: Array<Record<string, number>>;
		fail?: () => boolean;
	} = {},
): Harness {
	db ??= new Database(":memory:");
	applySchema(db);
	const clock = options.clock ?? { now: Date.parse("2026-12-29T06:00:00.000Z") };
	const bus = options.bus ?? new TypedEventEmitter();
	const calls = options.calls ?? [];
	transport = new WsTransport({
		db,
		siteId: "hub",
		eventBus: bus,
		isHub: options.isHub ?? true,
		connectedPeerGraceMs: GRACE,
		connectedPeersRefreshMs: 3_600_000,
		now: () => clock.now,
		previouslyConnectedPeers: () => options.previous ?? {},
		onConnectedPeersChange: (horizons) => {
			if (options.fail?.()) throw new Error("SQLITE_BUSY");
			calls.push({ ...horizons });
		},
	});
	transport.start();
	return { hub: transport, bus, calls, clock };
}

const tick = (h: Harness) => h.bus.emit("connected_peers:refresh", {});

test("a hub announces a new peer at once with a horizon one grace period ahead (#1042)", () => {
	const h = create();
	const t0 = h.clock.now;
	h.hub.addPeer("spoke-a", () => true, KEY);
	h.hub.addPeer("spoke-a", () => true, KEY); // replaced socket: no change
	expect(h.calls).toEqual([{}, { "spoke-a": t0 + GRACE }]);
});

test("every tick moves a connected peer's horizon, however long since the last write", () => {
	// Defect 1: a tick that skipped a young stamp left it to age a further interval.
	const h = create();
	const t0 = h.clock.now;
	h.hub.addPeer("spoke-a", () => true, KEY);
	h.clock.now = t0 + 59_000;
	tick(h);
	h.clock.now = t0 + 59_000 + 130_000; // a freeze held the timer back
	tick(h);
	expect(h.calls.slice(1)).toEqual([
		{ "spoke-a": t0 + GRACE },
		{ "spoke-a": t0 + 59_000 + GRACE },
		{ "spoke-a": t0 + 189_000 + GRACE },
	]);
});

test("a departed peer keeps the horizon its last sight gave it, then drops out", () => {
	const h = create();
	const t0 = h.clock.now;
	h.hub.addPeer("spoke-a", () => true, KEY);
	h.clock.now = t0 + 10_000;
	h.hub.removePeer("spoke-a");
	h.clock.now = t0 + 100_000;
	tick(h);
	expect(h.calls.at(-1)).toEqual({ "spoke-a": t0 + 10_000 + GRACE });
	h.clock.now = t0 + 10_000 + GRACE;
	tick(h);
	expect(h.calls.at(-1)).toEqual({});
});

test("a brief drop and reconnect announces nothing", () => {
	const h = create();
	h.hub.addPeer("spoke-a", () => true, KEY);
	h.hub.removePeer("spoke-a");
	h.hub.addPeer("spoke-a", () => true, KEY);
	expect(h.calls).toHaveLength(2);
	tick(h);
	expect(h.calls.at(-1)).toEqual({ "spoke-a": h.clock.now + GRACE });
});

test("a restarted hub holds a previous peer only for what remains of its grace period", () => {
	// Defect 2: each restart granted a fresh grace period.
	const clock = { now: Date.parse("2026-12-29T06:00:00.000Z") };
	const horizon = clock.now + GRACE;
	clock.now += 240_000;
	let h = create({ clock, previous: { "spoke-a": horizon } });
	expect(h.calls).toEqual([{ "spoke-a": horizon }]);
	h.hub.stop();
	clock.now += 59_000;
	h = create({ clock, previous: { "spoke-a": horizon } });
	expect(h.calls).toEqual([{ "spoke-a": horizon }]);
	h.hub.stop();
	clock.now = horizon;
	h = create({ clock, previous: { "spoke-a": horizon } });
	expect(h.calls).toEqual([{}]);
});

test("a restarted hub never holds a previous peer beyond one grace period from now", () => {
	const clock = { now: Date.parse("2026-12-29T06:00:00.000Z") };
	const h = create({ clock, previous: { "spoke-a": clock.now + 3 * GRACE } });
	expect(h.calls).toEqual([{ "spoke-a": clock.now + GRACE }]);
});

test("a peer reconnecting after a restart is announced from the connection, not the old horizon", () => {
	const clock = { now: Date.parse("2026-12-29T06:00:00.000Z") };
	const h = create({ clock, previous: { "spoke-b": clock.now + 10_000 } });
	h.hub.addPeer("spoke-b", () => true, KEY); // was held: no change written
	expect(h.calls).toHaveLength(1);
	clock.now += 20_000;
	tick(h);
	expect(h.calls.at(-1)).toEqual({ "spoke-b": clock.now + GRACE });
});

test("shutdown announces nothing", () => {
	const h = create();
	h.hub.addPeer("spoke-a", () => true, KEY);
	h.hub.stop();
	h.hub.removePeer("spoke-a");
	tick(h);
	expect(h.calls).toHaveLength(2);
});

test("a spoke never announces connected peers", () => {
	const h = create({ isHub: false, previous: { x: Date.now() + GRACE } });
	h.hub.addPeer("hub-site", () => true, KEY);
	h.hub.removePeer("hub-site");
	tick(h);
	expect(h.calls).toEqual([]);
});

test("a failed announcement is retried on the next tick", () => {
	let failures = 0;
	const h = create({ fail: () => failures-- > 0 });
	const t0 = h.clock.now;
	h.hub.addPeer("spoke-a", () => true, KEY);
	failures = 1;
	h.hub.removePeer("spoke-a");
	h.clock.now = t0 + GRACE;
	tick(h); // throws inside, logged
	expect(h.calls.at(-1)).toEqual({ "spoke-a": t0 + GRACE });
	tick(h);
	expect(h.calls.at(-1)).toEqual({});
});

test("the refresh timer rewrites on its own", async () => {
	const calls: Array<Record<string, number>> = [];
	db = new Database(":memory:");
	applySchema(db);
	transport = new WsTransport({
		db,
		siteId: "hub",
		eventBus: new TypedEventEmitter(),
		isHub: true,
		connectedPeersRefreshMs: 20,
		onConnectedPeersChange: (horizons) => calls.push({ ...horizons }),
	});
	transport.start();
	transport.addPeer("spoke-a", () => true, KEY);
	// Start and the new peer announce once each; only the timer can add the rest.
	expect(calls).toHaveLength(2);
	await waitFor({
		description: "two announcements from the refresh timer",
		observe: () => calls.length,
		isReady: (n) => n >= 4,
		timeoutMs: 4_000,
	});
});

test("starting twice leaves one refresh timer and one refresh listener", () => {
	const h = create();
	const internals = h.hub as unknown as {
		connectedPeersRefreshTimer: ReturnType<typeof setInterval> | null;
	};
	const timer = internals.connectedPeersRefreshTimer;
	h.hub.start();
	expect(internals.connectedPeersRefreshTimer).toBe(timer);
	const before = h.calls.length;
	tick(h);
	expect(h.calls.length).toBe(before + 1);
	h.hub.stop();
	expect(internals.connectedPeersRefreshTimer).toBeNull();
	tick(h);
	expect(h.calls.length).toBe(before + 1);
});

// #377: nonterminal forceReconnect() and partial-wedge self-healing, driven over a
// real WS cluster (servers on port 0, real DBs). Only private timer/state fields
// are observed through the internals cast, following ws-client-timers.test.ts.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { updatePeerCursor } from "../peer-cursor.js";
import { clearColumnCache } from "../reducers.js";
import type { WsSyncClient } from "../ws-client.js";
import { ConsistencyTimeoutError } from "../ws-transport.js";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";

interface ClientInternals {
	ws: WebSocket | null;
	connected: boolean;
	socketGeneration: number;
	reconnectTimer: ReturnType<typeof setTimeout> | null;
	reconnectInterval: number;
	stopped: boolean;
	forceReconnectPending: boolean;
	config: { db?: unknown; hubSiteId: string };
	observePartialWedge(result: { requested: number; skipped?: string }): void;
	observeBackfillFailure(error: unknown): void;
	seedPartialWedgeBaseline(): void;
	wedgeDetector: { threshold: number; stalledObservations: number } | null;
}

function internals(client: WsSyncClient): ClientInternals {
	return client as unknown as ClientInternals;
}

async function waitFor(pred: () => boolean, attempts = 120): Promise<boolean> {
	for (let i = 0; i < attempts; i++) {
		if (pred()) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return false;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("WsSyncClient.forceReconnect", () => {
	let cluster: WsTestCluster;

	beforeEach(async () => {
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: randomBytes(6).toString("hex"),
		});
	});

	afterEach(async () => {
		clearColumnCache();
		await cluster.cleanup();
	});

	it("cycles an open socket and dials at once, bypassing and preserving backoff", async () => {
		const client = cluster.spokes[0].wsClient;
		const ci = internals(client);
		expect(ci.connected).toBe(true);
		const before = ci.socketGeneration;
		// A 60s backoff would park an ordinary reconnect past the test deadline.
		ci.reconnectInterval = 60;

		expect(client.forceReconnect("test")).toBe("cycling");
		expect(await waitFor(() => ci.connected && ci.socketGeneration === before + 1, 80)).toBe(true);
		expect(ci.reconnectInterval).toBe(60);
		expect(ci.forceReconnectPending).toBe(false);
	});

	it("coalesces repeated requests into one new socket", async () => {
		const client = cluster.spokes[0].wsClient;
		const ci = internals(client);
		const before = ci.socketGeneration;

		expect(client.forceReconnect()).toBe("cycling");
		expect(client.forceReconnect()).toBe("in_progress");
		expect(client.forceReconnect()).toBe("in_progress");
		expect(await waitFor(() => ci.connected && ci.socketGeneration > before, 80)).toBe(true);
		await sleep(150);
		expect(ci.socketGeneration).toBe(before + 1);
		expect(ci.reconnectTimer).toBeNull();
	});

	it("loses to a terminal close() issued before the cycled socket finishes closing", async () => {
		const client = cluster.spokes[0].wsClient;
		const ci = internals(client);
		const before = ci.socketGeneration;

		expect(client.forceReconnect()).toBe("cycling");
		client.close();
		await sleep(250);
		expect(ci.stopped).toBe(true);
		expect(ci.ws).toBeNull();
		expect(ci.reconnectTimer).toBeNull();
		expect(ci.socketGeneration).toBe(before);
		expect(client.forceReconnect()).toBe("stopped");
	});

	it("cancels a pending backoff timer and dials now when no socket exists", async () => {
		const client = cluster.spokes[0].wsClient;
		const ci = internals(client);
		const before = ci.socketGeneration;
		ci.reconnectInterval = 60;
		ci.ws?.close();
		expect(await waitFor(() => ci.ws === null && ci.reconnectTimer !== null, 80)).toBe(true);

		expect(client.forceReconnect()).toBe("dialing");
		expect(client.forceReconnect()).toBe("in_progress");
		expect(await waitFor(() => ci.connected && ci.socketGeneration === before + 1, 80)).toBe(true);
		expect(ci.reconnectTimer).toBeNull();
	});
});

describe("WsSyncClient partial-wedge self-healing", () => {
	let cluster: WsTestCluster;

	beforeEach(async () => {
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: randomBytes(6).toString("hex"),
		});
		// The harness builds the client without `db`; wire the spoke DB so the
		// detector can read sync_state.last_received for the hub.
		const ci = internals(cluster.spokes[0].wsClient);
		ci.config.db = cluster.spokes[0].db;
	});

	afterEach(async () => {
		clearColumnCache();
		await cluster.cleanup();
	});

	function pinCursor(hlc: string): void {
		const ci = internals(cluster.spokes[0].wsClient);
		updatePeerCursor(cluster.spokes[0].db, ci.config.hubSiteId, { last_received: hlc });
	}

	/** Pin the cursor and re-base the detector on it, as handleOpen does. */
	function openAt(hlc: string): void {
		pinCursor(hlc);
		internals(cluster.spokes[0].wsClient).seedPartialWedgeBaseline();
	}

	it("threshold 3 forces one reconnect on the third stalled pass, not earlier or later", async () => {
		const ci = internals(cluster.spokes[0].wsClient);
		const before = ci.socketGeneration;
		openAt("2026-12-01T23:01:46.439Z_0000_hub");
		ci.reconnectInterval = 60;

		ci.observePartialWedge({ requested: 2 });
		ci.observePartialWedge({ requested: 2 });
		await sleep(100);
		expect(ci.socketGeneration).toBe(before);
		expect(ci.wedgeDetector?.stalledObservations).toBe(2);

		ci.observePartialWedge({ requested: 1 });
		expect(await waitFor(() => ci.connected && ci.socketGeneration === before + 1, 80)).toBe(true);
		// The trip produced exactly one cycle; the new socket re-based the count.
		await sleep(150);
		expect(ci.socketGeneration).toBe(before + 1);
		expect(ci.wedgeDetector?.stalledObservations).toBe(0);
	});

	it("ignores skipped passes and resets on cursor progress or cleared drift", async () => {
		const ci = internals(cluster.spokes[0].wsClient);
		const before = ci.socketGeneration;
		openAt("2026-12-01T23:00:00.000Z_0000_hub");

		ci.observePartialWedge({ requested: 1 });
		ci.observePartialWedge({ requested: 1 });
		// Skipped passes are not observations: they neither count nor reset.
		ci.observePartialWedge({ requested: 0, skipped: "cooldown" });
		ci.observePartialWedge({ requested: 0, skipped: "running" });
		expect(ci.wedgeDetector?.stalledObservations).toBe(2);
		// A drift-free pass resets.
		ci.observePartialWedge({ requested: 0 });
		expect(ci.wedgeDetector?.stalledObservations).toBe(0);
		ci.observePartialWedge({ requested: 1 });
		ci.observePartialWedge({ requested: 1 });
		// Changelog progress resets and re-bases.
		pinCursor("2026-12-01T23:30:00.000Z_0000_hub");
		ci.observePartialWedge({ requested: 1 });
		expect(ci.wedgeDetector?.stalledObservations).toBe(0);
		ci.observePartialWedge({ requested: 1 });
		ci.observePartialWedge({ requested: 1 });
		expect(ci.wedgeDetector?.stalledObservations).toBe(2);
		await sleep(150);
		expect(ci.socketGeneration).toBe(before);
	});

	it("a reconnect re-bases the count on the cursor at open", async () => {
		const ci = internals(cluster.spokes[0].wsClient);
		const before = ci.socketGeneration;
		openAt("2026-12-01T23:00:00.000Z_0000_hub");
		ci.observePartialWedge({ requested: 1 });
		ci.observePartialWedge({ requested: 1 });
		expect(ci.wedgeDetector?.stalledObservations).toBe(2);

		expect(cluster.spokes[0].wsClient.forceReconnect("test")).toBe("cycling");
		expect(await waitFor(() => ci.connected && ci.socketGeneration === before + 1, 80)).toBe(true);
		expect(ci.wedgeDetector?.stalledObservations).toBe(0);
		// Two more stalled passes on the new socket stay below the threshold.
		ci.observePartialWedge({ requested: 1 });
		ci.observePartialWedge({ requested: 1 });
		await sleep(150);
		expect(ci.socketGeneration).toBe(before + 1);
	});

	it("threshold 0 disables detection", async () => {
		const client = cluster.spokes[0].wsClient;
		const ci = internals(client);
		const Ctor = client.constructor as new (config: unknown) => WsSyncClient;
		const disabled = internals(new Ctor({ ...ci.config, partialWedgeThreshold: 0 }));
		expect(disabled.wedgeDetector).toBeNull();
		expect(internals(new Ctor({ ...ci.config })).wedgeDetector?.threshold).toBe(3);

		// The live client with its detector disabled never cycles.
		ci.wedgeDetector = null;
		const before = ci.socketGeneration;
		openAt("2026-12-01T23:00:00.000Z_0000_hub");
		for (let i = 0; i < 6; i++) ci.observePartialWedge({ requested: 1 });
		await sleep(100);
		expect(ci.socketGeneration).toBe(before);
	});

	it("is disabled without a db", async () => {
		const ci = internals(cluster.spokes[0].wsClient);
		ci.config.db = undefined;
		const before = ci.socketGeneration;
		for (let i = 0; i < 6; i++) ci.observePartialWedge({ requested: 1 });
		await sleep(100);
		expect(ci.socketGeneration).toBe(before);
	});

	it("repeated consistency timeouts with a frozen changelog cursor force a reconnect", async () => {
		const ci = internals(cluster.spokes[0].wsClient);
		const before = ci.socketGeneration;
		openAt("2026-12-10T05:00:00.000Z_0000_hub");
		ci.reconnectInterval = 60;

		ci.observeBackfillFailure(new ConsistencyTimeoutError());
		ci.observeBackfillFailure(new ConsistencyTimeoutError());
		await sleep(100);
		expect(ci.socketGeneration).toBe(before);
		expect(ci.wedgeDetector?.stalledObservations).toBe(2);

		ci.observeBackfillFailure(new ConsistencyTimeoutError());
		expect(await waitFor(() => ci.connected && ci.socketGeneration === before + 1, 80)).toBe(true);
	});

	it("a consistency timeout counts as a stall only while the cursor is frozen", () => {
		const ci = internals(cluster.spokes[0].wsClient);
		openAt("2026-12-10T05:00:00.000Z_0000_hub");
		ci.observeBackfillFailure(new ConsistencyTimeoutError());
		ci.observeBackfillFailure(new ConsistencyTimeoutError());
		expect(ci.wedgeDetector?.stalledObservations).toBe(2);
		// Changelog progress between timeouts is not a wedge.
		pinCursor("2026-12-10T05:10:00.000Z_0000_hub");
		ci.observeBackfillFailure(new ConsistencyTimeoutError());
		expect(ci.wedgeDetector?.stalledObservations).toBe(0);
	});

	it("other backfill failures are not wedge observations", () => {
		const ci = internals(cluster.spokes[0].wsClient);
		openAt("2026-12-10T05:00:00.000Z_0000_hub");
		ci.observeBackfillFailure(new ConsistencyTimeoutError());
		ci.observeBackfillFailure(new Error("Consistency request abandoned: connection closed"));
		ci.observeBackfillFailure(new Error("row pull boom"));
		ci.observeBackfillFailure("not an error");
		expect(ci.wedgeDetector?.stalledObservations).toBe(1);
	});
});

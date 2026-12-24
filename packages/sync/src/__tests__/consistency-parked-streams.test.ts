import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

/**
 * Two consistency streams for one spoke can be in flight on the hub at once
 * (a backfill plus an operator consistency check, or a stream still serving a
 * request its requester already timed out on). When both park on a refused
 * send, each must resume on drain; a stream displaced from the parking slot is
 * never resumed and its requester waits out the five-minute deadline.
 */

type PeerInternals = {
	peerConnections: Map<string, { sendFrame: (frame: Uint8Array) => boolean }>;
	backfillRunning: boolean;
	pendingConsistencyStream: Map<string, Map<string, unknown>>;
};

function internals(value: unknown): PeerInternals {
	return value as PeerInternals;
}

function settlesWithin<T>(promise: Promise<T>, ms: number): Promise<"settled" | "pending"> {
	return Promise.race([
		promise.then(
			() => "settled" as const,
			() => "settled" as const,
		),
		new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), ms)),
	]);
}

describe("parked consistency streams on one peer", () => {
	let cluster: WsTestCluster;

	beforeEach(async () => {
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: `parked-${randomBytes(4).toString("hex")}`,
		});
		const spoke = internals(cluster.spokes[0].wsTransport);
		await waitFor({
			description: "initial backfill idle",
			observe: () => spoke.backfillRunning,
			isReady: (running) => !running,
			timeoutMs: 10_000,
		});
	});

	afterEach(async () => {
		await cluster.cleanup();
	});

	it("resumes every parked stream so concurrent requests both complete", async () => {
		const hub = cluster.hub.wsTransport;
		const spokeNode = cluster.spokes[0];
		const peer = internals(hub).peerConnections.get(spokeNode.siteId);
		if (!peer) throw new Error("hub has no peer for the spoke");
		const realSend = peer.sendFrame;
		let refusing = true;
		let refusedSends = 0;
		peer.sendFrame = (frame) => {
			if (!refusing) return realSend(frame);
			refusedSends++;
			return false;
		};

		const first = spokeNode.wsTransport.requestConsistency([]);
		const second = spokeNode.wsTransport.requestConsistency([]);
		first.catch(() => {});
		second.catch(() => {});

		await waitFor({
			description: "both hub streams attempted a refused send",
			observe: () => refusedSends,
			isReady: (count) => count >= 2,
			timeoutMs: 5_000,
		});

		refusing = false;
		hub.continueConsistencyStream(spokeNode.siteId);

		expect(await settlesWithin(second, 5_000)).toBe("settled");
		expect(await settlesWithin(first, 5_000)).toBe("settled");
		await expect(first).resolves.toBeInstanceOf(Map);
		await expect(second).resolves.toBeInstanceOf(Map);
		expect(internals(hub).pendingConsistencyStream.has(spokeNode.siteId)).toBe(false);
	});

	it("leaves streams parked behind a still-refused resend for the next drain", async () => {
		const hub = cluster.hub.wsTransport;
		const spokeNode = cluster.spokes[0];
		const peer = internals(hub).peerConnections.get(spokeNode.siteId);
		if (!peer) throw new Error("hub has no peer for the spoke");
		const realSend = peer.sendFrame;
		let refusing = true;
		let refusedSends = 0;
		peer.sendFrame = (frame) => {
			if (!refusing) return realSend(frame);
			refusedSends++;
			return false;
		};

		const first = spokeNode.wsTransport.requestConsistency([]);
		const second = spokeNode.wsTransport.requestConsistency([]);
		first.catch(() => {});
		second.catch(() => {});
		await waitFor({
			description: "both hub streams attempted a refused send",
			observe: () => refusedSends,
			isReady: (count) => count >= 2,
			timeoutMs: 5_000,
		});

		// Drain fires while the socket is still full: retry just the first frame.
		const beforeRetry = refusedSends;
		hub.continueConsistencyStream(spokeNode.siteId);
		expect(refusedSends).toBe(beforeRetry + 1);

		refusing = false;
		hub.continueConsistencyStream(spokeNode.siteId);
		expect(await settlesWithin(second, 5_000)).toBe("settled");
		expect(await settlesWithin(first, 5_000)).toBe("settled");
		await expect(first).resolves.toBeInstanceOf(Map);
		await expect(second).resolves.toBeInstanceOf(Map);
	});
});

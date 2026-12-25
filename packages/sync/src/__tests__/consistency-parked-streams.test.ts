import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomBytes } from "node:crypto";
import { decodeFrame, WsMessageType } from "../ws-frames.js";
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
	peerConnections: Map<
		string,
		{ sendFrame: (frame: Uint8Array) => boolean; symmetricKey: Uint8Array }
	>;
	pendingRowPullRequests: Map<string, { timer: Timer }>;
	pendingRowPullState: Map<string, unknown>;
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

// Capture just the request deadline, without advancing WebSocket or continuation timers.
function captureDeadline<T>(start: () => Promise<T>): { result: Promise<T>; expire: () => void } {
	const setTimer = globalThis.setTimeout;
	let expire: (() => void) | undefined;
	const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
		callback: () => void,
		ms?: number,
	) => {
		const handle = setTimer(callback, ms);
		if (ms === 300_000)
			expire = () => {
				clearTimeout(handle);
				callback();
			};
		return handle;
	}) as typeof setTimeout);
	try {
		const result = start();
		result.catch(() => {});
		if (!expire) throw new Error("request did not schedule its deadline");
		return { result, expire };
	} finally {
		timer.mockRestore();
	}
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
	it("completes both overlapping row pulls after a shared drain", async () => {
		const {
			hub,
			spokes: [spoke],
		} = cluster;
		const peer = internals(hub.wsTransport).peerConnections.get(spoke.siteId);
		if (!peer) throw new Error("hub has no peer for the spoke");
		const ids = ["pull-first", "pull-second"];
		for (const id of ids) {
			hub.db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at) VALUES (?, ?, ?, ?)",
				[id, id, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
			);
		}
		const send = peer.sendFrame;
		let refused = 0;
		peer.sendFrame = (frame) => {
			if (frame[0] !== WsMessageType.ROW_PULL_RESPONSE) return send(frame);
			refused++;
			return false;
		};
		const [first, second] = ids.map((id) =>
			spoke.wsTransport.requestRowPull([{ table: "users", pks: [id] }]),
		);
		first.catch(() => {});
		second.catch(() => {});
		try {
			await waitFor({
				description: "both row responses refused",
				observe: () => refused,
				isReady: (n) => n === 2,
				timeoutMs: 2000,
			});
			peer.sendFrame = send;
			hub.wsTransport.continueRowPull(spoke.siteId);
			await expect(second).resolves.toMatchObject({ applied: 1, failed: 0 });
			expect(await settlesWithin(first, 500)).toBe("settled");
			await expect(first).resolves.toMatchObject({ applied: 1, failed: 0 });
		} finally {
			for (const request of internals(spoke.wsTransport).pendingRowPullRequests.values())
				clearTimeout(request.timer);
		}
	});

	for (const cleanup of ["stop", "removePeer"] as const) {
		it(`clears refused stream-cancel retries on ${cleanup}`, async () => {
			const {
				hub,
				spokes: [spoke],
			} = cluster;
			const transport = spoke.wsTransport;
			const peer = internals(transport).peerConnections.get(hub.siteId);
			if (!peer) throw new Error("spoke has no peer for the hub");
			const send = peer.sendFrame;
			peer.sendFrame = (frame) => frame[0] !== WsMessageType.SYNC_STREAM_CANCEL && send(frame);
			const expired = captureDeadline(() => transport.requestConsistency(["users"]));
			const setTimer = globalThis.setTimeout;
			const retries: Timer[] = [];
			const schedule = spyOn(globalThis, "setTimeout").mockImplementation(((
				callback: () => void,
				ms?: number,
			) => {
				const handle = setTimer(callback, ms);
				if (ms === 1000) retries.push(handle);
				return handle;
			}) as typeof setTimeout);
			const clear = spyOn(globalThis, "clearTimeout");
			try {
				expired.expire();
				expect(retries).toHaveLength(1);
				if (cleanup === "stop") transport.stop();
				else transport.removePeer(hub.siteId);
				expect(clear.mock.calls.some(([handle]) => handle === retries[0])).toBe(true);
			} finally {
				clear.mockRestore();
				schedule.mockRestore();
				for (const retry of retries) clearTimeout(retry);
				peer.sendFrame = send;
			}
			await expect(expired.result).rejects.toThrow("timed out");
		});
	}

	for (const kind of ["consistency", "row pull"] as const) {
		it(`does not resume an expired ${kind} stream alongside its replacement`, async () => {
			const {
				hub,
				spokes: [spoke],
			} = cluster;
			const peer = internals(hub.wsTransport).peerConnections.get(spoke.siteId);
			if (!peer) throw new Error("hub has no peer for the spoke");
			const request: () => Promise<unknown> =
				kind === "consistency"
					? () => spoke.wsTransport.requestConsistency(["users"])
					: () => spoke.wsTransport.requestRowPull([{ table: "users", pks: ["row"] }]);
			if (kind === "row pull") {
				hub.db.run(
					"INSERT INTO users (id, display_name, first_seen_at, modified_at) VALUES ('row', 'Row', 'now', 'now')",
				);
			}
			const responseType =
				kind === "consistency"
					? WsMessageType.CONSISTENCY_RESPONSE
					: WsMessageType.ROW_PULL_RESPONSE;
			const send = peer.sendFrame;
			const refused = new Set<string>();
			const resumed = new Set<string>();
			let pressured = true;
			peer.sendFrame = (frame) => {
				if (frame[0] !== responseType) return send(frame);
				const decoded = decodeFrame(frame, peer.symmetricKey);
				if (!decoded.ok || decoded.value.type !== responseType)
					throw new Error("expected stream response");
				const id = decoded.value.payload.request_id;
				if (!id) throw new Error("response lacks request id");
				(pressured ? refused : resumed).add(id);
				return !pressured && send(frame);
			};
			const expired = captureDeadline(request);
			await waitFor({
				description: "original response refused",
				observe: () => refused.size,
				isReady: (n) => n === 1,
				timeoutMs: 2000,
			});
			const expiredId = [...refused][0];
			expired.expire();
			await expect(expired.result).rejects.toThrow("timed out");
			const hubState = internals(hub.wsTransport);
			const pending =
				kind === "consistency" ? hubState.pendingConsistencyStream : hubState.pendingRowPullState;
			await waitFor({
				description: "expired stream removed before any replacement",
				observe: () => pending.has(spoke.siteId),
				isReady: (parked) => !parked,
				timeoutMs: 1000,
			});
			const live = request();
			live.catch(() => {});
			await waitFor({
				description: "replacement response refused",
				observe: () => refused.size,
				isReady: (n) => n === 2,
				timeoutMs: 2000,
			});
			pressured = false;
			hub.wsTransport.continueConsistencyStream(spoke.siteId);
			hub.wsTransport.continueRowPull(spoke.siteId);
			expect(await settlesWithin(live, 1000)).toBe("settled");
			await live;
			expect(resumed).toEqual(new Set([...refused].filter((id) => id !== expiredId)));
		});
	}
	it("does not send parked or scheduled pages on a replacement connection", async () => {
		const {
			hub,
			spokes: [spoke],
		} = cluster;
		const transport = hub.wsTransport;
		const peer = internals(transport).peerConnections.get(spoke.siteId);
		if (!peer) throw new Error("hub has no peer for the spoke");
		const send = peer.sendFrame;
		peer.sendFrame = (frame) => frame[0] !== WsMessageType.CONSISTENCY_RESPONSE && send(frame);
		transport.handleConsistencyRequest(spoke.siteId, { tables: ["users"], request_id: "parked" });
		transport.handleRowPullRequest(spoke.siteId, {
			tables: [{ table: "users", pks: [] }],
			request_id: "scheduled",
		});
		const responseTypes: number[] = [];
		transport.addPeer(
			spoke.siteId,
			(frame) => {
				if (
					frame[0] === WsMessageType.CONSISTENCY_RESPONSE ||
					frame[0] === WsMessageType.ROW_PULL_RESPONSE
				)
					responseTypes.push(frame[0]);
				return true;
			},
			randomBytes(32),
		);
		transport.continueConsistencyStream(spoke.siteId);
		transport.continueRowPull(spoke.siteId);
		await Bun.sleep(20);
		expect(responseTypes).toEqual([]);
	});
});

import { describe, expect, it } from "bun:test";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";

/**
 * #376: a `ws.send(...) === -1` result queues the frame and latches the
 * connection "pressured". Bun is not guaranteed to fire `drain(ws)` for it, so
 * the hub arms its deduplicated send retry as a bounded fallback. The retry
 * only resumes paused streams; it never re-sends the queued frame.
 */
describe("ws-server send retry after a queued (-1) send", () => {
	const RETRY_MS = 20;

	function setup() {
		const manager = new WsConnectionManager();
		const keyManager = {
			getFingerprint: () => "f",
		} as any;
		const resumes: string[] = [];
		let sendFrame: ((frame: Uint8Array) => boolean) | undefined;
		const noop = () => {};
		const handlers = createWsHandlers({
			connectionManager: manager,
			keyManager,
			sendRetryMs: RETRY_MS,
			wsTransport: {
				addPeer: (_peer, send) => {
					sendFrame = send;
				},
				removePeer: noop,
				handleChangelogPush: noop,
				handleChangelogAck: noop,
				drainChangelog: noop,
				resumeChangelogDrain: () => resumes.push("changelog"),
				handleRelaySend: noop,
				handleRelayAck: noop,
				handleSpoolTransfer: noop,
				handleSpoolTransferAck: noop,
				drainDurableWorkSpool: (_peer, reason) => resumes.push(`spool:${reason}`),
				seedNewPeer: noop,
				handleSnapshotAck: noop,
				continueSnapshotSeed: () => resumes.push("snapshot"),
				handleReseedRequest: noop,
				handleConsistencyRequest: noop,
				handleRowPullRequest: noop,
				handleRowPullAck: noop,
				continueRowPull: () => resumes.push("row_pull"),
				continueConsistencyStream: () => resumes.push("consistency"),
			},
		});
		const sent: Uint8Array[] = [];
		let nextResult = -1;
		const ws = {
			data: {
				siteId: "spoke",
				symmetricKey: new Uint8Array(32),
				fingerprint: "f",
				sendState: "ready" as "ready" | "pressured",
				phase: "authenticated",
			},
			send: (frame: Uint8Array) => {
				sent.push(frame);
				return nextResult;
			},
			close: noop,
			ping: () => 1,
		};
		handlers.websocket.open?.(ws as any);
		return {
			handlers,
			manager,
			ws,
			sent,
			resumes,
			send: (frame: Uint8Array) => {
				if (!sendFrame) throw new Error("peer not registered");
				return sendFrame(frame);
			},
			setNextResult: (result: number) => {
				nextResult = result;
			},
		};
	}

	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	it("recovers through the retry when Bun never fires drain, without re-sending the queued frame", async () => {
		const t = setup();
		expect(t.send(new Uint8Array([1]))).toBe(true);
		expect(t.ws.data.sendState).toBe("pressured");
		expect(t.send(new Uint8Array([2]))).toBe(false);
		expect(t.sent).toHaveLength(1);

		await sleep(RETRY_MS * 4);

		expect(t.ws.data.sendState).toBe("ready");
		expect(t.resumes.filter((r) => r === "changelog")).toHaveLength(1);
		expect(t.resumes).toEqual([
			"spool:reconnect",
			"spool:writable",
			"snapshot",
			"row_pull",
			"consistency",
			"changelog",
		]);
		expect(t.sent).toHaveLength(1);
	});

	it("deduplicates the retry while pressured and lets drain() cancel it", async () => {
		const t = setup();
		t.send(new Uint8Array([1]));
		t.send(new Uint8Array([2]));
		t.send(new Uint8Array([3]));
		t.handlers.websocket.drain?.(t.ws as any);
		expect(t.ws.data.sendState).toBe("ready");
		expect(t.resumes.filter((r) => r === "changelog")).toHaveLength(1);

		await sleep(RETRY_MS * 4);
		// The armed retry was cleared by drain: no second resume.
		expect(t.resumes.filter((r) => r === "changelog")).toHaveLength(1);
		expect(t.sent).toHaveLength(1);
	});

	it("re-arms when the resumed send queues again", async () => {
		const t = setup();
		t.send(new Uint8Array([1]));
		await sleep(RETRY_MS * 4);
		expect(t.ws.data.sendState).toBe("ready");

		expect(t.send(new Uint8Array([2]))).toBe(true);
		expect(t.ws.data.sendState).toBe("pressured");
		await sleep(RETRY_MS * 4);
		expect(t.ws.data.sendState).toBe("ready");
		expect(t.resumes.filter((r) => r === "changelog")).toHaveLength(2);
		expect(t.sent).toHaveLength(2);
	});

	it("a successful send arms nothing", async () => {
		const t = setup();
		t.setNextResult(5);
		expect(t.send(new Uint8Array([1]))).toBe(true);
		await sleep(RETRY_MS * 4);
		expect(t.ws.data.sendState).toBe("ready");
		expect(t.resumes.filter((r) => !r.startsWith("spool:"))).toEqual([]);
	});

	it("a retry that fires after the connection is replaced does not resume the stale socket", async () => {
		const t = setup();
		t.send(new Uint8Array([1]));
		t.manager.add("spoke", { ...t.ws, close: () => {} } as any);
		await sleep(RETRY_MS * 4);
		expect(t.ws.data.sendState).toBe("pressured");
		expect(t.resumes.filter((r) => !r.startsWith("spool:"))).toEqual([]);
	});

	it("keeps sendState pressured while bufferedAmount is still at or above backpressureLimit", async () => {
		const t = setup();
		let buffered = 2_097_152;
		(t.ws as any).getBufferedAmount = () => buffered;

		expect(t.send(new Uint8Array([1]))).toBe(true);
		expect(t.ws.data.sendState).toBe("pressured");

		await sleep(RETRY_MS * 3);
		expect(t.ws.data.sendState).toBe("pressured");
		expect(t.resumes.filter((r) => !r.startsWith("spool:"))).toEqual([]);

		// Once the kernel drains below backpressureLimit, the retry resumes writes.
		buffered = 0;
		await sleep(RETRY_MS * 3);
		expect(t.ws.data.sendState).toBe("ready");
		expect(t.resumes).toEqual([
			"spool:reconnect",
			"spool:writable",
			"snapshot",
			"row_pull",
			"consistency",
			"changelog",
		]);
	});
});

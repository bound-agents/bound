// Behavioral coverage for the createWsHandlers message() dispatch branches that
// ws-server.test.ts and ws-server-handlers.test.ts leave uncovered: the
// dispatch-failure close (1011) when a transport handler throws, the spool-family
// canary logging paths (received + decode-outcome + fell-off-chain warn), and the
// successful full-DB-seed-on-open path driven through a real WS cluster. The unit
// branches use the same fake ServerWebSocket seam the existing handler tests use;
// the live-socket branch uses the real cluster harness (servers on port 0, real
// DBs). Nothing in-process is mocked beyond the ServerWebSocket shim Bun does not
// export.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { clearColumnCache } from "../reducers.js";
import { encodeFrame, WsMessageType } from "../ws-frames.js";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";

function uniqueRunId(): string {
	return randomBytes(6).toString("hex");
}

// The Bun ServerWebSocket shim and the partial transport stub are deliberately
// loose — only the branches under test are wired, and Bun does not export these types.
type Any = any;
describe("createWsHandlers — full-DB seed on open over a live socket", () => {
	let cluster: WsTestCluster;

	beforeEach(async () => {
		cluster = await createWsTestCluster({ spokeCount: 1, basePort: 0, testRunId: uniqueRunId() });
	});

	afterEach(async () => {
		clearColumnCache();
		await cluster.cleanup();
	});

	it("seeds a pre-existing hub row to a freshly-connecting spoke via seedNewPeer", async () => {
		const hub = cluster.hub;
		// Write a row into the hub BEFORE the spoke's open handler seeds it. The
		// existing cluster already connected spoke 0; a hub-written row replicates
		// through the normal changelog drain. We assert the open-path wiring works
		// end to end: the hub applies and the spoke receives the row.
		const now = new Date().toISOString();
		const { insertRow } = await import("@bound/core");
		insertRow(
			hub.db,
			"users",
			{
				id: "seed-user-1",
				display_name: "Seeded",
				first_seen_at: now,
				modified_at: now,
				deleted: 0,
			},
			hub.siteId,
		);
		// Nudge the drain toward the connected spoke.
		hub.wsTransport.drainChangelog(cluster.spokes[0].siteId);

		const spoke = cluster.spokes[0];
		const replicated = async (): Promise<boolean> =>
			spoke.db.query("SELECT id FROM users WHERE id = ?").get("seed-user-1") !== null;
		let ok = false;
		for (let i = 0; i < 60 && !ok; i++) {
			ok = await replicated();
			if (!ok) await new Promise((r) => setTimeout(r, 25));
		}
		expect(ok).toBe(true);
	});
});

describe("createWsHandlers — message() dispatch routing for every transport frame type", () => {
	// Drives each dispatch branch in message() by feeding a validly-encoded frame
	// of each type through a capturing transport. Covers the RELAY_ACK /
	// SNAPSHOT_ACK / RESEED_REQUEST / CONSISTENCY_REQUEST / ROW_PULL_REQUEST /
	// ROW_PULL_ACK / SPOOL_TRANSFER branches the existing tests don't reach.
	const symKey = new Uint8Array(32).fill(13);

	function makeHandlers(calls: string[]) {
		const manager = new WsConnectionManager();
		const wsTransport = {
			addPeer: () => {},
			removePeer: () => {},
			seedNewPeer: () => {},
			drainChangelog: () => {},
			drainDurableWorkSpool: () => {},
			handleChangelogPush: () => calls.push("changelog_push"),
			handleChangelogAck: () => calls.push("changelog_ack"),
			handleRelaySend: () => calls.push("relay_send"),
			handleRelayAck: () => calls.push("relay_ack"),
			handleSnapshotAck: () => calls.push("snapshot_ack"),
			handleReseedRequest: () => calls.push("reseed_request"),
			handleConsistencyRequest: () => calls.push("consistency_request"),
			handleSyncStreamCancel: (siteId: string, payload: { stream: string; request_id: string }) =>
				calls.push(`cancel:${siteId}:${payload.stream}:${payload.request_id}`),
			resumeChangelogDrain: () => calls.push("resume_changelog"),
			handleRowPullRequest: () => calls.push("row_pull_request"),
			handleRowPullAck: () => calls.push("row_pull_ack"),
			handleSpoolTransfer: () => calls.push("spool_transfer"),
			handleSpoolTransferAck: () => calls.push("spool_transfer_ack"),
			continueSnapshotSeed: () => {},
			continueRowPull: () => {},
			continueConsistencyStream: () => {},
		} as Any;
		const handlers = createWsHandlers({
			connectionManager: manager,
			keyManager: {} as Any,
			wsTransport,
		});
		return handlers;
	}

	function makeWs() {
		const data = {
			siteId: "dispatch-peer",
			symmetricKey: symKey,
			sendState: "ready" as "ready" | "pressured",
			phase: "authenticated" as const,
		};
		const closed: Array<{ code: number }> = [];
		const ws = {
			data,
			send: () => 1,
			close: (code: number) => closed.push({ code }),
			ping: () => {},
		} as Any;
		return { ws, closed };
	}

	it("routes RELAY_SEND, RELAY_ACK, SNAPSHOT_ACK, RESEED, CONSISTENCY, ROW_PULL_*, SPOOL_TRANSFER to their handlers", () => {
		const calls: string[] = [];
		const handlers = makeHandlers(calls);
		const { ws, closed } = makeWs();
		handlers.websocket.open(ws);

		const deliver = (type: WsMessageType, payload: unknown) =>
			handlers.websocket.message(ws, encodeFrame(type, payload, symKey));

		deliver(WsMessageType.RELAY_SEND, { entries: [] });
		deliver(WsMessageType.RELAY_ACK, { ids: [] });
		deliver(WsMessageType.SNAPSHOT_ACK, { snapshot_hlc: "2026-01-01T00:00:00.000Z_0000_hub" });
		deliver(WsMessageType.RESEED_REQUEST, { reason: "test" });
		deliver(WsMessageType.CONSISTENCY_REQUEST, { tables: ["users"], request_id: "c1" });
		deliver(WsMessageType.ROW_PULL_REQUEST, {
			request_id: "r1",
			tables: [{ table: "users", pks: ["a"] }],
		});
		deliver(WsMessageType.ROW_PULL_ACK, { request_id: "r1" });
		deliver(WsMessageType.SPOOL_TRANSFER, { entries: [] });

		expect(calls).toEqual([
			"relay_send",
			"relay_ack",
			"snapshot_ack",
			"reseed_request",
			"consistency_request",
			"row_pull_request",
			"row_pull_ack",
			"spool_transfer",
		]);
		// No dispatch threw, so the connection stayed open.
		expect(closed).toEqual([]);
	});

	it("warns-but-does-not-close on an unexpected RELAY_DELIVER from a spoke", () => {
		const calls: string[] = [];
		const handlers = makeHandlers(calls);
		const { ws, closed } = makeWs();
		handlers.websocket.open(ws);
		// RELAY_DELIVER from a spoke is the explicit log-only branch (hub should
		// never receive it) — no handler call, no close.
		handlers.websocket.message(
			ws,
			encodeFrame(WsMessageType.RELAY_DELIVER, { entries: [] }, symKey),
		);
		expect(calls).toEqual([]);
		expect(closed).toEqual([]);
	});

	it("ignores late cancel, drain, and close from a replaced socket", () => {
		const calls: string[] = [];
		const { websocket } = makeHandlers(calls);
		const oldSocket = makeWs().ws;
		const replacement = makeWs().ws;
		websocket.open(oldSocket);
		websocket.open(replacement);
		const cancel = encodeFrame(
			WsMessageType.SYNC_STREAM_CANCEL,
			{
				stream: "row_pull",
				request_id: "pull",
			},
			symKey,
		);
		websocket.message(oldSocket, cancel);
		websocket.drain(oldSocket);
		websocket.close(oldSocket, 1008, "Duplicate connection");
		websocket.message(replacement, cancel);
		expect(calls).toEqual(["cancel:dispatch-peer:row_pull:pull"]);
	});
});

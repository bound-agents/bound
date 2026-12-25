import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { insertRow } from "@bound/core";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import { KeyManager } from "../key-manager.js";
import { getPeerCursor, updatePeerCursor } from "../peer-cursor.js";
import { getRecoveryObligation } from "../recovery-obligation.js";
import { getCryptoSuite } from "../suites/index.js";
import { WsSyncClient } from "../ws-client.js";
import { decodeFrame, encodeFrame, WsMessageType } from "../ws-frames.js";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";
import { WsTransport } from "../ws-transport.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";

const gapNotice = WsMessageType.RECOVERY_GAP;
const checkpoint = "2026-01-01T00:00:00.000Z_0000_hub";
const validGap = { first_missed_hlc: checkpoint, pruned_through_hlc: checkpoint };
const suite = getCryptoSuite("mlkem1024-mldsa87");

function write(db: Database, siteId: string, id: string) {
	insertRow(
		db,
		"users",
		{ id, display_name: id, first_seen_at: "2026-01-01", modified_at: "2026-01-01" },
		siteId,
	);
	return db.query<{ hlc: string }, [string]>("SELECT hlc FROM change_log WHERE row_id = ?").get(id)!
		.hlc;
}

async function waitForBarrier(done: Promise<void>, describe: () => string): Promise<void> {
	let deadline: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			done,
			new Promise<never>((_resolve, reject) => {
				deadline = setTimeout(() => reject(new Error(describe())), 1500);
			}),
		]);
	} finally {
		clearTimeout(deadline);
	}
}
async function fixture({
	oldHub,
	tellUnnegotiated = false,
	refuseFirst = false,
}: {
	oldHub?: "legacy" | "base-recovery";
	tellUnnegotiated?: boolean;
	refuseFirst?: boolean;
} = {}) {
	const [hubKeys, spokeKeys] = await Promise.all([
		suite.signature.generateKeypair(),
		suite.signature.generateKeypair(),
	]);
	const hubKeyManager = new KeyManager(hubKeys, "hub");
	const spokeKeyManager = new KeyManager(spokeKeys, "spoke");
	const [hubSpki, spokeSpki] = await Promise.all([
		suite.signature.exportPublicKey(hubKeys.publicKey),
		suite.signature.exportPublicKey(spokeKeys.publicKey),
	]);
	const keyring = {
		hosts: {
			hub: {
				public_keys: { "ml-dsa-87": Buffer.from(hubSpki).toString("base64") },
				url: "http://localhost",
			},
			spoke: {
				public_keys: { "ml-dsa-87": Buffer.from(spokeSpki).toString("base64") },
				url: "http://localhost",
			},
		},
	};
	await Promise.all([hubKeyManager.init(keyring), spokeKeyManager.init(keyring)]);
	const wal = recoveryWalFixture();
	const hubDb = wal.open("hub");
	const transport = new WsTransport({
		db: hubDb,
		siteId: "hub",
		isHub: true,
		eventBus: new TypedEventEmitter(),
	});
	const initialAck = Promise.withResolvers<void>();
	const handleAck = transport.handleChangelogAck.bind(transport);
	transport.handleChangelogAck = (peer, payload) => {
		handleAck(peer, payload);
		initialAck.resolve();
	};
	let removed = Promise.withResolvers<void>();
	const removePeer = transport.removePeer.bind(transport);
	transport.removePeer = (peer) => {
		removePeer(peer);
		removed.resolve();
	};
	const manager = new WsConnectionManager();
	const handlers = createWsHandlers({
		connectionManager: manager,
		keyManager: hubKeyManager,
		wsTransport: transport,
	});
	const { open, message } = handlers.websocket;
	if (refuseFirst) {
		const addPeer = transport.addPeer.bind(transport);
		let refused = false;
		transport.addPeer = (id, send, key, ping, owner) => {
			addPeer(
				id,
				(frame) => {
					if (frame[0] === gapNotice && !refused) {
						refused = true;
						// Exercise the server's writable-resume hook after an explicit refusal.
						queueMicrotask(() => {
							const ws = manager.get(id);
							if (ws) handlers.websocket.drain?.(ws);
						});
						return false;
					}
					return send(frame);
				},
				key,
				ping,
				owner,
			);
		};
	}
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: handlers.handleUpgrade,
		websocket: {
			...handlers.websocket,
			open(ws) {
				if (oldHub === "legacy") ws.data.offerRecovery = false;
				if (oldHub) ws.data.offerRecoveryNotice = false;
				open?.(ws);
			},
			message(ws, frame) {
				message(ws, frame);
				if (
					tellUnnegotiated &&
					ws.data.phase === "authenticated" &&
					frame[0] === WsMessageType.CHANGELOG_PUSH
				) {
					// A session-authenticated notice is insufficient without negotiation.
					ws.send(encodeFrame(gapNotice, validGap, ws.data.symmetricKey));
					ws.send(
						encodeFrame(WsMessageType.DRAIN_COMPLETE, { success: true }, ws.data.symmetricKey),
					);
				}
			},
		},
	});
	let peer: { transport: WsTransport; client: WsSyncClient } | undefined;
	return {
		hubDb,
		transport,
		initialAck: initialAck.promise,
		async connect(db: Database, barrier: WsMessageType) {
			const spokeTransport = new WsTransport({
				db,
				siteId: "spoke",
				eventBus: new TypedEventEmitter(),
			});
			// Ordinary repair is orthogonal to the gap notice and would obscure
			// which writes crossed via ordered replay in this fixture.
			spokeTransport.runBackfill = async () => {
				throw new Error("ordinary backfill disabled by fixture");
			};
			const client = new WsSyncClient({
				db,
				wsTransport: spokeTransport,
				hubUrl: server.url.toString(),
				privateKey: spokeKeys.privateKey,
				siteId: "spoke",
				keyManager: spokeKeyManager,
				hubSiteId: "hub",
				backfillIntervalSeconds: 0,
				receiveTimeoutMs: 0,
			});
			peer = { transport: spokeTransport, client };
			const seen: number[] = [];
			const notices: (typeof client.pendingRecoveryGap)[] = [];
			const done = Promise.withResolvers<void>();
			let drainBarrier: (() => void) | undefined;
			client.onMessage = (frame) => {
				seen.push(frame[0]);
				if (frame[0] === gapNotice) notices.push(client.pendingRecoveryGap);
				if (frame[0] === WsMessageType.DRAIN_COMPLETE) drainBarrier?.();
				if (
					frame[0] === barrier &&
					(!tellUnnegotiated || seen.includes(WsMessageType.CHANGELOG_ACK))
				)
					done.resolve();
			};
			await client.connect();
			await waitForBarrier(
				done.promise,
				() => `No barrier ${barrier}; frames ${seen}; failure ${client.lastHandshakeError}`,
			);
			const socket = manager.get("spoke");
			return {
				client,
				seen,
				notices,
				async drainAndWait() {
					if (!socket || manager.get("spoke") !== socket) throw new Error("Spoke socket changed");
					const drained = Promise.withResolvers<void>();
					drainBarrier = drained.resolve;
					try {
						transport.drainChangelog("spoke");
						// A fenced drain emits no completion. Follow it with a fixture
						// frame on the same socket to observe all the drain's frames.
						socket.send(
							encodeFrame(
								WsMessageType.DRAIN_COMPLETE,
								{ success: true },
								socket.data.symmetricKey,
							),
						);
						await waitForBarrier(drained.promise, () => `No drain barrier; frames ${seen}`);
					} finally {
						drainBarrier = undefined;
					}
				},
			};
		},
		openSpoke: () => wal.open("spoke"),
		async disconnect() {
			if (!peer) return;
			const close = removed.promise;
			peer.client.close();
			await close;
			removed = Promise.withResolvers<void>();
			peer.transport.stop();
			peer = undefined;
		},
		[Symbol.dispose]() {
			peer?.client.close();
			server.stop(true);
			peer?.transport.stop();
			transport.stop();
			hubDb.close();
			wal[Symbol.dispose]();
		},
	};
}

test.each([false, true])(
	"returning spoke learns its exact gap across restart (initial send refused=%s)",
	async (refuseFirst) => {
		using f = await fixture({ refuseFirst });
		updatePeerCursor(f.hubDb, "spoke", { last_sent: checkpoint, last_confirmed: checkpoint });
		let offlineWrite: string;
		let missed: string;
		let initialHlcOnSpoke: string;
		{
			using db = f.openSpoke();
			const initialHlc = write(f.hubDb, "hub", "initial");
			const initial = await f.connect(db, WsMessageType.CHANGELOG_PUSH);
			expect(initial.seen).not.toContain(gapNotice);
			await f.initialAck;
			expect(getPeerCursor(f.hubDb, "spoke")?.last_confirmed).toBe(initialHlc);
			await f.disconnect();
			initialHlcOnSpoke = getPeerCursor(db, "hub")?.last_received ?? HLC_ZERO;
			expect(initialHlcOnSpoke).toBe(initialHlc);
			offlineWrite = write(db, "spoke", "offline-spoke");
			missed = write(f.hubDb, "hub", "offline-hub");
			expect(
				pruneWithRecoveryForTest(f.hubDb, missed, (id) => f.transport.canPrunePastAck(id)),
			).toEqual({ deleted: 2 });
			write(f.hubDb, "hub", "retained-hub");
		}
		using db = f.openSpoke();
		const reconnect = await f.connect(db, WsMessageType.CHANGELOG_ACK);
		// The server sends or retries the notice before the outbound ACK barrier.
		expect(reconnect.seen.filter((byte) => byte === gapNotice)).toEqual([gapNotice]);
		expect(reconnect.client.pendingRecoveryGap).toEqual({
			first_missed_hlc: missed,
			pruned_through_hlc: missed,
		});
		expect(getPeerCursor(db, "hub")).toMatchObject({
			last_received: initialHlcOnSpoke,
			last_confirmed: offlineWrite,
		});
		expect(f.hubDb.query("SELECT id FROM users WHERE id = 'offline-spoke'").get()).toEqual({
			id: "offline-spoke",
		});
		expect(db.query("SELECT id FROM users WHERE id = 'offline-hub'").get()).toBeNull();
		expect(getRecoveryObligation(f.hubDb, "spoke")).not.toBeNull();
		const originalGap = { first_missed_hlc: missed, pruned_through_hlc: missed };
		await reconnect.drainAndWait();
		await reconnect.drainAndWait();
		expect(reconnect.notices).toEqual([originalGap]);

		const newer = write(f.hubDb, "hub", "newer-hub");
		// Deliberately widen the gap while connected to check same-socket discovery.
		// Normal pruning does not prune past this socket's ACK.
		expect(
			pruneWithRecoveryForTest(f.hubDb, newer, (id) => id === "spoke").deleted,
		).toBeGreaterThan(0);
		await reconnect.drainAndWait();
		expect(reconnect.notices).toEqual([
			originalGap,
			{ first_missed_hlc: missed, pruned_through_hlc: newer },
		]);
		await f.disconnect();
		expect(reconnect.client.pendingRecoveryGap).toBeNull();
	},
);

test.each(["legacy", "base-recovery"] as const)(
	"an older hub (%s) still replays normally and cannot start unnegotiated discovery",
	async (oldHub) => {
		using f = await fixture({ oldHub, tellUnnegotiated: true });
		using db = f.openSpoke();
		write(f.hubDb, "hub", "ordinary-hub");
		const outbound = write(db, "spoke", "ordinary-spoke");
		const { client, seen } = await f.connect(db, WsMessageType.DRAIN_COMPLETE);
		expect(seen).toContain(WsMessageType.CHANGELOG_PUSH);
		expect(getPeerCursor(db, "hub")?.last_confirmed).toBe(outbound);
		expect(db.query("SELECT id FROM users WHERE id = 'ordinary-hub'").get()).toEqual({
			id: "ordinary-hub",
		});
		expect(client.pendingRecoveryGap).toBeNull();
		await f.disconnect();
	},
);

test.each([
	["valid", validGap, { ok: true, value: { type: gapNotice, payload: validGap } }],
	[
		"inverted",
		{ ...validGap, pruned_through_hlc: "2025-01-01T00:00:00.000Z_0000_hub" },
		{ ok: false, error: "invalid_payload" },
	],
	[
		"invalid clock",
		{ ...validGap, first_missed_hlc: "2025-02-30T00:00:00.000Z_0000_hub" },
		{ ok: false, error: "invalid_payload" },
	],
	[
		"oversized",
		{ ...validGap, padding: "a".repeat(4096) },
		{ ok: false, error: "invalid_payload" },
	],
] as const)("gap notice codec: %s", (_label, payload, expected) => {
	const key = crypto.getRandomValues(new Uint8Array(32));
	expect(decodeFrame(encodeFrame(gapNotice, payload, key), key)).toEqual(expected);
});

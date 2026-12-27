import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { completeHandshake, createHandshakeInit } from "../handshake.js";
import { KeyManager } from "../key-manager.js";
import { getConfirmedSyncWatermark, getPeerCursor, updatePeerCursor } from "../peer-cursor.js";
import { RECOVERY_CAPABILITY, RECOVERY_UPGRADE_PARAM } from "../recovery-capability.js";
import { getCryptoSuite } from "../suites/index.js";
import { decodeFrame, encodeFrame, WsMessageType } from "../ws-frames.js";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";
import { WsTransport } from "../ws-transport.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";
import { waitFor } from "./wait-helpers.js";

const suite = getCryptoSuite("mlkem1024-mldsa87");
const checkpoint = "2026-01-01T00:00:00.000Z_0000_hub";
const gap = "2026-01-01T00:00:00.001Z_0000_hub";
const retained = "2026-01-01T00:00:00.002Z_0000_hub";
const inbound = "2026-01-01T00:00:00.003Z_0000_spoke";

async function connectSpoke(serverUrl: URL, manager: KeyManager, capable: boolean) {
	const url = new URL("/sync/ws", serverUrl);
	url.protocol = "ws:";
	if (capable) url.searchParams.set(RECOVERY_UPGRADE_PARAM, RECOVERY_CAPABILITY);
	const init = await createHandshakeInit(suite, "spoke", "hub", manager.getLocalPrivateKey());
	const ws = new WebSocket(url);
	try {
		ws.binaryType = "arraybuffer";
		const received: Uint8Array[] = [];
		ws.addEventListener("message", (event) => received.push(new Uint8Array(event.data)));
		await new Promise<void>((resolve, reject) => {
			ws.onopen = () => resolve();
			ws.onerror = () => reject(new Error("Spoke socket did not open"));
		});
		ws.send(init.frame);
		const response = await waitFor({
			description: "hub handshake response",
			observe: () => received[0],
			isReady: Boolean,
		});
		if (!response) throw new Error("Missing handshake response");
		const accepted = await completeHandshake(response, init, {
			keyManager: manager,
			hubSiteId: "hub",
		});
		if (!accepted.ok) throw new Error(accepted.error.message);
		const { recoveryOffered, sessionKey } = accepted.value;
		expect(recoveryOffered).toBe(capable);
		if (capable) {
			ws.send(
				encodeFrame(
					WsMessageType.HANDSHAKE_FINISH,
					{ capability: RECOVERY_CAPABILITY },
					sessionKey,
				),
			);
		}
		return { ws, received, sessionKey };
	} catch (error) {
		ws.close();
		throw error;
	}
}

test("a legacy-style returning spoke cannot ACK the hub gap but can still replay its own writes", async () => {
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
	using db = new Database(":memory:");
	applySchema(db);
	updatePeerCursor(db, "spoke", { last_sent: checkpoint, last_confirmed: checkpoint });
	const transport = new WsTransport({
		db,
		siteId: "hub",
		isHub: true,
		eventBus: new TypedEventEmitter(),
	});
	const connections = new WsConnectionManager();
	const handlers = createWsHandlers({
		connectionManager: connections,
		keyManager: hubKeyManager,
		wsTransport: transport,
	});
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req, srv) => handlers.handleUpgrade(req, srv),
		websocket: handlers.websocket,
	});
	const connected = (expected: boolean) =>
		waitFor({
			description: expected ? "spoke activation" : "spoke disconnect",
			observe: () => transport.hasPeer("spoke"),
			isReady: (value) => value === expected,
		});
	try {
		const current = await connectSpoke(server.url, spokeKeyManager, true);
		try {
			await connected(true);
		} finally {
			current.ws.close();
		}
		await connected(false);
		expect(transport.canPrunePastAck("spoke")).toBe(true);
		for (const hlc of [gap, retained]) {
			db.run("INSERT INTO change_log VALUES (?, 'users', ?, 'hub', '2026-01-01', '{}')", [
				hlc,
				hlc,
			]);
		}
		const prune = (through: string) =>
			pruneWithRecoveryForTest(db, through, (id) => transport.canPrunePastAck(id));
		expect(prune(gap)).toEqual({ deleted: 1 });

		// v0.0.333 uses the same INIT, without the upgrade query or FINISH, and
		// drains its own writes on connect. Drive those authenticated wire shapes.
		const legacy = await connectSpoke(server.url, spokeKeyManager, false);
		try {
			await connected(true);
			const { ws, sessionKey, received } = legacy;
			ws.send(encodeFrame(WsMessageType.CHANGELOG_ACK, { cursor: retained }, sessionKey));
			ws.send(encodeFrame(WsMessageType.SNAPSHOT_ACK, { snapshot_hlc: retained }, sessionKey));
			ws.send(
				encodeFrame(
					WsMessageType.CHANGELOG_PUSH,
					{
						entries: [
							{
								hlc: inbound,
								site_id: "spoke",
								table_name: "users",
								row_id: "new-user",
								timestamp: "2026-01-01",
								row_data: {
									id: "new-user",
									display_name: "New",
									first_seen_at: "2026-01-01",
									modified_at: "2026-01-01",
								},
							},
						],
					},
					sessionKey,
				),
			);
			const ack = await waitFor({
				description: "ACK for the returning spoke's outbound write",
				observe: () => received.slice(1).find((frame) => frame[0] === WsMessageType.CHANGELOG_ACK),
				isReady: Boolean,
			});
			expect(ack && decodeFrame(ack, sessionKey)).toMatchObject({
				ok: true,
				value: { payload: { cursor: inbound } },
			});
			expect(received.slice(1).map((frame) => frame[0])).toEqual([WsMessageType.CHANGELOG_ACK]);
			expect(getPeerCursor(db, "spoke")).toMatchObject({
				last_received: inbound,
				last_sent: checkpoint,
				last_confirmed: checkpoint,
			});
			expect(getConfirmedSyncWatermark(db, "spoke")).toBe(checkpoint);
			expect(db.query("SELECT id FROM users WHERE id = 'new-user'").get()).toEqual({
				id: "new-user",
			});
		} finally {
			legacy.ws.close();
		}
		await connected(false);
		expect(transport.canPrunePastAck("spoke")).toBe(false);
		expect(prune(retained)).toEqual({ deleted: 0 });
	} finally {
		server.stop(true);
		transport.stop();
	}
});

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema } from "@bound/core";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import {
	acceptHandshakeInit,
	completeHandshake,
	createHandshakeInit,
	HandshakeReplayCache,
} from "../handshake.js";
import { KeyManager } from "../key-manager.js";
import { updatePeerCursor } from "../peer-cursor.js";
import { RECOVERY_CAPABILITY, RECOVERY_UPGRADE_PARAM } from "../recovery-capability.js";
import { getCryptoSuite } from "../suites/index.js";
import { WsSyncClient } from "../ws-client.js";
import { decodeFrame, encodeFrame, WsMessageType } from "../ws-frames.js";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";
import { WsTransport } from "../ws-transport.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";

const suite = getCryptoSuite("mlkem1024-mldsa87");
const entry = "2026-01-01T00:00:00.000Z_0000_hub";

async function identity(siteId: string) {
	const pair = await suite.signature.generateKeypair();
	const spki = await suite.signature.exportPublicKey(pair.publicKey);
	return {
		manager: new KeyManager(pair, siteId),
		privateKey: pair.privateKey,
		config: {
			public_keys: { "ml-dsa-87": Buffer.from(spki).toString("base64") },
			url: "http://localhost",
		},
	};
}

async function setup() {
	const [hub, spoke] = await Promise.all([identity("hub"), identity("spoke")]);
	const keyring = { hosts: { hub: hub.config, spoke: spoke.config } };
	await Promise.all([hub.manager.init(keyring), spoke.manager.init(keyring)]);
	return { hub, spoke, keyring };
}

async function until(done: () => boolean) {
	const deadline = Date.now() + 2_000;
	while (!done()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for handshake state");
		await Bun.sleep(5);
	}
}

function fixture(config: Awaited<ReturnType<typeof setup>>) {
	const db = new Database(":memory:");
	applySchema(db);
	const transport = new WsTransport({
		db,
		siteId: "hub",
		isHub: true,
		eventBus: new TypedEventEmitter(),
	});
	updatePeerCursor(db, "spoke", { last_confirmed: HLC_ZERO });
	db.run("INSERT INTO change_log VALUES (?, 'users', 'row', 'hub', '2026-01-01', '{}')", [entry]);
	const connections = new WsConnectionManager();
	const handlers = createWsHandlers({
		connectionManager: connections,
		keyManager: config.hub.manager,
		wsTransport: transport,
	});
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req, srv) => handlers.handleUpgrade(req, srv),
		websocket: handlers.websocket,
	});
	return {
		db,
		transport,
		connections,
		server,
		close() {
			server.stop(true);
			transport.stop();
			db.close();
		},
	};
}

function frame(ws: WebSocket): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		ws.addEventListener("message", (event) => resolve(new Uint8Array(event.data)), { once: true });
		ws.addEventListener("close", () => reject(new Error("Socket closed before the next frame")), {
			once: true,
		});
	});
}

test("current peers negotiate recovery before activation; keyring removal and re-addition revoke the old capability", async () => {
	const config = await setup();
	const env = fixture(config);
	const client = new WsSyncClient({
		hubUrl: env.server.url.href,
		privateKey: config.spoke.privateKey,
		siteId: "spoke",
		hubSiteId: "hub",
		keyManager: config.spoke.manager,
	});
	try {
		await client.connect();
		await until(() => env.connections.has("spoke"));
		expect(env.transport.canPrunePastAck("spoke")).toBe(false);
		client.close();
		await until(() => !env.connections.has("spoke"));
		expect(env.transport.canPrunePastAck("spoke")).toBe(true);
		await config.hub.manager.reloadKeyring({ hosts: { hub: config.hub.config } });
		expect(env.transport.canPrunePastAck("spoke")).toBe(false);
		await config.hub.manager.reloadKeyring(config.keyring);
		expect(env.transport.canPrunePastAck("spoke")).toBe(false);
		expect(
			pruneWithRecoveryForTest(env.db, entry, (id) => env.transport.canPrunePastAck(id)),
		).toEqual({ deleted: 0 });
	} finally {
		client.close();
		env.close();
	}
});

test("the upgrade hint alone neither activates the spoke nor makes it eligible for pruning", async () => {
	const config = await setup();
	const env = fixture(config);
	const url = new URL(env.server.url.href.replace("http:", "ws:"));
	url.searchParams.set(RECOVERY_UPGRADE_PARAM, RECOVERY_CAPABILITY);
	const ws = new WebSocket(url);
	ws.binaryType = "arraybuffer";
	try {
		await new Promise<void>((resolve, reject) => {
			ws.onopen = () => resolve();
			ws.onerror = () => reject(new Error("Socket failed"));
		});
		const init = await createHandshakeInit(suite, "spoke", "hub", config.spoke.privateKey);
		const response = frame(ws);
		ws.send(init.frame);
		const accepted = await completeHandshake(await response, init, {
			keyManager: config.spoke.manager,
			hubSiteId: "hub",
		});
		expect(accepted.ok && accepted.value.recoveryOffered).toBe(true);
		expect(env.connections.has("spoke")).toBe(false);
		const closed = new Promise<number>((resolve) => {
			ws.onclose = (event) => resolve(event.code);
		});
		ws.send(
			encodeFrame(
				WsMessageType.HANDSHAKE_FINISH,
				{ capability: RECOVERY_CAPABILITY },
				new Uint8Array(32),
			),
		);
		expect(await closed).toBe(4003);
		expect(env.transport.canPrunePastAck("spoke")).toBe(false);
	} finally {
		ws.close();
		env.close();
	}
});

function fieldCount(frame: Uint8Array) {
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	let count = 0;
	for (let offset = 1; offset < frame.length; count++) offset += 4 + view.getUint32(offset);
	return count;
}

test("v0.0.333-style spoke gets the original five-field response, can sync, and pins retention", async () => {
	const config = await setup();
	const env = fixture(config);
	const ws = new WebSocket(env.server.url.href.replace("http:", "ws:"));
	ws.binaryType = "arraybuffer";
	try {
		await new Promise<void>((resolve, reject) => {
			ws.onopen = () => resolve();
			ws.onerror = () => reject(new Error("Socket failed"));
		});
		const init = await createHandshakeInit(suite, "spoke", "hub", config.spoke.privateKey);
		const received: Uint8Array[] = [];
		ws.addEventListener("message", (event) => received.push(new Uint8Array(event.data)));
		ws.send(init.frame);
		await until(() => received.length >= 2);
		expect(fieldCount(received[0])).toBe(5);
		const result = await completeHandshake(received[0], init, {
			keyManager: config.spoke.manager,
			hubSiteId: "hub",
		});
		if (!result.ok) throw new Error(result.error.message);
		expect(result.value.recoveryOffered).toBe(false);
		expect(decodeFrame(received[1], result.value.sessionKey)).toMatchObject({
			ok: true,
			value: { type: WsMessageType.CHANGELOG_PUSH },
		});
		ws.close();
		await until(() => !env.connections.has("spoke"));
		expect(
			pruneWithRecoveryForTest(env.db, entry, (id) => env.transport.canPrunePastAck(id)),
		).toEqual({ deleted: 0 });
	} finally {
		ws.close();
		env.close();
	}
});

test("current spoke connects to a v0.0.333-style hub that ignores the query and requires exactly seven INIT fields", async () => {
	const config = await setup();
	const replayCache = new HandshakeReplayCache();
	const received: number[] = [];
	let legacyAccepted = false;
	let sessionKey: Uint8Array | undefined;
	const server = Bun.serve<{ key?: Uint8Array }>({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, srv) {
			if (new URL(req.url).pathname === "/sync/ws" && srv.upgrade(req, { data: {} })) return;
			return new Response(null, { status: 404 });
		},
		websocket: {
			async message(ws, data) {
				if (typeof data === "string") return;
				received.push(data[0]);
				if (ws.data.key) {
					legacyAccepted = decodeFrame(data, ws.data.key).ok;
					return;
				}
				if (fieldCount(data) !== 7) return ws.close(4003);
				const result = await acceptHandshakeInit(data, {
					keyManager: config.hub.manager,
					hubSiteId: "hub",
					replayCache,
				});
				if (!result.ok) return ws.close(4003);
				sessionKey = ws.data.key = result.value.sessionKey;
				ws.send(result.value.responseFrame);
			},
		},
	});
	const client = new WsSyncClient({
		hubUrl: server.url.href,
		privateKey: config.spoke.privateKey,
		siteId: "spoke",
		hubSiteId: "hub",
		keyManager: config.spoke.manager,
	});
	let connected = false;
	client.onConnected = () => {
		connected = true;
	};
	try {
		await client.connect();
		await until(() => connected);
		// A regular outgoing frame reaches the legacy hub directly after INIT; no FINISH.
		if (!sessionKey) throw new Error("Missing legacy session key");
		expect(
			client.send(encodeFrame(WsMessageType.CHANGELOG_ACK, { cursor: entry }, sessionKey)),
		).toBe(true);
		await until(() => legacyAccepted);
		expect(received).toEqual([WsMessageType.HANDSHAKE_INIT, WsMessageType.CHANGELOG_ACK]);
	} finally {
		client.close();
		server.stop(true);
	}
});

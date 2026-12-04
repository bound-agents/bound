import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyringSchema } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { encodeKeyringPublicKey, generateHostKeypair, type HostKeypair } from "../crypto.js";
import {
	acceptHandshakeInit,
	completeHandshake,
	createHandshakeInit,
	HandshakeCloseCode,
	HandshakeReplayCache,
} from "../handshake.js";
import { KeyManager } from "../key-manager.js";
import { getCryptoSuite } from "../suites/index.js";
import { WsSyncClient } from "../ws-client.js";
import { decodeFrame, encodeFrame, WsMessageType } from "../ws-frames.js";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";

const SUITE = "mlkem1024-mldsa87" as const;
const pq = getCryptoSuite(SUITE);
const dirs: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0)) fn();
	for (const dir of dirs.splice(0)) cleanupTmpDirSync(dir);
});

async function host(): Promise<HostKeypair> {
	const dir = mkdtempSync(join(tmpdir(), "bound-pq-hs-"));
	dirs.push(dir);
	return generateHostKeypair(dir, "ml-dsa-87");
}

async function mesh(count: number) {
	const hosts = await Promise.all(Array.from({ length: count }, () => host()));
	const keyring = keyringSchema.parse({
		hosts: Object.fromEntries(
			hosts.map((h, i) => [
				h.siteId,
				{ public_keys: { "ml-dsa-87": encodeKeyringPublicKey(h) }, url: `http://h${i}` },
			]),
		),
	});
	const managers = await Promise.all(
		hosts.map(async (h) => {
			const km = new KeyManager(h, h.siteId, SUITE);
			await km.init(keyring);
			return km;
		}),
	);
	return { hosts, keyring, managers };
}

function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
	const start = Date.now();
	return new Promise((resolve, reject) => {
		const tick = () => {
			if (cond()) return resolve();
			if (Date.now() - start > timeoutMs) return reject(new Error("timed out waiting"));
			setTimeout(tick, 10);
		};
		tick();
	});
}

describe("handshake protocol", () => {
	it("derives the same session key on both sides with mutual ML-DSA-87 verification", async () => {
		const { hosts, managers } = await mesh(2);
		const [hub, spoke] = hosts;
		const init = await createHandshakeInit(pq, spoke.siteId, spoke.privateKey);
		const accepted = await acceptHandshakeInit(init.frame, {
			keyManager: managers[0],
			hubSiteId: hub.siteId,
			replayCache: new HandshakeReplayCache(),
		});
		if (!accepted.ok) throw new Error(accepted.error.message);
		expect(accepted.value.peerSiteId).toBe(spoke.siteId);
		expect(accepted.value.sessionKey.length).toBe(32);
		const done = await completeHandshake(accepted.value.responseFrame, init, {
			keyManager: managers[1],
			hubSiteId: hub.siteId,
		});
		if (!done.ok) throw new Error(done.error.message);
		expect(done.value.sessionKey).toEqual(accepted.value.sessionKey);

		const frame = encodeFrame(WsMessageType.CHANGELOG_ACK, { cursor: "c1" }, done.value.sessionKey);
		const decoded = decodeFrame(frame, accepted.value.sessionKey);
		expect(decoded.ok && decoded.value.payload).toEqual({ cursor: "c1" });
	});

	it("rejects a mismatched suite id before signature work", async () => {
		const { hosts, managers } = await mesh(2);
		const ed = getCryptoSuite("ed25519-x25519");
		// Forge an INIT carrying the wrong suite id by re-labelling a PQ one.
		const init = await createHandshakeInit(
			{ ...pq, id: ed.id },
			hosts[1].siteId,
			hosts[1].privateKey,
		);
		const result = await acceptHandshakeInit(init.frame, {
			keyManager: managers[0],
			hubSiteId: hosts[0].siteId,
			replayCache: new HandshakeReplayCache(),
		});
		expect(result.ok || result.error.code).toBe("suite_mismatch");
	});

	it("rejects replays, stale timestamps, tampering, and unknown signers", async () => {
		const { hosts, managers } = await mesh(2);
		const deps = {
			keyManager: managers[0],
			hubSiteId: hosts[0].siteId,
			replayCache: new HandshakeReplayCache(),
		};
		const init = await createHandshakeInit(pq, hosts[1].siteId, hosts[1].privateKey);
		expect((await acceptHandshakeInit(init.frame, deps)).ok).toBe(true);
		const replay = await acceptHandshakeInit(init.frame, deps);
		expect(replay.ok || replay.error.code).toBe("replay");

		const stale = await createHandshakeInit(
			pq,
			hosts[1].siteId,
			hosts[1].privateKey,
			new Date(Date.now() - 10 * 60_000),
		);
		const staleResult = await acceptHandshakeInit(stale.frame, deps);
		expect(staleResult.ok || staleResult.error.code).toBe("stale_timestamp");

		const fresh = await createHandshakeInit(pq, hosts[1].siteId, hosts[1].privateKey);
		const tampered = new Uint8Array(fresh.frame);
		tampered[tampered.length - 5000] ^= 1; // inside the ephemeral KEM key
		const tamperedResult = await acceptHandshakeInit(tampered, deps);
		expect(tamperedResult.ok || tamperedResult.error.code).toBe("invalid_signature");
		// A tampered (rejected) INIT does not poison the replay cache for the genuine one.
		expect((await acceptHandshakeInit(fresh.frame, deps)).ok).toBe(true);

		const outsider = await host();
		const foreign = await createHandshakeInit(pq, outsider.siteId, outsider.privateKey);
		const foreignResult = await acceptHandshakeInit(foreign.frame, deps);
		expect(foreignResult.ok || foreignResult.error.code).toBe("unknown_site");

		// Signed by an outsider but claiming the spoke's site id.
		const impostor = await createHandshakeInit(pq, hosts[1].siteId, outsider.privateKey);
		const impostorResult = await acceptHandshakeInit(impostor.frame, deps);
		expect(impostorResult.ok || impostorResult.error.code).toBe("invalid_signature");

		const malformed = await acceptHandshakeInit(fresh.frame.slice(0, 50), deps);
		expect(malformed.ok || malformed.error.code).toBe("malformed");
	});

	it("spoke rejects a tampered transcript or a response signed by a non-hub key", async () => {
		const { hosts, managers } = await mesh(3);
		const [hub, spoke, other] = hosts;
		const init = await createHandshakeInit(pq, spoke.siteId, spoke.privateKey);
		const accepted = await acceptHandshakeInit(init.frame, {
			keyManager: managers[0],
			hubSiteId: hub.siteId,
			replayCache: new HandshakeReplayCache(),
		});
		if (!accepted.ok) throw new Error(accepted.error.message);

		const tampered = new Uint8Array(accepted.value.responseFrame);
		tampered[tampered.length - 6000] ^= 1; // inside the KEM ciphertext
		const tamperedResult = await completeHandshake(tampered, init, {
			keyManager: managers[1],
			hubSiteId: hub.siteId,
		});
		expect(tamperedResult.ok || tamperedResult.error.code).toBe("invalid_signature");

		// The spoke binds the response to the INIT it sent: a response to a different INIT fails.
		const otherInit = await createHandshakeInit(pq, spoke.siteId, spoke.privateKey);
		const crossed = await completeHandshake(accepted.value.responseFrame, otherInit, {
			keyManager: managers[1],
			hubSiteId: hub.siteId,
		});
		expect(crossed.ok || crossed.error.code).toBe("invalid_signature");

		// A peer in the keyring answering as itself is not the configured hub.
		const fromOther = await acceptHandshakeInit(init.frame, {
			keyManager: managers[2],
			hubSiteId: other.siteId,
			replayCache: new HandshakeReplayCache(),
		});
		if (!fromOther.ok) throw new Error(fromOther.error.message);
		const wrongPeer = await completeHandshake(fromOther.value.responseFrame, init, {
			keyManager: managers[1],
			hubSiteId: hub.siteId,
		});
		expect(wrongPeer.ok || wrongPeer.error.code).toBe("wrong_peer");
	});
});

type Call = { name: string; args: unknown[] };
function recorder(calls: Call[]) {
	return new Proxy(
		{},
		{
			get:
				(_t, name) =>
				(...args: unknown[]) => {
					calls.push({ name: String(name), args });
					return name === "runBackfill" ? Promise.resolve() : undefined;
				},
		},
	);
}

async function startHub(handshakeTimeoutMs = 20_000) {
	const net = await mesh(2);
	const [hub] = net.hosts;
	const hubCalls: Call[] = [];
	const connectionManager = new WsConnectionManager();
	const handlers = createWsHandlers({
		connectionManager,
		keyring: net.keyring,
		keyManager: net.managers[0],
		wsTransport: recorder(hubCalls) as any,
		handshakeTimeoutMs,
	});
	const server = Bun.serve({
		port: 0,
		fetch: async (req, srv) => (await handlers.handleUpgrade(req, srv)) ?? new Response("upgraded"),
		websocket: handlers.websocket,
	});
	cleanups.push(() => server.stop(true));
	return { ...net, hub, hubCalls, connectionManager, url: `http://localhost:${server.port}` };
}

function rawSocket(url: string): Promise<{ ws: WebSocket; closed: Promise<number> }> {
	const ws = new WebSocket(`${url.replace("http", "ws")}/sync/ws`);
	ws.binaryType = "arraybuffer";
	const closed = new Promise<number>((resolve) => {
		ws.onclose = (event) => resolve(event.code);
	});
	cleanups.push(() => ws.close());
	return new Promise((resolve, reject) => {
		ws.onopen = () => resolve({ ws, closed });
		ws.onerror = () => reject(new Error("socket error"));
	});
}

describe("WS sync on mlkem1024-mldsa87 (end to end)", () => {
	it("authenticates a spoke and exchanges XChaCha20-Poly1305 frames under the session key", async () => {
		const env = await startHub();
		const spoke = env.hosts[1];
		const spokeCalls: Call[] = [];
		const client = new WsSyncClient({
			hubUrl: env.url,
			privateKey: spoke.privateKey,
			siteId: spoke.siteId,
			keyManager: env.managers[1],
			hubSiteId: env.hub.siteId,
			wsTransport: recorder(spokeCalls) as any,
		});
		cleanups.push(() => client.close());
		await client.connect();
		await until(() => env.connectionManager.has(spoke.siteId) && client.connected);
		await until(() => spokeCalls.some((c) => c.name === "addPeer"));

		const hubPeer = env.hubCalls.find((c) => c.name === "addPeer");
		const spokePeer = spokeCalls.find((c) => c.name === "addPeer");
		const hubKey = hubPeer?.args[2] as Uint8Array;
		const spokeKey = spokePeer?.args[2] as Uint8Array;
		expect(hubPeer?.args[0]).toBe(spoke.siteId);
		expect(spokePeer?.args[0]).toBe(env.hub.siteId);
		expect(hubKey.length).toBe(32);
		expect(spokeKey).toEqual(hubKey);
		expect(env.connectionManager.get(spoke.siteId)?.data.fingerprint).toBe(
			pq.fingerprint(spoke.publicKeySpki),
		);

		// spoke → hub
		const sendToHub = spokePeer?.args[1] as (frame: Uint8Array) => boolean;
		expect(
			sendToHub(encodeFrame(WsMessageType.CHANGELOG_ACK, { cursor: "spoke-cursor" }, spokeKey)),
		).toBe(true);
		await until(() => env.hubCalls.some((c) => c.name === "handleChangelogAck"));
		expect(env.hubCalls.find((c) => c.name === "handleChangelogAck")?.args).toEqual([
			spoke.siteId,
			{ cursor: "spoke-cursor" },
		]);

		// hub → spoke
		const sendToSpoke = hubPeer?.args[1] as (frame: Uint8Array) => boolean;
		expect(
			sendToSpoke(encodeFrame(WsMessageType.CHANGELOG_ACK, { cursor: "hub-cursor" }, hubKey)),
		).toBe(true);
		await until(() => spokeCalls.some((c) => c.name === "handleChangelogAck"));
		expect(spokeCalls.find((c) => c.name === "handleChangelogAck")?.args).toEqual([
			env.hub.siteId,
			{ cursor: "hub-cursor" },
		]);
	});

	it("closes a suite-mismatched INIT with 4001", async () => {
		const env = await startHub();
		const spoke = env.hosts[1];
		const init = await createHandshakeInit(
			{ ...pq, id: "ed25519-x25519" },
			spoke.siteId,
			spoke.privateKey,
		);
		const { ws, closed } = await rawSocket(env.url);
		ws.send(init.frame);
		expect(await closed).toBe(HandshakeCloseCode.SUITE_MISMATCH);
		expect(env.connectionManager.size).toBe(0);
	});

	it("closes a non-handshake first frame (e.g. an ed25519-suite peer) with 4003", async () => {
		const env = await startHub();
		const { ws, closed } = await rawSocket(env.url);
		ws.send(encodeFrame(WsMessageType.CHANGELOG_ACK, { cursor: "x" }, new Uint8Array(32)));
		expect(await closed).toBe(HandshakeCloseCode.UNAUTHORIZED);
	});

	it("closes an unauthenticated socket after handshake_timeout_ms with 4008", async () => {
		const env = await startHub(150);
		const { closed } = await rawSocket(env.url);
		expect(await closed).toBe(HandshakeCloseCode.TIMEOUT);
		expect(env.connectionManager.size).toBe(0);
	});

	it("never lets an unauthenticated or replayed INIT evict a live spoke", async () => {
		const env = await startHub();
		const spoke = env.hosts[1];
		const init = await createHandshakeInit(pq, spoke.siteId, spoke.privateKey);

		const live = await rawSocket(env.url);
		const responses: Uint8Array[] = [];
		live.ws.onmessage = (event) => responses.push(new Uint8Array(event.data as ArrayBuffer));
		live.ws.send(init.frame);
		await until(() => env.connectionManager.has(spoke.siteId));
		const liveConn = env.connectionManager.get(spoke.siteId);
		expect(responses[0]?.[0]).toBe(WsMessageType.HANDSHAKE_RESPONSE);

		// Replay the captured INIT on a new socket: rejected, live session untouched.
		const replayer = await rawSocket(env.url);
		replayer.ws.send(init.frame);
		expect(await replayer.closed).toBe(HandshakeCloseCode.UNAUTHORIZED);

		// An unsigned client claiming the site id gets nowhere either.
		const outsider = await host();
		const forged = await createHandshakeInit(pq, spoke.siteId, outsider.privateKey);
		const attacker = await rawSocket(env.url);
		attacker.ws.send(forged.frame);
		expect(await attacker.closed).toBe(HandshakeCloseCode.UNAUTHORIZED);

		// Idle unauthenticated sockets closing do not deregister the live spoke.
		const idle = await rawSocket(env.url);
		idle.ws.close();
		await idle.closed;

		expect(env.connectionManager.get(spoke.siteId)).toBe(liveConn);
		expect(env.hubCalls.filter((c) => c.name === "addPeer")).toHaveLength(1);
		expect(env.hubCalls.some((c) => c.name === "removePeer")).toBe(false);
		let liveClosed = false;
		live.closed.then(() => {
			liveClosed = true;
		});
		await new Promise((r) => setTimeout(r, 50));
		expect(liveClosed).toBe(false);
	});
});

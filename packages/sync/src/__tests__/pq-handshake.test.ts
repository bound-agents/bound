import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyringSchema } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { encodeKeyringPublicKey, generateHostKeypair, type HostKeypair } from "../crypto.js";
import {
	acceptHandshakeInit,
	closeCodeFor,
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
		const init = await createHandshakeInit(pq, spoke.siteId, hub.siteId, spoke.privateKey);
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
		// Forge an INIT carrying an unknown suite id by re-labelling a PQ one.
		const init = await createHandshakeInit(
			{ ...pq, id: "other-suite" as never },
			hosts[1].siteId,
			hosts[0].siteId,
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
		const init = await createHandshakeInit(
			pq,
			hosts[1].siteId,
			hosts[0].siteId,
			hosts[1].privateKey,
		);
		expect((await acceptHandshakeInit(init.frame, deps)).ok).toBe(true);
		const replay = await acceptHandshakeInit(init.frame, deps);
		expect(replay.ok || replay.error.code).toBe("replay");

		const stale = await createHandshakeInit(
			pq,
			hosts[1].siteId,
			hosts[0].siteId,
			hosts[1].privateKey,
			new Date(Date.now() - 10 * 60_000),
		);
		const staleResult = await acceptHandshakeInit(stale.frame, deps);
		expect(staleResult.ok || staleResult.error.code).toBe("stale_timestamp");

		const fresh = await createHandshakeInit(
			pq,
			hosts[1].siteId,
			hosts[0].siteId,
			hosts[1].privateKey,
		);
		const tampered = new Uint8Array(fresh.frame);
		tampered[tampered.length - 5000] ^= 1; // inside the ephemeral KEM key
		const tamperedResult = await acceptHandshakeInit(tampered, deps);
		expect(tamperedResult.ok || tamperedResult.error.code).toBe("invalid_signature");
		// A tampered (rejected) INIT does not poison the replay cache for the genuine one.
		expect((await acceptHandshakeInit(fresh.frame, deps)).ok).toBe(true);

		const outsider = await host();
		const foreign = await createHandshakeInit(
			pq,
			outsider.siteId,
			hosts[0].siteId,
			outsider.privateKey,
		);
		const foreignResult = await acceptHandshakeInit(foreign.frame, deps);
		expect(foreignResult.ok || foreignResult.error.code).toBe("unknown_site");

		// Signed by an outsider but claiming the spoke's site id.
		const impostor = await createHandshakeInit(
			pq,
			hosts[1].siteId,
			hosts[0].siteId,
			outsider.privateKey,
		);
		const impostorResult = await acceptHandshakeInit(impostor.frame, deps);
		expect(impostorResult.ok || impostorResult.error.code).toBe("invalid_signature");

		const malformed = await acceptHandshakeInit(fresh.frame.slice(0, 50), deps);
		expect(malformed.ok || malformed.error.code).toBe("malformed");
	});

	it("spoke rejects a tampered transcript or a response signed by a non-hub key", async () => {
		const { hosts, managers } = await mesh(3);
		const [hub, spoke, other] = hosts;
		const init = await createHandshakeInit(pq, spoke.siteId, hub.siteId, spoke.privateKey);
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
		const otherInit = await createHandshakeInit(pq, spoke.siteId, hub.siteId, spoke.privateKey);
		const crossed = await completeHandshake(accepted.value.responseFrame, otherInit, {
			keyManager: managers[1],
			hubSiteId: hub.siteId,
		});
		expect(crossed.ok || crossed.error.code).toBe("invalid_signature");

		// A peer in the keyring answering as itself is not the configured hub.
		const toOther = await createHandshakeInit(pq, spoke.siteId, other.siteId, spoke.privateKey);
		const fromOther = await acceptHandshakeInit(toOther.frame, {
			keyManager: managers[2],
			hubSiteId: other.siteId,
			replayCache: new HandshakeReplayCache(),
		});
		if (!fromOther.ok) throw new Error(fromOther.error.message);
		const wrongPeer = await completeHandshake(fromOther.value.responseFrame, toOther, {
			keyManager: managers[1],
			hubSiteId: hub.siteId,
		});
		expect(wrongPeer.ok || wrongPeer.error.code).toBe("wrong_peer");
	});

	it("rejects an INIT addressed to another hub before signature work (cross-hub replay)", async () => {
		const { hosts, managers } = await mesh(3);
		const [hub, spoke, successor] = hosts;
		// Captured on its way to `hub`, replayed to `successor` (e.g. during drain).
		const init = await createHandshakeInit(pq, spoke.siteId, hub.siteId, spoke.privateKey);
		const replayCache = new HandshakeReplayCache();
		const replayed = await acceptHandshakeInit(init.frame, {
			keyManager: managers[2],
			hubSiteId: successor.siteId,
			replayCache,
		});
		expect(replayed.ok || replayed.error.code).toBe("wrong_hub");
		if (!replayed.ok) expect(closeCodeFor(replayed.error)).toBe(HandshakeCloseCode.WRONG_HUB);

		// Rewriting the addressed hub field breaks the spoke's signature.
		const rewritten = await createHandshakeInit(
			pq,
			spoke.siteId,
			successor.siteId,
			spoke.privateKey,
		);
		const forged = new Uint8Array(init.frame);
		const hubField = new TextEncoder().encode(hub.siteId);
		const offset = Buffer.from(forged).indexOf(Buffer.from(hubField));
		forged.set(new TextEncoder().encode(successor.siteId), offset);
		const forgedResult = await acceptHandshakeInit(forged, {
			keyManager: managers[2],
			hubSiteId: successor.siteId,
			replayCache,
		});
		expect(forgedResult.ok || forgedResult.error.code).toBe("invalid_signature");
		// The genuine INIT for the successor still works.
		expect(
			(
				await acceptHandshakeInit(rewritten.frame, {
					keyManager: managers[2],
					hubSiteId: successor.siteId,
					replayCache,
				})
			).ok,
		).toBe(true);
	});
});

const PSK_A = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const PSK_B = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);

async function pskHandshake(hubPsk: Uint8Array | null, spokePsk: Uint8Array | null) {
	const { hosts, managers } = await mesh(2);
	const [hub, spoke] = hosts;
	if (hubPsk) managers[0].setPsks(new Map([[spoke.siteId, hubPsk]]));
	if (spokePsk) managers[1].setPsks(new Map([[hub.siteId, spokePsk]]));
	const init = await createHandshakeInit(pq, spoke.siteId, hub.siteId, spoke.privateKey);
	const accepted = await acceptHandshakeInit(init.frame, {
		keyManager: managers[0],
		hubSiteId: hub.siteId,
		replayCache: new HandshakeReplayCache(),
	});
	if (!accepted.ok) throw new Error(accepted.error.message);
	const done = await completeHandshake(accepted.value.responseFrame, init, {
		keyManager: managers[1],
		hubSiteId: hub.siteId,
	});
	return { accepted: accepted.value, done };
}

describe("pre-shared key (#403)", () => {
	it("matching PSKs round-trip frames under the session key", async () => {
		const { accepted, done } = await pskHandshake(PSK_A, PSK_A);
		if (!done.ok) throw new Error(done.error.message);
		expect(done.value.sessionKey).toEqual(accepted.sessionKey);
		const frame = encodeFrame(
			WsMessageType.CHANGELOG_ACK,
			{ cursor: "psk" },
			done.value.sessionKey,
		);
		const decoded = decodeFrame(frame, accepted.sessionKey);
		expect(decoded.ok && decoded.value.payload).toEqual({ cursor: "psk" });
	});

	it("fails closed as psk_mismatch when only one side or both sides with different keys", async () => {
		for (const [hubPsk, spokePsk] of [
			[PSK_A, null],
			[null, PSK_A],
			[PSK_A, PSK_B],
		] as const) {
			const { done } = await pskHandshake(hubPsk, spokePsk);
			expect(done.ok || done.error.code).toBe("psk_mismatch");
		}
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

// Pause one local handshake after it has captured its credential references.
function pauseSessionDerivation(manager: KeyManager) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const suite = manager.suite;
	Object.defineProperty(manager, "suite", {
		value: {
			...suite,
			async deriveSessionKey(...args: Parameters<typeof suite.deriveSessionKey>) {
				entered.resolve();
				await release.promise;
				return suite.deriveSessionKey(...args);
			},
		},
	});
	cleanups.unshift(() => release.resolve());
	return { entered: entered.promise, resume: () => release.resolve() };
}

async function startHub(opts: { handshakeTimeoutMs?: number; maxPendingHandshakes?: number } = {}) {
	const { handshakeTimeoutMs = 20_000, maxPendingHandshakes } = opts;
	const net = await mesh(2);
	const [hub] = net.hosts;
	const hubCalls: Call[] = [];
	const connectionManager = new WsConnectionManager();
	const handlers = createWsHandlers({
		connectionManager,
		keyManager: net.managers[0],
		wsTransport: recorder(hubCalls) as any,
		handshakeTimeoutMs,
		maxPendingHandshakes,
	});
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (req, srv) => (await handlers.handleUpgrade(req, srv)) ?? new Response("upgraded"),
		websocket: handlers.websocket,
	});
	cleanups.push(() => server.stop(true));
	return { ...net, hub, hubCalls, connectionManager, url: `http://127.0.0.1:${server.port}` };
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

/** Mirrors the CLI's deferred holder: every method throws until it is wired. */
function unwiredUntil(calls: Call[], isWired: () => boolean) {
	return new Proxy(
		{},
		{
			get:
				(_t, name) =>
				(...args: unknown[]) => {
					const method = String(name);
					if (!isWired()) {
						if (method === "supportsRecoveryPages" || method === "supportsRecoveryProof") {
							return false;
						}
						throw new Error(`ws transport method called before wiring: ${method}`);
					}
					calls.push({ name: method, args });
					return undefined;
				},
		},
	);
}

describe("WS sync before the hub transport is wired", () => {
	it("holds an authenticated peer until the transport is ready, then activates it once", async () => {
		const net = await mesh(2);
		const [hub, spoke] = net.hosts;
		const hubCalls: Call[] = [];
		const errors: string[] = [];
		let wired = false;
		const ready = Promise.withResolvers<void>();
		const connectionManager = new WsConnectionManager();
		const handlers = createWsHandlers({
			connectionManager,
			keyManager: net.managers[0],
			wsTransport: unwiredUntil(hubCalls, () => wired) as any,
			transportReady: ready.promise,
			logger: {
				error: (msg: string) => errors.push(msg),
				warn: () => {},
				info: () => {},
				debug: () => {},
			} as any,
		});
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async (req, srv) =>
				(await handlers.handleUpgrade(req, srv)) ?? new Response("upgraded"),
			websocket: handlers.websocket,
		});
		cleanups.push(() => server.stop(true));

		const spokeCalls: Call[] = [];
		let disconnects = 0;
		const client = new WsSyncClient({
			hubUrl: `http://127.0.0.1:${server.port}`,
			privateKey: spoke.privateKey,
			siteId: spoke.siteId,
			keyManager: net.managers[1],
			hubSiteId: hub.siteId,
			wsTransport: recorder(spokeCalls) as any,
		});
		client.onDisconnected = () => {
			disconnects++;
		};
		cleanups.push(() => client.close());
		await client.connect();
		await Bun.sleep(400);

		// Nothing touched the unwired transport, and the peer is not registered yet.
		expect(errors).toEqual([]);
		expect(connectionManager.has(spoke.siteId)).toBe(false);
		expect(disconnects).toBe(0);

		wired = true;
		ready.resolve();
		await until(() => connectionManager.has(spoke.siteId) && client.connected);

		expect(errors).toEqual([]);
		expect(disconnects).toBe(0);
		expect(hubCalls.filter((c) => c.name === "addPeer").map((c) => c.args[0])).toEqual([
			spoke.siteId,
		]);
	});
});

describe("WS sync on mlkem1024-mldsa87 (end to end)", () => {
	it("hub rechecks credentials before accepting an in-flight handshake", async () => {
		const env = await startHub();
		const spoke = env.hosts[1];
		const manager = env.managers[0];
		const pause = pauseSessionDerivation(manager);
		const init = await createHandshakeInit(pq, spoke.siteId, env.hub.siteId, spoke.privateKey);
		const { ws, closed } = await rawSocket(env.url);
		const response = Promise.withResolvers<string>();
		ws.onmessage = () => response.resolve("response sent");
		ws.send(init.frame);
		await pause.entered;
		await manager.reloadKeyring({ hosts: {} });
		pause.resume();

		expect(await Promise.race([closed, response.promise])).toBe(HandshakeCloseCode.UNAUTHORIZED);
		expect(env.connectionManager.has(spoke.siteId)).toBe(false);
		expect(env.hubCalls.some((call) => call.name === "addPeer")).toBe(false);
	});

	it("spoke rechecks credentials before accepting an in-flight handshake", async () => {
		const env = await startHub();
		const spoke = env.hosts[1];
		const manager = env.managers[1];
		const pause = pauseSessionDerivation(manager);
		const spokeCalls: Call[] = [];
		const client = new WsSyncClient({
			hubUrl: env.url,
			privateKey: spoke.privateKey,
			siteId: spoke.siteId,
			keyManager: manager,
			hubSiteId: env.hub.siteId,
			wsTransport: recorder(spokeCalls) as any,
		});
		cleanups.push(() => client.close());
		const outcome = Promise.withResolvers<string>();
		client.onConnected = () => outcome.resolve("connected");
		client.onDisconnected = () => outcome.resolve("disconnected");
		await client.connect();
		await pause.entered;
		// Update the manager without cycling the socket so only the recheck can
		// prevent this attempt from activating with the superseded credentials.
		manager.setPsks(new Map([[env.hub.siteId, PSK_A]]));
		pause.resume();

		expect(await outcome.promise).toBe("disconnected");
		expect(client.connected).toBe(false);
		expect(spokeCalls.some((call) => call.name === "addPeer")).toBe(false);
	});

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
			env.hub.siteId,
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
		const env = await startHub({ handshakeTimeoutMs: 150 });
		const { closed } = await rawSocket(env.url);
		expect(await closed).toBe(HandshakeCloseCode.TIMEOUT);
		expect(env.connectionManager.size).toBe(0);
	});

	it("never lets an unauthenticated or replayed INIT evict a live spoke", async () => {
		const env = await startHub();
		const spoke = env.hosts[1];
		const init = await createHandshakeInit(pq, spoke.siteId, env.hub.siteId, spoke.privateKey);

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
		const forged = await createHandshakeInit(pq, spoke.siteId, env.hub.siteId, outsider.privateKey);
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

	it("closes sockets past maxPendingHandshakes with 1013 before any verification", async () => {
		const env = await startHub({ maxPendingHandshakes: 2 });
		const spoke = env.hosts[1];
		const a = await rawSocket(env.url);
		const b = await rawSocket(env.url);
		const c = await rawSocket(env.url);
		// The third socket is closed at open; nothing it sends is ever verified.
		const init = await createHandshakeInit(pq, spoke.siteId, env.hub.siteId, spoke.privateKey);
		c.ws.send(init.frame);
		expect(await c.closed).toBe(HandshakeCloseCode.TRY_AGAIN_LATER);
		expect(env.connectionManager.size).toBe(0);

		// A pending slot frees when its socket closes; a genuine spoke then gets in.
		a.ws.close();
		await a.closed;
		await new Promise((r) => setTimeout(r, 20));
		const d = await rawSocket(env.url);
		d.ws.send(init.frame);
		await until(() => env.connectionManager.has(spoke.siteId));
		// Authenticated sockets do not hold pending slots.
		const e = await rawSocket(env.url);
		let eClosed = false;
		e.closed.then(() => {
			eClosed = true;
		});
		await new Promise((r) => setTimeout(r, 50));
		expect(eClosed).toBe(false);
		b.ws.close();
	});

	it("closes an INIT addressed to another hub with 4004", async () => {
		const env = await startHub();
		const spoke = env.hosts[1];
		const init = await createHandshakeInit(pq, spoke.siteId, "some-other-hub", spoke.privateKey);
		const { ws, closed } = await rawSocket(env.url);
		ws.send(init.frame);
		expect(await closed).toBe(HandshakeCloseCode.WRONG_HUB);
		expect(env.connectionManager.size).toBe(0);
	});

	it("fails closed on a one-sided PSK and records the error on sync_state.sync_errors", async () => {
		const env = await startHub();
		const spoke = env.hosts[1];
		// Hub requires a PSK for this spoke; the spoke has none.
		env.managers[0].setPsks(new Map([[spoke.siteId, crypto.getRandomValues(new Uint8Array(32))]]));
		const db = new Database(":memory:");
		cleanups.push(() => db.close());
		db.run(`CREATE TABLE sync_state (
			peer_site_id TEXT PRIMARY KEY,
			last_received TEXT NOT NULL,
			last_sent TEXT NOT NULL,
			last_sync_at TEXT,
			sync_errors INTEGER DEFAULT 0
		)`);
		const spokeCalls: Call[] = [];
		const client = new WsSyncClient({
			hubUrl: env.url,
			privateKey: spoke.privateKey,
			siteId: spoke.siteId,
			keyManager: env.managers[1],
			hubSiteId: env.hub.siteId,
			wsTransport: recorder(spokeCalls) as any,
			db,
		});
		cleanups.push(() => client.close());
		await client.connect();
		await until(() => client.lastHandshakeError !== null);
		expect(client.lastHandshakeError).toBe("handshake rejected: psk_mismatch");
		const row = db
			.query("SELECT sync_errors FROM sync_state WHERE peer_site_id = ?")
			.get(env.hub.siteId) as { sync_errors: number } | null;
		expect(row?.sync_errors).toBeGreaterThanOrEqual(1);
		expect(client.connected).toBe(false);
		expect(spokeCalls.some((c) => c.name === "addPeer")).toBe(false);
	});

	it("connects end to end when both sides hold the same PSK", async () => {
		const env = await startHub();
		const spoke = env.hosts[1];
		const psk = crypto.getRandomValues(new Uint8Array(32));
		env.managers[0].setPsks(new Map([[spoke.siteId, psk]]));
		env.managers[1].setPsks(new Map([[env.hub.siteId, psk]]));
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
		await until(() => client.connected && env.connectionManager.has(spoke.siteId));
		const hubKey = env.hubCalls.find((c) => c.name === "addPeer")?.args[2];
		const spokeKey = spokeCalls.find((c) => c.name === "addPeer")?.args[2];
		expect(spokeKey).toEqual(hubKey);
		expect(client.lastHandshakeError).toBeNull();
	});
});

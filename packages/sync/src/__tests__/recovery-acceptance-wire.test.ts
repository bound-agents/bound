import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { insertRow, listSyncRecoveryVerificationFailures } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { completeHandshake, createHandshakeInit } from "../handshake.js";
import { KeyManager } from "../key-manager.js";
import { getPeerCursor, updatePeerCursor } from "../peer-cursor.js";
import { RECOVERY_CAPABILITY, RECOVERY_UPGRADE_PARAM } from "../recovery-capability.js";
import { mergeRecoveryState } from "../recovery-merge.js";
import { getRecoveryObligation } from "../recovery-obligation.js";
import { DIGEST_VERSION } from "../recovery-state.js";
import { verifyRecoveryState } from "../recovery-verification.js";
import { getCryptoSuite } from "../suites/index.js";
import { decodeFrame, encodeFrame, WsMessageType } from "../ws-frames.js";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";
import { WsTransport } from "../ws-transport.js";
import { pruneWithRecoveryForTest } from "./prune-with-recovery.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";
import { waitFor } from "./wait-helpers.js";

const suite = getCryptoSuite("mlkem1024-mldsa87");
// Independent byte literal so a missing codec does not prevent the red run.
const recoveryFrame = 0x51 as WsMessageType;
const old = "2026-01-01T00:00:00.000Z_0000_hub";
const other = "other";
const spoke = "spoke";

const poll = <T>(description: string, observe: () => T, isReady: (value: T) => boolean) =>
	waitFor({ description, observe, isReady, timeoutMs: 5000, intervalMs: 5 });

async function setup(verifyRecovery: typeof verifyRecoveryState = verifyRecoveryState) {
	const wal = recoveryWalFixture();
	const db = wal.open("hub");
	const peerDb = wal.open("spoke");
	const hubKeys = await suite.signature.generateKeypair();
	const spokeKeys = await suite.signature.generateKeypair();
	const otherKeys = await suite.signature.generateKeypair();
	const managers = {
		hub: new KeyManager(hubKeys, "hub"),
		spoke: new KeyManager(spokeKeys, spoke),
		other: new KeyManager(otherKeys, other),
	};
	const keyring = {
		hosts: Object.fromEntries(
			await Promise.all(
				Object.entries({ hub: hubKeys, spoke: spokeKeys, other: otherKeys }).map(
					async ([id, keys]) => [
						id,
						{
							public_keys: {
								"ml-dsa-87": Buffer.from(
									await suite.signature.exportPublicKey(keys.publicKey),
								).toString("base64"),
							},
							url: "http://localhost",
						},
					],
				),
			),
		),
	};
	await Promise.all(Object.values(managers).map((manager) => manager.init(keyring)));
	const sockets = new Set<WebSocket>();
	const makeHub = (database: typeof db) => {
		const transport = new WsTransport({
			db: database,
			siteId: "hub",
			isHub: true,
			eventBus: new TypedEventEmitter(),
			verifyRecovery,
		});
		transport.start();
		const connectionManager = new WsConnectionManager();
		const handlers = createWsHandlers({
			connectionManager,
			keyManager: managers.hub,
			wsTransport: transport,
		});
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: handlers.handleUpgrade,
			websocket: handlers.websocket,
		});
		return { transport, server, connectionManager };
	};
	let hub = makeHub(db);
	let hubDb = db;
	const fixture = {
		get db() {
			return hubDb;
		},
		peerDb,
		get transport() {
			return hub.transport;
		},
		reloadSpokeCredential() {
			return managers.hub.reloadKeyring({
				hosts: { ...keyring.hosts, [spoke]: keyring.hosts[other] },
			});
		},
		closeFromHub() {
			hub.connectionManager.get(spoke)?.close(1000);
		},
		async connect(peer: "spoke" | "other" = spoke, capable = true) {
			const url = new URL("/sync/ws", hub.server.url);
			url.protocol = "ws:";
			if (capable) url.searchParams.set(RECOVERY_UPGRADE_PARAM, RECOVERY_CAPABILITY);
			const manager = managers[peer];
			const init = await createHandshakeInit(suite, peer, "hub", manager.getLocalPrivateKey());
			const socket = new WebSocket(url);
			sockets.add(socket);
			socket.binaryType = "arraybuffer";
			const closed = Promise.withResolvers<CloseEvent>();
			socket.onclose = (event) => closed.resolve(event);
			const received: Uint8Array[] = [];
			socket.onmessage = (event) => received.push(new Uint8Array(event.data));
			await new Promise<void>((resolve, reject) => {
				socket.onopen = () => resolve();
				socket.onerror = () => reject(new Error("socket failed"));
			});
			socket.send(init.frame);
			const response = await poll("handshake response", () => received[0], Boolean);
			const accepted = await completeHandshake(response, init, {
				keyManager: manager,
				hubSiteId: "hub",
			});
			if (!accepted.ok) throw new Error(accepted.error.message);
			const key = accepted.value.sessionKey;
			const send = (type: WsMessageType, payload: unknown) =>
				socket.send(encodeFrame(type, payload, key));
			expect(accepted.value.recoveryOffered).toBe(capable);
			if (capable) send(WsMessageType.HANDSHAKE_FINISH, { capability: RECOVERY_CAPABILITY });
			await poll("hub activation", () => hub.transport.hasPeer(peer), Boolean);
			return {
				send,
				closed: closed.promise,
				sendRecovery: (payload: unknown) => send(recoveryFrame, payload),
				frames: () =>
					received.slice(1).flatMap((frame) => {
						const decoded = decodeFrame(frame, key);
						return decoded.ok ? [decoded.value] : [];
					}),
				async close() {
					socket.close();
					await poll(
						"hub disconnect",
						() => hub.transport.hasPeer(peer),
						(active) => !active,
					);
				},
			};
		},
		async recoverableGap() {
			updatePeerCursor(hubDb, spoke, { last_sent: old, last_confirmed: old });
			const before = await fixture.connect();
			await before.close();
			const through = fixture.write("pruned");
			expect(
				pruneWithRecoveryForTest(hubDb, through, (id) => hub.transport.canPrunePastAck(id)),
			).toEqual({ deleted: 1 });
			fixture.write("retained");
			// Transfer is a separate slice. Stage both sides with the existing local
			// merge fixture and obtain the spoke's independent proof before requesting
			// verification; the hub must never hand out its digest as the answer.
			await mergeRecoveryState(hubDb, peerDb, { role: "hub", siteId: "hub" });
			return {
				kind: "verify",
				peerSiteId: spoke,
				first_missed_hlc: through,
				pruned_through_hlc: through,
				digestVersion: DIGEST_VERSION,
				digest: (await verifyRecoveryState(peerDb.filename)).digest,
			} as const;
		},
		write(id: string) {
			insertRow(
				hubDb,
				"users",
				{ id, display_name: id, first_seen_at: old, modified_at: old },
				"hub",
			);
			return (
				hubDb
					.query<{ hlc: string }, [string]>("SELECT hlc FROM change_log WHERE row_id = ?")
					.get(id)?.hlc ??
				(() => {
					throw new Error("Missing fixture changelog row");
				})()
			);
		},
		async restart() {
			hub.server.stop(true);
			hub.transport.stop();
			await hub.transport.waitForRecoveryIdle?.();
			hubDb.close();
			hubDb = wal.open("hub");
			hub = makeHub(hubDb);
		},
		async [Symbol.asyncDispose]() {
			for (const socket of sockets) socket.close();
			hub.server.stop(true);
			hub.transport.stop();
			await hub.transport.waitForRecoveryIdle?.();
			hubDb.close();
			peerDb.close();
			wal[Symbol.dispose]();
		},
	};
	return fixture;
}

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["connect"]>>;
type Reply = { kind: string; attemptId?: string; status?: string };
async function reply(client: Client, matches: (payload: Reply) => boolean) {
	let result: Reply | undefined;
	try {
		result = await poll(
			"recovery reply",
			() =>
				client
					.frames()
					.filter((frame) => frame.type === recoveryFrame)
					.map(({ payload }) => payload as Reply)
					.find(matches),
			Boolean,
		);
	} catch {
		// Use an assertion (rather than a fixture timeout) as the failing-first signal.
	}
	return result;
}

test("negotiated gap verifies, accepts and ACKs ordered replay from the gap", async () => {
	const pinned = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	await using f = await setup(async (path, options) => {
		const proof = await verifyRecoveryState(path, options);
		pinned.resolve();
		await proceed.promise;
		return proof;
	});
	const request = await f.recoverableGap();
	const client = await f.connect();
	client.sendRecovery(request);
	try {
		const verified = await Promise.race([
			pinned.promise.then(() => true),
			Bun.sleep(3000).then(() => false),
		]);
		expect(verified).toBe(true);
		const late = f.write("during-verify");
		const peer = new WsTransport({
			db: f.peerDb,
			siteId: spoke,
			eventBus: new TypedEventEmitter(),
		});
		peer.addPeer("hub", () => true, new Uint8Array(32));
		proceed.resolve();
		const receipt = await reply(client, (p) => p.kind === "receipt");
		expect(receipt).toEqual({ kind: "receipt", attemptId: expect.any(String) });
		expect(getRecoveryObligation(f.db, spoke)).not.toBeNull();
		client.sendRecovery({ ...request, kind: "accept", attemptId: receipt?.attemptId });
		const frames = await poll(
			"ordered replay",
			() => client.frames(),
			(received) => received.some((frame) => frame.type === WsMessageType.DRAIN_COMPLETE),
		);
		const pushes = frames.flatMap((frame) =>
			frame.type === WsMessageType.CHANGELOG_PUSH ? [frame.payload] : [],
		);
		expect(pushes.flatMap((push) => push.entries.map((row) => row.row_id))).toEqual([
			"retained",
			"during-verify",
		]);
		for (const push of pushes) peer.handleChangelogPush("hub", push);
		client.send(WsMessageType.CHANGELOG_ACK, { cursor: late });
		await poll(
			"durable replay ACK",
			() => getPeerCursor(f.db, spoke)?.last_confirmed,
			(value) => value === late,
		);
		expect(getRecoveryObligation(f.db, spoke)).toBeNull();
		expect((await verifyRecoveryState(f.peerDb.filename)).digest).toBe(
			(await verifyRecoveryState(f.db.filename)).digest,
		);
		client.sendRecovery({ ...request, kind: "accept", attemptId: receipt?.attemptId });
		expect(await reply(client, (p) => p.status === "stale-attempt")).toMatchObject({
			kind: "result",
			status: "stale-attempt",
		});
	} finally {
		proceed.resolve();
	}
}, 15000);

test("hub restart between verification and acceptance discards the receipt", async () => {
	await using f = await setup();
	const request = await f.recoverableGap();
	const before = await f.connect();
	before.sendRecovery(request);
	const receipt = await reply(before, (p) => p.kind === "receipt");
	// Also exercise the post-restart assertion on the baseline, which has no receipt.
	await f.restart();
	const after = await f.connect();
	after.sendRecovery({
		...request,
		kind: "accept",
		attemptId: receipt?.attemptId ?? crypto.randomUUID(),
	});
	expect(await reply(after, (p) => p.status === "stale-attempt")).toMatchObject({
		kind: "result",
		status: "stale-attempt",
	});
	expect(receipt).toBeDefined();
	expect(getRecoveryObligation(f.db, spoke)).not.toBeNull();
}, 15000);

test("disconnect mid-verification cancels the worker and preserves the gap", async () => {
	const started = Promise.withResolvers<AbortSignal>();
	await using f = await setup((path, options) => {
		const worker = verifyRecoveryState(path, options, {
			cmd: [
				process.execPath,
				fileURLToPath(new URL("./fixtures/recovery-worker.ts", import.meta.url)),
				"stall",
			],
			env: process.env,
		});
		if (options?.signal) started.resolve(options.signal);
		return worker;
	});
	const request = await f.recoverableGap();
	const client = await f.connect();
	client.sendRecovery(request);
	const signal = await Promise.race([started.promise, Bun.sleep(1000).then(() => undefined)]);
	await client.close();
	expect(signal?.aborted).toBe(true);
	await f.transport.waitForRecoveryIdle?.();
	expect(f.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
	expect(getRecoveryObligation(f.db, spoke)).not.toBeNull();
	expect(listSyncRecoveryVerificationFailures(f.db)).toEqual([]);
});

test("a legacy socket remains fenced and a negotiated replacement can recover", async () => {
	let attempts = 0;
	await using f = await setup((path, options) => {
		attempts++;
		return verifyRecoveryState(path, options);
	});
	const request = await f.recoverableGap();
	const legacy = await f.connect(spoke, false);
	legacy.sendRecovery(request);
	await legacy.close();
	expect(attempts).toBe(0);
	expect(legacy.frames()).toEqual([]);
	expect(getRecoveryObligation(f.db, spoke)).not.toBeNull();
	const capable = await f.connect();
	capable.sendRecovery(request);
	expect(await reply(capable, (p) => p.kind === "receipt")).toMatchObject({ kind: "receipt" });
}, 10000);

test("another authenticated peer cannot claim the spoke's proof", async () => {
	let attempts = 0;
	await using f = await setup((path, options) => {
		attempts++;
		return verifyRecoveryState(path, options);
	});
	const request = await f.recoverableGap();
	const client = await f.connect(other);
	client.sendRecovery(request);
	expect(await reply(client, (p) => p.status === "wrong-peer")).toMatchObject({
		kind: "result",
		status: "wrong-peer",
	});
	expect(attempts).toBe(0);
	expect(getRecoveryObligation(f.db, spoke)).not.toBeNull();
}, 10000);

test("verification timeout remains visible and cannot retry on reconnect", async () => {
	let attempts = 0;
	await using f = await setup((path, options) => {
		attempts++;
		return verifyRecoveryState(path, { ...options, timeoutMs: 1 });
	});
	const request = await f.recoverableGap();
	const before = await f.connect();
	before.sendRecovery(request);
	expect(await reply(before, (p) => p.status === "verification-failed")).toMatchObject({
		kind: "result",
		status: "verification-failed",
	});
	expect(getRecoveryObligation(f.db, spoke)).not.toBeNull();
	expect(listSyncRecoveryVerificationFailures(f.db)).toEqual([
		{ peer_site_id: spoke, reason: "deadline-exceeded" },
	]);
	await f.restart();
	const after = await f.connect();
	after.sendRecovery(request);
	expect(await reply(after, (p) => p.status === "verification-blocked")).toMatchObject({
		kind: "result",
		status: "verification-blocked",
	});
	expect(attempts).toBe(1);
}, 15000);

function recoveryState(f: Awaited<ReturnType<typeof setup>>) {
	const cursor = getPeerCursor(f.db, spoke);
	return {
		obligation: getRecoveryObligation(f.db, spoke),
		// A replacement handshake refreshes last_sync_at without advancing a cursor.
		cursor: cursor && {
			last_sent: cursor.last_sent,
			last_confirmed: cursor.last_confirmed,
			last_received: cursor.last_received,
		},
	};
}

function recoveryReplies(client: Client) {
	return client.frames().flatMap((frame) => (frame.type === recoveryFrame ? [frame.payload] : []));
}

test("a shifted first missed HLC is rejected before starting verification", async () => {
	let attempts = 0;
	await using f = await setup((path, options) => {
		attempts++;
		return verifyRecoveryState(path, options);
	});
	const request = await f.recoverableGap();
	const client = await f.connect();
	const before = recoveryState(f);
	client.sendRecovery({ ...request, first_missed_hlc: old });
	expect(await reply(client, (p) => p.kind === "result")).toEqual({
		kind: "result",
		status: "gap-mismatch",
	});
	await f.transport.waitForRecoveryIdle();
	expect(attempts).toBe(0);
	expect(recoveryState(f)).toEqual(before);
}, 10000);

test("a gap widened after the verifier reads it is rejected without a receipt", async () => {
	const pinned = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	await using f = await setup(async (path, options) => {
		const proof = await verifyRecoveryState(path, options);
		pinned.resolve();
		await proceed.promise;
		return proof;
	});
	try {
		const request = await f.recoverableGap();
		const client = await f.connect();
		const before = recoveryState(f);
		client.sendRecovery(request);
		await pinned.promise;
		const widenedThrough = f.write("newly-pruned");
		// Simulate a second committed prune; the live hub does not create gaps.
		expect(pruneWithRecoveryForTest(f.db, widenedThrough, () => true).deleted).toBeGreaterThan(0);
		expect(recoveryState(f)).toEqual({
			obligation: {
				first_missed_hlc: request.first_missed_hlc,
				pruned_through_hlc: widenedThrough,
			},
			cursor: before.cursor,
		});
		const widened = recoveryState(f);
		proceed.resolve();
		expect(await reply(client, (p) => p.kind === "result")).toEqual({
			kind: "result",
			status: "gap-mismatch",
		});
		await f.transport.waitForRecoveryIdle();
		f.closeFromHub();
		await client.closed;
		expect(recoveryReplies(client)).toEqual([{ kind: "result", status: "gap-mismatch" }]);
		expect(recoveryState(f)).toEqual(widened);
	} finally {
		proceed.resolve();
	}
}, 15000);

test("a wrong digest is rejected without issuing a receipt", async () => {
	await using f = await setup();
	const request = await f.recoverableGap();
	const client = await f.connect();
	const before = recoveryState(f);
	const last = request.digest.endsWith("0") ? "1" : "0";
	client.sendRecovery({ ...request, digest: `${request.digest.slice(0, -1)}${last}` });
	expect(await reply(client, (p) => p.kind === "result")).toEqual({
		kind: "result",
		status: "digest-mismatch",
	});
	await f.transport.waitForRecoveryIdle();
	f.closeFromHub();
	await client.closed;
	expect(recoveryReplies(client)).toEqual([{ kind: "result", status: "digest-mismatch" }]);
	expect(recoveryState(f)).toEqual(before);
}, 10000);

test.each(["replacement", "credential reload"] as const)(
	"%s during verification aborts the attempt without issuing a receipt",
	async (invalidate) => {
		const pinned = Promise.withResolvers<AbortSignal | undefined>();
		const proceed = Promise.withResolvers<void>();
		await using f = await setup(async (path, options) => {
			const proof = await verifyRecoveryState(path, options);
			pinned.resolve(options?.signal);
			await proceed.promise;
			return proof;
		});
		try {
			const request = await f.recoverableGap();
			const client = await f.connect();
			const before = recoveryState(f);
			client.sendRecovery(request);
			const signal = await pinned.promise;
			expect(signal?.aborted).toBe(false);
			if (invalidate === "replacement") {
				const replacement = await f.connect();
				expect((await client.closed).code).toBe(1008);
				expect(signal?.aborted).toBe(true);
				proceed.resolve();
				await f.transport.waitForRecoveryIdle();
				f.closeFromHub();
				await replacement.closed;
				expect(recoveryReplies(replacement)).toEqual([]);
			} else {
				expect(await f.reloadSpokeCredential()).toEqual([spoke]);
				expect(signal?.aborted).toBe(true);
				proceed.resolve();
				await f.transport.waitForRecoveryIdle();
				f.closeFromHub();
				await client.closed;
			}
			expect(recoveryReplies(client)).toEqual([]);
			expect(recoveryState(f)).toEqual(before);
			expect(listSyncRecoveryVerificationFailures(f.db)).toEqual([]);
		} finally {
			proceed.resolve();
		}
	},
	15000,
);

import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
	insertRow,
	listSyncRecoveryRetryLines,
	listSyncRecoveryVerificationFailures,
} from "@bound/core";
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
import { timed } from "./stall-trace.js";
import { waitFor } from "./wait-helpers.js";

const suite = getCryptoSuite("mlkem1024-mldsa87");
// Independent byte literal so a missing codec does not prevent the red run.
const recoveryFrame = 0x51 as WsMessageType;
const old = "2026-01-01T00:00:00.000Z_0000_hub";
const other = "other";
const spoke = "spoke";

const poll = <T>(description: string, observe: () => T, isReady: (value: T) => boolean) =>
	timed(`wait for ${description}`, () =>
		waitFor({ description, observe, isReady, timeoutMs: 5000, intervalMs: 5 }),
	);

/** Separates the synchronous start (SQLite reads, process creation) from the worker's run. */
function tracedVerify(
	label: string,
	verify: typeof verifyRecoveryState,
): typeof verifyRecoveryState {
	return (...args) =>
		timed(`${label} verification`, () => {
			let pending: ReturnType<typeof verifyRecoveryState> | undefined;
			timed(`${label} verification start`, () => {
				pending = verify(...args);
			});
			return pending as ReturnType<typeof verifyRecoveryState>;
		});
}

async function setup(
	verifyRecovery: typeof verifyRecoveryState = verifyRecoveryState,
	recoveryNow = Date.now,
	recoveryMonotonicNow?: () => number,
) {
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
			verifyRecovery: tracedVerify("hub", verifyRecovery),
			recoveryNow,
			recoveryMonotonicNow,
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
		reloadSpokeCredential(restore = false) {
			return managers.hub.reloadKeyring(
				restore
					? keyring
					: {
							hosts: { ...keyring.hosts, [spoke]: keyring.hosts[other] },
						},
			);
		},
		closeFromHub() {
			hub.connectionManager.get(spoke)?.close(1000);
		},
		async connect(peer: "spoke" | "other" = spoke, capable = true) {
			const replaced = hub.connectionManager.get(peer);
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
			const frameListeners = new Set<(frame: Uint8Array) => void>();
			socket.onmessage = (event) => {
				const frame = new Uint8Array(event.data);
				received.push(frame);
				for (const listener of frameListeners) listener(frame);
			};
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
			await poll(
				"hub activation",
				() => hub.connectionManager.get(peer),
				(active) => active !== undefined && active !== replaced && hub.transport.hasPeer(peer),
			);
			return {
				send,
				closed: closed.promise,
				sendRecovery: (payload: unknown) => send(recoveryFrame, payload),
				nextRecovery(payload: unknown) {
					const next = Promise.withResolvers<Reply>();
					const onFrame = (frame: Uint8Array) => {
						const decoded = decodeFrame(frame, key);
						if (!decoded.ok || decoded.value.type !== recoveryFrame) return;
						frameListeners.delete(onFrame);
						next.resolve(decoded.value.payload as Reply);
					};
					frameListeners.add(onFrame);
					send(recoveryFrame, payload);
					return next.promise;
				},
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
			const pruned = timed("prune", () =>
				pruneWithRecoveryForTest(hubDb, through, (id) => hub.transport.canPrunePastAck(id)),
			);
			expect(pruned).toEqual({ deleted: 1 });
			fixture.write("retained");
			// Transfer is a separate slice. Stage both sides with the existing local
			// merge fixture and obtain the spoke's independent proof before requesting
			// verification; the hub must never hand out its digest as the answer.
			await timed("merge", () => mergeRecoveryState(hubDb, peerDb, { role: "hub", siteId: "hub" }));
			const verifySpoke = tracedVerify("spoke", verifyRecoveryState);
			return {
				kind: "verify",
				peerSiteId: spoke,
				first_missed_hlc: through,
				pruned_through_hlc: through,
				digestVersion: DIGEST_VERSION,
				digest: (await verifySpoke(peerDb.filename)).digest,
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
			hub.transport.stop();
			hub.server.stop(true);
			await hub.transport.waitForRecoveryIdle?.();
			hubDb.close();
			hubDb = wal.open("hub");
			hub = makeHub(hubDb);
		},
		async [Symbol.asyncDispose]() {
			for (const socket of sockets) socket.close();
			hub.server.stop(true);
			hub.transport.stop();
			await timed("recovery idle at teardown", () => hub.transport.waitForRecoveryIdle());
			timed("close databases", () => {
				hubDb.close();
				peerDb.close();
			});
			wal[Symbol.dispose]();
		},
	};
	return fixture;
}

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["connect"]>>;
type Reply = { kind: string; attemptId?: string; status?: string; retryAfterMs?: number };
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
	await using f = await setup(
		(path, options) => {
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
		},
		() => 10_000,
	);
	const request = await f.recoverableGap();
	const client = await f.connect();
	client.sendRecovery(request);
	const signal = await started.promise;
	await client.close();
	expect(signal?.aborted).toBe(true);
	await f.transport.waitForRecoveryIdle?.();
	expect(f.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
	expect(getRecoveryObligation(f.db, spoke)).not.toBeNull();
	const replacement = await f.connect();
	replacement.sendRecovery(request);
	expect(await reply(replacement, (p) => p.kind === "result")).toEqual({
		kind: "result",
		status: "verification-backoff",
		retryAfterMs: 1000,
	});
}, 15000);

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
}, 15000);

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
	await timed("recovery idle after mismatch", () => f.transport.waitForRecoveryIdle());
	f.closeFromHub();
	await timed("socket close after mismatch", () => client.closed);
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
			if (invalidate === "credential reload") expect(listSyncRecoveryRetryLines(f.db).size).toBe(0);
		} finally {
			proceed.resolve();
		}
	},
	15000,
);

function wrongDigest<T extends { digest: string }>(request: T): T {
	return {
		...request,
		digest: `${request.digest.slice(0, -1)}${request.digest.endsWith("0") ? "1" : "0"}`,
	};
}

test.each(["same socket", "restart", "backwards clock"] as const)(
	"a wrong digest enforces backoff after $0",
	async (scenario) => {
		let now = 10_000;
		let calls = 0;
		await using f = await setup(
			(path, options) => {
				calls++;
				return verifyRecoveryState(path, options);
			},
			() => now,
		);
		const request = await f.recoverableGap();
		let client = await f.connect();
		client.sendRecovery(wrongDigest(request));
		expect(await reply(client, (p) => p.status === "digest-mismatch")).toBeDefined();
		if (scenario === "restart") {
			await f.restart();
			client = await f.connect();
		} else if (scenario === "backwards clock") {
			now -= 5000;
		}
		client.sendRecovery(request);
		expect(await reply(client, (p) => p.status === "verification-backoff")).toEqual({
			kind: "result",
			status: "verification-backoff",
			retryAfterMs: 1000,
		});
		expect(calls).toBe(1);
		now += 1000;
		client.sendRecovery(wrongDigest(request));
		await poll(
			"second failure",
			() =>
				recoveryReplies(client).filter((p) => p.kind === "result" && p.status === "digest-mismatch")
					.length,
			(count) => count === (scenario === "restart" ? 1 : 2),
		);
		client.sendRecovery(request);
		expect(await reply(client, (p) => p.retryAfterMs === 2000)).toBeDefined();
		now += 2000;
		const receipt = await client.nextRecovery(request);
		expect(receipt.kind).toBe("receipt");
		expect(calls).toBe(3);
		expect(listSyncRecoveryRetryLines(f.db, now).get(spoke)).toContain("2 consecutive failures");
		expect(
			await client.nextRecovery({ ...request, kind: "accept", attemptId: receipt.attemptId }),
		).toEqual({
			kind: "result",
			status: "accepted",
		});
		await client.close();
		expect(f.db.query("SELECT * FROM sync_recovery_retry").all()).toEqual([]);
	},
	15000,
);

test.each(["read failure", "worker crash"] as const)(
	"a %s imposes backoff before the next invocation",
	async (scenario) => {
		let calls = 0;
		await using f = await setup(
			(path, options) => {
				calls++;
				return scenario === "read failure"
					? verifyRecoveryState(`${path}.absent`, options)
					: verifyRecoveryState(path, options, {
							cmd: [process.execPath, "-e", "process.exit(1)"],
							env: process.env,
						});
			},
			() => 10000,
		);
		const request = await f.recoverableGap();
		const client = await f.connect();
		client.sendRecovery(request);
		expect(await reply(client, (p) => p.status === "verification-failed")).toBeDefined();
		client.sendRecovery(request);
		expect(await reply(client, (p) => p.status === "verification-backoff")).toEqual({
			kind: "result",
			status: "verification-backoff",
			retryAfterMs: 1000,
		});
		expect(calls).toBe(1);
	},
	15000,
);

test("a busy peer waits without penalty and gets the next slot ahead of the prior reader", async () => {
	const started = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	let calls = 0;
	await using f = await setup(
		async (path, options) => {
			if (++calls === 1) {
				started.resolve();
				await proceed.promise;
			}
			return verifyRecoveryState(path, options);
		},
		() => 10000,
	);
	try {
		const request = await f.recoverableGap();
		const otherRequest = { ...request, peerSiteId: other };
		f.db.run("INSERT INTO sync_recovery_obligations VALUES (?, ?, ?)", [
			other,
			request.first_missed_hlc,
			request.pruned_through_hlc,
		]);
		const first = await f.connect();
		const second = await f.connect(other);
		first.sendRecovery(request);
		await started.promise;
		second.sendRecovery(otherRequest);
		expect(await reply(second, (p) => p.kind === "result")).toEqual({
			kind: "result",
			status: "verification-busy",
		});
		expect(calls).toBe(1);
		proceed.resolve();
		expect(await reply(first, (p) => p.kind === "receipt")).toBeDefined();
		await first.close();
		const replacement = await f.connect();
		expect(await replacement.nextRecovery(request)).toEqual({
			kind: "result",
			status: "verification-backoff",
			retryAfterMs: 1000,
		});
		second.sendRecovery(otherRequest);
		expect(await reply(second, (p) => p.kind === "receipt")).toBeDefined();
		expect(calls).toBe(2);
	} finally {
		proceed.resolve();
	}
}, 15000);

test("widening the gap retires the old backoff, even across a restart", async () => {
	await using f = await setup(verifyRecoveryState, () => 10000);
	const request = await f.recoverableGap();
	const client = await f.connect();
	client.sendRecovery(wrongDigest(request));
	expect(await reply(client, (p) => p.status === "digest-mismatch")).toBeDefined();
	const prunedThrough = f.write("widen-gap");
	expect(pruneWithRecoveryForTest(f.db, prunedThrough, () => true).deleted).toBeGreaterThan(0);
	await f.restart();
	const replacement = await f.connect();
	replacement.sendRecovery(wrongDigest({ ...request, pruned_through_hlc: prunedThrough }));
	expect(await reply(replacement, (p) => p.status === "digest-mismatch")).toBeDefined();
	replacement.sendRecovery({ ...request, pruned_through_hlc: prunedThrough });
	expect(await reply(replacement, (p) => p.status === "verification-backoff")).toEqual({
		kind: "result",
		status: "verification-backoff",
		retryAfterMs: 1000,
	});
}, 15000);

test.each(["wrong accept", "disconnect", "replacement", "expiry", "late accept"] as const)(
	"an unaccepted receipt ends in backoff after %s",
	async (exit) => {
		let now = 10_000;
		let monotonic = 0;
		let calls = 0;
		await using f = await setup(
			(path, options) => {
				calls++;
				return verifyRecoveryState(path, options);
			},
			() => now,
			() => monotonic,
		);
		const request = await f.recoverableGap();
		const first = await f.connect();
		const receipt = await first.nextRecovery(request);
		expect(receipt.kind).toBe("receipt");
		let next = first;
		if (exit === "disconnect") {
			await first.close();
			next = await f.connect();
		} else if (exit === "replacement") {
			next = await f.connect();
			expect((await first.closed).code).toBe(1008);
		} else if (exit === "expiry" || exit === "late accept") {
			// With no accept, admission itself must settle expiry.
			now += 30_000;
			monotonic += 30_000;
			if (exit === "late accept") {
				expect(
					await first.nextRecovery({ ...request, kind: "accept", attemptId: receipt.attemptId }),
				).toEqual({
					kind: "result",
					status: "stale-attempt",
				});
			}
		} else {
			expect(
				await first.nextRecovery({ ...request, kind: "accept", attemptId: crypto.randomUUID() }),
			).toEqual({
				kind: "result",
				status: "stale-attempt",
			});
			// Closing the failed session must not increment a second time.
			await first.close();
			next = await f.connect();
		}
		expect(await next.nextRecovery(request)).toEqual({
			kind: "result",
			status: "verification-backoff",
			retryAfterMs: 1000,
		});
		expect(listSyncRecoveryRetryLines(f.db, now).get(spoke)).toContain("1 consecutive failure;");
		expect(calls).toBe(1);
	},
	15000,
);

test.each(["quick restart", "long restart", "rotation", "widening"] as const)(
	"an outstanding receipt is fenced across %s",
	async (exit) => {
		let now = 10_000;
		await using f = await setup(verifyRecoveryState, () => now);
		const request = await f.recoverableGap();
		const first = await f.connect();
		const receipt = await first.nextRecovery(request);
		expect(receipt.kind).toBe("receipt");
		let retry: typeof request = request;
		if (exit === "rotation") {
			expect(await f.reloadSpokeCredential()).toEqual([spoke]);
			await first.close();
			expect(await f.reloadSpokeCredential(true)).toEqual([spoke]);
		} else if (exit === "widening") {
			const through = f.write("widen-after-receipt");
			expect(pruneWithRecoveryForTest(f.db, through, () => true).deleted).toBeGreaterThan(0);
			expect(
				await first.nextRecovery({ ...request, kind: "accept", attemptId: receipt.attemptId }),
			).toEqual({
				kind: "result",
				status: "gap-mismatch",
			});
			await first.close();
			await mergeRecoveryState(f.db, f.peerDb, { role: "hub", siteId: "hub" });
			retry = {
				...request,
				pruned_through_hlc: through,
				digest: (await verifyRecoveryState(f.peerDb.filename)).digest,
			};
		} else {
			if (exit === "long restart") now += 31_000;
			await f.restart();
		}
		const next = await f.connect();
		const outcome = await next.nextRecovery(retry);
		if (exit === "quick restart") {
			expect(outcome).toEqual({
				kind: "result",
				status: "verification-backoff",
				retryAfterMs: 1000,
			});
			expect(await next.nextRecovery(retry)).toEqual(outcome);
		} else {
			expect(outcome.kind).toBe("receipt");
		}
		const line = listSyncRecoveryRetryLines(f.db, now).get(spoke);
		if (exit === "rotation" || exit === "widening") expect(line).toBeUndefined();
		else expect(line).toContain("1 consecutive failure;");
	},
	15000,
);

test("a refused receipt send leaves a single retry failure", async () => {
	const now = 10_000;
	await using f = await setup(verifyRecoveryState, () => now);
	const request = await f.recoverableGap();
	const frames: Reply[] = [];
	const key = new Uint8Array(32);
	f.transport.addPeer(
		spoke,
		(frame) => {
			const decoded = decodeFrame(frame, key);
			if (decoded.ok && decoded.value.type === recoveryFrame) {
				const reply = decoded.value.payload as Reply;
				frames.push(reply);
				return reply.kind !== "receipt";
			}
			return true;
		},
		key,
	);
	f.transport.recordRecoveryCapability(spoke, () => true);
	const unwatch = () => () => {};
	f.transport.handleRecoveryProof(spoke, request, unwatch);
	await f.transport.waitForRecoveryIdle();
	f.transport.handleRecoveryProof(spoke, request, unwatch);
	expect(frames).toEqual([
		{ kind: "receipt", attemptId: expect.any(String) },
		{ kind: "result", status: "verification-backoff", retryAfterMs: 1000 },
	]);
	f.transport.removePeer(spoke);
	expect(listSyncRecoveryRetryLines(f.db, now).get(spoke)).toContain("1 consecutive failure;");
}, 15000);

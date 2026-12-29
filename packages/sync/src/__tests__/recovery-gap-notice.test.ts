import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { insertRow, listSyncRecoveryTransferLines, recordChangeLogSupplier } from "@bound/core";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import { KeyManager } from "../key-manager.js";
import { getPeerCursor, updatePeerCursor } from "../peer-cursor.js";
import { getRecoveryObligation } from "../recovery-obligation.js";
import { readRecoveryTransferPage } from "../recovery-page.js";
import { readRecoveryPageOffThread } from "../recovery-page-reader.js";
import { RECOVERY_PAGE_DEADLINE_MS, RECOVERY_PAGE_PACE_MS } from "../recovery-page-wire.js";
import { verifyRecoveryState } from "../recovery-verification.js";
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
const pageRequest = 0x53;
const pageReply = 0x54;
/**
 * Each hub page read spawns a fresh worker process (`readRecoveryPageOffThread`),
 * measured at about 350-400 ms to become ready on an idle machine and far more
 * under load; the spoke then waits `RECOVERY_PAGE_PACE_MS` before the next
 * request. A barrier on the n-th reply therefore allows n full page deadlines,
 * the longest a read can take before the hub gives up on it (#1051).
 */
const pageReplyLimit = (n: number) => n * (RECOVERY_PAGE_DEADLINE_MS + RECOVERY_PAGE_PACE_MS);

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

async function waitForBarrier(
	done: Promise<void>,
	describe: () => string,
	ms = 1500,
): Promise<void> {
	let deadline: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			done,
			new Promise<never>((_resolve, reject) => {
				deadline = setTimeout(() => reject(new Error(describe())), ms);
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
	pages = false,
	proof = false,
	onPageReply,
	readRecoveryPage,
	allowOutbound,
	fastReads = false,
	oldRepeatHub = false,
}: {
	oldHub?: "legacy" | "base-recovery" | "notice" | "page";
	tellUnnegotiated?: boolean;
	refuseFirst?: boolean;
	pages?: boolean;
	proof?: boolean;
	onPageReply?: (frame: Uint8Array, key: Uint8Array) => boolean;
	readRecoveryPage?: typeof readRecoveryPageOffThread;
	allowOutbound?: () => boolean;
	fastReads?: boolean;
	oldRepeatHub?: boolean;
} = {}) {
	const warnings: unknown[] = [];
	const logger = {
		debug() {},
		info() {},
		warn: (message: string, context?: { status?: string }) => {
			if (message === "[sync] Recovery page transfer stopped") warnings.push(context?.status);
		},
		error() {},
	};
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
	Object.assign(keyring.hosts, { spoke2: keyring.hosts.spoke });
	const secondKeyManager = new KeyManager(spokeKeys, "spoke2");
	await Promise.all([
		hubKeyManager.init(keyring),
		spokeKeyManager.init(keyring),
		secondKeyManager.init(keyring),
	]);
	const wal = recoveryWalFixture();
	let hubDb = wal.open("hub");
	let removed = Promise.withResolvers<void>();
	const requests: number[] = [];
	function makeHub() {
		const transport = new WsTransport({
			db: hubDb,
			siteId: "hub",
			isHub: true,
			eventBus: new TypedEventEmitter(),
			recoveryPages: pages,
			readRecoveryPage: fastReads
				? async ({ peer, gap, position }) =>
						readRecoveryTransferPage(hubDb, peer, gap, position, () => true)
				: readRecoveryPage,
			// Fixture clock skips durable verification cooldown, not client retry timers.
			recoveryNow: fastReads ? () => Date.now() + requests.length * 60_000 : undefined,
			verifyRecovery: proof ? verifyRecoveryState : undefined,
		});
		if (pages) transport.start();
		const initialAck = Promise.withResolvers<void>();
		const handleAck = transport.handleChangelogAck.bind(transport);
		transport.handleChangelogAck = (peer, payload) => {
			handleAck(peer, payload);
			initialAck.resolve();
		};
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
		if (refuseFirst || onPageReply) {
			const addPeer = transport.addPeer.bind(transport);
			let refused = false;
			transport.addPeer = (id, send, key, ping, owner) => {
				addPeer(
					id,
					(frame) => {
						if (frame[0] === pageReply && onPageReply && !onPageReply(frame, key)) return false;
						if (refuseFirst && frame[0] === gapNotice && !refused) {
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
					if (oldHub === "legacy" || oldHub === "base-recovery")
						ws.data.offerRecoveryNotice = false;
					if (oldHub && oldHub !== "page") ws.data.offerRecoveryPages = false;
					if (oldHub) ws.data.offerRecoveryProof = false;
					open?.(ws);
				},
				message(ws, frame) {
					if (frame[0] === pageRequest) {
						const decoded = decodeFrame(frame, ws.data.symmetricKey!);
						if (decoded.ok && decoded.value.type === WsMessageType.RECOVERY_PAGE_REQUEST) {
							const request = decoded.value.payload;
							if (oldRepeatHub && request.sequence === 0 && requests.length) {
								ws.send(
									encodeFrame(
										pageReply,
										{ ...request, kind: "recovery-page-reply", status: "invalid-sequence" },
										ws.data.symmetricKey!,
									),
								);
								requests.push(frame[0]);
								return;
							}
						}
						requests.push(frame[0]);
					}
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
		return { transport, server, manager, initialAck };
	}
	let { transport, server, manager, initialAck } = makeHub();
	const peers = new Map<string, { transport: WsTransport; client: WsSyncClient }>();
	return {
		get hubDb() {
			return hubDb;
		},
		get transport() {
			return transport;
		},
		async restartHub() {
			if (peers.size) throw new Error("Disconnect the fixture spokes before restarting the hub");
			server.stop(true);
			transport.stop();
			await transport.waitForRecoveryIdle();
			hubDb.close();
			hubDb = wal.open("hub");
			({ transport, server, manager, initialAck } = makeHub());
		},
		changeSpokeCredentials() {
			spokeKeyManager.setPsks(new Map([["hub", new Uint8Array(32).fill(1)]]));
		},
		changeHubCredentials(restore = false) {
			hubKeyManager.setPsks(restore ? new Map() : new Map([["spoke", new Uint8Array(32).fill(1)]]));
		},
		initialAck: initialAck.promise,
		requests,
		/** Statuses the spoke warned about as stopped transfers. */
		warnings,
		async connect(db: Database, barrier: WsMessageType, siteId = "spoke") {
			const spokeTransport = new WsTransport({
				db,
				siteId,
				eventBus: new TypedEventEmitter(),
			});
			// Ordinary repair is orthogonal to the gap notice and would obscure
			// which writes crossed via ordered replay in this fixture.
			spokeTransport.runBackfill = async () => {
				throw new Error("ordinary backfill disabled by fixture");
			};
			const drainOutbound = spokeTransport.drainChangelog.bind(spokeTransport);
			spokeTransport.drainChangelog = (...args) => {
				if (allowOutbound?.() !== false) drainOutbound(...args);
			};
			const client = new WsSyncClient({
				db,
				wsTransport: spokeTransport,
				logger,
				recoveryPages: pages,
				verifyRecovery: proof ? verifyRecoveryState : undefined,
				hubUrl: server.url.toString(),
				privateKey: spokeKeys.privateKey,
				siteId,
				keyManager: siteId === "spoke" ? spokeKeyManager : secondKeyManager,
				hubSiteId: "hub",
				backfillIntervalSeconds: 0,
				receiveTimeoutMs: 0,
			});
			peers.set(siteId, { transport: spokeTransport, client });
			const seen: number[] = [];
			const notices: (typeof client.pendingRecoveryGap)[] = [];
			const done = Promise.withResolvers<void>();
			let drainBarrier: (() => void) | undefined;
			const terminal = Promise.withResolvers<void>();
			let terminalStatus: typeof client.recoveryTransferStatus;
			client.onMessage = (frame) => {
				const status = client.recoveryTransferStatus;
				if (status && status !== "transferring" && status !== "waiting") {
					terminalStatus = status;
					terminal.resolve();
				}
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
			const socket = manager.get(siteId);
			return {
				client,
				seen,
				notices,
				async finished() {
					await waitForBarrier(
						terminal.promise,
						() =>
							`Recovery not terminal; status ${client.recoveryTransferStatus}; requests ${requests.length}; replies ${seen.filter((type) => type === pageReply).length}`,
						110_000,
					);
					return terminalStatus;
				},
				async drainAndWait() {
					if (!socket || manager.get(siteId) !== socket) throw new Error("Spoke socket changed");
					const drained = Promise.withResolvers<void>();
					drainBarrier = drained.resolve;
					try {
						transport.drainChangelog(siteId);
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
		openSpoke: (siteId = "spoke") => wal.open(siteId),
		async disconnect() {
			for (const peer of peers.values()) {
				const close = removed.promise;
				peer.client.close();
				await close;
				await peer.client.waitForRecoveryIdle();
				removed = Promise.withResolvers<void>();
				peer.transport.stop();
			}
			peers.clear();
		},
		async [Symbol.asyncDispose]() {
			for (const peer of peers.values()) peer.client.close();
			server.stop(true);
			for (const peer of peers.values()) peer.transport.stop();
			transport.stop();
			await transport.waitForRecoveryIdle();
			await Promise.all([...peers.values()].map((peer) => peer.client.waitForRecoveryIdle()));
			hubDb.close();
			wal[Symbol.dispose]();
		},
	};
}

test.each([false, true])(
	"returning spoke learns its exact gap across restart (initial send refused=%s)",
	async (refuseFirst) => {
		await using f = await fixture({ refuseFirst });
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
		await using f = await fixture({ oldHub, tellUnnegotiated: true });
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

function makeGap(f: Awaited<ReturnType<typeof fixture>>, id: string) {
	updatePeerCursor(f.hubDb, "spoke", { last_sent: checkpoint, last_confirmed: checkpoint });
	const through = write(f.hubDb, "hub", id);
	expect(pruneWithRecoveryForTest(f.hubDb, through, () => true).deleted).toBeGreaterThan(0);
	return getRecoveryObligation(f.hubDb, "spoke");
}

function users(db: Database) {
	return db.query("SELECT id, display_name FROM users ORDER BY id").all();
}

test("an authenticated recovery pass merges both sides' offline writes without confirming the gap", async () => {
	await using f = await fixture({ pages: true });
	const gap = makeGap(f, "hub-offline");
	using db = f.openSpoke();
	const outbound = write(db, "spoke", "spoke-offline");
	const { client, finished } = await f.connect(db, gapNotice);
	expect(await finished()).toBe("complete");
	expect(users(db)).toEqual(users(f.hubDb));
	expect(users(db)).toHaveLength(2);
	expect(db.query("SELECT hlc FROM change_log WHERE site_id = 'spoke'").all()).toEqual([
		{ hlc: outbound },
	]);
	expect(getPeerCursor(db, "hub")?.last_received).toBe(HLC_ZERO);
	expect(getPeerCursor(f.hubDb, "spoke")?.last_confirmed).toBe(checkpoint);
	expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
	expect(client.pendingRecoveryGap).toEqual(gap);
	await f.disconnect();
	expect(listSyncRecoveryTransferLines(db).get("hub")).toContain(
		"transfer complete; page pass finished, not proof",
	);
}, 75_000);

test("disconnect discards a partial pass and a reopened spoke starts from the beginning", async () => {
	const intercepted = Promise.withResolvers<void>();
	let replies = 0;
	let block = true;
	await using f = await fixture({
		pages: true,
		onPageReply: () => {
			if (!block || ++replies !== 2) return true;
			intercepted.resolve();
			return false;
		},
	});
	makeGap(f, "first-hub");
	{
		using db = f.openSpoke();
		write(db, "spoke", "spoke-offline");
		await f.connect(db, gapNotice);
		expect(
			await waitForBarrier(intercepted.promise, () => "no partial pass", pageReplyLimit(2)).then(
				() => true,
				() => false,
			),
		).toBe(true);
		await f.disconnect();
		expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("stopped (disconnected)");
	}
	block = false;
	using db = f.openSpoke();
	const { finished } = await f.connect(db, gapNotice);
	expect(await finished()).toBe("complete");
	expect(users(db)).toEqual(users(f.hubDb));
}, 75_000);

test("a widened gap discards the in-flight continuation and starts a fresh pass", async () => {
	const intercepted = Promise.withResolvers<void>();
	let block = true;
	await using f = await fixture({
		pages: true,
		onPageReply: () => {
			if (!block) return true;
			block = false;
			intercepted.resolve();
			return false;
		},
	});
	const gap = makeGap(f, "first-hub");
	using db = f.openSpoke();
	const c = await f.connect(db, gapNotice);
	expect(
		await waitForBarrier(intercepted.promise, () => "no in-flight reply", pageReplyLimit(1)).then(
			() => true,
			() => false,
		),
	).toBe(true);
	const second = write(f.hubDb, "hub", "second-hub");
	expect(pruneWithRecoveryForTest(f.hubDb, second, () => true).deleted).toBeGreaterThan(0);
	await c.drainAndWait();
	expect(await c.finished()).toBe("complete");
	expect(c.client.pendingRecoveryGap?.pruned_through_hlc).toBe(second);
	expect(
		db
			.query("SELECT first_missed_hlc, pruned_through_hlc, status FROM sync_recovery_transfer")
			.all(),
	).toEqual([
		{ first_missed_hlc: gap?.first_missed_hlc, pruned_through_hlc: second, status: "complete" },
	]);
	await f.disconnect();
	expect(users(db)).toEqual(users(f.hubDb));
}, 75_000);

test("a notice-only hub reports gaps but never gets a page request", async () => {
	await using f = await fixture({ pages: true, oldHub: "notice" });
	const gap = makeGap(f, "older-hub");
	using db = f.openSpoke();
	db.run("INSERT INTO sync_recovery_transfer VALUES ('hub', 'old-first', 'old-last', 'complete')");
	const c = await f.connect(db, gapNotice);
	await c.drainAndWait();
	expect(c.client.pendingRecoveryGap).toEqual(gap);
	expect(f.requests).toEqual([]);
	expect(c.client.recoveryTransferStatus ?? null).toBeNull();
	expect(listSyncRecoveryTransferLines(db).size).toBe(0);
	expect(users(db)).toEqual([]);
});

test("an unservable row ends the authenticated pass without clearing the gap", async () => {
	await using f = await fixture({ pages: true });
	const gap = makeGap(f, "bad-hub");
	f.hubDb.run("UPDATE users SET display_name = CAST(x'ff' AS TEXT) WHERE id = 'bad-hub'");
	using db = f.openSpoke();
	const { finished } = await f.connect(db, gapNotice);
	expect(await finished()).toBe("invalid-row-image");
	expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
	expect(users(db)).toEqual([]);
}, 75_000);

test.each([
	["projected bytes", "PRIVATE".repeat(160_000)],
	["JSON escaping", "\u0001".repeat(180_000)],
] as const)(
	"oversized source (%s) leaves a durable hub diagnosis without accepting the gap",
	async (_label, value) => {
		let hubDb: Database | undefined;
		// Each off-thread read starts a process, and a pass has dozens of empty pages.
		// Keep the real reader for the table under test and read the rest in-process.
		await using f = await fixture({
			pages: true,
			readRecoveryPage: async (input, signal) =>
				input.position.table === "users" && input.position.phase === "live"
					? readRecoveryPageOffThread(input, signal)
					: readRecoveryTransferPage(hubDb!, input.peer, input.gap, input.position, () => true),
		});
		hubDb = f.hubDb;
		const gap = makeGap(f, "large-hub");
		f.hubDb.run("UPDATE users SET display_name = ? WHERE id = 'large-hub'", [value]);
		{
			using db = f.openSpoke();
			write(db, "spoke", "pending-spoke");
			const { finished } = await f.connect(db, gapNotice);
			expect(await finished()).toBe("row-too-large");
			expect(
				f.hubDb
					.query("SELECT peer_site_id, table_name, row_key, reason FROM sync_recovery_conflicts")
					.all(),
			).toEqual([
				{
					peer_site_id: "spoke",
					table_name: "users",
					row_key: null,
					reason: "source-row-too-large",
				},
			]);
			expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
			expect(getPeerCursor(f.hubDb, "spoke")?.last_confirmed).toBe(checkpoint);
			expect(db.query("SELECT id FROM users WHERE id = 'large-hub'").get()).toBeNull();
			expect(
				db.query("SELECT count(*) AS n FROM change_log WHERE site_id = 'spoke'").get(),
			).toEqual({ n: 1 });
			await f.disconnect();
		}
		using reopened = f.openSpoke();
		expect(listSyncRecoveryTransferLines(reopened).get("hub")).toContain("row-too-large");
		// Repair via the normal source row interface, then request a new pass.
		f.hubDb.run("UPDATE users SET display_name = 'repaired' WHERE id = 'large-hub'");
		const { finished } = await f.connect(reopened, gapNotice);
		expect(await finished()).toBe("complete");
		expect(
			f.hubDb
				.query("SELECT * FROM sync_recovery_conflicts WHERE reason = 'source-row-too-large'")
				.all(),
		).toEqual([]);
		expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
	},
	75_000,
);

test("source size diagnosis storage failure preserves the terminal reason on the spoke", async () => {
	await using f = await fixture({
		pages: true,
		readRecoveryPage: async () => ({ status: "row-too-large" }),
	});
	const gap = makeGap(f, "large-hub");
	const run = f.hubDb.run.bind(f.hubDb);
	f.hubDb.run = ((sql: string, ...args: unknown[]) => {
		if (sql.includes("INSERT INTO sync_recovery_conflicts"))
			throw new Error("fixture diagnostic store unavailable");
		return run(sql, ...(args as never[]));
	}) as typeof f.hubDb.run;
	using db = f.openSpoke();
	const { finished } = await f.connect(db, gapNotice);
	expect(await finished()).toBe("row-too-large");
	expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("row-too-large");
	expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
	await f.disconnect();
});

test("an oversized resident spoke row stops with its own status", async () => {
	await using f = await fixture({ pages: true });
	const gap = makeGap(f, "same-row");
	using db = f.openSpoke();
	write(db, "spoke", "same-row");
	db.run("UPDATE users SET display_name = ? WHERE id = 'same-row'", ["x".repeat(1024 * 1024 + 1)]);
	const { finished } = await f.connect(db, gapNotice);
	expect(await finished()).toBe("resident-row-too-large");
	expect(db.query("SELECT length(display_name) AS bytes FROM users").get()).toEqual({
		bytes: 1024 * 1024 + 1,
	});
	expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
	await f.disconnect();
}, 75_000);

test("a local credential change stops an outstanding recovery page immediately", async () => {
	const intercepted = Promise.withResolvers<void>();
	await using f = await fixture({
		pages: true,
		onPageReply: () => {
			intercepted.resolve();
			return false;
		},
	});
	const gap = makeGap(f, "hub-offline");
	using db = f.openSpoke();
	const { client } = await f.connect(db, gapNotice);
	await waitForBarrier(intercepted.promise, () => "no outstanding recovery page");
	expect(client.recoveryTransferStatus).toBe("transferring");
	f.changeSpokeCredentials();
	expect(client.recoveryTransferStatus).toBe("credentials-changed");
	expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("stopped (credentials-changed)");
	await f.disconnect();
	expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
	expect(users(db)).toEqual([]);
});

test.each([false, true])(
	"hub credential invalidation sends nothing after a held read (restored=%s)",
	async (restore) => {
		const entered = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		let replies = 0;
		await using f = await fixture({
			pages: true,
			onPageReply: () => {
				replies++;
				return true;
			},
			readRecoveryPage: async ({ peer, gap, position }, signal) => {
				const captured = readRecoveryTransferPage(f.hubDb, peer, gap, position, () => true);
				entered.resolve(signal);
				await release.promise;
				return captured;
			},
		});
		const gap = makeGap(f, "hub-offline");
		using db = f.openSpoke();
		try {
			await f.connect(db, gapNotice);
			await waitForBarrier(
				entered.promise.then(() => {}),
				() => "page reader was not called",
			);
			f.changeHubCredentials();
			// Restoring the original settings must not revive an already invalidated read.
			if (restore) f.changeHubCredentials(true);
			release.resolve();
			await f.transport.waitForRecoveryIdle();
			expect(replies).toBe(0);
			expect((await entered.promise).aborted).toBe(true);
			expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
		} finally {
			release.resolve();
		}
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

for (const status of ["complete", "timeout"] as const) {
	test(`hub replay clears persisted ${status} on a separate spoke database`, async () => {
		await using f = await fixture();
		const gap = makeGap(f, "missed");
		if (!gap) throw new Error("missing fixture gap");
		using db = f.openSpoke();
		db.run("INSERT INTO sync_recovery_transfer VALUES ('hub', ?, ?, ?)", [
			gap.first_missed_hlc,
			gap.pruned_through_hlc,
			status,
		]);
		const c = await f.connect(db, gapNotice);
		await c.drainAndWait();
		expect(c.client.pendingRecoveryGap).toEqual(gap);
		expect(listSyncRecoveryTransferLines(db).size).toBe(1);
		// Test-only simulation of independently accepted proof on the hub.
		f.hubDb.run("DELETE FROM sync_recovery_obligations WHERE peer_site_id = 'spoke'");
		const resumed = write(f.hubDb, "hub", "replayed");
		await c.drainAndWait();
		expect(db.query("SELECT id FROM users WHERE id = 'replayed'").get()).not.toBeNull();
		expect(getPeerCursor(db, "hub")?.last_received).toBe(resumed);
		expect(listSyncRecoveryTransferLines(db).size).toBe(0);
		expect(c.client.pendingRecoveryGap).toBeNull();
		expect(c.client.recoveryTransferStatus ?? null).toBeNull();
	});
}

test("replay after reconnect clears a persisted observation without a fresh gap notice", async () => {
	await using f = await fixture();
	using db = f.openSpoke();
	db.run("INSERT INTO sync_recovery_transfer VALUES ('hub', ?, ?, 'complete')", [
		checkpoint,
		checkpoint,
	]);
	write(f.hubDb, "hub", "ordinary");
	const c = await f.connect(db, WsMessageType.CHANGELOG_PUSH);
	expect(c.client.pendingRecoveryGap).toBeNull();
	expect(listSyncRecoveryTransferLines(db).size).toBe(0);
});

test("resumed replay cancels an active pass without discarding the socket's credential watch", async () => {
	const first = Promise.withResolvers<void>();
	const second = Promise.withResolvers<void>();
	let replies = 0;
	await using f = await fixture({
		pages: true,
		proof: true,
		onPageReply: () => {
			if (++replies === 1) first.resolve();
			else second.resolve();
			return false;
		},
	});
	makeGap(f, "first");
	using db = f.openSpoke();
	const c = await f.connect(db, gapNotice);
	await waitForBarrier(first.promise, () => "first page not requested");
	// Observe cancellation directly rather than sleeping through the idle deadline.
	const internals = c.client as unknown as {
		recoveryEpisode?: { stop: () => void };
	};
	expect(internals.recoveryEpisode).toBeDefined();
	const episode = internals.recoveryEpisode!;
	const originalStop = episode.stop;
	let stopped = false;
	episode.stop = () => {
		stopped = true;
		originalStop();
	};
	f.hubDb.run("DELETE FROM sync_recovery_obligations WHERE peer_site_id = 'spoke'");
	write(f.hubDb, "hub", "resumed");
	await c.drainAndWait();
	expect(c.client.pendingRecoveryGap).toBeNull();
	expect(c.client.recoveryTransferStatus ?? null).toBeNull();
	expect(listSyncRecoveryTransferLines(db).size).toBe(0);
	expect(stopped).toBe(true);
	expect(internals.recoveryEpisode).toBeUndefined();
	// Test-only later gap on the same authenticated socket. The credential witness
	// must survive status cleanup, so this notice can start another pass.
	makeGap(f, "second");
	await c.drainAndWait();
	await waitForBarrier(second.promise, () => "later gap lost its connection credential witness");
	expect(c.client.recoveryTransferStatus).toBe("transferring");
	f.changeSpokeCredentials();
	expect(c.client.recoveryTransferStatus).toBe("credentials-changed");
});

test("automatic proof accepts a page-complete gap with offline spoke writes", async () => {
	await using f = await fixture({ pages: true, proof: true });
	using db = f.openSpoke();
	write(db, "spoke", "proof-spoke-offline");
	// Fixture-only old outbox HLC: the unsent write predates the hub's gap floor.
	const outbound = "2026-01-01T00:00:00.000Z_0000_spoke";
	db.run("UPDATE change_log SET hlc = ? WHERE row_id = 'proof-spoke-offline'", [outbound]);
	const gap = makeGap(f, "proof-hub-offline");
	const c = await f.connect(db, gapNotice);
	await c.finished();
	// Page completion alone currently leaves the obligation. A real driver must
	// exchange proof and receipt, not let this test invoke either hub primitive.
	expect(getRecoveryObligation(f.hubDb, "spoke")).toBeNull();
	expect(
		db.query("SELECT status FROM sync_recovery_transfer WHERE peer_site_id = 'hub'").get(),
	).toEqual({ status: "accepted" });
	expect(getPeerCursor(f.hubDb, "spoke")?.last_confirmed).toBe(gap?.pruned_through_hlc);
	expect(getPeerCursor(db, "hub")?.last_confirmed).toBe(outbound);
	expect(users(db)).toEqual(users(f.hubDb));
	expect(c.seen).toContain(WsMessageType.RECOVERY_PROOF);
	expect(f.warnings).toEqual([]);
}, 75_000);

test("three digest mismatches are saved and leave the gap unacknowledged", async () => {
	await using f = await fixture({ pages: true, proof: true, fastReads: true });
	const gap = makeGap(f, "proof-hub-offline");
	using db = f.openSpoke();
	// Fixture-only divergence: a spoke row with no outbox entry never reaches the hub.
	db.run(
		"INSERT INTO users (id, display_name, first_seen_at, modified_at) VALUES ('spoke-only', 'spoke-only', '2026-01-01', '2026-01-01')",
	);
	const c = await f.connect(db, gapNotice);
	expect(await c.finished()).toBe("proof-digest-mismatch");
	expect(
		db.query("SELECT status FROM sync_recovery_transfer WHERE peer_site_id = 'hub'").get(),
	).toEqual({ status: "proof-digest-mismatch" });
	expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
	expect(getPeerCursor(f.hubDb, "spoke")?.last_confirmed).toBe(checkpoint);
	expect(f.warnings).toEqual(["proof-digest-mismatch"]);
}, 120_000);

for (const interruption of ["disconnect", "hub-restart", "spoke-restart"] as const) {
	test(`automatic proof recovers after ${interruption} mid-transfer`, async () => {
		const intercepted = Promise.withResolvers<void>();
		let block = true;
		let replies = 0;
		await using f = await fixture({
			pages: true,
			proof: true,
			onPageReply: () => {
				if (!block || ++replies !== 2) return true;
				intercepted.resolve();
				return false;
			},
		});
		const gap = makeGap(f, `hub-${interruption}`);
		let db = f.openSpoke();
		try {
			write(db, "spoke", "before-interruption");
			await f.connect(db, gapNotice);
			await waitForBarrier(intercepted.promise, () => "no interrupted transfer", 5_000);
			await f.disconnect();
			expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
			expect(getPeerCursor(f.hubDb, "spoke")?.last_confirmed).toBe(checkpoint);
			const outbound = write(db, "spoke", "while-disconnected");
			if (interruption === "hub-restart") await f.restartHub();
			if (interruption === "spoke-restart") {
				db.close();
				db = f.openSpoke();
			}
			block = false;
			const tail = write(f.hubDb, "hub", "retained-tail");
			const c = await f.connect(db, gapNotice);
			expect(await c.finished()).toBe("accepted");
			await c.drainAndWait();
			expect(getRecoveryObligation(f.hubDb, "spoke")).toBeNull();
			expect(getPeerCursor(db, "hub")?.last_confirmed).toBe(outbound);
			expect(getPeerCursor(db, "hub")?.last_received).toBe(tail);
			expect(users(db)).toEqual(users(f.hubDb));
			expect(users(db)).toHaveLength(4);
			expect(c.seen).toContain(WsMessageType.RECOVERY_PROOF);
			await f.disconnect();
		} finally {
			db.close();
		}
	}, 75_000);
}

test("automatic proof waits for offline writes still unsent after the final page", async () => {
	let outboundAllowed = false;
	await using f = await fixture({ pages: true, proof: true, allowOutbound: () => outboundAllowed });
	makeGap(f, "hub-offline-unsent");
	using db = f.openSpoke();
	const outbound = write(db, "spoke", "unsent-after-pages");
	const c = await f.connect(db, gapNotice);
	const pagesDone = Promise.withResolvers<void>();
	const onMessage = c.client.onMessage;
	c.client.onMessage = (frame) => {
		onMessage?.(frame);
		if (frame[0] === pageReply && c.client.recoveryTransferStatus === "waiting")
			pagesDone.resolve();
	};
	await waitForBarrier(pagesDone.promise, () => "pages did not finish with pending writes", 65_000);
	expect(c.seen).not.toContain(WsMessageType.RECOVERY_PROOF);
	expect(getRecoveryObligation(f.hubDb, "spoke")).not.toBeNull();
	expect(f.hubDb.query("SELECT id FROM users WHERE id = 'unsent-after-pages'").get()).toBeNull();
	outboundAllowed = true;
	expect(await c.finished()).toBe("accepted");
	expect(getRecoveryObligation(f.hubDb, "spoke")).toBeNull();
	expect(getPeerCursor(db, "hub")?.last_confirmed).toBe(outbound);
	expect(users(db)).toEqual(users(f.hubDb));
}, 75_000);

test("automatic proof waits for another hub's entries this hub has not received", async () => {
	let outboundAllowed = false;
	let onDrain: (() => void) | undefined;
	await using f = await fixture({
		pages: true,
		proof: true,
		allowOutbound: () => {
			onDrain?.();
			return outboundAllowed;
		},
	});
	makeGap(f, "hub-offline-supplied");
	using db = f.openSpoke();
	// The only unsent entry is a third host's write that a previous hub supplied.
	recordChangeLogSupplier(db, "old-hub");
	write(db, "other-host", "supplied-by-old-hub");
	const c = await f.connect(db, gapNotice);
	const pagesDone = Promise.withResolvers<void>();
	const retried = Promise.withResolvers<void>();
	const onMessage = c.client.onMessage;
	c.client.onMessage = (frame) => {
		onMessage?.(frame);
		if (frame[0] === pageReply && c.client.recoveryTransferStatus === "waiting")
			pagesDone.resolve();
	};
	await waitForBarrier(pagesDone.promise, () => "pages did not finish", 65_000);
	let drains = 0;
	onDrain = () => {
		if (++drains === 2) retried.resolve();
	};
	// Either the proof keeps waiting and drains again, or it ends without the entry.
	await Promise.race([retried.promise, c.finished()]);
	expect(c.client.recoveryTransferStatus).toBe("waiting");
	expect(c.seen).not.toContain(WsMessageType.RECOVERY_PROOF);
	outboundAllowed = true;
	expect(await c.finished()).toBe("accepted");
	expect(users(db)).toEqual(users(f.hubDb));
}, 75_000);

test("a write behind a copied table is caught by another page and proof pass", async () => {
	let changed = false;
	await using f = await fixture({
		pages: true,
		proof: true,
		fastReads: true,
		onPageReply(frame, key) {
			const decoded = decodeFrame(frame, key);
			if (decoded.ok && decoded.value.type === WsMessageType.RECOVERY_PAGE_REPLY) {
				const reply = decoded.value.payload;
				if (
					!changed &&
					reply.status === "page" &&
					reply.page.table === "users" &&
					reply.page.phase === "live" &&
					reply.page.complete
				) {
					changed = true;
					write(f.hubDb, "hub", "behind-users-continuation");
				}
			}
			return true;
		},
	});
	makeGap(f, "hub-offline-repeat");
	using db = f.openSpoke();
	const c = await f.connect(db, gapNotice);
	expect(await c.finished()).toBe("accepted");
	expect(changed).toBe(true);
	expect(getRecoveryObligation(f.hubDb, "spoke")).toBeNull();
	expect(users(db)).toEqual(users(f.hubDb));
}, 75_000);

test("a proof-capable spoke leaves a page-only hub's gap unacknowledged", async () => {
	await using f = await fixture({ pages: true, proof: true, oldHub: "page" });
	const gap = makeGap(f, "page-only-hub");
	using db = f.openSpoke();
	const c = await f.connect(db, gapNotice);
	expect(await c.finished()).toBe("complete");
	expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
	expect(c.seen).not.toContain(WsMessageType.RECOVERY_PROOF);
}, 75_000);

// Churn is tied to real page replies, not elapsed-time sleeps. Hub writes
// behind every users-table continuation deterministically outrun the next proof.
for (const mode of ["hub", "spoke", "both"] as const) {
	test(`repeated-pass matrix: continuous ${mode} writes`, async () => {
		let db: Database;
		let passes = 0;
		let writes = 0;
		await using f = await fixture({
			pages: true,
			proof: true,
			fastReads: true,
			onPageReply(frame, key) {
				const decoded = decodeFrame(frame, key);
				if (decoded.ok && decoded.value.type === WsMessageType.RECOVERY_PAGE_REPLY) {
					const reply = decoded.value.payload;
					if (
						reply.status === "page" &&
						reply.page.table === "users" &&
						reply.page.phase === "live" &&
						reply.page.complete
					) {
						passes++;
					}
					if (reply.status === "page") {
						writes++;
						if (mode !== "spoke") write(f.hubDb, "hub", `hub-churn-${writes}`);
						if (mode !== "hub") write(db, "spoke", `spoke-churn-${writes}`);
					}
				}
				return true;
			},
		});
		const gap = makeGap(f, `churn-${mode}`);
		using spokeDb = f.openSpoke();
		db = spokeDb;
		const c = await f.connect(db, gapNotice);
		expect(await c.finished()).toBe(mode === "spoke" ? "accepted" : "proof-digest-mismatch");
		expect(writes).toBeGreaterThan(passes);
		if (mode === "spoke") {
			expect(passes).toBe(1);
			expect(users(db)).toEqual(users(f.hubDb));
			expect(getRecoveryObligation(f.hubDb, "spoke")).toBeNull();
		} else {
			expect(passes).toBe(3);
			expect(c.client.pendingRecoveryGap).toEqual(gap);
			expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
			expect(getPeerCursor(f.hubDb, "spoke")?.last_confirmed).toBe(checkpoint);
			expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("proof-digest-mismatch");
			expect(f.warnings).toEqual(["proof-digest-mismatch"]);
		}
	}, 75_000);
}

test("repeated-pass matrix: older proof hub refuses restart once, durably", async () => {
	let changed = false;
	await using f = await fixture({
		pages: true,
		proof: true,
		fastReads: true,
		oldRepeatHub: true,
		onPageReply(frame, key) {
			const decoded = decodeFrame(frame, key);
			if (decoded.ok && decoded.value.type === WsMessageType.RECOVERY_PAGE_REPLY) {
				const reply = decoded.value.payload;
				if (
					!changed &&
					reply.status === "page" &&
					reply.page.table === "users" &&
					reply.page.phase === "live"
				) {
					changed = true;
					write(f.hubDb, "hub", "force-old-hub-repeat");
				}
			}
			return true;
		},
	});
	const gap = makeGap(f, "old-proof-hub");
	using db = f.openSpoke();
	const c = await f.connect(db, gapNotice);
	expect(await c.finished()).toBe("proof-digest-mismatch");
	const requests = f.requests.length;
	await c.drainAndWait();
	expect(f.requests.length).toBe(requests);
	expect(f.warnings).toEqual(["proof-digest-mismatch"]);
	expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("proof-digest-mismatch");
	expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
	expect(getPeerCursor(f.hubDb, "spoke")?.last_confirmed).toBe(checkpoint);
	await f.disconnect();
	expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("proof-digest-mismatch");
}, 75_000);

test("repeated-pass matrix: disconnect during between-pass backoff restarts cleanly", async () => {
	let changed = false;
	await using f = await fixture({
		pages: true,
		proof: true,
		fastReads: true,
		onPageReply(frame, key) {
			const decoded = decodeFrame(frame, key);
			if (decoded.ok && decoded.value.type === WsMessageType.RECOVERY_PAGE_REPLY) {
				const reply = decoded.value.payload;
				if (
					!changed &&
					reply.status === "page" &&
					reply.page.table === "users" &&
					reply.page.phase === "live"
				) {
					changed = true;
					write(f.hubDb, "hub", "force-disconnect-repeat");
				}
			}
			return true;
		},
	});
	const gap = makeGap(f, "between-pass");
	using db = f.openSpoke();
	const c = await f.connect(db, gapNotice);
	const mismatch = Promise.withResolvers<void>();
	const onMessage = c.client.onMessage;
	c.client.onMessage = (frame) => {
		onMessage?.(frame);
		if (frame[0] === WsMessageType.RECOVERY_PROOF && c.client.recoveryTransferStatus === "waiting")
			mismatch.resolve();
	};
	await waitForBarrier(mismatch.promise, () => "no between-pass mismatch", 65_000);
	await f.disconnect();
	expect(listSyncRecoveryTransferLines(db).get("hub")).toContain("disconnected");
	expect(getRecoveryObligation(f.hubDb, "spoke")).toEqual(gap);
	const reconnected = await f.connect(db, gapNotice);
	expect(await reconnected.finished()).toBe("accepted");
	expect(users(db)).toEqual(users(f.hubDb));
}, 75_000);

test("repeated-pass matrix: two returning spokes share one hub reader", async () => {
	let active = 0;
	let peak = 0;
	const readBy = new Set<string>();
	await using f = await fixture({
		pages: true,
		proof: true,
		readRecoveryPage: async ({ peer, gap, position }) => {
			active++;
			peak = Math.max(peak, active);
			readBy.add(peer);
			try {
				await Promise.resolve();
				return readRecoveryTransferPage(f.hubDb, peer, gap, position, () => true);
			} finally {
				active--;
			}
		},
	});
	updatePeerCursor(f.hubDb, "spoke2", { last_sent: checkpoint, last_confirmed: checkpoint });
	makeGap(f, "two-spokes");
	using db = f.openSpoke();
	using second = f.openSpoke("spoke2");
	write(db, "spoke", "first-offline");
	write(second, "spoke2", "second-offline");
	const [a, b] = await Promise.all([
		f.connect(db, gapNotice),
		f.connect(second, gapNotice, "spoke2"),
	]);
	expect(await a.finished()).toBe("accepted");
	expect(await b.finished()).toBe("accepted");
	await a.drainAndWait();
	await b.drainAndWait();
	expect(readBy).toEqual(new Set(["spoke", "spoke2"]));
	expect(peak).toBe(1);
	expect(getRecoveryObligation(f.hubDb, "spoke")).toBeNull();
	expect(getRecoveryObligation(f.hubDb, "spoke2")).toBeNull();
	expect(users(db)).toEqual(users(f.hubDb));
	expect(users(second)).toEqual(users(f.hubDb));
}, 75_000);

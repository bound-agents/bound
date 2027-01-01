import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KeyringConfig, Logger } from "@bound/shared";
import { encodeKeyringPublicKey, generateHostKeypair, type HostKeypair } from "../crypto.js";
import { KeyManager } from "../key-manager.js";
import { setSyncTelemetry } from "../telemetry.js";
import { WsSyncClient } from "../ws-client.js";
import { encodeFrame, WsMessageType } from "../ws-frames.js";
import { createWsHandlers, WsConnectionManager } from "../ws-server.js";

const testKeyDirs: string[] = [];
/** A fresh ML-DSA-87 host keypair in its own temp data dir. */
async function testKeypair(): Promise<HostKeypair> {
	const dir = mkdtempSync(join(tmpdir(), "bound-sync-kp-"));
	testKeyDirs.push(dir);
	return generateHostKeypair(dir, "ml-dsa-87");
}
afterAll(() => {
	for (const dir of testKeyDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("WsSyncClient", () => {
	let hubKeypair: HostKeypair;
	let spokeKeypair: HostKeypair;

	let hubSiteId: string;
	let spokeSiteId: string;

	let hubPubKey: string;
	let spokePubKey: string;

	let hubKeyManager: KeyManager;
	let spokeKeyManager: KeyManager;
	let keyring: KeyringConfig;

	let clients: WsSyncClient[] = [];
	let servers: ReturnType<typeof Bun.serve>[] = [];

	beforeEach(async () => {
		// Generate keypairs
		hubKeypair = await testKeypair();
		spokeKeypair = await testKeypair();

		// Derive site IDs
		hubSiteId = hubKeypair.siteId;
		spokeSiteId = spokeKeypair.siteId;

		// Export public keys
		hubPubKey = encodeKeyringPublicKey(hubKeypair);
		spokePubKey = encodeKeyringPublicKey(spokeKeypair);

		// Create keyring
		keyring = {
			hosts: {
				[hubSiteId]: { public_keys: { "ml-dsa-87": hubPubKey }, url: "http://localhost:3000" },
				[spokeSiteId]: { public_keys: { "ml-dsa-87": spokePubKey }, url: "http://localhost:3100" },
			},
		};

		// Initialize KeyManagers
		hubKeyManager = new KeyManager(hubKeypair, hubSiteId);
		await hubKeyManager.init(keyring);

		spokeKeyManager = new KeyManager(spokeKeypair, spokeSiteId);
		await spokeKeyManager.init(keyring);
	});

	afterEach(async () => {
		// Close all clients
		for (const client of clients) {
			client.close();
		}
		clients = [];

		// Stop all servers
		for (const server of servers) {
			server.stop();
		}
		servers = [];

		// Give time for cleanup
		await new Promise((resolve) => setTimeout(resolve, 100));
	});

	describe("ws-transport.AC2.1 — Connection establishment", () => {
		it("client can be instantiated with valid config", () => {
			const client = new WsSyncClient({
				hubUrl: "https://polaris.karashiiro.moe",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
			});

			clients.push(client);

			expect(client).toBeTruthy();
			expect(client.connected).toBe(false);
		});
	});

	describe("ws-transport.AC2.6 — Reconnection without crash", () => {
		it("handles connection failure gracefully", async () => {
			const client = new WsSyncClient({
				hubUrl: "http://localhost:59999", // Non-existent port
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
				reconnectMaxInterval: 1,
			});

			clients.push(client);

			let errorThrown = false;
			try {
				// This will fail because no server is listening
				await client.connect();
				// Give it a moment to attempt connection
				await new Promise((resolve) => setTimeout(resolve, 100));
			} catch (_error) {
				errorThrown = true;
			}

			// Should not throw; errors are handled internally
			expect(errorThrown).toBe(false);
			expect(client).toBeTruthy();
		});

		it("does not crash when the hub keyring lacks this spoke", async () => {
			// Create a hub keyring without the spoke
			const otherKeypair = await testKeypair();
			const otherSiteId = otherKeypair.siteId;
			const otherPubKey = encodeKeyringPublicKey(otherKeypair);

			const otherKeyManager = new KeyManager(otherKeypair, otherSiteId);
			const missingKeyring: KeyringConfig = {
				hosts: {
					[otherSiteId]: {
						public_keys: { "ml-dsa-87": otherPubKey },
						url: "http://localhost:3000",
					},
					// Spoke NOT included
				},
			};
			await otherKeyManager.init(missingKeyring);

			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: otherKeyManager, // KeyManager that does not know the spoke
				hubSiteId: otherSiteId,
				reconnectMaxInterval: 1,
			});

			clients.push(client);

			let errorThrown = false;
			try {
				await client.connect();
				await new Promise((resolve) => setTimeout(resolve, 100));
			} catch (_error) {
				errorThrown = true;
			}

			// Should not throw to caller
			expect(errorThrown).toBe(false);
		});
	});

	describe("backpressure handling", () => {
		it("returns false when not connected", () => {
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
			});

			clients.push(client);

			const testFrame = new Uint8Array([0x01, 0x02, 0x03]);
			const result = client.send(testFrame);

			expect(result).toBe(false);
		});
	});

	describe("connection lifecycle", () => {
		it("close() stops reconnection attempts", async () => {
			const client = new WsSyncClient({
				hubUrl: "http://localhost:59999",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
				reconnectMaxInterval: 1,
			});

			clients.push(client);

			// Try to connect (will fail)
			await client.connect();
			await new Promise((resolve) => setTimeout(resolve, 50));

			// Close should stop reconnection
			client.close();
			await new Promise((resolve) => setTimeout(resolve, 50));

			// Verify not connected
			expect(client.connected).toBe(false);

			// Additional close calls should not error
			expect(() => {
				client.close();
			}).not.toThrow();
		});

		it("send() returns false after close()", () => {
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
			});

			clients.push(client);

			client.close();

			const result = client.send(new Uint8Array([0x01]));
			expect(result).toBe(false);
		});

		it("close() clears reconnect timer", async () => {
			const client = new WsSyncClient({
				hubUrl: "http://localhost:59999",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
				reconnectMaxInterval: 2,
			});

			clients.push(client);

			await client.connect();
			await new Promise((resolve) => setTimeout(resolve, 50));

			// Close should clear timer
			client.close();

			// No reconnection should occur
			await new Promise((resolve) => setTimeout(resolve, 2500));

			expect(client.connected).toBe(false);
		});
	});

	describe("spool frame dispatch (R-DW10)", () => {
		// Regression: ws-client silently dropped SPOOL_TRANSFER and
		// SPOOL_TRANSFER_ACK frames — hub→spoke spool deliveries never arrived,
		// and hub acks never retired the spoke's transferring sender copies.
		function createClientWithTransport() {
			const calls: Array<{ method: string; sourceSiteId: string; payload: unknown }> = [];
			const wsTransport = {
				addPeer: () => {},
				removePeer: () => {},
				handleChangelogPush: () => {},
				handleChangelogAck: () => {},
				drainChangelog: () => {},
				handleRelayDeliver: () => {},
				handleRelayAck: () => {},
				handleSpoolTransfer: (
					sourceSiteId: string,
					payload: unknown,
					senderIsOriginator?: unknown,
				) => {
					calls.push({ method: "handleSpoolTransfer", sourceSiteId, payload, senderIsOriginator });
				},
				handleSpoolTransferAck: (sourceSiteId: string, payload: unknown) => {
					calls.push({ method: "handleSpoolTransferAck", sourceSiteId, payload });
				},
				drainDurableWorkSpool: () => {},
				applySnapshotChunk: () => 0,
				applyColumnChunk: () => {},
			};
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				wsTransport,
			});
			clients.push(client);
			const symmetricKey = new Uint8Array(32).fill(9);
			const internal = client as unknown as {
				symmetricKey: Uint8Array | null;
				handleMessage: (event: MessageEvent) => void;
			};
			internal.symmetricKey = symmetricKey;
			return { client, internal, calls, symmetricKey };
		}

		it("routes SPOOL_TRANSFER to wsTransport.handleSpoolTransfer with the hub as source", () => {
			const { internal, calls, symmetricKey } = createClientWithTransport();
			const payload = {
				entries: [
					{
						id: "w-1",
						target_site_id: spokeSiteId,
						source_site: hubSiteId,
						kind: "result",
						payload: { ok: true },
						idempotency_key: "response:req-1",
						ref_id: "req-1",
						stream_id: null,
						expires_at: null,
						received_at: null,
						token: "tok-1",
					},
				],
			};
			const frame = encodeFrame(WsMessageType.SPOOL_TRANSFER, payload, symmetricKey);
			internal.handleMessage({ data: frame } as unknown as MessageEvent);

			// The client path must NOT claim sender-is-originator: a hub-delivered row
			// may be a FORWARDED multi-hop request whose true origin is upstream of the
			// hub, so a missing source_site must not be backfilled with the hub
			// (#253). ws-client.ts:636 calls handleSpoolTransfer with only two args, so
			// the captured third argument must be absent/false. This assertion breaks
			// if someone adds `true` at the client call site.
			expect(calls).toHaveLength(1);
			expect(calls[0]?.method).toBe("handleSpoolTransfer");
			expect(calls[0]?.sourceSiteId).toBe(hubSiteId);
			expect(calls[0]?.payload).toEqual(payload);
			expect((calls[0] as { senderIsOriginator?: unknown }).senderIsOriginator).toBeFalsy();
		});

		it("routes SPOOL_TRANSFER_ACK to wsTransport.handleSpoolTransferAck", () => {
			const { internal, calls, symmetricKey } = createClientWithTransport();
			const payload = { entries: [{ id: "w-1", token: "tok-1" }] };
			const frame = encodeFrame(WsMessageType.SPOOL_TRANSFER_ACK, payload, symmetricKey);
			internal.handleMessage({ data: frame } as unknown as MessageEvent);

			expect(calls).toEqual([
				{ method: "handleSpoolTransferAck", sourceSiteId: hubSiteId, payload },
			]);
		});
	});

	describe("spool-wedge canary instrumentation (#253)", () => {
		// Logging-only #253 canaries: the spoke's send path must name which client
		// instance's live socket a spool frame entered, so a shipped-but-vanished frame
		// can be attributed to a stale/dead socket object vs. a wire drop from the logs
		// alone. These assert the identity fields are present, not any routing change.
		interface FakeWs {
			readyState: number;
			bufferedAmount: number;
			sent: Buffer[];
			send: (b: Buffer) => void;
		}
		function fakeWs(): FakeWs {
			const sent: Buffer[] = [];
			return {
				readyState: WebSocket.OPEN,
				bufferedAmount: 0,
				sent,
				send(b: Buffer) {
					sent.push(b);
				},
			};
		}
		function captureLogger(entries: Array<{ level: string; msg: string; meta?: unknown }>): Logger {
			const push = (level: string) => (msg: string, meta?: unknown) =>
				entries.push({ level, msg, meta });
			return {
				debug: push("debug"),
				info: push("info"),
				warn: push("warn"),
				error: push("error"),
			} as unknown as Logger;
		}

		it("logs one 'spool frame write' with instance identity when a spool-family frame is sent", () => {
			const entries: Array<{ level: string; msg: string; meta?: unknown }> = [];
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				logger: captureLogger(entries),
			});
			clients.push(client);
			const internal = client as unknown as {
				ws: FakeWs | null;
				socketGeneration: number;
				send(frame: Uint8Array): boolean;
			};
			internal.ws = fakeWs();
			internal.socketGeneration = 3;

			// SPOOL_TRANSFER (0x40) as the leading plaintext type byte.
			const spoolFrame = new Uint8Array([WsMessageType.SPOOL_TRANSFER, 9, 9, 9]);
			expect(internal.send(spoolFrame)).toBe(true);

			const writeLogs = entries.filter(
				(e) => e.level === "debug" && e.msg === "WsSyncClient spool frame write",
			);
			expect(writeLogs).toHaveLength(1);
			const meta = writeLogs[0]?.meta as Record<string, unknown>;
			expect(meta.instanceId).toBe(client.instanceId);
			expect(client.instanceId).toMatch(/^[0-9a-f]{8}$/);
			expect(meta.socketGeneration).toBe(3);
			expect(meta.frameTypeByte).toBe(WsMessageType.SPOOL_TRANSFER);
			expect(meta.frameBytes).toBe(4);
			expect(meta.readyState).toBe(WebSocket.OPEN);
			expect(meta).toHaveProperty("bufferedBefore");
			expect(meta).toHaveProperty("bufferedAfter");
		});

		it("does NOT log a per-frame write line for non-spool (changelog) frames", () => {
			const entries: Array<{ level: string; msg: string; meta?: unknown }> = [];
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				logger: captureLogger(entries),
			});
			clients.push(client);
			const internal = client as unknown as { ws: FakeWs | null; send(frame: Uint8Array): boolean };
			internal.ws = fakeWs();

			// CHANGELOG_PUSH is not spool-family — its type byte differs from 0x40/0x41.
			const changelogFrame = new Uint8Array([WsMessageType.CHANGELOG_PUSH, 1, 2, 3]);
			expect(internal.send(changelogFrame)).toBe(true);

			expect(entries.filter((e) => e.msg === "WsSyncClient spool frame write")).toHaveLength(0);
		});

		it("decode-fail warn carries frameTypeByte and frameSize", () => {
			const entries: Array<{ level: string; msg: string; meta?: unknown }> = [];
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				logger: captureLogger(entries),
			});
			clients.push(client);
			const internal = client as unknown as {
				symmetricKey: Uint8Array | null;
				handleMessage: (event: MessageEvent) => void;
			};
			internal.symmetricKey = new Uint8Array(32).fill(9);

			// A spool-typed frame whose body is undecryptable garbage (< min size / bad tag)
			// with the plaintext type byte intact at offset 0.
			const garbage = new Uint8Array(60).fill(0);
			garbage[0] = WsMessageType.SPOOL_TRANSFER;
			internal.handleMessage({ data: garbage } as unknown as MessageEvent);

			const warn = entries.find(
				(e) => e.level === "warn" && e.msg === "WsSyncClient: frame decode failed",
			);
			expect(warn).toBeDefined();
			const meta = warn?.meta as Record<string, unknown>;
			expect(meta.frameTypeByte).toBe(WsMessageType.SPOOL_TRANSFER);
			expect(meta.frameSize).toBe(60);
		});

		it("handleOpen logs a 'socket open' line with instanceId and an incremented generation", () => {
			const entries: Array<{ level: string; msg: string; meta?: unknown }> = [];
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				logger: captureLogger(entries),
			});
			clients.push(client);
			const internal = client as unknown as {
				symmetricKey: Uint8Array | null;
				handleOpen: () => void;
			};
			// No wsTransport wired — handleOpen still runs its identity log and timers.
			internal.symmetricKey = new Uint8Array(32).fill(9);
			internal.handleOpen();

			const openLog = entries.find(
				(e) => e.level === "info" && e.msg === "WsSyncClient socket open",
			);
			expect(openLog).toBeDefined();
			const meta = openLog?.meta as Record<string, unknown>;
			expect(meta.instanceId).toBe(client.instanceId);
			expect(meta.socketGeneration).toBe(1);
			expect(meta.peerSiteId).toBe(hubSiteId);
		});
	});

	describe("backpressure latch self-heal (#253 spool-transfer wedge)", () => {
		// Live incident: one backpressure blip on the spoke ws-client latched
		// sendState="pressured" permanently. The sendFrame closure short-circuited on
		// that state WITHOUT re-polling bufferedAmount, and the ONLY reset was
		// handleOpen() (a fresh connection). Every SPOOL_TRANSFER was refused silently,
		// so peer-targeted durable rows cycled pending→transferring→rollback and
		// dead-lettered. The server side self-heals on Bun's drain() event; the client
		// has no drain event, so the latch must become advisory: any send re-polls the
		// live buffer, and the liveness timer proactively clears a stale latch and
		// re-drives the durable-work spool.
		interface FakeWs {
			readyState: number;
			bufferedAmount: number;
			sent: Buffer[];
			send: (b: Buffer) => void;
		}

		function fakeWs(bufferedAmount: number): FakeWs {
			const sent: Buffer[] = [];
			return {
				readyState: WebSocket.OPEN,
				bufferedAmount,
				sent,
				send(b: Buffer) {
					sent.push(b);
				},
			};
		}

		interface Internal {
			ws: FakeWs | null;
			sendState: "ready" | "pressured";
			send(frame: Uint8Array): boolean;
			recoverFromBackpressure(): void;
			recoverRefusedSends(): void;
		}

		function makeClient(backpressureLimit: number): { client: WsSyncClient; internal: Internal } {
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				backpressureLimit,
			});
			clients.push(client);
			return { client, internal: client as unknown as Internal };
		}

		const FRAME = new Uint8Array([1, 2, 3, 4]);

		it("latches pressured when the live buffer is over the limit and refuses the send", () => {
			const { internal } = makeClient(100);
			internal.ws = fakeWs(200); // over the 100-byte limit

			expect(internal.send(FRAME)).toBe(false);
			expect(internal.sendState).toBe("pressured");
			expect(internal.ws?.sent).toHaveLength(0);
		});

		it("self-heals: a later send re-polls the drained buffer, flips to ready, and ships the frame", () => {
			const { internal } = makeClient(100);
			internal.ws = fakeWs(200);
			expect(internal.send(FRAME)).toBe(false);
			expect(internal.sendState).toBe("pressured");

			// The buffer drains below the limit. WITHOUT a reconnect, the next send must
			// re-poll the live buffer, clear the latch, and actually ship the frame —
			// mirroring the server's drain() self-heal. Pre-fix this stays refused forever.
			if (internal.ws) internal.ws.bufferedAmount = 10;
			expect(internal.send(FRAME)).toBe(true);
			expect(internal.sendState).toBe("ready");
			expect(internal.ws?.sent).toHaveLength(1);
		});

		it("keeps refusing while the buffer is genuinely still full (no false self-heal)", () => {
			const { internal } = makeClient(100);
			internal.ws = fakeWs(200);
			expect(internal.send(FRAME)).toBe(false);
			expect(internal.sendState).toBe("pressured");

			// Still over the limit — the backpressure protection must hold.
			expect(internal.send(FRAME)).toBe(false);
			expect(internal.sendState).toBe("pressured");
			expect(internal.ws?.sent).toHaveLength(0);
		});

		it("recoverFromBackpressure flips a stale latch to ready and re-drives the durable-work spool", () => {
			const drained: string[] = [];
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				backpressureLimit: 100,
				wsTransport: {
					addPeer: () => {},
					removePeer: () => {},
					handleChangelogPush: () => {},
					handleChangelogAck: () => {},
					drainChangelog: () => {},
					handleRelayDeliver: () => {},
					handleRelayAck: () => {},
					handleSpoolTransfer: () => {},
					handleSpoolTransferAck: () => {},
					drainDurableWorkSpool: (peerSiteId: string) => {
						drained.push(peerSiteId);
					},
					applySnapshotChunk: () => 0,
					applyColumnChunk: () => {},
				},
			});
			clients.push(client);
			const internal = client as unknown as Internal;
			internal.ws = fakeWs(10); // buffer already drained
			internal.sendState = "pressured"; // but the latch is stale

			internal.recoverFromBackpressure();

			expect(internal.sendState).toBe("ready");
			expect(drained).toEqual([hubSiteId]);
		});

		it("recoverFromBackpressure is a no-op while the buffer is still over the limit", () => {
			const drained: string[] = [];
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				backpressureLimit: 100,
				wsTransport: {
					addPeer: () => {},
					removePeer: () => {},
					handleChangelogPush: () => {},
					handleChangelogAck: () => {},
					drainChangelog: () => {},
					handleRelayDeliver: () => {},
					handleRelayAck: () => {},
					handleSpoolTransfer: () => {},
					handleSpoolTransferAck: () => {},
					drainDurableWorkSpool: (peerSiteId: string) => {
						drained.push(peerSiteId);
					},
					applySnapshotChunk: () => 0,
					applyColumnChunk: () => {},
				},
			});
			clients.push(client);
			const internal = client as unknown as Internal;
			internal.ws = fakeWs(200); // still over the limit
			internal.sendState = "pressured";

			internal.recoverFromBackpressure();

			expect(internal.sendState).toBe("pressured");
			expect(drained).toEqual([]);
		});
		function makeResumeClient(resumed: string[]): { client: WsSyncClient; internal: Internal } {
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				backpressureLimit: 100,
				wsTransport: {
					addPeer: () => {},
					removePeer: () => {},
					handleChangelogPush: () => {},
					handleChangelogAck: () => {},
					drainChangelog: () => {},
					resumeChangelogDrain: (peerSiteId: string) => {
						resumed.push(peerSiteId);
					},
					handleRelayDeliver: () => {},
					handleRelayAck: () => {},
					handleSpoolTransfer: () => {},
					handleSpoolTransferAck: () => {},
					drainDurableWorkSpool: () => {},
					applySnapshotChunk: () => 0,
					applyColumnChunk: () => {},
				},
			});
			clients.push(client);
			return { client, internal: client as unknown as Internal };
		}

		it("recoverRefusedSends re-drains a refused changelog range once the latch clears (#305)", () => {
			const resumed: string[] = [];
			const { internal } = makeResumeClient(resumed);
			internal.ws = fakeWs(10);
			internal.sendState = "pressured";
			internal.recoverRefusedSends();
			expect(internal.sendState).toBe("ready");
			expect(resumed).toEqual([hubSiteId]);
		});

		it("recoverRefusedSends re-drains even without a latch (a thrown send never latches)", () => {
			const resumed: string[] = [];
			const { internal } = makeResumeClient(resumed);
			internal.ws = fakeWs(10);
			internal.sendState = "ready";
			internal.recoverRefusedSends();
			expect(resumed).toEqual([hubSiteId]);
		});

		it("recoverRefusedSends holds the changelog re-drain while the buffer is still full", () => {
			const resumed: string[] = [];
			const { internal } = makeResumeClient(resumed);
			internal.ws = fakeWs(200);
			internal.sendState = "pressured";
			internal.recoverRefusedSends();
			expect(internal.sendState).toBe("pressured");
			expect(resumed).toEqual([]);
		});

		it("recoverRefusedSends gives the spool a writable drain before the changelog re-drain (#596)", () => {
			const calls: string[] = [];
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				backpressureLimit: 100,
				wsTransport: {
					addPeer: () => {},
					removePeer: () => {},
					handleChangelogPush: () => {},
					handleChangelogAck: () => {},
					drainChangelog: () => {},
					resumeChangelogDrain: () => {
						calls.push("changelog");
					},
					handleRelayDeliver: () => {},
					handleRelayAck: () => {},
					handleSpoolTransfer: () => {},
					handleSpoolTransferAck: () => {},
					drainDurableWorkSpool: (_peer: string, reason?: string) => {
						calls.push(`spool:${reason}`);
					},
					applySnapshotChunk: () => 0,
					applyColumnChunk: () => {},
				},
			});
			clients.push(client);
			const internal = client as unknown as Internal;
			internal.ws = fakeWs(10);
			internal.sendState = "pressured";
			internal.recoverRefusedSends();
			expect(calls).toEqual(["spool:writable", "changelog"]);

			// Unlatched tick (a thrown send never latches): still spool first, once.
			calls.length = 0;
			internal.recoverRefusedSends();
			expect(calls).toEqual(["spool:writable", "changelog"]);
		});

		it("recoverRefusedSends resends refused row-pull requests once the socket accepts writes (#1102)", () => {
			const calls: string[] = [];
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				backpressureLimit: 100,
				wsTransport: {
					addPeer: () => {},
					removePeer: () => {},
					handleChangelogPush: () => {},
					handleChangelogAck: () => {},
					drainChangelog: () => {},
					resumeChangelogDrain: () => {},
					resumeRowPullRequests: (peerSiteId: string) => {
						calls.push(peerSiteId);
					},
					handleRelayDeliver: () => {},
					handleRelayAck: () => {},
					handleSpoolTransfer: () => {},
					handleSpoolTransferAck: () => {},
					drainDurableWorkSpool: () => {},
					applySnapshotChunk: () => 0,
					applyColumnChunk: () => {},
				},
			});
			clients.push(client);
			const internal = client as unknown as Internal;
			internal.ws = fakeWs(200);
			internal.sendState = "pressured";
			internal.recoverRefusedSends();
			expect(calls).toEqual([]);
			internal.ws = fakeWs(10);
			internal.recoverRefusedSends();
			expect(calls).toEqual([hubSiteId]);
		});

		it("the transport's sendFrame re-polls a drained buffer instead of trusting a stale latch (#637)", () => {
			// A large spool frame fills the buffer; the next small frame latches
			// pressured. Once the buffer drains, the spool's backoff retries go
			// through the transport's sendFrame, which must clear the latch the same
			// way send() does rather than refuse until the next liveness tick.
			let sendFrame: ((frame: Uint8Array) => boolean) | undefined;
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				backpressureLimit: 100,
				wsTransport: {
					addPeer: (_peer: string, fn: (frame: Uint8Array) => boolean) => {
						sendFrame = fn;
					},
					removePeer: () => {},
					handleChangelogPush: () => {},
					handleChangelogAck: () => {},
					drainChangelog: () => {},
					handleRelayDeliver: () => {},
					handleRelayAck: () => {},
					handleSpoolTransfer: () => {},
					handleSpoolTransferAck: () => {},
					drainDurableWorkSpool: () => {},
					runBackfill: async () => {},
					applySnapshotChunk: () => 0,
					applyColumnChunk: () => {},
				} as never,
			});
			clients.push(client);
			const internal = client as unknown as Internal & {
				symmetricKey: Uint8Array | null;
				handleOpen(): void;
			};
			internal.symmetricKey = new Uint8Array(32).fill(9);
			internal.ws = fakeWs(200);
			internal.handleOpen();
			expect(sendFrame).toBeDefined();

			expect(sendFrame?.(FRAME)).toBe(false);
			expect(internal.sendState).toBe("pressured");

			if (internal.ws) internal.ws.bufferedAmount = 10;
			expect(sendFrame?.(FRAME)).toBe(true);
			expect(internal.sendState).toBe("ready");
			expect(internal.ws?.sent).toHaveLength(1);
		});
	});

	describe("dead-but-OPEN socket detection (#253 spool-transfer wedge, third leg)", () => {
		// Live incident: 908 platform_request rows dead-lettered on the spoke, zero
		// consumed. A socket can read OPEN per readyState yet be dead over TCP: Bun's
		// CLIENT WebSocket.send() does not throw and returns undefined — the frame is
		// queued into bufferedAmount. That queueing is NOT itself a failure signal: a
		// HEALTHY socket over a slow WAN (or buffering under TLS) may also grow
		// bufferedAmount transiently when the kernel can't synchronously accept the
		// frame; those bytes still deliver. So send() carries NO per-frame delivery
		// signal and MUST report success on any queued-but-not-thrown write — treating a
		// single-send buffer delta as a refusal is a livelock (every transfer that
		// briefly queues rolls its row back to pending and invalidates the generation,
		// so no row ever holds a transferring token long enough for its ack to retire
		// it). The dead-socket signal is PERSISTENCE, not a single delta: a buffer that
		// stays non-zero and non-decreasing across consecutive liveness ticks while
		// nothing is backpressured is a socket that claims OPEN but never flushes.
		interface FakeWs {
			readyState: number;
			bufferedAmount: number;
			sent: Buffer[];
			send: (b: Buffer) => void;
			close: () => void;
			closeCount: number;
		}

		// A socket whose send() queues bytes into a monotonically-growing buffer that
		// never drains — the dead-but-OPEN case. send() returns undefined (Bun's real
		// client contract), so only cross-tick buffer PERSISTENCE betrays the non-flush.
		function deadButOpenWs(): FakeWs {
			const sent: Buffer[] = [];
			return {
				readyState: WebSocket.OPEN,
				bufferedAmount: 0,
				sent,
				closeCount: 0,
				send(b: Buffer) {
					sent.push(b);
					// Queued, not flushed — the buffer grows by the frame size.
					this.bufferedAmount += b.byteLength;
				},
				close() {
					this.closeCount += 1;
				},
			};
		}

		// A healthy socket: send() flushes synchronously, bufferedAmount stays 0.
		function healthyWs(): FakeWs {
			const sent: Buffer[] = [];
			return {
				readyState: WebSocket.OPEN,
				bufferedAmount: 0,
				sent,
				closeCount: 0,
				send(b: Buffer) {
					sent.push(b);
					// Flushed synchronously — no accumulation.
				},
				close() {
					this.closeCount += 1;
				},
			};
		}

		// A healthy-but-slow socket: send() queues the frame (bufferedAmount grows), but
		// the kernel drains it between ticks. The bytes DO deliver — this is not a dead
		// socket and must never be force-closed or reported as a send failure.
		function healthyButSlowWs(): FakeWs {
			const sent: Buffer[] = [];
			return {
				readyState: WebSocket.OPEN,
				bufferedAmount: 0,
				sent,
				closeCount: 0,
				send(b: Buffer) {
					sent.push(b);
					// Queued this instant — the kernel hasn't synchronously accepted it.
					this.bufferedAmount += b.byteLength;
				},
				close() {
					this.closeCount += 1;
				},
			};
		}

		interface Internal {
			ws: FakeWs | null;
			sendState: "ready" | "pressured";
			send(frame: Uint8Array): boolean;
			checkDeadButOpenSocket(): void;
		}

		function makeClient(backpressureLimit: number, logger?: Logger): Internal {
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				backpressureLimit,
				logger,
			});
			clients.push(client);
			return client as unknown as Internal;
		}

		const FRAME = new Uint8Array([1, 2, 3, 4]);

		it("send() returns TRUE when a healthy socket queues then drains the frame — no per-send refusal (anti-livelock)", () => {
			// The invariant the reworked send() must hold: a queued-but-not-thrown write is
			// a success, because the bytes may genuinely deliver. If send() returned false
			// on the queue delta, the caller would roll the transferring row back to pending
			// and invalidate its token every time the buffer momentarily grew — a livelock.
			const internal = makeClient(2_097_152);
			const ws = healthyButSlowWs();
			internal.ws = ws;

			expect(internal.send(FRAME)).toBe(true);
			expect(ws.sent).toHaveLength(1);
			// The frame was queued (buffer grew) but send() still reports success.
			expect(ws.bufferedAmount).toBeGreaterThan(0);
			expect(ws.closeCount).toBe(0);
		});

		it("send() returns TRUE when a healthy socket flushes the frame synchronously", () => {
			const internal = makeClient(2_097_152);
			internal.ws = healthyWs();

			expect(internal.send(FRAME)).toBe(true);
			expect(internal.ws?.sent).toHaveLength(1);
			expect(internal.ws?.bufferedAmount).toBe(0);
		});

		it("send() returns FALSE only on the pre-existing conditions (socket not OPEN)", () => {
			const internal = makeClient(2_097_152);
			const ws = healthyWs();
			ws.readyState = WebSocket.CLOSING;
			internal.ws = ws;

			expect(internal.send(FRAME)).toBe(false);
			// A non-OPEN socket is never handed the frame at all.
			expect(ws.sent).toHaveLength(0);
		});

		it("checkDeadButOpenSocket force-closes a dead-but-OPEN socket whose buffer is stuck across two ticks, warning exactly once per episode", () => {
			// A capturing logger proves the episode emits EXACTLY one structured warn, not
			// just that it force-closed: the detector must not log on every tick while the
			// buffer stays stuck, only on the force-close that ends the episode.
			const warns: Array<{ message: string; context?: Record<string, unknown> }> = [];
			const logger: Logger = {
				debug: () => {},
				info: () => {},
				warn: (message, context) => warns.push({ message, context }),
				error: () => {},
			};
			const internal = makeClient(2_097_152, logger);
			const ws = deadButOpenWs();
			internal.ws = ws;

			// A frame was queued into the buffer and never flushed. sendState stays ready
			// (the latch is orthogonal — a dead socket's tiny buffer is under the limit).
			ws.bufferedAmount = 1024;

			// First detector tick: records the stuck buffer, does NOT yet force-close
			// (two consecutive non-decreasing observations required — conservative) and does
			// NOT warn.
			internal.checkDeadButOpenSocket();
			expect(ws.closeCount).toBe(0);
			expect(warns).toHaveLength(0);

			// Second tick: buffer unchanged (or grown) and still OPEN → force-close so the
			// reconnect path re-establishes a live channel and re-drives the spool, warning
			// exactly once with the structured stuck-buffer context.
			internal.checkDeadButOpenSocket();
			expect(ws.closeCount).toBe(1);
			expect(warns).toHaveLength(1);
			expect(warns[0]?.message).toContain("dead-but-OPEN socket");
			expect(warns[0]?.context).toMatchObject({
				peerSiteId: hubSiteId,
				bufferedAmount: 1024,
				priorBufferedAmount: 1024,
			});

			// The episode is over: the sample was reset on force-close, so a fresh stuck
			// buffer needs two more ticks before the next warn — no per-tick warn spam.
			ws.readyState = WebSocket.OPEN;
			ws.bufferedAmount = 2048;
			internal.checkDeadButOpenSocket();
			expect(warns).toHaveLength(1);
		});

		it("checkDeadButOpenSocket does NOT force-close when the buffer drains between ticks (healthy-but-slow)", () => {
			const internal = makeClient(2_097_152);
			const ws = deadButOpenWs();
			internal.ws = ws;
			ws.bufferedAmount = 1024;

			internal.checkDeadButOpenSocket();
			expect(ws.closeCount).toBe(0);

			// The socket is flushing after all — buffer fell. Not a dead socket; leave it,
			// and the drain resets the sample so a later re-grow starts a fresh two-tick
			// window rather than tripping immediately.
			ws.bufferedAmount = 0;
			internal.checkDeadButOpenSocket();
			expect(ws.closeCount).toBe(0);

			// Re-grow after the drain: one observation, still no close (fresh window).
			ws.bufferedAmount = 2048;
			internal.checkDeadButOpenSocket();
			expect(ws.closeCount).toBe(0);
		});

		it("checkDeadButOpenSocket does NOT force-close a healthy idle socket (buffer at 0)", () => {
			const internal = makeClient(2_097_152);
			const ws = healthyWs();
			internal.ws = ws;

			internal.checkDeadButOpenSocket();
			internal.checkDeadButOpenSocket();
			expect(ws.closeCount).toBe(0);
		});

		it("checkDeadButOpenSocket does NOT force-close while genuinely backpressured (latch engaged)", () => {
			// A full buffer over the limit is genuine backpressure, handled by the latch —
			// not a dead socket. The dead-socket detector must stay out of that regime so
			// it never force-closes a socket that is simply slow under load.
			const internal = makeClient(1024);
			const ws = deadButOpenWs();
			internal.ws = ws;
			internal.sendState = "pressured";
			ws.bufferedAmount = 4096; // over the limit → latch territory

			internal.checkDeadButOpenSocket();
			internal.checkDeadButOpenSocket();
			expect(ws.closeCount).toBe(0);
		});
	});

	describe("config validation", () => {
		it("requires hubUrl configuration", () => {
			const client = new WsSyncClient({
				hubUrl: "",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
			});

			clients.push(client);

			// Client should exist but not connect to empty URL
			expect(client).toBeTruthy();
		});

		it("uses default reconnectMaxInterval of 10s", () => {
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
			});

			clients.push(client);
			const internal = client as unknown as {
				config: { reconnectMaxInterval?: number };
				reconnectInterval: number;
				scheduleReconnect(): void;
			};
			internal.reconnectInterval = 10;
			internal.scheduleReconnect();
			expect(internal.reconnectInterval).toBe(10);
		});

		it("resets reconnect backoff only after authenticated inbound activity", () => {
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
			});
			clients.push(client);
			const internal = client as unknown as {
				reconnectInterval: number;
				connectionHealthy: boolean;
				markConnectionHealthy(): void;
			};
			internal.reconnectInterval = 8;
			internal.connectionHealthy = false;
			internal.markConnectionHealthy();
			expect(internal.reconnectInterval).toBe(1);
			expect(internal.connectionHealthy).toBe(true);
		});

		it("debounces reconnect backfill until the socket stays open", async () => {
			let runs = 0;
			let trigger: string | undefined;
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
				reconnectBackfillDelayMs: 20,
			});
			clients.push(client);
			const internal = client as unknown as {
				ws: { readyState: number } | null;
				scheduleReconnectBackfill(wt: {
					runBackfill(opts?: { trigger?: string }): Promise<void>;
				}): void;
			};
			internal.ws = { readyState: WebSocket.OPEN };
			(client as unknown as { connectionHealthy: boolean }).connectionHealthy = true;
			internal.scheduleReconnectBackfill({
				runBackfill: async (opts) => {
					trigger = opts?.trigger;
					runs++;
				},
			});
			expect(runs).toBe(0);
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(runs).toBe(1);
			expect(trigger).toBe("reconnect");
		});

		it("cancels reconnect backfill when the socket drops again", async () => {
			let runs = 0;
			const client = new WsSyncClient({
				hubUrl: "http://localhost:3000",
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
				reconnectBackfillDelayMs: 20,
			});
			clients.push(client);
			const internal = client as unknown as {
				ws: { readyState: number } | null;
				scheduleReconnectBackfill(wt: { runBackfill(): Promise<void> }): void;
				stopReconnectBackfillTimer(): void;
			};
			internal.ws = { readyState: WebSocket.OPEN };
			(client as unknown as { connectionHealthy: boolean }).connectionHealthy = true;
			internal.scheduleReconnectBackfill({
				runBackfill: async () => {
					runs++;
				},
			});
			internal.stopReconnectBackfillTimer();
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(runs).toBe(0);
		});
	});

	describe("handshake deadline — half-open CONNECTING socket", () => {
		/**
		 * A server that accepts the TCP connection and reads the upgrade request
		 * but never answers it. The client is left in CONNECTING: no open event,
		 * and critically no close event either. This is the production wedge —
		 * neither handleClose() nor connect()'s synchronous catch re-arms the
		 * reconnect timer, so the client latches dark until the process restarts.
		 */
		function serveNeverUpgrading(): { server: ReturnType<typeof Bun.serve>; hits: () => number } {
			let hits = 0;
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch() {
					hits++;
					return new Promise<Response>(() => {});
				},
			});
			servers.push(server);
			return { server, hits: () => hits };
		}

		function makeSyncStateDb(): Database {
			const db = new Database(":memory:");
			db.run(`CREATE TABLE sync_state (
				peer_site_id  TEXT PRIMARY KEY,
				last_received TEXT NOT NULL DEFAULT '',
				last_sent     TEXT NOT NULL DEFAULT '',
				last_confirmed TEXT NOT NULL DEFAULT '',
				last_sync_at  TEXT,
				sync_errors   INTEGER NOT NULL DEFAULT 0
			)`);
			return db;
		}

		it("tears down the half-open socket and reconnects when the upgrade never completes", async () => {
			const { server, hits } = serveNeverUpgrading();

			const client = new WsSyncClient({
				hubUrl: `http://127.0.0.1:${server.port}`,
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				// spokeKeyManager (not hubKeyManager) — computePeerSecrets skips self,
				// so only the spoke's manager holds a symmetric key for hubSiteId.
				// Without this the client throws before creating a socket at all.
				keyManager: spokeKeyManager,
				hubSiteId,
				reconnectMaxInterval: 1,
				handshakeTimeoutMs: 200,
			});
			clients.push(client);

			await client.connect();
			// First attempt dies at ~200ms, reconnect lands ~1s later, second attempt
			// dies at ~1.4s. Pre-fix this stays at exactly 1 forever.
			await new Promise((r) => setTimeout(r, 1800));

			expect(hits()).toBeGreaterThanOrEqual(2);
			expect(client.connected).toBe(false);
		}, 10000);

		it("does not arm the deadline when handshakeTimeoutMs is 0", async () => {
			const { server, hits } = serveNeverUpgrading();

			const client = new WsSyncClient({
				hubUrl: `http://127.0.0.1:${server.port}`,
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				reconnectMaxInterval: 1,
				handshakeTimeoutMs: 0,
			});
			clients.push(client);

			await client.connect();
			await new Promise((r) => setTimeout(r, 1200));

			expect(hits()).toBe(1);
		}, 10000);

		it("logs a warning naming the deadline when it fires", async () => {
			const { server } = serveNeverUpgrading();
			const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
			const logger = {
				debug: () => {},
				info: () => {},
				warn: (message: string, context?: Record<string, unknown>) => {
					warnings.push({ message, context });
				},
				error: () => {},
				isLevelEnabled: () => true,
			};

			const client = new WsSyncClient({
				hubUrl: `http://127.0.0.1:${server.port}`,
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				reconnectMaxInterval: 1,
				handshakeTimeoutMs: 200,
				logger,
			});
			clients.push(client);

			await client.connect();
			await new Promise((r) => setTimeout(r, 600));

			const hit = warnings.find((w) => w.message.includes("handshake deadline"));
			expect(hit).toBeTruthy();
			expect(hit?.context?.timeoutMs).toBe(200);
		}, 10000);

		it("records a sync error for the hub peer so clusterinfo stops reporting a clean mesh", async () => {
			const { server } = serveNeverUpgrading();
			const db = makeSyncStateDb();

			const client = new WsSyncClient({
				hubUrl: `http://127.0.0.1:${server.port}`,
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				reconnectMaxInterval: 1,
				handshakeTimeoutMs: 200,
				db,
			});
			clients.push(client);

			await client.connect();
			await new Promise((r) => setTimeout(r, 600));

			const row = db
				.query("SELECT sync_errors FROM sync_state WHERE peer_site_id = ?")
				.get(hubSiteId) as { sync_errors: number } | null;

			expect(row).toBeTruthy();
			expect(row?.sync_errors).toBeGreaterThanOrEqual(1);
			db.close();
		}, 10000);

		it("records a sync error when connect() throws before a socket exists", async () => {
			const db = makeSyncStateDb();

			// A public key cannot sign HANDSHAKE_INIT, so connect() throws inside
			// its try block before any socket exists.
			const client = new WsSyncClient({
				hubUrl: "http://localhost:59997",
				privateKey: spokeKeypair.publicKey,
				siteId: spokeSiteId,
				keyManager: hubKeyManager,
				hubSiteId,
				reconnectMaxInterval: 1,
				db,
			});
			clients.push(client);

			await client.connect();
			await new Promise((r) => setTimeout(r, 100));

			const row = db
				.query("SELECT sync_errors FROM sync_state WHERE peer_site_id = ?")
				.get(hubSiteId) as { sync_errors: number } | null;

			expect(row?.sync_errors).toBeGreaterThanOrEqual(1);
			db.close();
		}, 10000);

		it("clears the error counter once a handshake completes", async () => {
			const db = makeSyncStateDb();
			db.run("INSERT INTO sync_state (peer_site_id, sync_errors) VALUES (?, 7)", [hubSiteId]);

			// A real handshake hub: the client only counts as connected once
			// HANDSHAKE_RESPONSE verifies.
			const hubHandlers = createWsHandlers({
				connectionManager: new WsConnectionManager(),
				keyManager: hubKeyManager,
			});
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: async (req, srv) =>
					(await hubHandlers.handleUpgrade(req, srv)) ?? new Response("upgraded"),
				websocket: hubHandlers.websocket,
			});
			servers.push(server);

			const client = new WsSyncClient({
				hubUrl: `http://127.0.0.1:${server.port}`,
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				reconnectMaxInterval: 1,
				handshakeTimeoutMs: 2000,
				backfillIntervalSeconds: 0,
				receiveTimeoutMs: 0,
				db,
			});
			clients.push(client);

			await client.connect();
			await new Promise((r) => setTimeout(r, 400));

			expect(client.connected).toBe(true);
			const row = db
				.query("SELECT sync_errors FROM sync_state WHERE peer_site_id = ?")
				.get(hubSiteId) as { sync_errors: number } | null;
			expect(row?.sync_errors).toBe(0);
			db.close();
		}, 10000);

		it("tears down a rejected handshake immediately, attributed to the protocol phase (#573)", async () => {
			const handshakes: Array<Record<string, unknown> | undefined> = [];
			const spanAttrs: Array<Record<string, string | number | boolean>> = [];
			setSyncTelemetry({
				handshakes: { add: (_value, attributes) => handshakes.push(attributes) },
				drains: { add() {} },
				drainedEntries: { add() {} },
				drainDuration: { record() {} },
				activeConnections: { add() {} },
				startSpan: (_name, attributes) => {
					const attrs = { ...attributes };
					spanAttrs.push(attrs);
					return {
						addEvent() {},
						recordException() {},
						setAttribute: (key: string, value: string | number | boolean) => {
							attrs[key] = value;
						},
						setStatus() {},
						end() {},
					};
				},
			});
			try {
				// A hub that upgrades, answers HANDSHAKE_INIT with an unverifiable
				// response, and never closes the socket itself.
				let upgrades = 0;
				const server = Bun.serve({
					port: 0,
					hostname: "127.0.0.1",
					fetch(req, srv) {
						upgrades++;
						return srv.upgrade(req) ? undefined : new Response("no upgrade", { status: 400 });
					},
					websocket: {
						message(ws) {
							ws.send(new Uint8Array([WsMessageType.HANDSHAKE_RESPONSE, 1, 2, 3]));
						},
					},
				});
				servers.push(server);

				const client = new WsSyncClient({
					hubUrl: `http://127.0.0.1:${server.port}`,
					privateKey: spokeKeypair.privateKey,
					siteId: spokeSiteId,
					keyManager: spokeKeyManager,
					hubSiteId,
					reconnectMaxInterval: 1,
					// Far beyond the test window: any redial must come from the
					// rejection path, not the deadline.
					handshakeTimeoutMs: 30_000,
					backfillIntervalSeconds: 0,
					receiveTimeoutMs: 0,
				});
				clients.push(client);

				await client.connect();
				await new Promise((r) => setTimeout(r, 1_800));

				expect(client.connected).toBe(false);
				expect(upgrades).toBeGreaterThanOrEqual(2);
				const first = handshakes[0];
				expect(first).toEqual({ outcome: "error", phase: "protocol", peer: hubSiteId });
				// Exactly one terminal record per attempt: the detached close never
				// double-counts the rejected attempt as `close`.
				expect(handshakes.filter((h) => h?.outcome === "close")).toHaveLength(0);
				expect(handshakes.length).toBeLessThanOrEqual(upgrades);
				expect(spanAttrs[0]?.["sync.peer"]).toBe(hubSiteId);
				expect(spanAttrs[0]?.["ws.handshake.duration_ms"] as number).toBeLessThan(5_000);
			} finally {
				setSyncTelemetry();
			}
		}, 10000);

		it("attributes a never-upgrading socket's deadline to the upgrade phase (#573)", async () => {
			const handshakes: Array<Record<string, unknown> | undefined> = [];
			setSyncTelemetry({
				handshakes: { add: (_value, attributes) => handshakes.push(attributes) },
				drains: { add() {} },
				drainedEntries: { add() {} },
				drainDuration: { record() {} },
				activeConnections: { add() {} },
				startSpan: () => ({
					addEvent() {},
					recordException() {},
					setAttribute() {},
					setStatus() {},
					end() {},
				}),
			});
			try {
				const { server } = serveNeverUpgrading();
				const client = new WsSyncClient({
					hubUrl: `http://127.0.0.1:${server.port}`,
					privateKey: spokeKeypair.privateKey,
					siteId: spokeSiteId,
					keyManager: spokeKeyManager,
					hubSiteId,
					reconnectMaxInterval: 1,
					handshakeTimeoutMs: 200,
				});
				clients.push(client);
				await client.connect();
				await new Promise((r) => setTimeout(r, 500));
				expect(handshakes[0]).toEqual({ outcome: "timeout", phase: "upgrade", peer: hubSiteId });
			} finally {
				setSyncTelemetry();
			}
		}, 10000);

		it("ends the attempt on a pre-open error with no close, and ignores a late close (#573)", async () => {
			const handshakes: Array<Record<string, unknown> | undefined> = [];
			const exceptions: string[] = [];
			const statuses: Array<{ code: number; message?: string }> = [];
			setSyncTelemetry({
				handshakes: { add: (_value, attributes) => handshakes.push(attributes) },
				drains: { add() {} },
				drainedEntries: { add() {} },
				drainDuration: { record() {} },
				activeConnections: { add() {} },
				startSpan: () => ({
					addEvent() {},
					recordException: (error: Error) => exceptions.push(error.message),
					setAttribute() {},
					setStatus: (status: { code: number; message?: string }) => statuses.push(status),
					end() {},
				}),
			});
			try {
				const { server } = serveNeverUpgrading();
				const db = makeSyncStateDb();
				const client = new WsSyncClient({
					hubUrl: `http://127.0.0.1:${server.port}`,
					privateKey: spokeKeypair.privateKey,
					siteId: spokeSiteId,
					keyManager: spokeKeyManager,
					hubSiteId,
					reconnectMaxInterval: 1,
					// Far beyond the test window: the retry must come from the error path.
					handshakeTimeoutMs: 30_000,
					db,
				});
				clients.push(client);
				const ci = client as unknown as {
					ws: WebSocket | null;
					reconnectTimer: ReturnType<typeof setTimeout> | null;
					handshakeTimer: ReturnType<typeof setTimeout> | null;
					reconnectInterval: number;
				};
				await client.connect();
				const ws = ci.ws;
				expect(ws).not.toBeNull();
				if (!ws) return;
				expect(ci.reconnectTimer).toBeNull();
				// Capture the close handler before the error path detaches it, so the
				// test can deliver a close the runtime had already queued.
				const lateClose = ws.onclose;
				const onerror = ws.onerror;
				expect(onerror).toBeTruthy();

				// The error arrives; no close follows.
				onerror?.call(ws, new ErrorEvent("error", { message: "ECONNRESET" }));

				const retry = ci.reconnectTimer;
				const interval = ci.reconnectInterval;
				expect(retry).not.toBeNull();
				expect(ci.ws).toBeNull();
				expect(ci.handshakeTimer).toBeNull();
				expect(ws.onclose).toBeNull();
				expect(handshakes).toEqual([{ outcome: "error", phase: "upgrade", peer: hubSiteId }]);
				expect(exceptions).toEqual(["socket error before open: ECONNRESET"]);
				expect(statuses.at(-1)?.message).toBe("socket error before open: ECONNRESET");
				expect(client.lastHandshakeError).toBe("socket error before open: ECONNRESET");
				const errorsAfter = () =>
					(
						db
							.query("SELECT sync_errors FROM sync_state WHERE peer_site_id = ?")
							.get(hubSiteId) as {
							sync_errors: number;
						} | null
					)?.sync_errors;
				expect(errorsAfter()).toBe(1);

				// A late close for the abandoned socket: no second terminal record, no
				// extra sync error, and the pending retry and backoff stay untouched.
				lateClose?.call(ws, new CloseEvent("close", { code: 1006 }));
				onerror?.call(ws, new ErrorEvent("error", { message: "late" }));
				expect(handshakes).toHaveLength(1);
				expect(exceptions).toHaveLength(1);
				expect(errorsAfter()).toBe(1);
				expect(ci.reconnectTimer).toBe(retry);
				expect(ci.reconnectInterval).toBe(interval);

				// The scheduled retry still dials a fresh socket.
				await new Promise((r) => setTimeout(r, 1_500));
				expect(ci.ws).not.toBeNull();
				expect(ci.ws).not.toBe(ws);
				db.close();
			} finally {
				setSyncTelemetry();
			}
		}, 10000);

		it("leaves a post-open error to the close path (#573)", async () => {
			const { server } = serveNeverUpgrading();
			const client = new WsSyncClient({
				hubUrl: `http://127.0.0.1:${server.port}`,
				privateKey: spokeKeypair.privateKey,
				siteId: spokeSiteId,
				keyManager: spokeKeyManager,
				hubSiteId,
				reconnectMaxInterval: 1,
				handshakeTimeoutMs: 30_000,
			});
			clients.push(client);
			const ci = client as unknown as {
				ws: WebSocket | null;
				reconnectTimer: ReturnType<typeof setTimeout> | null;
				handshakeSpan: { phase(p: string): void } | null;
			};
			await client.connect();
			const ws = ci.ws;
			if (!ws) throw new Error("no socket");
			// Pretend the upgrade landed: the attempt is in the protocol phase.
			ci.handshakeSpan?.phase("protocol");
			ws.onerror?.call(ws, new ErrorEvent("error", { message: "after open" }));
			expect(ci.ws).toBe(ws);
			expect(ci.reconnectTimer).toBeNull();
		}, 10000);
	});
});

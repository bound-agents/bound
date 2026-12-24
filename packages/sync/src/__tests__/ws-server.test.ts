import { describe, expect, it } from "bun:test";
import { encodeFrame, WsMessageType } from "../ws-frames.js";

describe("WsConnectionManager", async () => {
	const { WsConnectionManager } = await import("../ws-server.js");

	describe("add and retrieve connection", () => {
		it("stores and retrieves a connection by siteId", () => {
			const manager = new WsConnectionManager();
			const mockWs = {
				data: {
					siteId: "test-site-1",
					sendState: "ready",
					phase: "authenticated",
				},
				close: () => {},
			};

			manager.add("test-site-1", mockWs as any);

			expect(manager.get("test-site-1")).toBe(mockWs);
			expect(manager.has("test-site-1")).toBe(true);
			expect(manager.size).toBe(1);
		});
	});

	describe("remove connection", () => {
		it("removes a connection by siteId", () => {
			const manager = new WsConnectionManager();
			const mockWs = {
				data: {
					siteId: "test-site-1",
					sendState: "ready",
					phase: "authenticated",
				},
				close: () => {},
			};

			manager.add("test-site-1", mockWs as any);
			manager.remove("test-site-1");

			expect(manager.get("test-site-1")).toBeUndefined();
			expect(manager.has("test-site-1")).toBe(false);
			expect(manager.size).toBe(0);
		});
	});

	describe("duplicate siteId replaces old connection", () => {
		it("closes old connection with code 1008 when adding duplicate", () => {
			const manager = new WsConnectionManager();
			let oldClosed = false;
			let closeCode: number | undefined;
			const oldWs = {
				data: {
					siteId: "test-site-1",
					sendState: "ready",
					phase: "authenticated",
				},
				close: (code?: number) => {
					oldClosed = true;
					closeCode = code;
				},
			};

			const newWs = {
				data: {
					siteId: "test-site-1",
					sendState: "ready",
					phase: "authenticated",
				},
				close: () => {},
			};

			manager.add("test-site-1", oldWs as any);
			manager.add("test-site-1", newWs as any);

			expect(oldClosed).toBe(true);
			expect(closeCode).toBe(1008);
			expect(manager.get("test-site-1")).toBe(newWs);
			expect(manager.size).toBe(1);
		});
	});

	describe("getAll returns all connections", () => {
		it("returns a map of all active connections", () => {
			const manager = new WsConnectionManager();

			const mockWs1 = {
				data: { siteId: "site-1", sendState: "ready", phase: "authenticated" },
				close: () => {},
			};
			const mockWs2 = {
				data: { siteId: "site-2", sendState: "ready", phase: "authenticated" },
				close: () => {},
			};
			const mockWs3 = {
				data: { siteId: "site-3", sendState: "ready", phase: "authenticated" },
				close: () => {},
			};

			manager.add("site-1", mockWs1 as any);
			manager.add("site-2", mockWs2 as any);
			manager.add("site-3", mockWs3 as any);

			const allConnections = manager.getAll();

			expect(allConnections.size).toBe(3);
			expect(allConnections.get("site-1")).toBe(mockWs1);
			expect(allConnections.get("site-2")).toBe(mockWs2);
			expect(allConnections.get("site-3")).toBe(mockWs3);
		});
	});
});

describe("createWsHandlers", async () => {
	const { WsConnectionManager, createWsHandlers } = await import("../ws-server.js");

	// Helper to create minimal keyring and keyManager for tests
	const createMockKeyManager = () => {
		const keyManager = {
			getFingerprint: () => "0123456789abcdef",
		} as any;
		return { keyManager };
	};

	it("logs a 'spool frame received' canary for a spool-typed raw frame before decode (#253)", () => {
		const manager = new WsConnectionManager();
		const { keyManager } = createMockKeyManager();
		const logs: Array<{ level: string; msg: string; meta?: unknown }> = [];
		const logger = {
			debug: (msg: string, meta?: unknown) => logs.push({ level: "debug", msg, meta }),
			info: (msg: string, meta?: unknown) => logs.push({ level: "info", msg, meta }),
			warn: (msg: string, meta?: unknown) => logs.push({ level: "warn", msg, meta }),
			error: (msg: string, meta?: unknown) => logs.push({ level: "error", msg, meta }),
		};
		const handlers = createWsHandlers({
			connectionManager: manager,
			keyManager,
			logger: logger as any,
		});

		const symmetricKey = new Uint8Array(32).fill(7);
		const mockWs = {
			data: {
				siteId: "spoke-site",
				symmetricKey,
				sendState: "ready",
				phase: "authenticated",
			},
			close: () => {},
		} as any;

		// A well-formed SPOOL_TRANSFER_ACK frame (0x41 plaintext type byte at offset 0).
		const frame = encodeFrame(
			WsMessageType.SPOOL_TRANSFER_ACK,
			{ entries: [{ id: "w-1", token: "tok-1" }] },
			symmetricKey,
		);
		manager.add(mockWs.data.siteId, mockWs);
		handlers.websocket.message?.(mockWs, frame);

		const recv = logs.find((e) => e.level === "info" && e.msg === "WsServer spool frame received");
		expect(recv).toBeDefined();
		const meta = recv?.meta as Record<string, unknown>;
		expect(meta.siteId).toBe("spoke-site");
		expect(meta.frameTypeByte).toBe(WsMessageType.SPOOL_TRANSFER_ACK);
		expect(meta.frameBytes).toBe(frame.length);

		// Canary #2: the decode-outcome line fires for the same frame, reports ok:true,
		// names the decoded type, and confirms a transport is wired in scope.
		const outcome = logs.find(
			(e) => e.level === "info" && e.msg === "WsServer spool decode outcome",
		);
		expect(outcome).toBeDefined();
		const outMeta = outcome?.meta as Record<string, unknown>;
		expect(outMeta.siteId).toBe("spoke-site");
		expect(outMeta.ok).toBe(true);
		expect(outMeta.decodedType).toBe(WsMessageType.SPOOL_TRANSFER_ACK);
		expect(outMeta.error).toBeNull();
		// No transport was configured on this handler, so hasWsTransport is false —
		// which also means a valid spool frame with no transport does NOT hit the
		// fell-off-chain warn (that branch lives inside the `if (config.wsTransport)`).
		expect(outMeta.hasWsTransport).toBe(false);
		expect(
			logs.some(
				(e) => e.level === "warn" && e.msg === "WsServer spool frame fell off dispatch chain",
			),
		).toBe(false);
	});

	it("a valid spool frame with a transport dispatches to its handler and does NOT fall off the chain (#253)", () => {
		const manager = new WsConnectionManager();
		const { keyManager } = createMockKeyManager();
		const logs: Array<{ level: string; msg: string; meta?: unknown }> = [];
		const logger = {
			debug: (msg: string, meta?: unknown) => logs.push({ level: "debug", msg, meta }),
			info: (msg: string, meta?: unknown) => logs.push({ level: "info", msg, meta }),
			warn: (msg: string, meta?: unknown) => logs.push({ level: "warn", msg, meta }),
			error: (msg: string, meta?: unknown) => logs.push({ level: "error", msg, meta }),
		};
		let dispatchedType: number | null = null;
		const wsTransport = {
			handleSpoolTransferAck: () => {
				dispatchedType = WsMessageType.SPOOL_TRANSFER_ACK;
			},
		} as any;
		const handlers = createWsHandlers({
			connectionManager: manager,
			keyManager,
			logger: logger as any,
			wsTransport,
		});

		const symmetricKey = new Uint8Array(32).fill(7);
		const mockWs = {
			data: { siteId: "spoke-site", symmetricKey, sendState: "ready", phase: "authenticated" },
			close: () => {},
		} as any;

		const frame = encodeFrame(
			WsMessageType.SPOOL_TRANSFER_ACK,
			{ entries: [{ id: "w-1", token: "tok-1" }] },
			symmetricKey,
		);
		manager.add(mockWs.data.siteId, mockWs);
		handlers.websocket.message?.(mockWs, frame);

		// The frame reached its dispatch branch — the type IS frame[0], so a
		// spool-family byte always decodes to a matching branch; the fell-off-chain
		// else-if is unreachable via a well-formed encodeFrame frame and stays quiet.
		expect(dispatchedType).toBe(WsMessageType.SPOOL_TRANSFER_ACK);
		const outcome = logs.find(
			(e) => e.level === "info" && e.msg === "WsServer spool decode outcome",
		);
		expect((outcome?.meta as Record<string, unknown>).hasWsTransport).toBe(true);
		expect(
			logs.some(
				(e) => e.level === "warn" && e.msg === "WsServer spool frame fell off dispatch chain",
			),
		).toBe(false);
	});

	it("dispatches a decoded SPOOL_TRANSFER through the server with senderIsOriginator=true (hub inbound is first-hop, #253)", () => {
		// Guards ws-server.ts:461. The hub receiving a SPOOL_TRANSFER on an
		// authenticated inbound spoke connection is provably first-hop (spokes
		// never forward), so the server MUST pass senderIsOriginator=true so
		// handleSpoolTransfer may backfill a missing source_site. If someone
		// deletes the literal `true` at the call site, the third argument becomes
		// undefined and this assertion fails — restoring the legacy first-hop
		// "response cannot be addressed" dead-letter.
		const manager = new WsConnectionManager();
		const { keyManager } = createMockKeyManager();
		let captured: { sourceSiteId: string; payload: unknown; senderIsOriginator: unknown } | null =
			null;
		const wsTransport = {
			handleSpoolTransfer: (
				sourceSiteId: string,
				payload: unknown,
				senderIsOriginator?: unknown,
			) => {
				captured = { sourceSiteId, payload, senderIsOriginator };
			},
		} as any;
		const handlers = createWsHandlers({
			connectionManager: manager,
			keyManager,
			wsTransport,
		});

		const symmetricKey = new Uint8Array(32).fill(7);
		const mockWs = {
			data: { siteId: "spoke-site", symmetricKey, sendState: "ready", phase: "authenticated" },
			close: () => {},
		} as any;

		const payload = {
			entries: [
				{
					id: "w-1",
					target_site_id: "receiver",
					source_site: null,
					kind: "platform_request",
					payload: { server_name: "discord", method: "tools/list", params: {} },
					idempotency_key: "key-w-1",
					ref_id: null,
					stream_id: null,
					expires_at: null,
					received_at: null,
					token: "tok-1",
				},
			],
		};
		const frame = encodeFrame(WsMessageType.SPOOL_TRANSFER, payload, symmetricKey);
		manager.add(mockWs.data.siteId, mockWs);
		handlers.websocket.message?.(mockWs, frame);

		expect(captured).not.toBeNull();
		expect(captured?.sourceSiteId).toBe("spoke-site");
		expect(captured?.payload).toEqual(payload);
		// The third argument must be the literal `true` — not merely truthy, and
		// never absent. This is the assertion that breaks if ws-server.ts:461
		// loses its `true`.
		expect(captured?.senderIsOriginator).toBe(true);
	});

	it("decode-fail warn carries frameTypeByte and frameSize (#253)", () => {
		const manager = new WsConnectionManager();
		const { keyManager } = createMockKeyManager();
		const logs: Array<{ level: string; msg: string; meta?: unknown }> = [];
		const logger = {
			debug: (msg: string, meta?: unknown) => logs.push({ level: "debug", msg, meta }),
			info: (msg: string, meta?: unknown) => logs.push({ level: "info", msg, meta }),
			warn: (msg: string, meta?: unknown) => logs.push({ level: "warn", msg, meta }),
			error: (msg: string, meta?: unknown) => logs.push({ level: "error", msg, meta }),
		};
		const handlers = createWsHandlers({
			connectionManager: manager,
			keyManager,
			logger: logger as any,
		});

		const mockWs = {
			data: {
				siteId: "spoke-site",
				symmetricKey: new Uint8Array(32).fill(7),
				sendState: "ready",
				phase: "authenticated",
			},
			close: () => {},
		} as any;

		// Undecryptable garbage with a SPOOL_TRANSFER type byte at offset 0.
		const garbage = new Uint8Array(60).fill(0);
		garbage[0] = WsMessageType.SPOOL_TRANSFER;
		manager.add(mockWs.data.siteId, mockWs);
		handlers.websocket.message?.(mockWs, garbage);

		const warn = logs.find((e) => e.level === "warn" && e.msg === "WS frame decode failed");
		expect(warn).toBeDefined();
		const meta = warn?.meta as Record<string, unknown>;
		expect(meta.frameTypeByte).toBe(WsMessageType.SPOOL_TRANSFER);
		expect(meta.frameSize).toBe(60);
	});

	it("uses configured idleTimeout and backpressureLimit", () => {
		const manager = new WsConnectionManager();
		const { keyManager } = createMockKeyManager();
		const handlers = createWsHandlers({
			connectionManager: manager,
			keyManager,
			idleTimeout: 60,
			backpressureLimit: 1024,
		});

		expect(handlers.websocket.idleTimeout).toBe(60);
		expect(handlers.websocket.backpressureLimit).toBe(1024);
	});

	it("uses default idleTimeout and backpressureLimit", () => {
		const manager = new WsConnectionManager();
		const { keyManager } = createMockKeyManager();
		const handlers = createWsHandlers({
			connectionManager: manager,
			keyManager,
		});

		expect(handlers.websocket.idleTimeout).toBe(120);
		expect(handlers.websocket.backpressureLimit).toBe(2097152);
	});

	describe("transport failure boundaries", () => {
		const peerSiteId = "peer-site";
		const symmetricKey = new Uint8Array(32);

		const createMockWs = () => {
			const closeCalls: Array<[number | undefined, string | undefined]> = [];
			return {
				data: {
					siteId: peerSiteId,
					symmetricKey,
					fingerprint: "0123456789abcdef",
					sendState: "ready" as const,
					phase: "authenticated" as const,
				},
				close: (code?: number, reason?: string) => closeCalls.push([code, reason]),
				closeCalls,
			};
		};

		it.each([
			[WsMessageType.CHANGELOG_PUSH, "handleChangelogPush", { entries: [] }],
			[WsMessageType.RELAY_SEND, "handleRelaySend", { entries: [] }],
			[WsMessageType.SNAPSHOT_ACK, "handleSnapshotAck", { snapshot_hlc: "1" }],
		] as const)(
			"contains a throwing %s handler and records the peer, frame type, and error class",
			(frameType, handlerName, payload) => {
				const manager = new WsConnectionManager();
				const { keyManager } = createMockKeyManager();
				const errors: Array<{ message: string; context?: Record<string, unknown> }> = [];
				const transport = new Proxy(
					{},
					{
						get: (_target, property) =>
							property === handlerName
								? () => {
										throw new RangeError("storage detail must not be logged");
									}
								: () => {},
					},
				) as any;
				const handlers = createWsHandlers({
					connectionManager: manager,
					keyManager,
					wsTransport: transport,
					logger: {
						debug: () => {},
						info: () => {},
						warn: () => {},
						error: (message: string, context?: Record<string, unknown>) =>
							errors.push({ message, context }),
					} as any,
				});
				const ws = createMockWs();
				manager.add(peerSiteId, ws as any);

				expect(() =>
					handlers.websocket.message?.(ws as any, encodeFrame(frameType, payload, symmetricKey)),
				).not.toThrow();
				expect(errors).toHaveLength(1);
				expect(errors[0]).toMatchObject({
					context: {
						peer_site_id: peerSiteId,
						frame_type: WsMessageType[frameType],
						error_class: "RangeError",
					},
				});
				expect(ws.closeCalls).toEqual([[1011, "Internal server error"]]);
			},
		);

		it("warns once without logging a payload when ws.send throws", () => {
			const manager = new WsConnectionManager();
			const { keyManager } = createMockKeyManager();
			const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
			let sendFrame: ((frame: Uint8Array) => boolean) | undefined;
			const handlers = createWsHandlers({
				connectionManager: manager,
				keyManager,
				wsTransport: {
					addPeer: (_peer, send) => {
						sendFrame = send;
					},
					removePeer: () => {},
					handleChangelogPush: () => {},
					handleChangelogAck: () => {},
					drainChangelog: () => {},
					handleRelaySend: () => {},
					handleRelayAck: () => {},
					handleSpoolTransfer: () => {},
					handleSpoolTransferAck: () => {},
					drainDurableWorkSpool: () => {},
					seedNewPeer: () => {},
					handleSnapshotAck: () => {},
					continueSnapshotSeed: () => {},
					handleReseedRequest: () => {},
					handleConsistencyRequest: () => {},
					handleRowPullRequest: () => {},
					handleRowPullAck: () => {},
					continueRowPull: () => {},
					continueConsistencyStream: () => {},
				},
				logger: {
					debug: () => {},
					info: () => {},
					warn: (message: string, context?: Record<string, unknown>) =>
						warnings.push({ message, context }),
					error: () => {},
				} as any,
			});
			const ws = {
				...createMockWs(),
				send: () => {
					throw new Error("secret payload must not be logged");
				},
			};
			handlers.websocket.open?.(ws as any);
			const frame = new Uint8Array([1, 2, 3, 4]);

			expect(sendFrame?.(frame)).toBe(false);
			expect(sendFrame?.(frame)).toBe(false);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toMatchObject({
				context: { peer_site_id: peerSiteId, frame_size: frame.length },
			});
			expect(JSON.stringify(warnings[0])).not.toContain("secret payload");
		});
	});
});

import type { Logger } from "@bound/shared";
import {
	acceptHandshakeInit,
	closeCodeFor,
	HandshakeCloseCode,
	HandshakeReplayCache,
} from "./handshake.js";
import type { KeyManager } from "./key-manager.js";
import {
	RECOVERY_CAPABILITY,
	RECOVERY_NOTICE_CAPABILITY,
	RECOVERY_NOTICE_UPGRADE_PARAM,
	RECOVERY_PAGE_CAPABILITY,
	RECOVERY_PAGE_UPGRADE_PARAM,
	RECOVERY_PROOF_CAPABILITY,
	RECOVERY_PROOF_UPGRADE_PARAM,
	RECOVERY_UPGRADE_PARAM,
	type RecoveryCapability,
} from "./recovery-capability.js";
import type { RecoveryPageRequest } from "./recovery-page-wire.js";
import type { RecoveryProofRequest } from "./recovery-session.js";
import type {
	ChangelogAckPayload,
	ChangelogPushPayload,
	ConsistencyRequestPayload,
	RelayAckPayload,
	RelaySendPayload,
	RowPullAckPayload,
	RowPullRequestPayload,
	SnapshotAckPayload,
	SpoolTransferAckPayload,
	SpoolTransferPayload,
	SyncStreamCancelPayload,
	VaultKeySyncPayload,
} from "./ws-frames.js";
import { decodeFrame, isSpoolFrameByte, WsMessageType } from "./ws-frames.js";

/**
 * Per-connection metadata attached to a WebSocket connection.
 * Contains authentication info and backpressure state for the sync protocol.
 */
export interface WsConnectionData {
	siteId: string;
	symmetricKey: Uint8Array;
	fingerprint: string;
	sendState: "ready" | "pressured";
	/**
	 * Sockets upgrade unauthenticated in `pending` and move to `handshaking`
	 * while HANDSHAKE_INIT verifies. Until the socket reaches `authenticated` it
	 * is never registered with the connection manager or the transport.
	 */
	phase: "pending" | "handshaking" | "awaiting-finish" | "authenticated";
	offerRecovery?: boolean;
	offerRecoveryNotice?: boolean;
	offerRecoveryPages?: boolean;
	offerRecoveryProof?: boolean;
}

/**
 * Tracks active WebSocket connections by siteId.
 * Replaces disconnected spokes by closing old connections with code 1008.
 */
export class WsConnectionManager {
	private connections = new Map<string, ServerWebSocket<WsConnectionData>>();

	/**
	 * Add a connection, replacing any existing connection for this siteId.
	 * Old connections are closed with code 1008 (policy violation).
	 */
	add(siteId: string, ws: ServerWebSocket<WsConnectionData>): void {
		const existing = this.connections.get(siteId);
		if (existing) {
			existing.close(1008, "Duplicate connection");
		}
		this.connections.set(siteId, ws);
	}

	/**
	 * Remove a connection by siteId.
	 */
	remove(siteId: string): void {
		this.connections.delete(siteId);
	}

	/**
	 * Get a connection by siteId, or undefined if not found.
	 */
	get(siteId: string): ServerWebSocket<WsConnectionData> | undefined {
		return this.connections.get(siteId);
	}

	/**
	 * Get all connections as a Map.
	 */
	getAll(): Map<string, ServerWebSocket<WsConnectionData>> {
		return new Map(this.connections);
	}

	/**
	 * Check if a connection exists for this siteId.
	 */
	has(siteId: string): boolean {
		return this.connections.has(siteId);
	}

	/**
	 * Get the number of active connections.
	 */
	get size(): number {
		return this.connections.size;
	}
}

export interface WsServerConfig {
	connectionManager: WsConnectionManager;
	keyManager: KeyManager;
	wsTransport?: {
		addPeer: (
			peerSiteId: string,
			sendFrame: (frame: Uint8Array) => boolean,
			symmetricKey: Uint8Array,
			ping?: () => void,
			ownerId?: string,
		) => void;
		removePeer: (peerSiteId: string) => void;
		recordRecoveryCapability?: (
			peerSiteId: string,
			credentialsStillCurrent: () => boolean,
			capability: RecoveryCapability,
		) => void;
		handleRecoveryProof?: (
			peerSiteId: string,
			request: RecoveryProofRequest,
			watchCredentials: (abort: () => void) => () => void,
		) => void;
		supportsRecoveryPages?: () => boolean;
		supportsRecoveryProof?: () => boolean;
		handleRecoveryPageRequest?: (
			peerSiteId: string,
			request: RecoveryPageRequest,
			watchCredentials: (abort: () => void) => () => void,
		) => void;
		handleChangelogPush: (peerSiteId: string, payload: ChangelogPushPayload) => void;
		handleChangelogAck: (peerSiteId: string, payload: ChangelogAckPayload) => void;
		drainChangelog: (peerSiteId: string, opts?: { reconnect?: boolean }) => void;
		/** Re-drain a changelog range refused under backpressure (#305). */
		resumeChangelogDrain?: (peerSiteId: string) => void;
		handleRelaySend: (sourceSiteId: string, payload: RelaySendPayload) => void;
		handleRelayAck: (sourceSiteId: string, payload: RelayAckPayload) => void;
		handleSpoolTransfer: (
			sourceSiteId: string,
			payload: SpoolTransferPayload,
			senderIsOriginator?: boolean,
		) => void;
		handleSpoolTransferAck: (sourceSiteId: string, payload: SpoolTransferAckPayload) => void;
		drainDurableWorkSpool: (
			peerSiteId: string,
			reason?: "reconnect" | "sweep" | "writable",
		) => void;
		/** Seed a newly-connected peer with a full DB snapshot. */
		seedNewPeer: (peerSiteId: string) => void;
		/** Called when a spoke acks the final snapshot. Triggers changelog drain. */
		handleSnapshotAck: (peerSiteId: string, payload: SnapshotAckPayload) => void;
		/** Resume snapshot seeding after backpressure clears. */
		continueSnapshotSeed: (peerSiteId: string) => void;
		/** Handle a spoke's request for a full DB reseed. */
		handleReseedRequest: (peerSiteId: string, payload: unknown) => void;
		handleConsistencyRequest: (peerSiteId: string, payload: ConsistencyRequestPayload) => void;
		handleRowPullRequest: (peerSiteId: string, payload: RowPullRequestPayload) => void;
		handleSyncStreamCancel?: (peerSiteId: string, payload: SyncStreamCancelPayload) => void;
		handleRowPullAck: (peerSiteId: string, payload: RowPullAckPayload) => void;
		continueRowPull: (peerSiteId: string) => void;
		continueConsistencyStream: (peerSiteId: string) => void;
		/** Merge a peer's vault key ring (R-CS10). Optional for transports without a vault. */
		handleVaultKeySync?: (peerSiteId: string, payload: VaultKeySyncPayload) => void;
	};
	/**
	 * Delay before the hub retries a connection left in "pressured": either
	 * `ws.send` threw (nothing queued, so Bun's drain never fires for it) or it
	 * returned -1 (queued) and Bun's drain may still never arrive (#376). The
	 * retry only resumes paused streams; it never re-sends a queued frame.
	 * Default 1000ms.
	 */
	sendRetryMs?: number;
	/**
	 * Handshake suites only: how long an upgraded socket may stay
	 * unauthenticated before the hub closes it (4008). Default 20000ms.
	 */
	handshakeTimeoutMs?: number;
	/**
	 * Handshake suites only: how many upgraded sockets may be unauthenticated
	 * (pending or verifying HANDSHAKE_INIT) at once. Sockets past the cap are
	 * closed with 1013 before any ML-DSA-87 verification runs, so a flood of
	 * unauthenticated connections cannot queue unbounded signature work.
	 * Default 64.
	 */
	maxPendingHandshakes?: number;
	/**
	 * Resolves once `wsTransport` can take peers. A verified handshake waits for
	 * it before replying, so a peer that connects while the host is still
	 * starting is activated late instead of hitting an unwired transport. The
	 * handshake timeout still applies. Omit when `wsTransport` is ready at once.
	 */
	transportReady?: Promise<void>;
	logger?: Logger;
	idleTimeout?: number; // seconds, default 120
	backpressureLimit?: number; // bytes, default 2097152 (2MB)
}

/**
 * Create WebSocket handlers and upgrade logic for the sync server.
 * Binds keyManager at creation time, so handleUpgrade(req, server)
 * can be called without additional parameters.
 */
export function createWsHandlers(config: WsServerConfig): {
	websocket: WebSocketHandler<WsConnectionData>;
	handleUpgrade: (req: Request, server: Server<WsConnectionData>) => Promise<Response | undefined>;
} {
	const {
		connectionManager,
		keyManager,
		logger,
		idleTimeout = 120,
		backpressureLimit = 2097152,
	} = config;
	const sendFailureWarnings = new Map<string, number>();
	const SEND_FAILURE_WARNING_INTERVAL_MS = 60_000;
	const sendRetryMs = config.sendRetryMs ?? 1_000;
	// A send that throws queued nothing, so Bun never fires drain() for it; this
	// per-connection timer is the hub's own way back out of "pressured" (#305).
	const sendRetryTimers = new Map<
		ServerWebSocket<WsConnectionData>,
		ReturnType<typeof setTimeout>
	>();

	const clearSendRetry = (ws: ServerWebSocket<WsConnectionData>): void => {
		const timer = sendRetryTimers.get(ws);
		if (timer !== undefined) {
			clearTimeout(timer);
			sendRetryTimers.delete(ws);
		}
	};

	/**
	 * The socket accepts writes again: ship latency-sensitive spool work first
	 * (a "writable" drain overrides an armed spool backoff), then resume the
	 * bulk streams a refused send paused (#596 follow-up).
	 */
	const resumeWrites = (ws: ServerWebSocket<WsConnectionData>): void => {
		clearSendRetry(ws);
		ws.data.sendState = "ready";
		if (config.wsTransport) {
			config.wsTransport.drainDurableWorkSpool(ws.data.siteId, "writable");
			config.wsTransport.continueSnapshotSeed(ws.data.siteId);
			config.wsTransport.continueRowPull(ws.data.siteId);
			config.wsTransport.continueConsistencyStream(ws.data.siteId);
			// A changelog push refused while pressured left an ordered gap after
			// last_sent; re-drain it now that the socket accepts writes (#305).
			config.wsTransport.resumeChangelogDrain?.(ws.data.siteId);
		}
	};

	const scheduleSendRetry = (ws: ServerWebSocket<WsConnectionData>): void => {
		if (sendRetryTimers.has(ws)) return;
		const timer = setTimeout(() => {
			sendRetryTimers.delete(ws);
			// A replaced or closed connection must not resume on the stale socket.
			if (connectionManager.get(ws.data.siteId) !== ws) return;
			// Do not flip sendState back to "ready" while Bun's write buffer is
			// still at/over backpressureLimit: calling ws.send() in that state
			// returns 0 (dropped), not -1. Stay pressured and re-check later.
			if (
				typeof ws.getBufferedAmount === "function" &&
				ws.getBufferedAmount() >= backpressureLimit
			) {
				scheduleSendRetry(ws);
				return;
			}
			resumeWrites(ws);
		}, sendRetryMs);
		(timer as { unref?: () => void }).unref?.();
		sendRetryTimers.set(ws, timer);
	};

	const handleUpgrade = async (
		req: Request,
		server: Server<WsConnectionData>,
	): Promise<Response | undefined> => {
		// Authentication happens in-band (HANDSHAKE_INIT) after the upgrade.
		const params = new URL(req.url).searchParams;
		const pending: WsConnectionData = {
			siteId: "",
			symmetricKey: new Uint8Array(0),
			fingerprint: "",
			sendState: "ready",
			phase: "pending",
			offerRecovery: params.get(RECOVERY_UPGRADE_PARAM) === RECOVERY_CAPABILITY,
			offerRecoveryNotice: params.get(RECOVERY_NOTICE_UPGRADE_PARAM) === RECOVERY_NOTICE_CAPABILITY,
			offerRecoveryPages:
				params.get(RECOVERY_PAGE_UPGRADE_PARAM) === RECOVERY_PAGE_CAPABILITY &&
				config.wsTransport?.supportsRecoveryPages?.(),
			offerRecoveryProof:
				params.get(RECOVERY_PROOF_UPGRADE_PARAM) === RECOVERY_PROOF_CAPABILITY &&
				config.wsTransport?.supportsRecoveryProof?.(),
		};
		if (!server.upgrade(req, { data: pending })) {
			logger?.warn("WS upgrade failed to upgrade connection");
			return new Response("WebSocket upgrade failed", { status: 500 });
		}
		return undefined;
	};

	const handshakeTimeoutMs = config.handshakeTimeoutMs ?? 20_000;
	const maxPendingHandshakes = config.maxPendingHandshakes ?? 64;
	const replayCache = new HandshakeReplayCache();
	/** Unauthenticated sockets counted against `maxPendingHandshakes`. */
	const pendingSockets = new Set<ServerWebSocket<WsConnectionData>>();
	const handshakeTimers = new Map<
		ServerWebSocket<WsConnectionData>,
		ReturnType<typeof setTimeout>
	>();
	const closedSockets = new WeakSet<ServerWebSocket<WsConnectionData>>();
	const pendingRecovery = new WeakMap<
		ServerWebSocket<WsConnectionData>,
		{
			credentialsStillCurrent: () => boolean;
			capability: RecoveryCapability;
		}
	>();

	const clearHandshakeTimer = (ws: ServerWebSocket<WsConnectionData>): void => {
		const timer = handshakeTimers.get(ws);
		if (timer !== undefined) {
			clearTimeout(timer);
			handshakeTimers.delete(ws);
		}
	};

	const isAuthenticated = (ws: ServerWebSocket<WsConnectionData>): boolean =>
		ws.data.phase === "authenticated";

	/**
	 * Verify HANDSHAKE_INIT on a pending socket. The socket touches the
	 * connection manager only after verification, so an unauthenticated client
	 * can never evict a live spoke.
	 */
	const runHandshake = async (
		ws: ServerWebSocket<WsConnectionData>,
		frame: Uint8Array,
	): Promise<void> => {
		ws.data.phase = "handshaking";
		const result = await acceptHandshakeInit(frame, {
			keyManager,
			hubSiteId: keyManager.getLocalSiteId(),
			replayCache,
			offerRecovery: ws.data.offerRecovery,
			offerRecoveryNotice: ws.data.offerRecoveryNotice,
			offerRecoveryPages: ws.data.offerRecoveryPages,
			offerRecoveryProof: ws.data.offerRecoveryProof,
		});
		if (closedSockets.has(ws)) return;
		if (!result.ok) {
			logger?.warn("WS handshake rejected", {
				error: result.error.code,
				message: result.error.message,
			});
			clearHandshakeTimer(ws);
			ws.close(closeCodeFor(result.error), "Handshake rejected");
			return;
		}
		if (config.transportReady) {
			await config.transportReady;
			if (closedSockets.has(ws)) return;
		}
		const { peerSiteId, fingerprint, sessionKey, responseFrame, peerSpki, psk } = result.value;
		// Verification yields. Do not activate a handshake using superseded credentials.
		const credentialsStillCurrent = () =>
			keyManager.getPeerSigningKey(peerSiteId) === peerSpki &&
			keyManager.getPsk(peerSiteId) === psk;
		if (!credentialsStillCurrent()) {
			ws.close(HandshakeCloseCode.UNAUTHORIZED, "Peer credentials changed");
			return;
		}
		ws.data.siteId = peerSiteId;
		ws.data.fingerprint = fingerprint;
		ws.data.symmetricKey = sessionKey;
		if (result.value.recoveryCapability) {
			pendingRecovery.set(ws, {
				credentialsStillCurrent,
				capability: result.value.recoveryCapability,
			});
			ws.data.phase = "awaiting-finish";
			ws.send(responseFrame, true);
			return;
		}
		// The response must precede every encrypted frame activatePeer() triggers.
		ws.send(responseFrame, true);
		finishHandshake(ws);
	};

	const finishHandshake = (
		ws: ServerWebSocket<WsConnectionData>,
		recovery?: { credentialsStillCurrent: () => boolean; capability: RecoveryCapability },
	) => {
		clearHandshakeTimer(ws);
		pendingSockets.delete(ws);
		pendingRecovery.delete(ws);
		ws.data.phase = "authenticated";
		logger?.debug("WS handshake authenticated", {
			siteId: ws.data.siteId,
			fingerprint: ws.data.fingerprint,
		});
		activatePeer(ws, recovery);
	};

	const activatePeer = (
		ws: ServerWebSocket<WsConnectionData>,
		recovery?: { credentialsStillCurrent: () => boolean; capability: RecoveryCapability },
	): void => {
		connectionManager.add(ws.data.siteId, ws);

		// Wire up WsTransport peer
		if (config.wsTransport) {
			const sendFrame = (frame: Uint8Array): boolean => {
				if ((ws.readyState ?? 1) >= 2 || ws.data.sendState === "pressured") {
					return false;
				}
				try {
					const result = ws.send(frame, true);
					// result >= 1: success
					// result -1: backpressure, set pressured state and return false
					// result 0: socket closed, close and return false
					if (result >= 1) {
						return true;
					}
					if (result === -1) {
						// Data was queued — report success so the caller advances
						// its cursor. Mark pressured so the NEXT send waits for drain.
						// Bun is not guaranteed to fire drain() for this socket, so arm
						// the deduplicated retry as a bounded fallback (#376). The
						// queued frame is never re-sent: the retry only resumes streams.
						ws.data.sendState = "pressured";
						scheduleSendRetry(ws);
						return true;
					}
					// result === 0: in Bun, ServerWebSocket.send() returns 0 both when
					// the socket is closed AND when the frame was dropped because
					// bufferedAmount >= backpressureLimit. Distinguish them via
					// readyState (1 = OPEN) so a slow WAN link does not trigger a 1011
					// close-and-reconnect storm.
					if (ws.readyState === 1) {
						const now = Date.now();
						const lastWarningAt = sendFailureWarnings.get(ws.data.siteId) ?? 0;
						if (now - lastWarningAt >= SEND_FAILURE_WARNING_INTERVAL_MS) {
							sendFailureWarnings.set(ws.data.siteId, now);
							logger?.warn("WS send dropped under backpressure (returned 0 while open)", {
								siteId: ws.data.siteId,
								frameSize: frame.length,
								bufferedAmount: ws.getBufferedAmount?.(),
								backpressureLimit,
							});
						}
						ws.data.sendState = "pressured";
						scheduleSendRetry(ws);
						return false;
					}
					logger?.warn("WS send returned 0 (socket closed)", {
						siteId: ws.data.siteId,
						frameSize: frame.length,
						sendState: ws.data.sendState,
					});
					ws.close(1011, "Internal server error");
					return false;
				} catch {
					const now = Date.now();
					const lastWarningAt = sendFailureWarnings.get(ws.data.siteId) ?? 0;
					if (now - lastWarningAt >= SEND_FAILURE_WARNING_INTERVAL_MS) {
						sendFailureWarnings.set(ws.data.siteId, now);
						logger?.warn("WS send threw", {
							peer_site_id: ws.data.siteId,
							frame_size: frame.length,
						});
					}
					// Nothing was queued, so drain() will never fire for this
					// refusal. Hold further sends and retry on our own timer.
					ws.data.sendState = "pressured";
					scheduleSendRetry(ws);
					return false;
				}
			};

			const ping = (): void => {
				ws.ping();
			};
			config.wsTransport.addPeer(
				ws.data.siteId,
				sendFrame,
				ws.data.symmetricKey,
				ping,
				ws.data.siteId,
			);
			if (recovery)
				config.wsTransport.recordRecoveryCapability?.(
					ws.data.siteId,
					recovery.credentialsStillCurrent,
					recovery.capability,
				);

			// Register the cursor before replay. A new spoke pulls materialized
			// rows separately to cover history that was already pruned.
			config.wsTransport.seedNewPeer(ws.data.siteId);

			config.wsTransport.drainChangelog(ws.data.siteId, { reconnect: true });
			config.wsTransport.drainDurableWorkSpool(ws.data.siteId, "reconnect");
		}
	};

	const websocket: WebSocketHandler<WsConnectionData> = {
		open(ws) {
			logger?.debug("WS connection opened", { siteId: ws.data.siteId });
			if (isAuthenticated(ws)) {
				activatePeer(ws);
				return;
			}
			if (pendingSockets.size >= maxPendingHandshakes) {
				logger?.warn("WS pending handshake cap reached, rejecting socket", {
					maxPendingHandshakes,
				});
				ws.close(HandshakeCloseCode.TRY_AGAIN_LATER, "Too many pending handshakes");
				return;
			}
			pendingSockets.add(ws);
			if (handshakeTimeoutMs > 0) {
				const timer = setTimeout(() => {
					handshakeTimers.delete(ws);
					if (isAuthenticated(ws) || closedSockets.has(ws)) return;
					logger?.warn("WS handshake timed out", { timeoutMs: handshakeTimeoutMs });
					ws.close(HandshakeCloseCode.TIMEOUT, "Handshake timeout");
				}, handshakeTimeoutMs);
				(timer as { unref?: () => void }).unref?.();
				handshakeTimers.set(ws, timer);
			}
		},

		message(ws, message) {
			if (!isAuthenticated(ws)) {
				if (ws.data.phase === "awaiting-finish") {
					if (closedSockets.has(ws) || (ws.readyState ?? 1) >= 2) return;
					const recovery = pendingRecovery.get(ws);
					const decoded =
						typeof message !== "string" && message[0] === WsMessageType.HANDSHAKE_FINISH
							? decodeFrame(message, ws.data.symmetricKey)
							: null;
					if (
						!decoded?.ok ||
						decoded.value.type !== WsMessageType.HANDSHAKE_FINISH ||
						decoded.value.payload.capability !== recovery?.capability ||
						!recovery.credentialsStillCurrent()
					) {
						ws.close(HandshakeCloseCode.UNAUTHORIZED, "Recovery capability confirmation required");
						return;
					}
					try {
						finishHandshake(ws, recovery);
					} catch (error) {
						logger?.error("WS handshake activation failed", { error });
						ws.close(1011, "Internal server error");
					}
					return;
				}
				const first = typeof message === "string" ? undefined : (message as Uint8Array)[0];
				if (ws.data.phase !== "pending" || first !== WsMessageType.HANDSHAKE_INIT) {
					logger?.warn("WS frame before handshake completed, closing connection");
					clearHandshakeTimer(ws);
					ws.close(HandshakeCloseCode.UNAUTHORIZED, "Handshake required");
					return;
				}
				void runHandshake(ws, new Uint8Array(message as Uint8Array)).catch((error) => {
					logger?.error("WS handshake failed", {
						error: error instanceof Error ? error.message : String(error),
					});
					if (!closedSockets.has(ws)) ws.close(HandshakeCloseCode.UNAUTHORIZED, "Handshake failed");
				});
				return;
			}
			// Only the current authenticated socket owns this peer's streams.
			if ((ws.readyState ?? 1) >= 2 || connectionManager.get(ws.data.siteId) !== ws) return;

			// Validate binary frame (reject text messages with close code 1003)
			if (typeof message === "string") {
				logger?.warn("WS received text message, closing connection", {
					siteId: ws.data.siteId,
				});
				ws.close(1003, "Text frames not supported");
				return;
			}

			// Message is Uint8Array (Buffer is a subclass)
			const frame = message as Uint8Array;
			logger?.debug("WS received binary frame", {
				siteId: ws.data.siteId,
				size: frame.length,
			});

			// #253 spool-wedge canary: one info per spool-family raw frame BEFORE decodeFrame,
			// so a frame that reaches the hub's message() handler is logged even if decode
			// later fails. frame[0] is the PLAINTEXT type byte (encodeFrame offset 0). Only
			// spool-family (SPOOL_TRANSFER / SPOOL_TRANSFER_ACK) is logged — changelog is
			// high-volume. Silence here for a spoke-logged sent=true frame means the bytes
			// never reached this handler (wire/proxy drop or a write into a different socket).
			if (isSpoolFrameByte(frame[0])) {
				logger?.info("WsServer spool frame received", {
					siteId: ws.data.siteId,
					frameTypeByte: frame[0],
					frameBytes: frame.length,
				});
			}

			// Page replies are hub-to-spoke only; never decode a bulk frame here.
			if (frame[0] === WsMessageType.RECOVERY_PAGE_REPLY) return;
			// Decode frame
			const decodeResult = decodeFrame(frame, ws.data.symmetricKey);

			// #253 spool-wedge canary #2: for spool-family frames only, one info naming
			// the decode outcome BEFORE the !ok gate below — proves whether decode
			// succeeds, what type it yields, and whether a transport is wired to receive
			// it. Silence of this line for a received spool frame means decodeFrame threw
			// or returned without reaching here; a decoded type that matches no dispatch
			// branch is caught by the fell-off-chain warn below.
			if (isSpoolFrameByte(frame[0])) {
				logger?.info("WsServer spool decode outcome", {
					siteId: ws.data.siteId,
					ok: decodeResult.ok,
					decodedType: decodeResult.ok ? decodeResult.value.type : null,
					error: decodeResult.ok ? null : decodeResult.error,
					hasWsTransport: Boolean(config.wsTransport),
				});
			}
			if (!decodeResult.ok) {
				logger?.warn("WS frame decode failed", {
					siteId: ws.data.siteId,
					error: decodeResult.error,
					frameTypeByte: frame[0],
					frameSize: frame.length,
				});
				return;
			}

			const decodedFrame = decodeResult.value;

			// Dispatch failures indicate a local storage/reducer/invariant problem, not
			// malformed peer input. Close to stop further mutation on this connection.
			if (config.wsTransport) {
				try {
					if (decodedFrame.type === WsMessageType.RECOVERY_PAGE_REQUEST) {
						const peer = ws.data.siteId;
						config.wsTransport.handleRecoveryPageRequest?.(peer, decodedFrame.payload, (abort) =>
							keyManager.onPeerCredentialsChanged(peer, abort),
						);
					} else if (decodedFrame.type === WsMessageType.RECOVERY_PROOF) {
						const { payload } = decodedFrame;
						if (payload.kind === "verify" || payload.kind === "accept") {
							const peer = ws.data.siteId;
							config.wsTransport.handleRecoveryProof?.(peer, payload, (abort) =>
								keyManager.onPeerCredentialsChanged(peer, abort),
							);
						}
					} else if (decodedFrame.type === WsMessageType.CHANGELOG_PUSH) {
						config.wsTransport.handleChangelogPush(ws.data.siteId, decodedFrame.payload);
					} else if (decodedFrame.type === WsMessageType.CHANGELOG_ACK) {
						config.wsTransport.handleChangelogAck(ws.data.siteId, decodedFrame.payload);
					} else if (decodedFrame.type === WsMessageType.RELAY_SEND) {
						config.wsTransport.handleRelaySend(
							ws.data.siteId,
							decodedFrame.payload as RelaySendPayload,
						);
					} else if (decodedFrame.type === WsMessageType.RELAY_DELIVER) {
						logger?.warn("WS received relay_deliver from spoke (unexpected)", {
							siteId: ws.data.siteId,
						});
					} else if (decodedFrame.type === WsMessageType.RELAY_ACK) {
						config.wsTransport.handleRelayAck(
							ws.data.siteId,
							decodedFrame.payload as RelayAckPayload,
						);
					} else if (decodedFrame.type === WsMessageType.SNAPSHOT_ACK) {
						config.wsTransport.handleSnapshotAck(ws.data.siteId, decodedFrame.payload);
					} else if (decodedFrame.type === WsMessageType.RESEED_REQUEST) {
						config.wsTransport.handleReseedRequest(ws.data.siteId, decodedFrame.payload);
					} else if (decodedFrame.type === WsMessageType.CONSISTENCY_REQUEST) {
						config.wsTransport.handleConsistencyRequest(ws.data.siteId, decodedFrame.payload);
					} else if (decodedFrame.type === WsMessageType.SYNC_STREAM_CANCEL) {
						config.wsTransport.handleSyncStreamCancel?.(ws.data.siteId, decodedFrame.payload);
					} else if (decodedFrame.type === WsMessageType.ROW_PULL_REQUEST) {
						config.wsTransport.handleRowPullRequest(ws.data.siteId, decodedFrame.payload);
					} else if (decodedFrame.type === WsMessageType.ROW_PULL_ACK) {
						config.wsTransport.handleRowPullAck(ws.data.siteId, decodedFrame.payload);
					} else if (decodedFrame.type === WsMessageType.SPOOL_TRANSFER) {
						config.wsTransport.handleSpoolTransfer(
							ws.data.siteId,
							decodedFrame.payload as SpoolTransferPayload,
							// Hub receiving on an authenticated inbound spoke connection: the
							// frame sender is provably first-hop (spokes never forward), so a
							// MISSING source_site may be backfilled with it (#253).
							true,
						);
					} else if (decodedFrame.type === WsMessageType.SPOOL_TRANSFER_ACK) {
						config.wsTransport.handleSpoolTransferAck(
							ws.data.siteId,
							decodedFrame.payload as SpoolTransferAckPayload,
						);
					} else if (decodedFrame.type === WsMessageType.VAULT_KEY_SYNC) {
						// R-CS29: decodable only under this authenticated session key.
						config.wsTransport.handleVaultKeySync?.(ws.data.siteId, decodedFrame.payload);
					} else if (isSpoolFrameByte(frame[0])) {
						// #253 spool-wedge canary #2: a spool-family raw frame whose decoded
						// type matched NO branch above. Narrowly scoped to spool bytes so the
						// dispatch chain stays behavior-identical for every other frame type
						// (unknown non-spool types still fall through with no side effect).
						logger?.warn("WsServer spool frame fell off dispatch chain", {
							siteId: ws.data.siteId,
							decodedType: decodedFrame.type,
							frameTypeByte: frame[0],
						});
					}
				} catch (error) {
					logger?.error("WS transport frame dispatch failed", {
						peer_site_id: ws.data.siteId,
						frame_type: WsMessageType[decodedFrame.type],
						error_class: error instanceof Error ? error.constructor.name : "NonError",
					});
					ws.close(1011, "Internal server error");
				}
			}
		},

		close(ws, code, reason) {
			logger?.info("WS connection closed", {
				siteId: ws.data.siteId,
				code,
				reason,
			});

			closedSockets.add(ws);
			pendingSockets.delete(ws);
			clearHandshakeTimer(ws);
			clearSendRetry(ws);
			// A socket that never authenticated was never registered.
			if (!isAuthenticated(ws) || connectionManager.get(ws.data.siteId) !== ws) return;
			if (code === HandshakeCloseCode.PSK_MISMATCH) {
				logger?.warn("WS spoke rejected key confirmation (pre-shared key mismatch)", {
					siteId: ws.data.siteId,
				});
			}

			if (config.wsTransport) {
				config.wsTransport.removePeer(ws.data.siteId);
			}

			connectionManager.remove(ws.data.siteId);
		},

		drain(ws) {
			if (connectionManager.get(ws.data.siteId) === ws) resumeWrites(ws);
		},

		idleTimeout,
		backpressureLimit,
	};

	return {
		websocket,
		handleUpgrade,
	};
}

/**
 * Local type approximations for Bun WebSocket types.
 * We cannot import these directly from Bun (they are not exported in the public API),
 * so we define local types that match the API contract used in this module.
 * These are sufficient for the WebSocket handler lifecycle and frame dispatch.
 */
type ServerWebSocket<T = unknown> = {
	send(data: string | Uint8Array, binary?: boolean): number;
	close(code?: number, reason?: string): void;
	ping(data?: string | Uint8Array): number;
	getBufferedAmount?(): number;
	readyState?: number;
	data: T;
};

type Server<T = unknown> = {
	upgrade(request: Request, options: { data: T; headers?: HeadersInit }): boolean;
};

type WebSocketHandler<T = unknown> = {
	open?(ws: ServerWebSocket<T>): void;
	message(ws: ServerWebSocket<T>, message: string | Uint8Array): void;
	close?(ws: ServerWebSocket<T>, code: number, reason: string): void;
	drain?(ws: ServerWebSocket<T>): void;
	idleTimeout?: number;
	backpressureLimit?: number;
};

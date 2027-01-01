import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
	clearSyncRecoveryTransfer,
	clearSyncRecoveryTransferOnReplay,
	listSpokeChangeLogEntriesAfterHlc,
	type RecoveryTransferStatus,
	recordSyncRecoveryTransfer,
} from "@bound/core";
import type { Logger } from "@bound/shared";
import {
	completeHandshake,
	createHandshakeInit,
	HandshakeCloseCode,
	type PendingClientHandshake,
} from "./handshake.js";
import type { KeyManager } from "./key-manager.js";
import { DEFAULT_PARTIAL_WEDGE_THRESHOLD, PartialWedgeDetector } from "./partial-wedge.js";
import { getPeerCursor, incrementSyncErrors, resetSyncErrors } from "./peer-cursor.js";
import {
	RECOVERY_CAPABILITY,
	RECOVERY_NOTICE_CAPABILITY,
	RECOVERY_NOTICE_UPGRADE_PARAM,
	RECOVERY_PAGE_CAPABILITY,
	RECOVERY_PAGE_UPGRADE_PARAM,
	RECOVERY_PROOF_CAPABILITY,
	RECOVERY_PROOF_UPGRADE_PARAM,
	RECOVERY_UPGRADE_PARAM,
} from "./recovery-capability.js";
import { startRecoveryEpisode } from "./recovery-episode.js";
import { type RecoveryObligation, sameRecoveryGap } from "./recovery-obligation.js";
import { startRecoveryPageClient } from "./recovery-page-client.js";
import { startRecoveryProofClient } from "./recovery-proof-client.js";
import type { verifyRecoveryState } from "./recovery-verification.js";
import { type HandshakeSpan, startWsHandshake } from "./telemetry.js";
import type {
	RelayAckPayload,
	RelayDeliverPayload,
	SnapshotAckPayload,
	SnapshotBeginPayload,
	SnapshotChunkPayload,
	SnapshotEndPayload,
	SpoolTransferAckPayload,
	SpoolTransferPayload,
} from "./ws-frames.js";
import { decodeFrame, encodeFrame, isSpoolFrameByte, WsMessageType } from "./ws-frames.js";
import { ConsistencyTimeoutError, type WsTransport } from "./ws-transport.js";

/**
 * Dead-but-OPEN socket detector cadence (#253, third leg). Aligned with the 30s
 * durable-work transfer sweep so two consecutive stuck-buffer observations (~60s)
 * force-close and reconnect, BOUNDING the phantom-success window rather than
 * out-racing the sweep's 3-attempt dead-letter cap: the two timers run on
 * independent phases, so a row near the cap when the socket silently dies can still
 * dead-letter before the second observation lands. The reconnect's budgeted
 * auto-redrive leg (reclassifyTransferExhaustedDeadLetters) recovers that residue.
 * Deliberately faster than the 60s receive-liveness cadence, which would only fire
 * at ~120s. See checkDeadButOpenSocket for the full rationale.
 */
const DEAD_SOCKET_CHECK_INTERVAL_MS = 30_000;

// Client WebSockets have no drain event. Poll only while a snapshot ACK is pending.
const SNAPSHOT_ACK_RETRY_MS = 250;
/**
 * Refused-send resume poll (#1031). The client has no `drain` event, so after a
 * refused write the client polls the live buffer, starting here and doubling
 * while the buffer stays over the limit, capped at REFUSED_SEND_RESUME_MAX_MS.
 * Armed only by a refusal and cleared once it fires, so an idle socket keeps no
 * timer. Without it a refused changelog range waited for the liveness tick
 * (up to 60s), draining a post-outage backlog about one buffer per minute.
 */
const REFUSED_SEND_RESUME_INITIAL_MS = 25;
const REFUSED_SEND_RESUME_MAX_MS = 1_000;
/** Latch warnings repeat at most this often; other latches log at debug (#596). */
const PRESSURE_WARNING_INTERVAL_MS = 60_000;
/** A frame failure this soon after opening continues the previous one's backoff. */
const FRAME_FAILURE_WINDOW_MS = 60_000;

export interface WsClientConfig {
	hubUrl: string; // e.g., "https://polaris.karashiiro.moe"
	privateKey: CryptoKey;
	siteId: string;
	keyManager: KeyManager;
	hubSiteId: string;
	wsTransport?: Pick<
		WsTransport,
		| "addPeer"
		| "removePeer"
		| "handleChangelogPush"
		| "handleChangelogAck"
		| "drainChangelog"
		| "resumeChangelogDrain"
		| "handleRelayDeliver"
		| "handleRelayAck"
		| "handleSpoolTransfer"
		| "handleSpoolTransferAck"
		| "drainDurableWorkSpool"
		| "applySnapshotChunk"
		| "applyColumnChunk"
		| "runBackfill"
		| "clearSyncedTables"
		| "handleConsistencyResponse"
		| "handleConsistencyError"
		| "handleRowPullResponse"
	> &
		Partial<
			Pick<
				WsTransport,
				| "handleVaultKeySync"
				| "markCredentialsSnapshotStarted"
				| "markCredentialsSnapshotAcked"
				| "takeSnapshotRowsRejected"
				| "getInboundChangelogHead"
				| "resumeRowPullRequests"
			>
		>;
	logger?: Logger;
	reconnectMaxInterval?: number; // seconds, default 10
	/** Internal/test override; reconnect backfill waits 15s by default. */
	reconnectBackfillDelayMs?: number;
	backpressureLimit?: number; // bytes, default 2097152
	backfillIntervalSeconds?: number; // 0 = disabled, default 300
	/** Receive-side liveness timeout in ms. If no frame is received from the
	 *  hub within this window, the connection is torn down and reconnected.
	 *  0 = disabled, default 300000 (5 min). The hub heartbeat writes every
	 *  ~2 min, so 5 min of silence means 2+ missed cycles = stuck drain. */
	receiveTimeoutMs?: number;
	/** Handshake deadline in ms. A socket that reaches neither `open`, `close`,
	 *  nor a pre-open `error` within this window is torn down and reconnected.
	 *  Without it a half-open CONNECTING socket latches the client dark forever:
	 *  the paths that re-arm the reconnect timer are `handleClose()`,
	 *  `handleError()` before open, and `connect()`'s synchronous catch, and a
	 *  stalled upgrade reaches none of them.
	 *  0 = disabled, default 20000 (20s). */
	handshakeTimeoutMs?: number;
	/** Partial-wedge detection (#377): consecutive periodic consistency passes
	 *  that find remote drift while the hub's `sync_state.last_received` stays
	 *  put before the client cycles its socket via `forceReconnect`. Requires
	 *  `db`. 0 = disabled, default 3. */
	partialWedgeThreshold?: number;
	/** Local DB, used to record handshake failures on `sync_state.sync_errors`
	 *  so `clusterinfo` / the web UI stop reporting a clean mesh over a dark link. */
	db?: Database;
	/** If true, sends RESEED_REQUEST to the hub after connecting. */
	reseed?: boolean;
	recoveryPages?: boolean;
	/** Only launchers that dispatch the recovery subprocess may enable proof. */
	verifyRecovery?: typeof verifyRecoveryState;
	/** Internal clock injection shared by the recovery driver and page requests. */
	recoveryClock?: Pick<Parameters<typeof startRecoveryEpisode>[0], "now" | "schedule">;
}

/**
 * WsSyncClient manages a persistent WebSocket connection from spoke to hub.
 * Handles authenticated connection establishment, exponential backoff reconnection,
 * and backpressure tracking via bufferedAmount.
 */
export class WsSyncClient {
	private ws: WebSocket | null = null;
	private symmetricKey: Uint8Array | null = null;
	private recoveryNoticesNegotiated = false;
	private recoveryGap: RecoveryObligation | null = null;
	private recoveryPageCredentials?: () => boolean;
	private unwatchRecoveryPageCredentials?: () => void;
	private recoveryPageClient?: ReturnType<typeof startRecoveryPageClient>;
	private recoveryPageStatus: RecoveryTransferStatus | null = null;
	private recoveryProofNegotiated = false;
	private recoveryProofClient?: ReturnType<typeof startRecoveryProofClient>;
	private recoveryProofWork = new Set<Promise<void>>();
	private recoveryEpisode?: ReturnType<typeof startRecoveryEpisode>;
	private sendState: "ready" | "pressured" = "ready";
	private failedSendSocket: WebSocket | null = null;
	private reconnectInterval = 1;
	private reconnectTimer: Timer | null = null;
	private backfillTimer: Timer | null = null;
	private reconnectBackfillTimer: Timer | null = null;
	private hasOpenedOnce = false;
	private connectionHealthy = false;
	/** Backoff kept across sockets that each die on a frame this host cannot store (#933). */
	private frameFailureInterval = 1;
	private openedAt = 0;
	private stopped = false;
	/** Set by forceReconnect() while the current socket closes: the next
	 *  scheduleReconnect() dials immediately instead of waiting out backoff. */
	private forceReconnectPending = false;
	/** True between connect() entry and the socket being assigned (or failing),
	 *  so forceReconnect() cannot start a second dial during signing. */
	private connectInFlight = false;
	private readonly wedgeDetector: PartialWedgeDetector | null;

	/** Stable per-WsSyncClient identity (#253 spool-wedge canary). 8 hex chars minted
	 *  once at construction so every log this instance emits can be tied back to a
	 *  single object — distinguishing frames written into THIS live socket from ones
	 *  written into a stale closure bound to a superseded instance. Passed as the
	 *  peer's ownerId at addPeer time so "WsTransport spool send" names the instance. */
	readonly instanceId: string = randomBytes(4).toString("hex");
	/** Incremented at the top of every handleOpen (#253). A given instanceId can open
	 *  more than one socket over its lifetime (reconnects); the generation disambiguates
	 *  which physical socket a spool write entered. */
	private socketGeneration = 0;

	/** Snapshot seeding state (spoke-side): tracks the current snapshot_hlc. */
	private snapshotHlc: string | null = null;
	private pendingSnapshotAck: Uint8Array | null = null;
	private snapshotAckRetryTimer: Timer | null = null;
	/** Count of rows applied during the current snapshot session. */
	private snapshotRowCount = 0;
	/** Guard: only send RESEED_REQUEST once per WsSyncClient lifetime.
	 *  Prevents duplicate snapshots on every reconnection. */
	private reseedSent = false;

	/** Receive-side liveness: last wall-clock time we got a frame from the hub.
	 *  If this goes stale, the changelog drain from hub→spoke is stuck even
	 *  though the TCP connection (kept alive by pings) looks fine. */
	private lastReceivedAt = 0;
	private livenessTimer: Timer | null = null;
	/** Dedicated dead-socket detector timer (#253, third leg). Runs on its own
	 *  30s cadence — see checkDeadButOpenSocket for why it is NOT folded into the
	 *  60s receive-liveness cadence (its ~60s detection BOUNDS the phantom-success
	 *  window against the 30s transfer sweep's 3-attempt dead-letter cap; it does not
	 *  provably out-race it, so the budgeted reconnect auto-redrive recovers the
	 *  residue). */
	private deadSocketTimer: Timer | null = null;
	/** Pending refused-send resume poll (#1031); null when nothing was refused. */
	private refusedSendResumeTimer: Timer | null = null;
	private refusedSendResumeDelayMs = REFUSED_SEND_RESUME_INITIAL_MS;
	/** When the last pressure-latch warning was logged (#596 rate limit). */
	private lastPressureWarningAt: number | null = null;

	/** Dead-but-OPEN detection (#253, third leg): the bufferedAmount seen at the
	 *  previous dead-socket check while the socket was OPEN and sendState ready. A
	 *  buffer that is non-zero and non-decreasing across two consecutive checks means
	 *  frames are parked in a socket that claims OPEN but never flushes — force-close
	 *  so the reconnect path re-establishes a live channel. null = no prior sample. */
	private lastStuckBufferedAmount: number | null = null;

	/** Handshake deadline: armed when a socket is created, cleared on the first
	 *  `open`, `close`, or pre-open `error`. If it fires, the socket reached none
	 *  of them — a half-open CONNECTING zombie that no other path will ever reconnect. */
	private handshakeTimer: Timer | null = null;
	private handshakeSpan: HandshakeSpan | null = null;
	/** Handshake suites: the signed INIT awaiting the hub's HANDSHAKE_RESPONSE. */
	private pendingHandshake: PendingClientHandshake | null = null;
	/** Frames that arrived while the HANDSHAKE_RESPONSE was still verifying. */
	private handshakeBacklog: Uint8Array[] | null = null;
	private lastHandshakeErrorReason: string | null = null;
	/** Sockets abandonHandshakeSocket() already counted and retried. Their
	 *  handlers are detached, but a close event captured before detachment must
	 *  still not re-run teardown, double-count the attempt, or reschedule. */
	private abandonedSockets = new WeakSet<WebSocket>();

	onMessage: ((data: Uint8Array) => void) | null = null;
	onConnected: (() => void) | null = null;
	onDisconnected: (() => void) | null = null;

	constructor(private config: WsClientConfig) {
		const threshold = config.partialWedgeThreshold ?? DEFAULT_PARTIAL_WEDGE_THRESHOLD;
		this.wedgeDetector = threshold > 0 ? new PartialWedgeDetector(threshold) : null;
	}

	/**
	 * Establish a WebSocket connection to the hub. The upgrade carries no auth
	 * headers; once open the client sends HANDSHAKE_INIT and authenticates
	 * in-band with the booted suite's identity key.
	 */
	async connect(): Promise<void> {
		if (this.stopped) {
			this.config.logger?.debug("WsSyncClient: connect() called while stopped, ignoring");
			return;
		}

		this.handshakeSpan?.complete("error", new Error("superseded handshake"));
		this.handshakeSpan = startWsHandshake({ peer: this.config.hubSiteId });
		this.connectInFlight = true;
		try {
			const { wsUrl } = this.deriveWsUrl(this.config.hubUrl);
			const suite = this.config.keyManager.suite;
			this.clearPendingSnapshotAck();
			this.symmetricKey = null;
			this.recoveryNoticesNegotiated = false;
			this.resetRecoveryPages();
			this.handshakeBacklog = null;
			const pending = await createHandshakeInit(
				suite,
				this.config.siteId,
				this.config.hubSiteId,
				this.config.privateKey,
			);
			this.pendingHandshake = pending;
			const dialUrl = new URL(wsUrl);
			dialUrl.searchParams.set(RECOVERY_UPGRADE_PARAM, RECOVERY_CAPABILITY);
			dialUrl.searchParams.set(RECOVERY_NOTICE_UPGRADE_PARAM, RECOVERY_NOTICE_CAPABILITY);
			dialUrl.searchParams.delete(RECOVERY_PAGE_UPGRADE_PARAM);
			dialUrl.searchParams.delete(RECOVERY_PROOF_UPGRADE_PARAM);
			if (this.config.recoveryPages && this.config.db && !this.config.reseed) {
				dialUrl.searchParams.set(RECOVERY_PAGE_UPGRADE_PARAM, RECOVERY_PAGE_CAPABILITY);
				if (this.config.verifyRecovery)
					dialUrl.searchParams.set(RECOVERY_PROOF_UPGRADE_PARAM, RECOVERY_PROOF_CAPABILITY);
			}
			const ws = new WebSocket(dialUrl.toString());
			this.ws = ws;
			this.handshakeSpan?.phase("upgrade");
			ws.binaryType = "nodebuffer" as BinaryType;
			ws.onopen = () => {
				if (this.ws !== ws) return;
				this.handshakeSpan?.phase("protocol");
				ws.send(pending.frame);
			};
			ws.onmessage = (event) => {
				this.receive(ws, () => this.handleMessage(event));
			};
			ws.onclose = (event) => this.handleClose(event, ws);
			ws.onerror = (event) => this.handleError(event, ws);
			this.startHandshakeTimer();
		} catch (error) {
			this.config.logger?.error("WsSyncClient: failed to establish connection", {
				error: error instanceof Error ? error.message : String(error),
			});
			this.recordHandshakeFailure(error instanceof Error ? error.message : String(error));
			this.finishHandshake("error", error);
			this.scheduleReconnect();
		} finally {
			this.connectInFlight = false;
		}
	}

	private finishHandshake(
		outcome: "success" | "timeout" | "error" | "close",
		error?: unknown,
		attributes?: Record<string, string | number | boolean>,
	): void {
		this.handshakeSpan?.complete(outcome, error, attributes);
		this.handshakeSpan = null;
	}

	/**
	 * Send a binary frame to the hub.
	 * Returns false if not connected or backpressured, true otherwise.
	 */
	send(frame: Uint8Array): boolean {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			return false;
		}

		// Backpressure gate. The client has no `drain` event (unlike the server side,
		// which resets sendState from Bun's drain(ws) — see ws-server.ts), so the latch
		// must be ADVISORY: re-poll the live buffer on every send. If it is over the
		// limit, latch pressured and refuse; if it has fallen back to/under the limit,
		// clear a stale latch and proceed. Without this re-poll a single blip set
		// sendState="pressured" until the next reconnect, silently refusing every
		// SPOOL_TRANSFER forever (#253 incident).
		const limit = this.config.backpressureLimit ?? 2097152;
		if (this.ws.bufferedAmount > limit) {
			if (this.sendState !== "pressured") {
				this.sendState = "pressured";
				const now = Date.now();
				const warn =
					this.lastPressureWarningAt === null ||
					now - this.lastPressureWarningAt >= PRESSURE_WARNING_INTERVAL_MS;
				if (warn) this.lastPressureWarningAt = now;
				const log = warn ? this.config.logger?.warn : this.config.logger?.debug;
				log?.call(this.config.logger, "WsSyncClient: send backpressured — latching pressured", {
					peerSiteId: this.config.hubSiteId,
					bufferedAmount: this.ws.bufferedAmount,
					backpressureLimit: limit,
				});
			}
			this.armRefusedSendResume();
			return false;
		}
		if (this.sendState === "pressured") {
			// The buffer drained below the limit without a reconnect — clear the latch.
			this.sendState = "ready";
			this.config.logger?.debug("WsSyncClient: backpressure cleared — pressured→ready", {
				peerSiteId: this.config.hubSiteId,
				bufferedAmount: this.ws.bufferedAmount,
				backpressureLimit: limit,
			});
		}

		try {
			// Convert Uint8Array to Buffer for compatibility
			const buffer = Buffer.from(frame);
			// Bun's CLIENT WebSocket has no per-frame delivery signal: send() does not
			// throw and returns undefined whether the frame flushed synchronously or was
			// queued into bufferedAmount for later transmission — and a queued frame on a
			// HEALTHY socket (slow WAN, TLS buffering, a kernel that can't synchronously
			// accept the write) still genuinely delivers. So a queued-but-not-thrown write
			// MUST report success: treating a single-send bufferedAmount delta as a refusal
			// livelocks the spool (every transfer that briefly queues rolls its row back to
			// pending and invalidates the generation token, so no row ever holds a
			// transferring token long enough for its ack to retire it). A socket that is
			// OPEN per readyState but dead over TCP is caught out-of-band by
			// checkDeadButOpenSocket on its own dead-socket cadence (buffer non-decreasing
			// across two ticks → force-close → reconnect → re-drain), not per frame here.
			// #253 spool-wedge canary: one info per spool-family write (SPOOL_TRANSFER /
			// SPOOL_TRANSFER_ACK, ~2/min at production cadence — no spam). Binds the frame
			// to THIS instance's live socket (instanceId + socketGeneration) and captures
			// bufferedAmount across the send so a frame parked in the buffer vs. flushed is
			// visible. Non-spool frames (changelog, high-volume) are NOT logged here — the
			// handleOpen instanceId log plus changelog's working ACKs already bind the live
			// socket. frame[0] is the PLAINTEXT type byte written at encodeFrame offset 0.
			const isSpool = isSpoolFrameByte(frame[0]);
			const bufferedBefore = isSpool ? this.ws.bufferedAmount : 0;
			this.ws.send(buffer);
			this.failedSendSocket = null;
			if (isSpool) {
				this.config.logger?.debug("WsSyncClient spool frame write", {
					instanceId: this.instanceId,
					socketGeneration: this.socketGeneration,
					peerSiteId: this.config.hubSiteId,
					frameTypeByte: frame[0],
					frameBytes: frame.length,
					readyState: this.ws.readyState,
					bufferedBefore,
					bufferedAfter: this.ws.bufferedAmount,
				});
			}
			return true;
		} catch (error) {
			const repeated = this.failedSendSocket === this.ws;
			if (!repeated) {
				this.failedSendSocket = this.ws;
				this.config.logger?.error("WsSyncClient: send() failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			// A thrown send never latches `pressured`, but the caller still parked
			// its range; resume it through the same poll.
			this.armRefusedSendResume(repeated);
			return false;
		}
	}

	/**
	 * Proactive backpressure recovery. The client has no `drain` event, so a latched
	 * `pressured` state can outlive the buffer pressure that set it if no organic
	 * write happens to re-poll (the send-path self-heal only fires when something
	 * tries to send). Called from the liveness timer: if the latch is stale (the live
	 * buffer is at/under the limit), flip back to `ready` and re-drive the
	 * durable-work spool toward the hub so parked peer-targeted rows re-send at once
	 * instead of waiting for the next organic write or the 30s transfer sweep.
	 * Mirrors the semantics of the server's drain() handler. A genuinely full buffer
	 * is left latched — the backpressure protection still holds.
	 */
	private recoverFromBackpressure(): boolean {
		if (this.sendState !== "pressured") return false;
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
		const limit = this.config.backpressureLimit ?? 2097152;
		if (this.ws.bufferedAmount > limit) return false; // still genuinely full — keep refusing

		this.sendState = "ready";
		this.config.logger?.debug("WsSyncClient: backpressure recovered — pressured→ready", {
			peerSiteId: this.config.hubSiteId,
			bufferedAmount: this.ws.bufferedAmount,
			backpressureLimit: limit,
		});
		// Re-drive the spool so rows parked while latched re-send now, not on the next
		// organic write or reconnect. "writable" overrides an armed spool backoff, so
		// the spool writes before the changelog re-drain refills the socket (#596).
		this.config.wsTransport?.drainDurableWorkSpool(this.config.hubSiteId, "writable");
		return true;
	}

	/**
	 * Liveness-tick recovery for refused writes. Clears a stale backpressure latch
	 * (re-driving the spool), then — whenever the socket is accepting writes —
	 * gives the spool the first write (overriding an armed backoff) and only then
	 * lets the transport re-drain any changelog range it had refused (#305, #596).
	 * The second leg is unconditional on the latch because a refusal can also come
	 * from a thrown send() that never latched `pressured`; both drains are no-ops
	 * unless the transport has work outstanding.
	 */
	private recoverRefusedSends(): void {
		const drainedSpool = this.recoverFromBackpressure();
		if (this.sendState === "pressured") return;
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
		if (!drainedSpool) {
			this.config.wsTransport?.drainDurableWorkSpool(this.config.hubSiteId, "writable");
		}
		this.config.wsTransport?.resumeChangelogDrain?.(this.config.hubSiteId);
		// #1102: row-pull requests the backpressured socket refused.
		this.config.wsTransport?.resumeRowPullRequests?.(this.config.hubSiteId);
	}

	/**
	 * Arm the refused-send resume poll (#1031). Deduplicated: a refusal while a
	 * poll is pending keeps its current delay. A fresh episode starts at the
	 * initial delay; a send that throws again on the same socket backs off.
	 */
	private armRefusedSendResume(repeatedFailure = false): void {
		if (this.refusedSendResumeTimer || this.stopped) return;
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
		this.refusedSendResumeDelayMs = repeatedFailure
			? Math.min(this.refusedSendResumeDelayMs * 2, REFUSED_SEND_RESUME_MAX_MS)
			: REFUSED_SEND_RESUME_INITIAL_MS;
		this.scheduleRefusedSendResume();
	}

	private scheduleRefusedSendResume(): void {
		const ws = this.ws;
		const timer = setTimeout(() => {
			this.refusedSendResumeTimer = null;
			if (this.stopped || this.ws !== ws || !ws || ws.readyState !== WebSocket.OPEN) return;
			const limit = this.config.backpressureLimit ?? 2097152;
			if (ws.bufferedAmount > limit) {
				// Still full: back off instead of spinning on the buffer.
				this.refusedSendResumeDelayMs = Math.min(
					this.refusedSendResumeDelayMs * 2,
					REFUSED_SEND_RESUME_MAX_MS,
				);
				this.scheduleRefusedSendResume();
				return;
			}
			// Spool first, then the refused changelog range (#734, #305). A new
			// refusal during the re-drain arms a fresh poll.
			this.recoverRefusedSends();
		}, this.refusedSendResumeDelayMs);
		(timer as { unref?: () => void }).unref?.();
		this.refusedSendResumeTimer = timer;
	}

	private stopRefusedSendResume(): void {
		if (this.refusedSendResumeTimer) {
			clearTimeout(this.refusedSendResumeTimer);
			this.refusedSendResumeTimer = null;
		}
		this.refusedSendResumeDelayMs = REFUSED_SEND_RESUME_INITIAL_MS;
	}

	/**
	 * Dead-but-OPEN socket detector (#253, third leg). A socket can read `OPEN` per
	 * `readyState` yet be dead over TCP: Bun's client `send()` neither throws nor
	 * flushes — the frame is queued into `bufferedAmount` and never leaves. With no
	 * per-frame delivery signal (see `send()`), a queued write reports success, so a
	 * peer-targeted durable-work row flips to `transferring` and waits for an ack that
	 * never comes. The 30s transfer sweep then reclaims the row to `pending`, charges
	 * an attempt, re-drives — which queues another dead frame — and marches
	 * `attempt_count` to the cap (3), dead-lettering every peer-targeted row (the #253
	 * incident: 908 platform_request rows dead-lettered, zero consumed).
	 *
	 * The signal that distinguishes a dead socket from a merely slow one is
	 * PERSISTENCE, never a single-send delta: a healthy socket over a slow WAN can
	 * grow `bufferedAmount` transiently and still deliver. A buffer that is non-zero
	 * and has NOT drained across two consecutive detector ticks — while nothing is
	 * backpressured — is a socket that claims OPEN but is not flushing. Force-close it
	 * so `handleClose → removePeer → reconnect → handleOpen → addPeer +
	 * drainDurableWorkSpool` re-establishes a live channel and re-drives the spool.
	 *
	 * CADENCE (bounding the phantom-success window). This runs on its OWN timer at
	 * `DEAD_SOCKET_CHECK_INTERVAL_MS` (30s), aligned with the transfer sweep — NOT on
	 * the receive-liveness cadence (min(receiveTimeoutMs/2, 60s) = 60s by default,
	 * which would only force-close ~120s in, long after the sweep dead-letters at ~90s
	 * = three 30s attempts). Two 30s ticks = detection at ~60s = two sweep attempts,
	 * one under the cap. But the detector and the sweep run on INDEPENDENT phases: a
	 * row already near the cap when the socket silently dies can be re-driven onto the
	 * dead socket and dead-lettered by the sweep's next attempt before the detector's
	 * second observation lands. So this bounds — does not eliminate — the window in
	 * which a row can dead-letter from this failure mode. The residue is recovered on
	 * reconnect by reclassifyTransferExhaustedDeadLetters (in ws-transport's spool
	 * drain), which returns exactly those transfer-exhausted dead letters to `pending`
	 * under a per-row budget; past the budget the row is left for `workspool redrive`.
	 * We do NOT raise the global attempt cap to buy time; we detect faster and recover
	 * on reconnect instead.
	 *
	 * Conservative and orthogonal to the backpressure latch: only fires when the
	 * socket is OPEN, `sendState` is `ready` (a genuinely full over-limit buffer is the
	 * latch's regime, left alone here), and the buffer is non-zero and unchanged-or-
	 * grown since the prior tick. A draining buffer resets the sample so a later
	 * re-grow starts a fresh two-tick window rather than tripping immediately.
	 */
	private checkDeadButOpenSocket(): void {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			this.lastStuckBufferedAmount = null;
			return;
		}
		// Only the `ready` regime with a non-zero buffer is a candidate. A latched
		// `pressured` socket is genuine backpressure (buffer over the limit) — the
		// latch owns it; a zero buffer is a healthy idle socket.
		if (this.sendState !== "ready" || this.ws.bufferedAmount <= 0) {
			this.lastStuckBufferedAmount = null;
			return;
		}
		const buffered = this.ws.bufferedAmount;
		if (this.lastStuckBufferedAmount !== null && buffered >= this.lastStuckBufferedAmount) {
			// Second consecutive non-decreasing observation — the socket is parking
			// frames and not flushing. Force-close so the reconnect path re-drives.
			this.config.logger?.warn(
				"WsSyncClient: dead-but-OPEN socket — buffer stuck across two ticks, forcing reconnect",
				{
					peerSiteId: this.config.hubSiteId,
					bufferedAmount: buffered,
					priorBufferedAmount: this.lastStuckBufferedAmount,
				},
			);
			this.lastStuckBufferedAmount = null;
			try {
				this.ws.close();
			} catch {
				// best effort — handleClose fires the reconnect regardless
			}
			return;
		}
		// First observation of a non-zero buffer (or it grew after a drain reset the
		// sample) — record it and wait one more tick before acting.
		this.lastStuckBufferedAmount = buffered;
	}

	/**
	 * Close the connection and stop reconnection attempts.
	 */
	close(): void {
		this.stopped = true;
		this.resetRecoveryPages();
		this.clearPendingSnapshotAck();
		this.forceReconnectPending = false;
		this.stopBackfillTimer();
		this.stopReconnectBackfillTimer();
		this.stopLivenessTimer();
		this.stopDeadSocketTimer();
		this.stopRefusedSendResume();
		this.stopHandshakeTimer();
		this.finishHandshake("close", new Error("client closed during handshake"));
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.ws) {
			try {
				this.ws.close();
			} catch (error) {
				this.config.logger?.debug("WsSyncClient: close() error", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			this.ws = null;
		}
	}

	/**
	 * Nonterminal reconnect (#377). Cycles the hub socket and dials the next one
	 * without waiting out reconnect backoff, so `handleOpen` re-drains the
	 * changelog from `last_sent` and schedules a fresh backfill. The backoff
	 * interval itself is left untouched for later, unforced failures.
	 *
	 * - `stopped`: close() already ran; nothing happens.
	 * - `in_progress`: a dial or a forced cycle is already under way; nothing new
	 *   is started, so repeated calls never create a second socket.
	 * - `dialing`: no socket existed (waiting on backoff); the pending reconnect
	 *   timer is cancelled and a dial starts now.
	 * - `cycling`: the open socket is closing; its close handler dials at once.
	 */
	forceReconnect(reason = "operator"): "cycling" | "dialing" | "in_progress" | "stopped" {
		if (this.stopped) return "stopped";
		if (this.forceReconnectPending || this.connectInFlight) return "in_progress";
		const ws = this.ws;
		if (ws && ws.readyState === WebSocket.CONNECTING) return "in_progress";
		this.config.logger?.warn("WsSyncClient: forced reconnect", {
			reason,
			peerSiteId: this.config.hubSiteId,
			socketGeneration: this.socketGeneration,
		});
		if (!ws) {
			if (this.reconnectTimer) {
				clearTimeout(this.reconnectTimer);
				this.reconnectTimer = null;
			}
			this.connect().catch((error) => {
				this.config.logger?.error("WsSyncClient: forced reconnection attempt failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
			return "dialing";
		}
		this.forceReconnectPending = true;
		if (ws.readyState === WebSocket.OPEN) {
			try {
				ws.close();
			} catch {
				// best effort — handleClose still dials when the close lands
			}
		}
		return "cycling";
	}

	/** Cycle immediately after credentials change, settling the old session before redial. */
	reconnectAfterCredentialChange(): void {
		if (this.stopped) return;
		const ws = this.ws;
		if (!ws) {
			// An INIT still being built has not read the peer's credentials yet.
			this.forceReconnect("peer credentials changed");
			return;
		}
		this.forceReconnectPending = true;
		this.abandonedSockets.add(ws);
		try {
			ws.close();
		} finally {
			this.handleClose();
		}
	}

	/**
	 * Check if connected and ready to send.
	 */
	get connected(): boolean {
		return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
	}

	/** The current authenticated hub's notice, not an acknowledgement or proof. */
	get pendingRecoveryGap(): Readonly<RecoveryObligation> | null {
		return this.connected && this.recoveryGap ? { ...this.recoveryGap } : null;
	}

	get recoveryTransferStatus(): RecoveryTransferStatus | null {
		return this.recoveryPageStatus;
	}

	async waitForRecoveryIdle(): Promise<void> {
		await Promise.all(this.recoveryProofWork);
	}

	private resetRecoveryPages(): void {
		this.recoveryProofNegotiated = false;
		this.unwatchRecoveryPageCredentials?.();
		this.unwatchRecoveryPageCredentials = undefined;
		this.stopRecoveryPages("disconnected");
		this.recoveryPageCredentials = undefined;
		this.recoveryPageStatus = null;
		this.recoveryGap = null;
	}

	private stopRecoveryPages(reason: "credentials-changed" | "disconnected"): void {
		this.recoveryEpisode?.stop();
		this.recoveryEpisode = undefined;
		this.recoveryProofClient?.stop();
		this.recoveryProofClient = undefined;
		this.recoveryPageClient?.stop();
		this.recoveryPageClient = undefined;
		if (
			this.recoveryGap &&
			(this.recoveryPageStatus === "transferring" || this.recoveryPageStatus === "waiting")
		) {
			this.reportRecoveryTransfer(this.recoveryGap, reason);
		}
	}

	private reportRecoveryTransfer(gap: RecoveryObligation, status: RecoveryTransferStatus): void {
		const { db, hubSiteId, logger } = this.config;
		this.recoveryPageStatus = status;
		if (db) {
			try {
				recordSyncRecoveryTransfer(db, hubSiteId, gap, status);
			} catch {
				logger?.warn("[sync] Could not persist recovery page status", {
					peerSiteId: hubSiteId,
					status,
				});
			}
		}
		if (!(["transferring", "waiting", "complete", "accepted"] as string[]).includes(status)) {
			logger?.warn("[sync] Recovery page transfer stopped", { peerSiteId: hubSiteId, status });
		}
	}

	private beginRecoveryPages(gap: RecoveryObligation): void {
		this.recoveryEpisode?.stop();
		const ws = this.ws;
		this.recoveryEpisode = startRecoveryEpisode({
			...this.config.recoveryClock,
			current: () =>
				this.ws === ws &&
				this.connected &&
				this.recoveryGap === gap &&
				!!this.recoveryPageCredentials?.(),
			runPass: () => this.startRecoveryPass(gap),
			finish: (status) => {
				this.recoveryProofClient?.stop();
				this.recoveryPageClient?.stop();
				this.reportRecoveryTransfer(gap, status);
			},
		});
	}

	private startRecoveryPass(gap: RecoveryObligation): void {
		const { db, hubSiteId } = this.config;
		const ws = this.ws;
		const key = this.symmetricKey;
		const credentials = this.recoveryPageCredentials;
		if (!db || !ws || !key || !credentials?.()) return;
		this.recoveryProofClient?.stop();
		this.recoveryProofClient = undefined;
		this.recoveryPageClient?.stop();
		this.recoveryPageClient = startRecoveryPageClient({
			schedule: this.config.recoveryClock?.schedule,
			db,
			hub: hubSiteId,
			gap,
			current: () => this.ws === ws && this.connected && this.recoveryGap === gap && credentials(),
			send: (request) => this.send(encodeFrame(WsMessageType.RECOVERY_PAGE_REQUEST, request, key)),
			admissionWaiting: (waiting) => this.recoveryEpisode?.admissionWaiting(waiting),
			admissionRequest: () => this.recoveryEpisode?.requesting(),
			progress: () => this.recoveryEpisode?.progress(),
			status: (status) => {
				if (status === "complete" && this.recoveryProofNegotiated && this.config.verifyRecovery) {
					this.recoveryEpisode?.proving();
					const proof = startRecoveryProofClient({
						db,
						hub: hubSiteId,
						siteId: this.config.siteId,
						gap,
						current: () =>
							this.ws === ws && this.connected && this.recoveryGap === gap && credentials(),
						outboundReady: () => {
							this.config.wsTransport?.drainChangelog(hubSiteId);
							const confirmed = getPeerCursor(db, hubSiteId)?.last_confirmed ?? "";
							return (
								listSpokeChangeLogEntriesAfterHlc(db, confirmed, this.config.siteId, hubSiteId, 1)
									.length === 0
							);
						},
						verify: this.config.verifyRecovery,
						send: (request) => this.send(encodeFrame(WsMessageType.RECOVERY_PROOF, request, key)),
						admissionWaiting: (waiting) => this.recoveryEpisode?.admissionWaiting(waiting),
						admissionRequest: () => this.recoveryEpisode?.requesting(),
						status: (value) => {
							if (value === "waiting") this.reportRecoveryTransfer(gap, value);
							else this.recoveryEpisode?.result(value);
						},
					});
					this.recoveryProofClient = proof;
					this.recoveryProofWork.add(proof.work);
					void proof.work.finally(() => this.recoveryProofWork.delete(proof.work));
				} else if (status === "transferring" || status === "waiting")
					this.reportRecoveryTransfer(gap, status);
				else if (this.recoveryEpisode) this.recoveryEpisode.result(status);
				else this.reportRecoveryTransfer(gap, status);
			},
		});
	}

	/**
	 * Update reconnect configuration. Takes effect on next reconnection.
	 */
	updateReconnectConfig(maxInterval?: number): void {
		if (maxInterval !== undefined) {
			this.config.reconnectMaxInterval = maxInterval;
		}
	}

	/**
	 * Update backpressure limit. Takes effect on next send.
	 */
	updateBackpressureLimit(limit?: number): void {
		if (limit !== undefined) {
			this.config.backpressureLimit = limit;
		}
	}

	/**
	 * Derive WS URL from hub URL.
	 * https:// -> wss://, http:// -> ws://
	 * Append /sync/ws and preserve port.
	 */
	private deriveWsUrl(hubUrl: string): { wsUrl: string } {
		const url = new URL(hubUrl);

		if (url.protocol === "https:") {
			url.protocol = "wss:";
		} else if (url.protocol === "http:") {
			url.protocol = "ws:";
		} else {
			throw new Error(`Unsupported protocol: ${url.protocol}`);
		}

		url.pathname = "/sync/ws";
		return { wsUrl: url.toString() };
	}

	private handleOpen(): void {
		this.socketGeneration += 1;
		this.openedAt = performance.now();
		this.config.logger?.info("WsSyncClient socket open", {
			instanceId: this.instanceId,
			socketGeneration: this.socketGeneration,
			peerSiteId: this.config.hubSiteId,
		});

		// The handshake completed — disarm the deadline before it can tear down
		// a socket that is now healthy.
		this.stopHandshakeTimer();
		this.recordHandshakeSuccess();
		this.finishHandshake("success");
		this.connectionHealthy = false;
		this.sendState = "ready";
		this.stopRefusedSendResume();
		this.forceReconnectPending = false;
		// A fresh socket is a fresh changelog session: re-base the wedge detector on
		// the cursor as this connection opens, so the first periodic pass can count.
		this.seedPartialWedgeBaseline();

		// Wire up WsTransport peer
		if (this.config.wsTransport && this.symmetricKey) {
			// send() re-polls the live buffer and clears a stale `pressured` latch.
			// Short-circuiting on the latch here refused every spool retry after a
			// large frame drained, until the next liveness tick (#637).
			const sendFrame = (frame: Uint8Array): boolean => this.send(frame);

			this.config.wsTransport.addPeer(
				this.config.hubSiteId,
				sendFrame,
				this.symmetricKey,
				undefined,
				this.instanceId,
			);
			this.config.wsTransport.drainChangelog(this.config.hubSiteId, { reconnect: true });
			// Resume in-flight spool transfers (retained token) and begin pending
			// peer-targeted ones (R-DW10) — the push path only covers rows written
			// while connected; reconnect must drain what accumulated while dark.
			this.config.wsTransport.drainDurableWorkSpool(this.config.hubSiteId, "reconnect");
		}

		if (this.config.wsTransport) {
			const wt = this.config.wsTransport;

			if (this.config.reseed && !this.reseedSent) {
				this.reseedSent = true;
				wt.clearSyncedTables();
				this.config.logger?.info("[reseed] Cleared local tables for consistency-based reseed");
			}

			const isFirstConnect = !this.hasOpenedOnce;
			if (isFirstConnect) {
				wt.runBackfill({ isFirstConnect, trigger: "initial" }).catch((err: Error) => {
					this.config.logger?.warn("[backfill] Failed", { error: err.message });
				});
			} else {
				this.scheduleReconnectBackfill(wt);
			}
			this.hasOpenedOnce = true;
		}

		this.startBackfillTimer();
		this.startLivenessTimer();
		this.startDeadSocketTimer();
		this.onConnected?.();
	}

	/**
	 * Process one inbound frame of `ws`. A failure is a local storage or invariant
	 * problem, and a later frame could acknowledge past what this one failed to store
	 * (#933). So detach the socket before the next queued frame, then redial with
	 * backoff; the hub replays from the last acknowledgement.
	 */
	private receive(ws: WebSocket, handle: () => void): void {
		if (this.ws !== ws) return;
		try {
			handle();
		} catch (error) {
			this.config.logger?.error("WsSyncClient: frame processing failed, reconnecting", {
				peerSiteId: this.config.hubSiteId,
				error_class: error instanceof Error ? error.constructor.name : "NonError",
			});
			if (this.ws !== ws) return;
			// Any frame resets the ordinary backoff, so a failure soon after each open
			// would redial every second without this.
			if (performance.now() - this.openedAt < FRAME_FAILURE_WINDOW_MS) {
				this.reconnectInterval = Math.max(this.reconnectInterval, this.frameFailureInterval);
			}
			this.abandonedSockets.add(ws);
			try {
				ws.close();
			} catch {
				// best effort: the socket is detached either way
			}
			this.handleClose();
			this.frameFailureInterval = this.reconnectInterval;
		}
	}

	private handleMessage(event: MessageEvent): void {
		let data: Uint8Array | null = null;
		if (event.data instanceof ArrayBuffer) {
			data = new Uint8Array(event.data);
		} else if (event.data instanceof Uint8Array) {
			data = event.data;
		} else if (typeof event.data === "string") {
			this.config.logger?.warn("WsSyncClient: received text message, ignoring", {
				size: event.data.length,
			});
			return;
		}

		if (data) {
			if (this.pendingHandshake) {
				this.handleHandshakeFrame(data);
				return;
			}
			this.processFrame(data);
		}
	}

	/**
	 * Handshake suites: the first hub frame must be HANDSHAKE_RESPONSE. Frames
	 * the hub sends right after it (snapshot, drain) can land while the response
	 * is still verifying; they queue and replay once the session key exists.
	 */
	private handleHandshakeFrame(data: Uint8Array): void {
		if (this.handshakeBacklog) {
			this.handshakeBacklog.push(data);
			return;
		}
		const pending = this.pendingHandshake;
		const ws = this.ws;
		if (!pending || !ws) return;
		this.handshakeBacklog = [];
		completeHandshake(data, pending, {
			keyManager: this.config.keyManager,
			hubSiteId: this.config.hubSiteId,
		})
			.then((result) => {
				if (this.ws !== ws || this.pendingHandshake !== pending) return;
				if (!result.ok) {
					this.config.logger?.warn("WsSyncClient: hub handshake rejected", {
						error: result.error.code,
						message: result.error.message,
					});
					this.recordHandshakeFailure(`handshake rejected: ${result.error.code}`);
					// Tell the hub why, so its log names the mismatch instead of a bare close.
					const closeCode =
						result.error.code === "psk_mismatch" ? HandshakeCloseCode.PSK_MISMATCH : undefined;
					// #573: the failure is known now — tear down and redial immediately
					// instead of waiting for a close event that a wedged peer may never
					// deliver, which used to park the attempt at the 20s deadline.
					this.abandonHandshakeSocket(
						ws,
						"error",
						new Error(`handshake rejected: ${result.error.code}`),
						closeCode === undefined
							? undefined
							: { code: closeCode, reason: "Pre-shared key mismatch" },
					);
					return;
				}
				const { hubSiteId, keyManager } = this.config;
				if (
					keyManager.getPeerSigningKey(hubSiteId) !== result.value.hubSpki ||
					keyManager.getPsk(hubSiteId) !== result.value.psk
				) {
					this.reconnectAfterCredentialChange();
					return;
				}
				const capability = result.value.recoveryCapability;
				if (capability) {
					// Only echo a capability from a verified response. Send before any
					// regular traffic so the hub can safely activate the connection.
					const finish = encodeFrame(
						WsMessageType.HANDSHAKE_FINISH,
						{ capability },
						result.value.sessionKey,
					);
					ws.send(new Uint8Array(finish));
				}
				this.recoveryProofNegotiated =
					capability === RECOVERY_PROOF_CAPABILITY && this.config.verifyRecovery !== undefined;
				this.recoveryNoticesNegotiated =
					capability === RECOVERY_NOTICE_CAPABILITY ||
					capability === RECOVERY_PAGE_CAPABILITY ||
					capability === RECOVERY_PROOF_CAPABILITY;
				if (
					(capability === RECOVERY_PAGE_CAPABILITY || capability === RECOVERY_PROOF_CAPABILITY) &&
					this.config.recoveryPages &&
					!this.config.reseed
				) {
					const { hubSpki, psk } = result.value;
					this.recoveryPageCredentials = () =>
						keyManager.getPeerSigningKey(hubSiteId) === hubSpki &&
						keyManager.getPsk(hubSiteId) === psk;
					this.unwatchRecoveryPageCredentials = keyManager.onPeerCredentialsChanged(
						hubSiteId,
						() => {
							this.unwatchRecoveryPageCredentials?.();
							this.unwatchRecoveryPageCredentials = undefined;
							this.stopRecoveryPages("credentials-changed");
							this.recoveryPageCredentials = undefined;
						},
					);
				}
				const backlog = this.handshakeBacklog ?? [];
				this.pendingHandshake = null;
				this.handshakeBacklog = null;
				this.symmetricKey = result.value.sessionKey;
				this.lastReceivedAt = Date.now();
				this.handleOpen();
				for (const frame of backlog) this.receive(ws, () => this.processFrame(frame));
			})
			.catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				this.config.logger?.error("WsSyncClient: handshake failed", {
					error: message,
				});
				if (this.ws === ws) {
					this.recordHandshakeFailure(`handshake failed: ${message}`);
					this.abandonHandshakeSocket(ws, "error", error);
				}
			});
	}

	private processFrame(data: Uint8Array): void {
		// Receive-side liveness: any inbound frame proves the hub→spoke path is alive.
		this.lastReceivedAt = Date.now();

		this.config.logger?.debug("WsSyncClient: received binary frame", { size: data.length });

		if (
			data[0] === WsMessageType.RECOVERY_PAGE_REQUEST ||
			(data[0] === WsMessageType.RECOVERY_PAGE_REPLY && !this.recoveryPageClient?.isAwaiting())
		)
			return;
		// Decode frame and dispatch to WsTransport handlers
		if (this.symmetricKey) {
			const decodeResult = decodeFrame(data, this.symmetricKey);
			if (!decodeResult.ok) {
				this.config.logger?.warn("WsSyncClient: frame decode failed", {
					error: decodeResult.error,
					frameTypeByte: data[0],
					frameSize: data.length,
				});
				return;
			}

			const decodedFrame = decodeResult.value;
			if (decodedFrame.type === WsMessageType.RECOVERY_GAP) {
				if (!this.recoveryNoticesNegotiated || !this.connected) return;
				if (!sameRecoveryGap(this.recoveryGap, decodedFrame.payload)) {
					this.recoveryProofClient?.stop();
					this.recoveryProofClient = undefined;
					this.recoveryPageClient?.stop();
					this.recoveryPageClient = undefined;
					this.recoveryPageStatus = null;
					if (this.config.db) {
						try {
							clearSyncRecoveryTransfer(
								this.config.db,
								this.config.hubSiteId,
								decodedFrame.payload,
							);
						} catch {
							this.config.logger?.warn("[sync] Could not clear obsolete recovery page status");
						}
					}
					this.recoveryGap = decodedFrame.payload;
					this.config.logger?.warn("[sync] Hub reports a pending changelog gap", {
						peerSiteId: this.config.hubSiteId,
						firstMissedHlc: this.recoveryGap.first_missed_hlc,
						prunedThroughHlc: this.recoveryGap.pruned_through_hlc,
					});
					this.beginRecoveryPages(decodedFrame.payload);
				}
			} else if (decodedFrame.type === WsMessageType.RECOVERY_PAGE_REPLY) {
				this.recoveryPageClient?.receive(decodedFrame.payload);
			} else if (
				decodedFrame.type === WsMessageType.RECOVERY_PROOF &&
				this.recoveryProofNegotiated
			) {
				const payload = decodedFrame.payload;
				if (payload.kind === "receipt" || payload.kind === "result")
					this.recoveryProofClient?.receive(payload);
			}
			this.markConnectionHealthy();

			// Dispatch to WsTransport handlers
			if (this.config.wsTransport) {
				if (decodedFrame.type === WsMessageType.CHANGELOG_PUSH) {
					this.config.wsTransport.handleChangelogPush(this.config.hubSiteId, decodedFrame.payload);
					// The hub fences every outbound changelog push while it owes this spoke a
					// gap. Nonempty authenticated replay beyond that gap is evidence that
					// replay resumed, not a new proof or authority to change any cursor.
					const replayHlc = decodedFrame.payload.entries.at(-1)?.hlc;
					if (replayHlc) {
						if (this.recoveryGap && replayHlc > this.recoveryGap.pruned_through_hlc) {
							this.recoveryEpisode?.stop();
							this.recoveryEpisode = undefined;
							this.recoveryProofClient?.stop();
							this.recoveryProofClient = undefined;
							this.recoveryPageClient?.stop();
							this.recoveryPageClient = undefined;
							this.recoveryGap = null;
							this.recoveryPageStatus = null;
						}
						if (this.config.db) {
							try {
								clearSyncRecoveryTransferOnReplay(this.config.db, this.config.hubSiteId, replayHlc);
							} catch {
								this.config.logger?.warn("[sync] Could not clear resumed recovery page status");
							}
						}
					}
				} else if (decodedFrame.type === WsMessageType.CHANGELOG_ACK) {
					this.config.wsTransport.handleChangelogAck(this.config.hubSiteId, decodedFrame.payload);
				} else if (decodedFrame.type === WsMessageType.RELAY_DELIVER) {
					this.config.wsTransport.handleRelayDeliver(
						this.config.hubSiteId,
						decodedFrame.payload as RelayDeliverPayload,
					);
				} else if (decodedFrame.type === WsMessageType.RELAY_ACK) {
					this.config.wsTransport.handleRelayAck(
						this.config.hubSiteId,
						decodedFrame.payload as RelayAckPayload,
					);
				} else if (decodedFrame.type === WsMessageType.RELAY_SEND) {
					this.config.logger?.warn("WsSyncClient: received relay_send from hub (unexpected)", {});
				} else if (decodedFrame.type === WsMessageType.SPOOL_TRANSFER) {
					// Hub→spoke durable-work spool delivery (R-DW10): without this
					// dispatch, spool responses targeted at this spoke are silently
					// dropped and the hub's sender copies stay transferring forever.
					// senderIsOriginator defaults to false: a hub-delivered row may be a
					// FORWARDED multi-hop request whose true origin is upstream of the
					// hub, so a missing source_site must NOT be backfilled with the hub
					// (that would misaddress the response to the forwarder, #253).
					this.config.wsTransport.handleSpoolTransfer(
						this.config.hubSiteId,
						decodedFrame.payload as SpoolTransferPayload,
					);
				} else if (decodedFrame.type === WsMessageType.SPOOL_TRANSFER_ACK) {
					this.config.wsTransport.handleSpoolTransferAck(
						this.config.hubSiteId,
						decodedFrame.payload as SpoolTransferAckPayload,
					);
				} else if (decodedFrame.type === WsMessageType.VAULT_KEY_SYNC) {
					// R-CS29: reachable only after decodeFrame succeeded under the
					// post-handshake session key.
					this.config.wsTransport.handleVaultKeySync?.(this.config.hubSiteId, decodedFrame.payload);
				}
			}

			// Handle snapshot seeding frames (hub → spoke initial state handoff).
			// Applied immediately per-chunk; SNAPSHOT_ACK sent after SNAPSHOT_END.
			if (decodedFrame.type === WsMessageType.SNAPSHOT_BEGIN) {
				try {
					this.config.wsTransport?.markCredentialsSnapshotStarted?.(this.config.hubSiteId);
					this.handleSnapshotBegin(decodedFrame.payload as SnapshotBeginPayload);
				} catch (err) {
					this.config.logger?.error("[snapshot] Error handling SNAPSHOT_BEGIN", {
						error: err instanceof Error ? err.message : String(err),
					});
				}
			} else if (decodedFrame.type === WsMessageType.SNAPSHOT_CHUNK) {
				try {
					this.handleSnapshotChunk(decodedFrame.payload as SnapshotChunkPayload);
				} catch (err) {
					this.config.logger?.error("[snapshot] Error handling SNAPSHOT_CHUNK", {
						error: err instanceof Error ? err.message : String(err),
					});
				}
			} else if (decodedFrame.type === WsMessageType.SNAPSHOT_END) {
				try {
					this.handleSnapshotEnd(decodedFrame.payload as SnapshotEndPayload);
				} catch (err) {
					this.config.logger?.error("[snapshot] Error handling SNAPSHOT_END", {
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}

			if (decodedFrame.type === WsMessageType.CONSISTENCY_RESPONSE && this.config.wsTransport) {
				this.config.wsTransport.handleConsistencyResponse(decodedFrame.payload);
			}

			if (decodedFrame.type === WsMessageType.ERROR && this.config.wsTransport) {
				this.config.wsTransport.handleConsistencyError(decodedFrame.payload);
			}

			if (decodedFrame.type === WsMessageType.ROW_PULL_RESPONSE && this.config.wsTransport) {
				this.config.wsTransport.handleRowPullResponse(decodedFrame.payload);
			}
		}

		this.onMessage?.(data);
	}
	private markConnectionHealthy(): void {
		if (this.connectionHealthy) return;
		this.connectionHealthy = true;
		this.reconnectInterval = 1;
	}

	private scheduleReconnectBackfill(wt: Pick<WsTransport, "runBackfill">): void {
		this.stopReconnectBackfillTimer();
		const delayMs = this.config.reconnectBackfillDelayMs ?? 15_000;
		this.reconnectBackfillTimer = setTimeout(() => {
			this.reconnectBackfillTimer = null;
			if (!this.connected || !this.connectionHealthy) return;
			wt.runBackfill({ trigger: "reconnect" }).catch((err: Error) => {
				this.config.logger?.warn("[backfill] Failed", { error: err.message });
			});
		}, delayMs);
	}

	private stopReconnectBackfillTimer(): void {
		if (!this.reconnectBackfillTimer) return;
		clearTimeout(this.reconnectBackfillTimer);
		this.reconnectBackfillTimer = null;
	}

	private handleClose(event?: { code?: number; reason?: string }, ws?: WebSocket): void {
		if (ws && this.abandonedSockets.has(ws)) return;
		this.config.logger?.debug("WsSyncClient: connection closed");
		const handshakePhase = this.handshakeSpan?.currentPhase;
		this.ws = null;
		this.recoveryNoticesNegotiated = false;
		this.resetRecoveryPages();
		this.pendingHandshake = null;
		this.handshakeBacklog = null;
		this.stopBackfillTimer();
		this.stopReconnectBackfillTimer();
		this.stopLivenessTimer();
		this.stopDeadSocketTimer();
		this.stopRefusedSendResume();
		// A close observed before the handshake landed is already a full teardown;
		// disarm the deadline so it can't fire against the next socket.
		this.stopHandshakeTimer();
		if (handshakePhase !== undefined) {
			const code = event?.code;
			this.finishHandshake(
				"close",
				new Error(
					`socket closed during handshake (${handshakePhase}${code === undefined ? "" : `, code ${code}`})`,
				),
				code === undefined ? undefined : { "ws.close_code": code },
			);
		}

		// Reset snapshot state — a reconnection starts a fresh seeding session.
		this.clearPendingSnapshotAck();
		this.snapshotHlc = null;
		this.snapshotRowCount = 0;

		if (this.config.wsTransport) {
			this.config.wsTransport.removePeer(this.config.hubSiteId);
		}

		this.onDisconnected?.();

		// Schedule reconnection if not stopped
		if (!this.stopped) {
			this.scheduleReconnect();
		}
	}

	private handleError(event: Event, ws: WebSocket): void {
		const message = event instanceof ErrorEvent ? event.message : String(event);
		this.config.logger?.warn("WsSyncClient: WebSocket error", { message });
		// #573: an error before `open` already ends the attempt. Waiting for the
		// follow-up close parks the retry on a socket that may never emit one, so
		// tear down and schedule the redial now; abandonHandshakeSocket() detaches
		// the handlers, so a late close neither double-counts nor reschedules.
		// After `open`, errors are left to the close / handshake-response paths.
		if (this.ws !== ws || this.handshakeSpan?.currentPhase !== "upgrade") return;
		const reason = `socket error before open: ${message || "unknown error"}`;
		this.recordHandshakeFailure(reason);
		this.abandonHandshakeSocket(ws, "error", new Error(reason), { readyState: ws.readyState });
	}

	// ── Snapshot seeding handlers (spoke-side) ────────────────────────────

	/**
	 * SNAPSHOT_BEGIN: prepares the spoke to receive a full DB snapshot.
	 * Resets the per-session counter so interrupted seeding can be retried cleanly.
	 */
	private handleSnapshotBegin(payload: SnapshotBeginPayload): void {
		this.clearPendingSnapshotAck();
		this.snapshotHlc = payload.snapshot_hlc;
		this.snapshotRowCount = 0;
		this.reseedSent = true; // Hub is already seeding us — no need to request reseed
		this.config.logger?.info(
			`[snapshot] Receiving snapshot (hlc: ${payload.snapshot_hlc}, tables: ${payload.tables.length})`,
		);
	}

	/**
	 * SNAPSHOT_CHUNK: applies a batch of rows to the spoke's local DB.
	 * Uses INSERT OR REPLACE so chunks are idempotent — safe to resume after
	 * a partial application on reconnect.
	 */
	private handleSnapshotChunk(payload: SnapshotChunkPayload): void {
		if (!this.config.wsTransport) return;

		// Column-chunk frame: append data to an existing row's column.
		if (
			payload.col_chunk_row_id !== undefined &&
			payload.col_chunk_column !== undefined &&
			payload.col_chunk_data !== undefined
		) {
			this.config.logger?.debug(
				`[snapshot] Received column chunk: ${payload.col_chunk_column}[${payload.col_chunk_index}] for ${payload.table_name} pk=${payload.col_chunk_row_id}`,
			);
			this.config.wsTransport.applyColumnChunk(
				payload.table_name,
				payload.col_chunk_row_id,
				payload.col_chunk_column,
				payload.col_chunk_index ?? 0,
				payload.col_chunk_data,
			);
		} else if (payload.rows.length > 0) {
			this.config.logger?.debug(
				`[snapshot] Received chunk: ${payload.rows.length} rows for ${payload.table_name} (offset: ${payload.offset})`,
			);
			const applied = this.config.wsTransport.applySnapshotChunk(payload.table_name, payload.rows);
			this.snapshotRowCount += applied;
			if (this.snapshotRowCount > 0 && this.snapshotRowCount % 10_000 === 0) {
				this.config.logger?.info(
					`[snapshot] Progress: ${this.snapshotRowCount} rows applied (table: ${payload.table_name})`,
				);
			}
		}

		if (payload.last) {
			this.config.logger?.debug(
				`[snapshot] Finished table ${payload.table_name} at offset ${payload.offset}`,
			);
		}
	}

	/**
	 * SNAPSHOT_END: finalizes the snapshot and sends SNAPSHOT_ACK back to the hub.
	 * The hub then triggers the normal changelog drain for catchup.
	 */
	private handleSnapshotEnd(payload: SnapshotEndPayload): void {
		this.config.logger?.info(
			`[snapshot] Snapshot complete: ${payload.table_count} tables, ${this.snapshotRowCount} rows applied`,
		);

		const snapshotHlc = this.snapshotHlc;
		this.snapshotHlc = null;
		this.snapshotRowCount = 0;
		if (!snapshotHlc || !this.symmetricKey) return;
		if (this.config.wsTransport?.takeSnapshotRowsRejected?.()) {
			// An acknowledgement would certify rows this host does not have (#933).
			this.config.logger?.warn("[snapshot] Some rows were rejected; snapshot not acknowledged");
			return;
		}

		const ackPayload: SnapshotAckPayload = { snapshot_hlc: snapshotHlc };
		this.pendingSnapshotAck = encodeFrame(
			WsMessageType.SNAPSHOT_ACK,
			ackPayload,
			this.symmetricKey,
		);
		this.flushSnapshotAck();
	}

	private flushSnapshotAck(): void {
		if (!this.pendingSnapshotAck) return;
		if (this.send(this.pendingSnapshotAck)) {
			this.clearPendingSnapshotAck();
			this.config.wsTransport?.markCredentialsSnapshotAcked?.(this.config.hubSiteId);
		} else if (this.connected && !this.snapshotAckRetryTimer) {
			// Retry independently of receive liveness, which may be disabled and
			// cannot rely on more traffic while the hub is waiting for this ACK.
			this.snapshotAckRetryTimer = setTimeout(() => {
				this.snapshotAckRetryTimer = null;
				this.flushSnapshotAck();
			}, SNAPSHOT_ACK_RETRY_MS);
		}
	}

	private clearPendingSnapshotAck(): void {
		this.pendingSnapshotAck = null;
		if (this.snapshotAckRetryTimer) {
			clearTimeout(this.snapshotAckRetryTimer);
			this.snapshotAckRetryTimer = null;
		}
	}

	private startBackfillTimer(): void {
		this.stopBackfillTimer();
		const intervalSeconds = this.config.backfillIntervalSeconds ?? 300;
		if (intervalSeconds <= 0) return;
		this.backfillTimer = setInterval(() => {
			const transport = this.config.wsTransport;
			if (!transport) return;
			transport
				.runBackfill({ trigger: "periodic" })
				.then((result) => this.observePartialWedge(result))
				.catch((err: Error) => {
					this.config.logger?.warn("[backfill] Periodic backfill failed", {
						error: err.message,
					});
					this.observeBackfillFailure(err);
				});
		}, intervalSeconds * 1000);
	}

	/**
	 * Re-base the partial-wedge detector for a fresh socket (#377). The baseline
	 * is the hub cursor as this connection opens, so the first periodic pass on
	 * the connection already counts and `threshold` qualifying passes trigger on
	 * the `threshold`-th. Changelog pushes this connection delivers move the
	 * cursor off the baseline, which the detector treats as progress, not a
	 * stall. An unreadable cursor leaves the baseline unknown: the first pass
	 * then only re-establishes it.
	 */
	private seedPartialWedgeBaseline(): void {
		if (!this.wedgeDetector) return;
		if (!this.config.db) {
			this.wedgeDetector.reset();
			return;
		}
		try {
			this.wedgeDetector.reset(this.readInboundProgress());
		} catch (error) {
			this.wedgeDetector.reset();
			this.config.logger?.debug("WsSyncClient: partial-wedge baseline read failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** A held change (#933) pins `last_received` while pushes still arrive; that is not a wedge. */
	private readInboundProgress(): string | null {
		const hub = this.config.hubSiteId;
		const head = this.config.wsTransport?.getInboundChangelogHead?.(hub);
		if (head) return head;
		return this.config.db ? (getPeerCursor(this.config.db, hub)?.last_received ?? null) : null;
	}

	/**
	 * Feed one completed periodic consistency pass to the partial-wedge detector
	 * (#377). Skipped passes (cooldown / already running) are not observations.
	 * Remote drift means the pass had rows to pull from the hub, which includes
	 * `hosts` heartbeat-only drift now that `hosts.modified_at` is hashed (#376).
	 */
	private observePartialWedge(result: {
		requested: number;
		skipped?: string;
		incomplete?: true;
	}): void {
		if (result.skipped || result.incomplete) return;
		this.observeWedgeSignal(result.requested > 0, "remote drift");
	}

	/**
	 * Feed a failed periodic pass to the partial-wedge detector. A consistency
	 * timeout on a live socket is a stall observation: the hub never finished
	 * answering, and the detector counts it only while `last_received` for the
	 * hub is also frozen. Changelog progress between timeouts still resets the
	 * count. Other failures (disconnects, row-pull errors) are not observations.
	 */
	private observeBackfillFailure(error: unknown): void {
		if (!(error instanceof ConsistencyTimeoutError)) return;
		this.observeWedgeSignal(true, "consistency timeout");
	}

	private observeWedgeSignal(remoteDrift: boolean, signal: string): void {
		if (!this.wedgeDetector || !this.config.db) return;
		if (this.stopped || !this.connected) return;
		let changelogCursor: string | null;
		try {
			changelogCursor = this.readInboundProgress();
		} catch (error) {
			this.config.logger?.debug("WsSyncClient: partial-wedge cursor read failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		const verdict = this.wedgeDetector.observe({ remoteDrift, changelogCursor });
		if (verdict.action !== "reconnect") return;
		this.config.logger?.warn(
			`WsSyncClient: partial wedge — ${signal} with stalled changelog cursor, forcing reconnect`,
			{
				peerSiteId: this.config.hubSiteId,
				stalledObservations: verdict.stalledObservations,
				lastReceived: verdict.changelogCursor,
			},
		);
		this.forceReconnect("partial_wedge");
	}

	private stopBackfillTimer(): void {
		if (this.backfillTimer) {
			clearInterval(this.backfillTimer);
			this.backfillTimer = null;
		}
	}

	/**
	 * Receive-side liveness watchdog. The hub sends application-level frames
	 * (heartbeat changelog entries, changelog pushes, relay deliveries)
	 * roughly every 2 min. If nothing arrives within the timeout window, the
	 * hub→spoke drain is stuck even though pings keep the TCP socket alive.
	 * Tearing down the connection forces a reconnect + fresh drain.
	 */
	private startLivenessTimer(): void {
		this.stopLivenessTimer();
		const timeoutMs = this.config.receiveTimeoutMs ?? 300_000;
		if (timeoutMs <= 0) return;
		// Check at half the timeout interval so we catch a stale connection
		// within one half-life of the threshold.
		const checkInterval = Math.min(timeoutMs / 2, 60_000);
		this.lastReceivedAt = Date.now();
		this.livenessTimer = setInterval(() => {
			if (!this.connected) return;
			// Proactive backpressure recovery: the client has no drain event, so a
			// latched `pressured` state can outlive its cause. Re-poll here so parked
			// durable-work rows re-send within a check interval rather than waiting for
			// the next organic write or the 30s transfer sweep.
			this.recoverRefusedSends();
			const idleMs = Date.now() - this.lastReceivedAt;
			if (idleMs >= timeoutMs) {
				this.config.logger?.warn(
					"WsSyncClient: receive-side liveness timeout — forcing reconnect",
					{
						idleMs,
						timeoutMs,
					},
				);
				this.stopLivenessTimer();
				if (this.ws) {
					try {
						this.ws.close();
					} catch {
						// best effort — handleClose will fire regardless
					}
				}
			}
		}, checkInterval);
	}

	private stopLivenessTimer(): void {
		if (this.livenessTimer) {
			clearInterval(this.livenessTimer);
			this.livenessTimer = null;
		}
	}

	/**
	 * Dead-but-OPEN socket detector, on its OWN 30s cadence (see
	 * checkDeadButOpenSocket for the full rationale). Kept separate from the 60s
	 * receive-liveness timer so ~60s detection bounds the phantom-success window
	 * against the 30s transfer sweep's 3-attempt cap: two 30s ticks (~60s) force-close
	 * and reconnect early, but independent timer phases mean rows can still dead-letter
	 * mid-window; the reconnect's budgeted auto-redrive leg recovers that residue.
	 */
	private startDeadSocketTimer(): void {
		this.stopDeadSocketTimer();
		this.lastStuckBufferedAmount = null;
		this.deadSocketTimer = setInterval(() => {
			if (!this.connected) return;
			this.checkDeadButOpenSocket();
		}, DEAD_SOCKET_CHECK_INTERVAL_MS);
	}

	private stopDeadSocketTimer(): void {
		if (this.deadSocketTimer) {
			clearInterval(this.deadSocketTimer);
			this.deadSocketTimer = null;
		}
		this.lastStuckBufferedAmount = null;
	}

	/**
	 * Handshake deadline. A WebSocket that stalls mid-upgrade reaches neither
	 * `open` nor `close` — the TCP connection is accepted, the request is read,
	 * and no response ever comes back. Both re-arm paths for the reconnect timer
	 * (`handleClose()` and `connect()`'s synchronous catch) are therefore unreachable,
	 * and `startLivenessTimer()` only runs from `handleOpen()`, so the receive-side
	 * watchdog never covers this state either. Without this deadline the client
	 * latches dark until the process restarts.
	 */
	private startHandshakeTimer(): void {
		this.stopHandshakeTimer();
		const timeoutMs = this.config.handshakeTimeoutMs ?? 20_000;
		if (timeoutMs <= 0) return;
		this.handshakeTimer = setTimeout(() => {
			this.handshakeTimer = null;
			// Already open and authenticated (or already gone) — nothing half-open to tear down.
			const ws = this.ws;
			if (!ws || (ws.readyState === WebSocket.OPEN && !this.pendingHandshake)) return;

			this.config.logger?.warn(
				"WsSyncClient: handshake deadline exceeded — tearing down half-open socket",
				{ timeoutMs, readyState: ws.readyState, phase: this.handshakeSpan?.currentPhase },
			);
			this.recordHandshakeFailure("handshake deadline exceeded");
			this.abandonHandshakeSocket(ws, "timeout", new Error("handshake deadline exceeded"), {
				readyState: ws.readyState,
			});
		}, timeoutMs);
	}

	/**
	 * Tear down a socket whose handshake attempt is over (deadline, rejection,
	 * verification failure, or pre-open socket error) without waiting for its `close` event: a CONNECTING
	 * or wedged socket may never emit one, so handleClose() cannot be relied on
	 * to schedule the retry. Handlers are detached first so a late close does
	 * not double-count the attempt.
	 */
	private abandonHandshakeSocket(
		dead: WebSocket,
		outcome: "timeout" | "error",
		error: unknown,
		details: { code?: number; reason?: string; readyState?: number } = {},
	): void {
		if (this.ws !== dead) return;
		this.stopHandshakeTimer();
		this.finishHandshake(
			outcome,
			error,
			details.readyState === undefined ? undefined : { "ws.ready_state": details.readyState },
		);
		this.abandonedSockets.add(dead);
		this.ws = null;
		this.pendingHandshake = null;
		this.handshakeBacklog = null;
		dead.onopen = null;
		dead.onmessage = null;
		dead.onclose = null;
		dead.onerror = null;
		try {
			if (details.code === undefined) dead.close();
			else dead.close(details.code, details.reason);
		} catch {
			// best effort — the socket may not be far enough along to close
		}

		this.stopBackfillTimer();
		this.stopReconnectBackfillTimer();
		this.stopLivenessTimer();
		this.stopDeadSocketTimer();
		this.stopRefusedSendResume();
		if (this.config.wsTransport) {
			this.config.wsTransport.removePeer(this.config.hubSiteId);
		}
		this.onDisconnected?.();

		if (!this.stopped) {
			this.scheduleReconnect();
		}
	}

	private stopHandshakeTimer(): void {
		if (this.handshakeTimer) {
			clearTimeout(this.handshakeTimer);
			this.handshakeTimer = null;
		}
	}

	/**
	 * Record a failed connection attempt against the hub peer. `clusterinfo` and the
	 * web UI read `sync_state.sync_errors`, which only ever counted frame-level
	 * failures — a transport that never completes a handshake left the mesh
	 * reporting "0 errors" over a day of total silence.
	 */
	/**
	 * The reason for the most recent failed connection attempt (e.g.
	 * `handshake rejected: psk_mismatch`), cleared on the next success. The
	 * failure itself is counted on `sync_state.sync_errors`.
	 */
	get lastHandshakeError(): string | null {
		return this.lastHandshakeErrorReason;
	}

	private recordHandshakeFailure(reason: string): void {
		this.lastHandshakeErrorReason = reason;
		if (!this.config.db) return;
		try {
			incrementSyncErrors(this.config.db, this.config.hubSiteId);
		} catch (error) {
			this.config.logger?.debug("WsSyncClient: failed to record sync error", {
				reason,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private recordHandshakeSuccess(): void {
		this.lastHandshakeErrorReason = null;
		if (!this.config.db) return;
		try {
			resetSyncErrors(this.config.db, this.config.hubSiteId);
		} catch (error) {
			this.config.logger?.debug("WsSyncClient: failed to reset sync errors", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	updateBackfillInterval(seconds?: number): void {
		if (seconds !== undefined) {
			this.config.backfillIntervalSeconds = seconds;
		}
		if (this.connected) {
			this.startBackfillTimer();
		}
	}

	updateReceiveTimeout(ms?: number): void {
		if (ms !== undefined) {
			this.config.receiveTimeoutMs = ms;
		}
		if (this.connected) {
			this.startLivenessTimer();
		}
	}

	/**
	 * Schedule a reconnection attempt with exponential backoff and jitter.
	 *
	 * Delay: reconnectInterval seconds + 0-25% jitter
	 * Double interval for next attempt, cap at reconnectMaxInterval (default 10s)
	 */
	private scheduleReconnect(): void {
		if (this.stopped) {
			return;
		}
		// One pending reconnect at a time: a second schedule replaces the first
		// instead of racing it into a duplicate socket.
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}

		if (this.forceReconnectPending) {
			// forceReconnect() asked for this cycle: dial on the next tick and leave
			// the backoff interval as it was. A timer (not a direct call) keeps
			// close() able to cancel the dial.
			this.forceReconnectPending = false;
			this.config.logger?.info("WsSyncClient: scheduling forced reconnection", {
				delaySeconds: 0,
			});
			this.reconnectTimer = setTimeout(() => {
				this.reconnectTimer = null;
				this.connect().catch((error) => {
					this.config.logger?.error("WsSyncClient: reconnection attempt failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				});
			}, 0);
			return;
		}

		// Calculate delay with jitter
		const jitter = Math.random() * 0.25 * this.reconnectInterval;
		const delaySeconds = this.reconnectInterval + jitter;
		const delayMs = delaySeconds * 1000;

		this.config.logger?.info("WsSyncClient: scheduling reconnection", {
			delaySeconds: Math.round(delaySeconds * 100) / 100,
			nextInterval: Math.min(this.reconnectInterval * 2, this.config.reconnectMaxInterval ?? 10),
		});

		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this.connect().catch((error) => {
				this.config.logger?.error("WsSyncClient: reconnection attempt failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}, delayMs);

		// Double interval for next attempt, cap at max
		this.reconnectInterval = Math.min(
			this.reconnectInterval * 2,
			this.config.reconnectMaxInterval ?? 10,
		);
	}
}

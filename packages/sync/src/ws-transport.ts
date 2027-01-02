import type { Database, Statement } from "bun:sqlite";
import {
	acknowledgeDurableWorkTransfer,
	type BucketScopeCursor,
	beginDurableWorkTransfer,
	CONSISTENCY_TABLES,
	type ConsistencyEntry,
	clearSyncRecoverySourceSizeFailure,
	computeRowStateHash,
	computeTableBucketDigests,
	computeTableStateDigest,
	consistencyOrderingSelect,
	createChangeLogEntry,
	DURABLE_WORK_MAX_ATTEMPTS,
	type DurableWorkRow,
	deadLetterDurableWork,
	deadLetterExpiredDurableWork,
	drainExternalWakeErasuresAfterCommit,
	externalWakePayloadToStore,
	findAdvisoryById,
	findChangeLogEntryByHlc,
	findConnectorHandleForSyncNotification,
	findHostWorkSpoolCapabilityById,
	findLatestChangeForRowAfterHlc,
	findMessageForSyncBroadcast,
	findTaskById,
	findThreadTitleById,
	getBackfillableEntriesSorted,
	getBackfillablePksSorted,
	getBucketScopePage,
	getCachedRowStateHashes,
	getChangeLogHlcAtOffset,
	getHostMetaValue,
	getPkColumn as getPkColumnTyped,
	getSyncRecoveryRetryDelay,
	hostRowWritesTaskRowKeys,
	InvalidDurableWorkRowError,
	insertDurableWork,
	isBucketDigestSummary,
	isBucketScope,
	isSpokeEntryOutbound,
	isTableBucketDigests,
	isTableStateDigest,
	LOCAL_WORK_TARGET,
	listChangeLogEntriesAfterHlcForPeer,
	listSpokeChangeLogEntriesAfterHlc,
	loadRowEquivalences,
	mergeDiffEntries,
	mergeDiffPks,
	mismatchedBuckets,
	type NoOpPullEvidence,
	type RowEquivalences,
	readPendingPeerTargetedDurableWork,
	readTransferringDurableWork,
	reclassifyTransferExhaustedDeadLetters,
	recordChangeLogSupplier,
	recordNoOpPulls,
	recordSyncRecoveryConflict,
	refreshTableBucketDigests,
	refusesTaskRowKeylessPeer,
	restartIntakeTransferWait,
	rollbackUnsentDurableWorkTransfer,
	summarizeBucketDigests,
	sweepStaleTransferringDurableWork,
	switchOnKeyedTaskMerge,
	syncableWhereClause,
	TABLE_DIGEST_BUCKET_COUNT,
	taskRowKeysUpgradeRequired,
	type VaultKeyRingManager,
	validateColumnName,
} from "@bound/core";
import type {
	AdvisoryChangedEvent,
	ChangeLogEntry,
	Logger,
	Message,
	RelayKind,
	SyncedTableName,
	TypedEventEmitter,
} from "@bound/shared";
import {
	buildAdvisoryChangedEvent,
	classifyAppliedAdvisory,
	createScopedTraceCollector,
	getTraceExporter,
	HLC_ZERO,
	isAdvisoryReopen,
	reExportSpans,
	SPOOL_TRANSFER_MAX_FRAME_BYTES,
	VAULT_KEY_SYNC_TIMEOUT_MS,
	type VaultKeyRing,
} from "@bound/shared";
import { advancePeerCursorFromAck, getPeerCursor, updatePeerCursor } from "./peer-cursor.js";
import {
	RECOVERY_CAPABILITY,
	RECOVERY_NOTICE_CAPABILITY,
	RECOVERY_PAGE_CAPABILITY,
	RECOVERY_PROOF_CAPABILITY,
	type RecoveryCapability,
} from "./recovery-capability.js";
import {
	getRecoveryObligation,
	type RecoveryObligation,
	sameRecoveryGap,
} from "./recovery-obligation.js";
import { firstRecoveryPage, type RecoveryPagePosition } from "./recovery-page.js";
import { readRecoveryPageOffThread } from "./recovery-page-reader.js";
import {
	RECOVERY_PAGE_PACE_MS,
	type RecoveryPageReply,
	type RecoveryPageRequest,
} from "./recovery-page-wire.js";
import {
	createRecoverySession,
	type RecoveryProofReply,
	type RecoveryProofRequest,
	validateRecoveryClaim,
} from "./recovery-session.js";
import { RECOVERY_CHECKPOINT_PAUSE_MS, type verifyRecoveryState } from "./recovery-verification.js";
import {
	applyColumnChunk as applyColumnChunkFn,
	applySnapshotRowsWithCounts,
	getPkColumn,
	type RowApplyCounts,
	replayEvents,
	rollbackKeepingOriginalError,
	validateTableName,
} from "./reducers.js";
import { retireSatisfiedReplayHoles } from "./replay-holes.js";
import {
	type BackfillSpan,
	type BackfillTrigger,
	type ConsistencyServingSpan,
	injectConsistencyTraceCarrier,
	recordActiveConnection,
	startBackfill,
	startConsistencyServing,
	startReplicationDrain,
	validateConsistencyTraceCarrier,
} from "./telemetry.js";
import { MicrotaskCoalescer } from "./ws-coalescer.js";
import type {
	ChangelogAckPayload,
	ChangelogPushPayload,
	RelayAckPayload,
	RelayDeliverPayload,
	RelaySendPayload,
	RowPullAckPayload,
	RowPullRequestPayload,
	RowPullResponsePayload,
	RowPullResult,
	SnapshotAckPayload,
	SnapshotChunkPayload,
	SnapshotEndPayload,
	SpoolTransferAckPayload,
	SpoolTransferPayload,
	SyncStreamCancelPayload,
	VaultKeySyncPayload,
} from "./ws-frames.js";
import { encodeFrame, WsMessageType } from "./ws-frames.js";

const MAX_FORWARDED_TRACE_DATA_BYTES = 64 * 1024;
const MAX_FORWARDED_TRACE_SPANS = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSerializedConsistencySpan(value: unknown): boolean {
	if (!isRecord(value)) return false;
	if (
		typeof value.traceId !== "string" ||
		!/^[0-9a-f]{32}$/i.test(value.traceId) ||
		typeof value.spanId !== "string" ||
		!/^[0-9a-f]{16}$/i.test(value.spanId) ||
		(value.parentSpanId !== undefined &&
			(typeof value.parentSpanId !== "string" || !/^[0-9a-f]{16}$/i.test(value.parentSpanId))) ||
		typeof value.name !== "string" ||
		typeof value.kind !== "number" ||
		!Number.isFinite(value.kind) ||
		typeof value.startTimeUnixNano !== "string" ||
		typeof value.endTimeUnixNano !== "string" ||
		!isRecord(value.attributes) ||
		!isRecord(value.status) ||
		typeof value.status.code !== "number" ||
		!Array.isArray(value.events)
	)
		return false;
	try {
		BigInt(value.startTimeUnixNano);
		BigInt(value.endTimeUnixNano);
	} catch {
		return false;
	}
	return value.events.every(
		(event) =>
			isRecord(event) &&
			typeof event.name === "string" &&
			typeof event.timeUnixNano === "string" &&
			(event.attributes === undefined || isRecord(event.attributes)),
	);
}

function forwardConsistencyTraceData(
	traceData: unknown,
	exporter: ReturnType<typeof getTraceExporter>,
	logger?: WsTransportConfig["logger"],
): void {
	if (
		typeof traceData !== "string" ||
		new TextEncoder().encode(traceData).byteLength > MAX_FORWARDED_TRACE_DATA_BYTES
	)
		return;
	try {
		const spans: unknown = JSON.parse(traceData);
		if (
			Array.isArray(spans) &&
			spans.length <= MAX_FORWARDED_TRACE_SPANS &&
			spans.every(isSerializedConsistencySpan)
		)
			reExportSpans(spans, exporter, logger);
	} catch {
		// Observability forwarding must never disrupt consistency handling.
	}
}

export interface WsTransportConfig {
	db: Database;
	siteId: string;
	eventBus: TypedEventEmitter;
	logger?: Logger;
	isHub?: boolean;
	/** Injected by the daemon launcher, which has the subprocess entry point. */
	verifyRecovery?: typeof verifyRecoveryState;
	/** Enable only in a launcher that can dispatch the recovery subprocess. */
	recoveryPages?: boolean;
	/** Alternate reader for deterministic admission and lifecycle tests. */
	readRecoveryPage?: typeof readRecoveryPageOffThread;
	/** Wall clock used for durable recovery retry delays. */
	recoveryNow?: () => number;
	/** Monotonic clock for reader admission and socket-local receipt lifetime. */
	recoveryMonotonicNow?: () => number;
	/** First backoff delay after a refused spool send (#456). Default 200ms. */
	spoolBackoffInitialMs?: number;
	/** Cap on the doubling spool backoff delay (#456). Default 5s. */
	spoolBackoffMaxMs?: number;
	/**
	 * Minimum interval between aggregate "still refusing" warnings while a peer's
	 * spool sends stay refused (#596). Default 30s.
	 */
	spoolRefusalSummaryMs?: number;
	/**
	 * Encoded bytes one synchronous changelog drain pass may write before it
	 * yields the socket (#596 follow-up). The pass marks the peer for an ordered
	 * re-drain and continues on the next event-loop turn, after a writable spool
	 * drain, so a changelog backlog cannot monopolize every writable window.
	 * Default 1 MiB, half the default 2 MiB backpressure limit.
	 */
	changelogDrainSliceBytes?: number;
	/**
	 * Encoded-byte budget for one batched SPOOL_TRANSFER frame (#664). A batch
	 * whose frame exceeds it is split; a single row that exceeds it still ships
	 * alone if it fits {@link spoolTransferMaxFrameBytes}. Default 1 MiB.
	 */
	spoolTransferFrameBudgetBytes?: number;
	/**
	 * Largest SPOOL_TRANSFER frame the transport can carry (#664). A row whose
	 * single-entry frame exceeds it is dead-lettered instead of sent. Default
	 * 16 MiB, Bun's WebSocket `maxPayloadLength`.
	 */
	spoolTransferMaxFrameBytes?: number;
	/**
	 * Encoded-byte budget for one ROW_PULL_REQUEST frame (#1102). A pull whose
	 * request frame exceeds it is sent as several requests, one after another.
	 * Default 1 MiB, far below Bun's 16 MiB `maxPayloadLength`.
	 */
	rowPullRequestFrameBytes?: number;
	/**
	 * Local vault key ring (replicated credential store, R-CS9/R-CS10). When set,
	 * every authenticated peer link exchanges `VAULT_KEY_SYNC` right after
	 * `addPeer`; when absent the frame is ignored.
	 */
	vaultKeyRing?: VaultKeyRingManager;
	/** Spoke-side wait for the peer's `VAULT_KEY_SYNC` (R-CS9). Default 10s. */
	vaultKeySyncTimeoutMs?: number;
	/**
	 * Called once per newly observed conflicting `key_id` (differing active key
	 * bytes, R-CS10) so the host can raise one deduplicated operator advisory.
	 */
	onVaultKeyConflict?: (keyId: string, peerSiteId: string) => void;
	/** Called when a connection's `credentials` catch-up flag flips (R-CS9). */
	onCredentialsCatchUpChange?: (peerSiteId: string, complete: boolean) => void;
	/**
	 * Hub only: called with each listed peer's horizon (ms on this host's clock)
	 * so every host can tell a connected host whose heartbeat is behind in the
	 * changelog from an offline one (#1042). A connected peer's horizon is now plus
	 * {@link connectedPeerGraceMs}; a departed peer keeps the horizon its last sight
	 * gave it. Called at start, when a new peer connects, on every
	 * {@link connectedPeersRefreshMs} tick, and on `connected_peers:refresh`, so a
	 * failed write is retried and horizons keep moving. Never called during shutdown.
	 */
	onConnectedPeersChange?: (horizons: Record<string, number>, nowMs: number) => void;
	/**
	 * Hub only: the horizons this hub last published, read at {@link WsTransport.start}.
	 * A restarted hub keeps each peer only until that horizon, so restarts never
	 * extend a departed peer's listing.
	 */
	previouslyConnectedPeers?: () => Record<string, number>;
	/** How long after the hub's last sight a peer stays listed. Default 5 minutes. */
	connectedPeerGraceMs?: number;
	/** How often the hub re-announces the connected set. Default 1 minute. */
	connectedPeersRefreshMs?: number;
	/** Clock for connected-peer horizons; tests inject one. Default `Date.now`. */
	now?: () => number;
}

interface SpoolBackoffState {
	timer: ReturnType<typeof setTimeout> | null;
	delayMs: number;
	/** The retry must re-send transferring rows a refused drain was carrying. */
	resendTransferring: boolean;
}

/**
 * Outbound frame classes for per-peer send instrumentation (#596). A fixed set,
 * so per-peer stats stay bounded regardless of traffic.
 */
export type OutboundFrameClass =
	"changelog" | "spool" | "inference" | "tool_relay" | "consistency" | "snapshot";

/** Cumulative and since-last-mark send counters for one frame class. */
export interface OutboundFrameClassStats {
	frames: number;
	bytes: number;
	refusedFrames: number;
	refusedBytes: number;
	/** Frames/bytes accepted since the last refusal transition or summary. */
	windowFrames: number;
	windowBytes: number;
}

const INFERENCE_SPOOL_KINDS: ReadonlySet<string> = new Set([
	"inference",
	"inference_part",
	"stream_chunk",
	"stream_end",
	"cache_warm",
]);

/** Cap on the `<streamId>:<kind>` keys a hub keeps for per-stream logging (#1097). */
const STREAM_LOG_KEY_CAP = 2048;

/** Insert into a bounded FIFO map, evicting the oldest key past the cap. */
function rememberBounded<V>(map: Map<string, V>, key: string, value: V): void {
	map.set(key, value);
	if (map.size > STREAM_LOG_KEY_CAP) {
		const oldest = map.keys().next();
		if (!oldest.done) map.delete(oldest.value);
	}
}
const TOOL_RELAY_SPOOL_KINDS: ReadonlySet<string> = new Set([
	"tool_call",
	"client_tool",
	"client_result",
	"result",
	"error",
	"resource_read",
	"prompt_invoke",
]);

/** Attribute a SPOOL_TRANSFER batch to inference, tool relay, or generic spool traffic. */
function classifySpoolBatch(rows: readonly DurableWorkRow[]): OutboundFrameClass {
	let frameClass: OutboundFrameClass | null = null;
	for (const row of rows) {
		const rowClass: OutboundFrameClass = INFERENCE_SPOOL_KINDS.has(row.kind)
			? "inference"
			: TOOL_RELAY_SPOOL_KINDS.has(row.kind)
				? "tool_relay"
				: "spool";
		if (frameClass === null) frameClass = rowClass;
		else if (frameClass !== rowClass) return "spool";
	}
	return frameClass ?? "spool";
}

/** A peer whose spool sends are being refused (#596 transition logging). */
interface SpoolRefusalState {
	sinceMs: number;
	lastSummaryMs: number;
	refusals: number;
	refusedRows: number;
	refusedBytes: number;
	/** Write/sweep drains skipped because the peer was pressure-latched. */
	coalesced: number;
}

interface PeerConnection {
	sendFrame: (frame: Uint8Array) => boolean;
	ping: () => void;
	symmetricKey: Uint8Array;
	peerSiteId: string;
	/** Identity of the socket owner behind this peer's sendFrame closure (#253
	 * spool-wedge canary). On a spoke this is the WsSyncClient.instanceId whose
	 * live socket the closure writes into; on a hub it is the ServerWebSocket
	 * connection id. Logged alongside "WsTransport spool send" so a shipped frame
	 * directly names which client instance's socket it entered — comparable
	 * against that instance's "WsSyncClient socket open" log to catch a closure
	 * bound to a dead/stale socket object. Optional: legacy addPeer call sites and
	 * tests that omit it read undefined. */
	ownerId?: string;
	/** Per-connection credentials catch-up state (R-CS9); reset with the connection. */
	credentials: CredentialsCatchUpState;
	reportedRecoveryGap?: boolean;
	recoveryNotice?: { sent?: RecoveryObligation; pages?: true };
	recoveryTransfer?: {
		gap: RecoveryObligation;
		sequence: number;
		next: RecoveryPagePosition | null;
		lastRequestAt: number;
		controller?: AbortController;
	};
	recoverySession?: ReturnType<typeof createRecoverySession>;
}

interface CredentialsCatchUpState {
	vaultKeySyncApplied: boolean;
	dataCaughtUp: boolean;
	snapshotPending: boolean;
	complete: boolean;
	vaultKeySyncTimer: ReturnType<typeof setTimeout> | null;
}

function freshCredentialsCatchUpState(): CredentialsCatchUpState {
	return {
		vaultKeySyncApplied: false,
		dataCaughtUp: false,
		snapshotPending: false,
		complete: false,
		vaultKeySyncTimer: null,
	};
}

/**
 * WsTransport manages event-driven changelog replication over WebSocket.
 *
 * - Listens for changelog:written events
 * - Batches entries via MicrotaskCoalescer
 * - Sends changelog_push frames to peers (with echo suppression)
 * - Receives changelog_push/ack frames from peers
 * - Drains missed entries on reconnection
 */
/**
 * Canonical order for snapshot seeding: parent tables before children,
 * so foreign-key dependencies are satisfied on INSERT OR REPLACE.
 */
/**
 * Max encoded frame size for a single snapshot chunk (4 MB).
 * Bun's default maxPayloadLength is 16 MB — staying well under this
 * prevents the server from dropping oversized frames. Tables like
 * `files` can have rows with large content blobs that easily exceed
 * 16 MB when 100 rows are batched together.
 */
const MAX_SNAPSHOT_FRAME_BYTES = 4 * 1024 * 1024;
/**
 * Max encoded frame size for a single changelog push (1 MiB).
 * Kept below the default WebSocket backpressureLimit (2 MiB) so an individual
 * changelog frame does not immediately trip backpressure on an idle socket.
 */
const MAX_CHANGELOG_FRAME_BYTES = 1 * 1024 * 1024;
/**
 * Default encoded-byte budget for a batched SPOOL_TRANSFER frame (1 MiB).
 * Row count alone does not bound a frame: escape-heavy JSON payloads grow on
 * re-serialization, and the envelope plus encryption add more (#664). Kept
 * below the default 2 MiB backpressureLimit like changelog frames.
 */
const MAX_SPOOL_FRAME_BYTES = 1 * 1024 * 1024;
/**
 * Default encoded-byte budget for one ROW_PULL_REQUEST frame (#1102). The hub
 * rejects a message over Bun's 16 MiB `maxPayloadLength` by closing the socket,
 * so a large pull is sent as several requests that each fit this budget.
 */
const MAX_ROW_PULL_REQUEST_FRAME_BYTES = 1 * 1024 * 1024;

type EncodedRowPullRequest = {
	requestId: string;
	tables: RowPullRequestPayload["tables"];
	frame: Uint8Array;
};

/**
 * #1102: one row pull sent as several requests, one after another. `queue`
 * holds the parts not yet sent, encoded only when their turn comes. A
 * unique-name table a queued part carries stays open, so its live rows stay
 * held until every part carrying it has been sent and answered.
 */
type RowPullSplit = { queue: Array<RowPullRequestPayload["tables"]> };

const rowPullKeyCount = (tables: RowPullRequestPayload["tables"]): number =>
	tables.reduce((sum, t) => sum + t.pks.length, 0);

/** Split a row-pull table list after its first `at` keys, keeping table order. */
function splitRowPullTables(
	tables: RowPullRequestPayload["tables"],
	at: number,
): [RowPullRequestPayload["tables"], RowPullRequestPayload["tables"]] {
	const left: RowPullRequestPayload["tables"] = [];
	const right: RowPullRequestPayload["tables"] = [];
	let seen = 0;
	for (const entry of tables) {
		const take = Math.max(0, Math.min(entry.pks.length, at - seen));
		if (take === entry.pks.length) left.push(entry);
		else if (take === 0) right.push(entry);
		else {
			left.push({ table: entry.table, pks: entry.pks.slice(0, take) });
			right.push({ table: entry.table, pks: entry.pks.slice(take) });
		}
		seen += entry.pks.length;
	}
	return [left, right];
}

interface EncodedSpoolFrame {
	frame: Uint8Array;
	rows: DurableWorkRow[];
}

interface OversizedSpoolRow {
	row: DurableWorkRow;
	frameBytes: number;
}

function toSpoolTransferPayload(rows: DurableWorkRow[]): SpoolTransferPayload {
	return {
		entries: rows.map((row) => ({
			id: row.id,
			target_site_id: row.target_site_id,
			source_site: row.source_site,
			kind: row.kind,
			payload: JSON.parse(row.payload),
			idempotency_key: row.idempotency_key,
			ref_id: row.ref_id,
			stream_id: row.stream_id,
			expires_at: row.expires_at,
			received_at: row.received_at,
			// Carry the OTEL trace carrier byte-for-byte so a hub-forwarded or
			// peer-delivered row's consumer span parents correctly across the hop (#261).
			trace_context: row.trace_context,
			// The row is `transferring` with its generation token retained
			// (begun by beginDurableWorkTransfer, or resumed with the same token on
			// reconnect). Ship the token so the receiver echoes it in the ack and
			// the sender retires EXACTLY this generation — never whatever token the
			// row currently carries after a boot-recovery re-begin.
			token: row.claim_token ?? "",
		})),
	};
}

/**
 * Encode rows into SPOOL_TRANSFER frames by measured encoded size (#664): a
 * batch whose frame exceeds `budget` is halved until every multi-row frame
 * fits it. A lone row may exceed the budget up to `limit`; past `limit` it is
 * reported oversized instead of encoded into a frame the peer cannot accept.
 * Frames preserve the input row order.
 */
function encodeSpoolTransferFrames(
	rows: DurableWorkRow[],
	symmetricKey: Uint8Array,
	budget: number,
	limit: number,
): { frames: EncodedSpoolFrame[]; oversized: OversizedSpoolRow[] } {
	if (rows.length === 0) return { frames: [], oversized: [] };
	const frame = encodeFrame(
		WsMessageType.SPOOL_TRANSFER,
		toSpoolTransferPayload(rows),
		symmetricKey,
	);
	if (frame.byteLength <= budget) return { frames: [{ frame, rows }], oversized: [] };
	if (rows.length === 1) {
		const [row] = rows as [DurableWorkRow];
		return frame.byteLength <= limit
			? { frames: [{ frame, rows }], oversized: [] }
			: { frames: [], oversized: [{ row, frameBytes: frame.byteLength }] };
	}
	const mid = Math.floor(rows.length / 2);
	const left = encodeSpoolTransferFrames(rows.slice(0, mid), symmetricKey, budget, limit);
	const right = encodeSpoolTransferFrames(rows.slice(mid), symmetricKey, budget, limit);
	return {
		frames: [...left.frames, ...right.frames],
		oversized: [...left.oversized, ...right.oversized],
	};
}

function toChangelogWireEntries(entries: ChangeLogEntry[]): ChangelogPushPayload["entries"] {
	return entries.map((entry) => ({
		hlc: entry.hlc,
		table_name: entry.table_name,
		row_id: entry.row_id,
		site_id: entry.site_id,
		timestamp: entry.timestamp,
		row_data: JSON.parse(entry.row_data) as Record<string, unknown>,
	}));
}

interface EncodedChangelogFrame {
	frame: Uint8Array;
	lastHlc: string;
	entryCount: number;
}

function encodeChangelogFrames(
	entries: Array<{
		hlc: string;
		table_name: string;
		row_id: string;
		site_id: string;
		timestamp: string;
		row_data: Record<string, unknown>;
	}>,
	symmetricKey: Uint8Array,
): EncodedChangelogFrame[] {
	if (entries.length === 0) return [];
	const payload: ChangelogPushPayload = { entries };
	const frame = encodeFrame(WsMessageType.CHANGELOG_PUSH, payload, symmetricKey);
	if (frame.length <= MAX_CHANGELOG_FRAME_BYTES || entries.length === 1) {
		return [{ frame, lastHlc: entries[entries.length - 1].hlc, entryCount: entries.length }];
	}

	const mid = Math.floor(entries.length / 2);
	return [
		...encodeChangelogFrames(entries.slice(0, mid), symmetricKey),
		...encodeChangelogFrames(entries.slice(mid), symmetricKey),
	];
}

/** Resolves to T only when T lists every SyncedTableName. */
type CoversEverySyncedTable<T extends readonly SyncedTableName[]> = [
	Exclude<SyncedTableName, T[number]>,
] extends [never]
	? T
	: { missingSyncedTables: Exclude<SyncedTableName, T[number]> };

// Default wire order of the pre-expanded consistency exchange.
const LEGACY_CONSISTENCY_TABLES = CONSISTENCY_TABLES.slice(
	0,
	CONSISTENCY_TABLES.indexOf("api_usage") + 1,
);

const SNAPSHOT_TABLE_ORDER = [
	"users",
	"hosts",
	"cluster_config",
	"threads",
	"messages",
	"turns",
	"api_usage",
	"semantic_memory",
	"memory_edges",
	"tasks",
	"connector_handles",
	"webhooks",
	"rss_feeds",
	"checks",
	"client_sessions",
	"mcp_auth_challenges",
	"model_routing_rules",
	"route_drains",
	"model_aliases",
	"files",
	"advisories",
	"skills",
	"agents",
	"credentials",
] as const satisfies readonly SyncedTableName[];
SNAPSHOT_TABLE_ORDER satisfies CoversEverySyncedTable<typeof SNAPSHOT_TABLE_ORDER>;

/** Per-peer snapshot seeding progress (hub-side). */
interface SnapshotState {
	tableIndex: number;
	offset: number;
	lastRowid: number;
	snapshotHlc: string;
	draining: boolean;
	stmt: Statement | null;
	/** Rows from the current DB query, split across multiple send cycles. */
	pendingRows?: Array<Record<string, unknown>>;
	/** Current position within pendingRows. */
	pendingCursor?: number;
	/** Raw rows (with _bound_rowid) for cursor rewind on backpressure. */
	pendingRowsRaw?: Array<Record<string, unknown>>;
	/** Whether the current batch is the last for this table. */
	pendingIsLastBatch?: boolean;
}

/**
 * One table's accumulated consistency advertisement on the requesting side.
 * `digestMatch` marks a table the responder short-circuited with a verified
 * equal state digest (#248): it carries no rows and must not be diffed.
 * `digestRejected` marks a short-circuit claim that failed verification; the
 * table carries no rows either, so it is skipped for this cycle rather than
 * diffed against an empty advertisement.
 * `bucketScope` limits the advertisement to those digest buckets (#410); the
 * diff then compares only local rows in the same buckets.
 */
type ConsistencyTableData = {
	count: number;
	pks: string[];
	entries?: ConsistencyEntry[];
	digestMatch?: boolean;
	digestRejected?: boolean;
	bucketScope?: number[];
};

/**
 * Responder-side bucket state carried across pages (#410): the requester's
 * per-table bucket digests, plus the scope and `(bucket, pk)` cursor of the
 * table currently streaming, when it is bucket-scoped.
 */
type ConsistencyBucketStreamState = {
	remote: Map<string, string[]>;
	scope?: number[];
	after?: BucketScopeCursor;
	/** Event-loop turns already spent warming this table's bucket digests. */
	refreshRounds?: number;
};

/** Requester-side resume position; `bucketScope` belongs to `tableIndex`. */
type ConsistencyCursor = { tableIndex: number; offset: number; bucketScope?: number[] };

/** Responder-side progress of one consistency stream, carried across its pages. */
type ConsistencyStreamProgress = {
	startedAt: number;
	pagesSent: number;
	pauses: number;
	pausedMs: number;
};

function newConsistencyStreamProgress(): ConsistencyStreamProgress {
	return { startedAt: performance.now(), pagesSent: 0, pauses: 0, pausedMs: 0 };
}

type ConsistencyStream = {
	peer: PeerConnection;
	serving: ConsistencyServingSpan;
	servingCompleted?: boolean;
};

type RowPullStream = {
	peer: PeerConnection;
	requestId: string;
	tables: RowPullRequestPayload["tables"];
	applyReport: boolean;
	timer?: Timer;
	/** Retries the refused frame; absent while a continuation is scheduled. */
	resume?: () => boolean;
};

// These tables have a partial UNIQUE index over live names. A local live
// predecessor must be tombstoned before its replacement can take the name.
const ROW_PULL_UNIQUE_NAME_TABLES = new Set(["webhooks", "rss_feeds", "checks"]);

/** #1083: per table, the pre-pull local hash and advertised entry of each row pulled on a hash mismatch. */
type NoOpCandidate = {
	before: Map<string, string>;
	remote: Map<string, ConsistencyEntry>;
	existing: RowEquivalences | undefined;
};

type IncomingRowPullTable = {
	remaining: Set<string>;
	counts: RowApplyCounts;
	livePages: Array<Array<Record<string, unknown>>>;
	/** #1083: recorded page by page as each page is applied; `chunked` pks are never recorded. */
	noOp?: { peer: string; candidate: NoOpCandidate; chunked: Set<string> };
};

type IncomingRowPull = {
	peer: PeerConnection;
	tables: Map<string, IncomingRowPullTable>;
	resolve: (result: RowPullResult) => void;
	reject: (error: Error) => void;
	timer: Timer;
	/** Starts a fresh no-progress deadline; called when a page adds requested rows (#1033). */
	rearm: () => Timer;
	onFrame?: () => void;
	finished: boolean;
	applyReport: boolean;
	/** #1083: page recordings, in arrival order; the request settles only after them. */
	recording: Promise<void>;
	/** Called when the last page arrives, before the request settles (#1102). */
	onFinished?: () => void;
	/** Set when this request is one part of a split pull (#1102). */
	split?: RowPullSplit;
	/**
	 * #1102: the request frame, while a backpressured socket has refused it. The
	 * hub has not seen the request; {@link WsTransport.resumeRowPullRequests}
	 * sends it once the socket drains, within the no-progress deadline.
	 */
	unsentFrame?: Uint8Array;
	/** Sees each page's requested rows as the hub sent them, before they are applied. */
	onRows?: (table: string, rows: Array<Record<string, unknown>>) => void;
};

/** A consistency stream parked on a refused send, waiting for the socket to drain. */
type ParkedConsistencyStream = {
	frame: Uint8Array;
	allDone: boolean;
	nextTableIndex: number;
	nextOffset: number;
	nextCursor?: string;
	tables: SyncedTableName[];
	requestId?: string;
	stream: ConsistencyStream;
	backpressureStartedAt?: number;
	counts: Map<number, number>;
	remoteDigests: Map<string, string>;
	bucketState: ConsistencyBucketStreamState;
	progress: ConsistencyStreamProgress;
};

/** Where a timed-out consistency exchange stood when its deadline fired. */
interface ConsistencyTimeoutDetails {
	requestId: string;
	elapsedMs: number;
	responseCount: number;
	lastPhase: "awaiting_first_response" | "between_pages";
	cursor: { tableIndex: number; offset: number };
	lastResponse?: {
		table: string;
		tableIndex?: number;
		hasMore: boolean;
		rows: number;
		agoMs: number;
	};
}

function describeConsistencyTimeout(details: ConsistencyTimeoutDetails): string {
	const last = details.lastResponse;
	const lastText = last
		? `, last response ${last.table} (table ${last.tableIndex ?? "?"}, ${last.rows} rows, has_more=${last.hasMore}) ${Math.round(last.agoMs)}ms ago`
		: "";
	return ` [request ${details.requestId}, ${details.lastPhase}, ${details.responseCount} responses, elapsed ${Math.round(details.elapsedMs)}ms, cursor table ${details.cursor.tableIndex} offset ${details.cursor.offset}${lastText}]`;
}

/**
 * A consistency request made no progress for five minutes: no response
 * advanced its cursor (#1033). The
 * spoke's partial-wedge detector treats repeated timeouts with a frozen hub
 * changelog cursor as a stall. `details` names the request and how far the
 * exchange got, so a timeout log distinguishes a hub that never answered from
 * one that stalled between pages.
 */
export class ConsistencyTimeoutError extends Error {
	readonly details?: ConsistencyTimeoutDetails;
	constructor(details?: ConsistencyTimeoutDetails) {
		super(
			`Consistency check timed out (5m) without progress${details ? describeConsistencyTimeout(details) : ""}`,
		);
		this.name = "ConsistencyTimeoutError";
		this.details = details;
	}
}

function sameBucketScope(
	left: readonly number[] | undefined,
	right: readonly number[] | undefined,
) {
	if (left === undefined || right === undefined) return left === right;
	return left.length === right.length && left.every((bucket, index) => bucket === right[index]);
}

interface ConsistencyObserver {
	requestSent(details: {
		resumeUsed: boolean;
		resumeTableIndex: number;
		resumeOffset: number;
		digestCount?: number;
	}): void;
	response(details: {
		tableIndex: number;
		nextOffset: number;
		rowCount: number;
		observedAt?: number;
		digestMatch?: boolean;
	}): void;
	complete(reason: "all_done" | "table_count_match", observedAt?: number): void;
	timeout(cursor: { tableIndex: number; offset: number }): void;
	/** The connection the request was sent on closed or was replaced (#306). */
	disconnected(cursor: { tableIndex: number; offset: number }): void;
	sendFailed(): void;
}

export class WsTransport {
	private changelogCoalescer: MicrotaskCoalescer<ChangeLogEntry>;
	private peerConnections: Map<string, PeerConnection> = new Map();
	private changelogWrittenListener:
		((event: { hlc: string; tableName: string; siteId: string }) => void) | null = null;
	private durableWorkWrittenListener:
		((event: { id: string; target_site_id: string }) => void) | null = null;
	/** Periodic stale durable-work recovery sweep (R-DW10/R-DW11 running-process leg). */
	private staleDurableWorkSweepTimer: ReturnType<typeof setInterval> | null = null;
	/** Per-peer snapshot seeding progress. */
	private snapshotStates = new Map<string, SnapshotState>();
	/**
	 * Peers with a refused (backpressured) changelog range after `last_sent`
	 * (#305). While a peer is listed, live pushes to it are held back so a later
	 * entry can never reach the wire — and be ACKed — ahead of the refused one;
	 * ACKs are clamped to `last_sent`; and {@link resumeChangelogDrain} re-drains
	 * the whole range in HLC order once the socket accepts writes again.
	 */
	private changelogResendNeeded = new Set<string>();
	/**
	 * Per peer, how far a completed drain has read `change_log` (#888). Every entry
	 * at or before `through` was committed before that read, so the read saw it;
	 * the ones in `(sent, through]` were not outbound to this peer. While
	 * `last_sent` still equals `sent`, a live drain starts at `through` instead of
	 * walking those rows again. In memory only; cursors, ACKs and pruning never
	 * see it, and a new connection starts without one.
	 */
	private changelogScannedThrough = new Map<
		string,
		{ sent: string; through: string; suppliers: string | null }
	>();
	/**
	 * Recently emitted synced advisory changes, keyed `<id>:<transition>:<status>:<stamp>`
	 * (#343). A hub re-forward or a repeated non-status edit of the same row maps
	 * to the same key and does not re-emit `advisory:changed`. Bounded FIFO; the
	 * delivery path's idempotency key is the durable backstop.
	 */
	private emittedAdvisoryChanges = new Set<string>();
	/** Per-peer backoff retry after a refused (backpressured) spool send (#456). */
	private spoolBackoff = new Map<string, SpoolBackoffState>();
	/** Per peer, the `intake` rows in transfer not sent again since it reconnected (#1005). */
	private intakeResendsOwed = new Map<string, Set<string>>();
	/** Peers whose spool sends are currently refused, for transition logging (#596). */
	private spoolRefusals = new Map<string, SpoolRefusalState>();
	/**
	 * Hub only (#1097): when each `<streamId>:<kind>` first arrived here, so the
	 * forward line can say how long the hub held it. Bounded FIFO.
	 */
	private streamRowsReceived = new Map<string, number>();
	/** Hub only (#1097): `<streamId>:<kind>` keys whose first forward was logged. Bounded FIFO. */
	private streamRowsForwarded = new Map<string, true>();
	/** Per-peer outbound send counters by frame class (#596). */
	private frameStats = new Map<string, Map<OutboundFrameClass, OutboundFrameClassStats>>();
	/** Per-peer continuation of a changelog drain that yielded its slice (#596 follow-up). */
	private changelogContinuations = new Map<string, ReturnType<typeof setTimeout>>();
	/** True between {@link start} and {@link stop}; backoff retries arm only while running. */
	private running = false;
	/** Hub only: departed peers still listed, with the horizon their last sight gave them (#1042). */
	private departedPeers = new Map<string, number>();
	/** Hub only: re-announces the connected set so horizons keep moving (#1042). */
	private connectedPeersRefreshTimer: ReturnType<typeof setInterval> | null = null;
	private connectedPeersRefreshListener: (() => void) | null = null;
	/** Matches `CLIENT_SESSION_HOST_STALE_MS`, the window wakeup routing trusts a heartbeat for. */
	private static readonly CONNECTED_PEER_GRACE_MS = 5 * 60_000;
	/**
	 * A connected peer's published horizon is at least grace − refresh (4 minutes)
	 * ahead of the hub's clock at every write, so a spoke keeps listing it through
	 * a hub freeze plus sync lag of up to that long.
	 */
	private static readonly CONNECTED_PEERS_REFRESH_MS = 60_000;
	private static readonly SPOOL_BACKOFF_INITIAL_MS = 200;
	private static readonly SPOOL_BACKOFF_MAX_MS = 5_000;
	private static readonly SPOOL_REFUSAL_SUMMARY_MS = 30_000;
	private static readonly CHANGELOG_REFUSAL_WARN_INTERVAL_MS = 60_000;
	/** Per peer, when a changelog refusal last warned and how many were folded since. */
	private changelogRefusalWarnings = new Map<string, { lastWarnMs: number; suppressed: number }>();
	private static readonly CHANGELOG_DRAIN_SLICE_BYTES = 1_048_576;
	private static readonly CHANGELOG_RETRY_MIN_MS = 5 * 60_000;
	private static readonly CHANGELOG_RETRY_MAX_MS = 60 * 60_000;
	private static readonly HELD_CHANGE_WARN_INTERVAL_MS = 60 * 60_000;

	constructor(private config: WsTransportConfig) {
		this.changelogCoalescer = new MicrotaskCoalescer((entries) => {
			this.flushChangelogEntries(entries);
		});
	}

	// Capability is learned from an authenticated handshake, never a replicated host row.
	// Keep it across an ordinary disconnect, but fail closed on process restart.
	private recoveryPeers = new Map<string, () => boolean>();
	private recoveryWork?: Promise<void>;
	private recoveryReader?: string;
	// A reservation holds no worker or request body. At most one per connected peer.
	private recoveryWaiters?: Map<string, { gap: RecoveryObligation; expires?: number }>;
	private static readonly RECOVERY_TURN_MS = 5_000;

	private recoveryPageWork?: Promise<void>;
	private recoveryPageAvailableAt = 0;
	private recoveryProofAvailableAt = 0;

	private recoveryClock(): number {
		return this.config.recoveryMonotonicNow?.() ?? performance.now();
	}

	/** Call after stop() to reap recovery children before releasing the database. */
	async waitForRecoveryIdle(): Promise<void> {
		await Promise.all([this.recoveryWork, this.recoveryPageWork]);
	}

	supportsRecoveryPages(): boolean {
		return this.running && this.config.isHub === true && this.config.recoveryPages === true;
	}

	supportsRecoveryProof(): boolean {
		return this.supportsRecoveryPages() && this.config.verifyRecovery !== undefined;
	}

	handleRecoveryPageRequest(
		peerSiteId: string,
		request: RecoveryPageRequest,
		watchCredentials: (abort: () => void) => () => void,
	): void {
		const peer = this.peerConnections.get(peerSiteId);
		const credentials = this.recoveryPeers.get(peerSiteId);
		if (!this.supportsRecoveryPages() || !peer?.recoveryNotice?.pages || !credentials?.()) return;
		// #1112: a peer refused for lacking task ordering keys is served no recovery pages.
		if (this.refusesKeylessPeer(peerSiteId)) return;
		const current = () =>
			this.running && this.peerConnections.get(peerSiteId) === peer && credentials();
		const { kind: _, sequence, ...gap } = request;
		const send = (result: Pick<RecoveryPageReply, "status"> | { status: "page"; page: unknown }) =>
			peer.sendFrame(
				encodeFrame(
					WsMessageType.RECOVERY_PAGE_REPLY,
					{
						...gap,
						kind: "recovery-page-reply",
						sequence,
						...result,
					},
					peer.symmetricKey,
				),
			);
		// The hub never honors a seek or a gap that it has not advertised on this socket.
		if (!sameRecoveryGap(peer.recoveryNotice.sent ?? null, gap)) return;
		peer.recoveryTransfer ??= {
			gap,
			sequence: 0,
			next: firstRecoveryPage(),
			lastRequestAt: -Infinity,
		};
		const state = peer.recoveryTransfer;
		if (!sameRecoveryGap(state.gap, gap) || state.controller) return;
		const now = this.recoveryClock();
		if (now - state.lastRequestAt < RECOVERY_PAGE_PACE_MS) return;
		state.lastRequestAt = now;
		if (!sameRecoveryGap(getRecoveryObligation(this.config.db, peerSiteId), gap)) {
			this.removeRecoveryWaiter(peerSiteId, gap);
			state.next = null;
			send({ status: "stale-gap" });
			return;
		}
		if (!state.next || sequence !== state.sequence) {
			send({ status: "invalid-sequence" });
			return;
		}
		if (!this.admitRecoveryReader(peerSiteId, gap, "page")) {
			send({ status: "busy" });
			return;
		}
		this.recoveryReader = peerSiteId;
		const position = state.next;
		const controller = new AbortController();
		state.controller = controller;
		const unwatch = watchCredentials(() => controller.abort());
		const finish = (status: Exclude<RecoveryPageReply["status"], "page">) => {
			state.next = null;
			this.config.logger?.warn("[sync] Recovery page transfer stopped", {
				peerSiteId,
				table: position.table,
				phase: position.phase,
				status,
			});
			send({ status });
		};
		const read = this.config.readRecoveryPage ?? readRecoveryPageOffThread;
		this.recoveryPageWork = read(
			{ path: this.config.db.filename, peer: peerSiteId, gap, position },
			controller.signal,
		)
			.then((reply) => {
				if (controller.signal.aborted || !current() || peer.recoveryTransfer !== state) return;
				if (!sameRecoveryGap(getRecoveryObligation(this.config.db, peerSiteId), gap))
					return finish("stale-gap");
				if (reply.status !== "page") {
					if (reply.status === "row-too-large") {
						// The isolated reader never loads an over-budget body or key for diagnostics.
						// Keep the affected source table durable locally; the wire stays unchanged.
						try {
							recordSyncRecoveryConflict(
								this.config.db,
								peerSiteId,
								position.table,
								null,
								"source-row-too-large",
							);
						} catch {
							// Diagnostic storage failure must not hide the source stop reason.
							this.config.logger?.warn("[sync] Recovery source diagnosis unavailable", {
								peerSiteId,
								table: position.table,
								status: "row-too-large",
							});
						}
					}
					return finish(reply.status);
				}
				if (position.phase === "live" && reply.page.complete) {
					try {
						clearSyncRecoverySourceSizeFailure(this.config.db, peerSiteId, position.table);
					} catch {
						// A stale diagnosis is cosmetic; the page read is healthy.
						this.config.logger?.warn("[sync] Recovery source diagnosis cleanup failed", {
							peerSiteId,
							table: position.table,
						});
					}
				}
				if (!send({ status: "page", page: reply.page })) {
					// A refused send cannot consume the continuation. No queued page or replay loop.
					state.next = null;
					return;
				}
				state.next = reply.next;
				state.sequence++;
			})
			.catch(() => {
				if (!controller.signal.aborted && current() && peer.recoveryTransfer === state)
					finish("read-failed");
			})
			.finally(() => {
				unwatch();
				state.controller = undefined;
				this.recoveryPageAvailableAt = this.recoveryClock() + RECOVERY_PAGE_PACE_MS;
				this.recoveryProofAvailableAt = this.recoveryPageAvailableAt;
				this.recoveryPageWork = undefined;
				this.recoveryReader = undefined;
				this.recoveryQueueHead();
			});
	}

	private clearRecoveryTransfer(peer: PeerConnection | undefined): void {
		if (!peer?.recoveryTransfer) return;
		peer.recoveryTransfer.controller?.abort();
		peer.recoveryTransfer = undefined;
	}

	handleRecoveryProof(
		peerSiteId: string,
		request: RecoveryProofRequest,
		watchCredentials: (abort: () => void) => () => void,
	): void {
		const verify = this.config.verifyRecovery;
		const peer = this.peerConnections.get(peerSiteId);
		const credentials = this.recoveryPeers.get(peerSiteId);
		if (!this.running || !this.config.isHub || !verify || !peer || !credentials?.()) return;
		const send = (reply: RecoveryProofReply) => {
			// A failed comparison has no receipt. Permit a new full page pass
			// on this authenticated socket, never a caller-selected seek. Old
			// clients still stop on the same result; page-only peers never enter.
			if (
				reply.kind === "result" &&
				reply.status === "digest-mismatch" &&
				peer.recoveryTransfer?.next === null
			)
				this.clearRecoveryTransfer(peer);
			return peer.sendFrame(encodeFrame(WsMessageType.RECOVERY_PROOF, reply, peer.symmetricKey));
		};
		if (request.kind === "accept" && peer.recoverySession) {
			if (!peer.recoverySession.accept(request)) peer.recoverySession = undefined;
			return;
		}
		if (request.peerSiteId !== peerSiteId) {
			send({ kind: "result", status: "wrong-peer" });
			return;
		}
		if (request.kind === "accept") {
			send({ kind: "result", status: "stale-attempt" });
			return;
		}
		// Duplicates cannot replace a running worker or a live receipt. Settle
		// an idle expired receipt before looking up durable backoff.
		if (peer.recoverySession) {
			if (!peer.recoverySession.expireReceipt()) return;
			peer.recoverySession = undefined;
		}
		const status = validateRecoveryClaim(this.config.db, request);
		if (status) {
			this.removeRecoveryWaiter(peerSiteId, request);
			send({ kind: "result", status });
			return;
		}
		const now = this.config.recoveryNow ?? Date.now;
		const retryAfterMs = getSyncRecoveryRetryDelay(this.config.db, peerSiteId, now());
		if (retryAfterMs > 0) {
			this.removeRecoveryWaiter(peerSiteId);
			send({ kind: "result", status: "verification-backoff", retryAfterMs });
			return;
		}
		if (!this.admitRecoveryReader(peerSiteId, request, "proof")) {
			send({ kind: "result", status: "verification-busy" });
			return;
		}
		const session = createRecoverySession({
			db: this.config.db,
			peerSiteId,
			verify,
			now,
			monotonicNow: this.config.recoveryMonotonicNow,
			send,
			isCurrent: () => this.running && this.peerConnections.get(peerSiteId) === peer,
			credentialsCurrent: credentials,
			onCredentialsChanged: watchCredentials,
			onAccountingError: () => {
				this.config.logger?.warn("Could not settle sync recovery receipt", { peerSiteId });
			},
			onVerificationFailed: (reason) => {
				this.config.logger?.warn("[sync] Recovery verification failed", { peerSiteId, reason });
			},
			resume: () => {
				this.changelogResendNeeded.add(peerSiteId);
				this.drainChangelog(peerSiteId);
			},
		});
		peer.recoverySession = session;
		this.recoveryReader = peerSiteId;
		this.recoveryWork = session
			.verify(request)
			.then(
				(issued) => {
					if (!issued) peer.recoverySession = undefined;
				},
				() => {
					// Fail closed for this socket if durable accounting cannot be updated.
					this.config.logger?.warn("Could not persist sync recovery verification outcome", {
						peerSiteId,
					});
					if (this.running && this.peerConnections.get(peerSiteId) === peer && credentials()) {
						send({ kind: "result", status: "verification-failed" });
					}
				},
			)
			.finally(() => {
				this.recoveryPageAvailableAt = this.recoveryClock() + RECOVERY_CHECKPOINT_PAUSE_MS;
				this.recoveryWork = undefined;
				this.recoveryReader = undefined;
				this.recoveryQueueHead();
			});
	}

	private admitRecoveryReader(peerSiteId: string, gap: RecoveryObligation, kind: "page" | "proof") {
		const head = this.recoveryQueueHead();
		const availableAt =
			kind === "page" ? this.recoveryPageAvailableAt : this.recoveryProofAvailableAt;
		if (
			this.recoveryReader !== undefined ||
			this.recoveryClock() < availableAt ||
			(head !== undefined && head !== peerSiteId)
		) {
			if (this.recoveryReader !== peerSiteId) {
				this.recoveryWaiters ??= new Map();
				if (!this.recoveryWaiters.has(peerSiteId)) {
					this.recoveryWaiters.set(peerSiteId, {
						gap: {
							first_missed_hlc: gap.first_missed_hlc,
							pruned_through_hlc: gap.pruned_through_hlc,
						},
					});
					this.recoveryQueueHead();
				}
			}
			return false;
		}
		this.removeRecoveryWaiter(peerSiteId);
		return true;
	}

	private recoveryQueueHead(): string | undefined {
		const waiters = this.recoveryWaiters;
		if (!waiters) return;
		const now = this.recoveryClock();
		let turnStarts = Math.max(now, this.recoveryPageAvailableAt);
		for (const [id, waiter] of waiters) {
			if (waiter.expires !== undefined && waiter.expires <= now) {
				turnStarts = waiter.expires;
				waiters.delete(id);
				continue;
			}
			if (
				!this.peerConnections.has(id) ||
				!this.recoveryPeers.get(id)?.() ||
				!sameRecoveryGap(getRecoveryObligation(this.config.db, id), waiter.gap)
			) {
				waiters.delete(id);
				continue;
			}
			if (this.recoveryReader === undefined) {
				// Account for elapsed idle turns without a timer or extending them
				// when the next request finally arrives.
				waiter.expires ??= turnStarts + WsTransport.RECOVERY_TURN_MS;
				if (waiter.expires <= now) {
					turnStarts = waiter.expires;
					waiters.delete(id);
					continue;
				}
			}
			return id;
		}
	}

	private removeRecoveryWaiter(peerSiteId: string, gap?: RecoveryObligation): void {
		const waiter = this.recoveryWaiters?.get(peerSiteId);
		if (waiter && (!gap || sameRecoveryGap(waiter.gap, gap))) {
			this.recoveryWaiters?.delete(peerSiteId);
		}
	}

	recordRecoveryCapability(
		peerSiteId: string,
		credentialsStillCurrent: () => boolean,
		capability: RecoveryCapability = RECOVERY_CAPABILITY,
	): void {
		const peer = this.peerConnections.get(peerSiteId);
		if (this.config.isHub && peer) {
			this.recoveryPeers.set(peerSiteId, credentialsStillCurrent);
			if (capability === RECOVERY_NOTICE_CAPABILITY) peer.recoveryNotice = {};
			if (capability === RECOVERY_PAGE_CAPABILITY || capability === RECOVERY_PROOF_CAPABILITY)
				peer.recoveryNotice = { pages: true };
		}
	}

	/** An offline spoke can be excluded only while its authenticated credentials still match. */
	canPrunePastAck(peerSiteId: string): boolean {
		return (
			this.config.isHub === true &&
			!this.hasPeer(peerSiteId) &&
			this.recoveryPeers.get(peerSiteId)?.() === true
		);
	}

	/**
	 * Register a peer connection (called when WS connects).
	 * Also stores the symmetric key for frame encryption/decryption.
	 */
	addPeer(
		peerSiteId: string,
		sendFrame: (frame: Uint8Array) => boolean,
		symmetricKey: Uint8Array,
		ping?: () => void,
		ownerId?: string,
	): void {
		// A new session must prove its own capability, including after a downgrade.
		this.recoveryPeers.delete(peerSiteId);
		const replacedPeer = this.peerConnections.get(peerSiteId);
		const replacesExistingPeer = replacedPeer !== undefined;
		this.changelogScannedThrough.delete(peerSiteId);
		this.peerConnections.set(peerSiteId, {
			peerSiteId,
			sendFrame,
			ping: ping ?? (() => {}),
			symmetricKey,
			ownerId,
			credentials: freshCredentialsCatchUpState(),
		});
		if (!replacesExistingPeer) recordActiveConnection("server", 1);
		// A peer back within its grace period is still listed; the next tick moves
		// its horizon, so a brief drop and reconnect writes nothing (#1042).
		const wasDeparted = this.departedPeers.delete(peerSiteId);
		if (!replacesExistingPeer && !wasDeparted) this.announceConnectedPeers();
		// The replaced socket will never answer requests sent on it (#306).
		if (replacedPeer) {
			this.clearRecoveryTransfer(replacedPeer);
			replacedPeer.recoverySession?.abort("disconnect");
			this.removeRecoveryWaiter(peerSiteId);
			this.abandonConsistencyRequests(replacedPeer);
			this.abandonRowPullRequests(replacedPeer);
			this.clearIncompleteBackfillRetry(replacedPeer);
			this.clearSyncStreamCancelRetries(peerSiteId);
			this.dropSyncStreams(peerSiteId);
			this.resetCredentialsCatchUp(replacedPeer);
		}
		this.config.logger?.debug("WsTransport peer added", { peerSiteId, ownerId });
		// R-CS9: both peers send their ring immediately after the authenticated
		// handshake (addPeer is only ever called post-handshake).
		this.startVaultKeySync(peerSiteId);
	}

	/**
	 * Tell the hub's listener each listed peer's horizon (#1042): now plus the
	 * grace period for a connected peer, the stored horizon for a departed one.
	 * Departed peers whose horizon has passed are dropped. Never throws.
	 */
	private announceConnectedPeers(): void {
		if (!this.config.isHub || !this.config.onConnectedPeersChange || !this.running) return;
		const nowMs = this.config.now?.() ?? Date.now();
		const horizons: Record<string, number> = {};
		for (const [peerSiteId, until] of this.departedPeers) {
			if (until > nowMs) horizons[peerSiteId] = until;
			else this.departedPeers.delete(peerSiteId);
		}
		const graceMs = this.config.connectedPeerGraceMs ?? WsTransport.CONNECTED_PEER_GRACE_MS;
		for (const peerSiteId of this.peerConnections.keys()) horizons[peerSiteId] = nowMs + graceMs;
		try {
			this.config.onConnectedPeersChange(horizons, nowMs);
		} catch (error) {
			this.config.logger?.warn("WsTransport connected-peers announcement failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * Keep a departed peer listed until `until`: its last sight plus the grace
	 * period. A peer whose socket dropped may already hold work it accepted before
	 * the ack was lost; unlisting it at once lets the sender pull that work back and
	 * run it a second time (#1042). Writes nothing: the published horizon from the
	 * last tick covers the peer until the next tick publishes this one.
	 */
	private holdDepartedPeer(peerSiteId: string, until: number): void {
		if (!this.config.isHub || !this.config.onConnectedPeersChange) return;
		const held = this.departedPeers.get(peerSiteId);
		if (held === undefined || until > held) this.departedPeers.set(peerSiteId, until);
	}

	/** Whether an authenticated connection to `peerSiteId` is currently registered. */
	hasPeer(peerSiteId: string): boolean {
		return this.peerConnections.has(peerSiteId);
	}

	/**
	 * Remove a peer connection (called when WS disconnects).
	 * Also cleans up the sync_state row if the peer was mid-seed
	 * (HLC_ZERO cursor would permanently block pruning).
	 */
	removePeer(peerSiteId: string): void {
		const peer = this.peerConnections.get(peerSiteId);
		this.clearRecoveryTransfer(peer);
		peer?.recoverySession?.abort(this.running ? "disconnect" : "shutdown");
		this.removeRecoveryWaiter(peerSiteId);
		const removedPeer = this.peerConnections.delete(peerSiteId);
		if (removedPeer) recordActiveConnection("server", -1);
		// Shutdown writes nothing: the restarted hub re-reads the published horizons.
		if (removedPeer && this.running) {
			this.holdDepartedPeer(
				peerSiteId,
				(this.config.now?.() ?? Date.now()) +
					(this.config.connectedPeerGraceMs ?? WsTransport.CONNECTED_PEER_GRACE_MS),
			);
		}
		// R-CS9: a disconnect resets credentials catch-up for this link.
		if (peer) this.resetCredentialsCatchUp(peer);
		// Settle consistency requests sent on this connection now, not at their
		// five-minute deadline, so reconnect backfill is not blocked (#306).
		if (peer) {
			this.abandonConsistencyRequests(peer);
			this.abandonRowPullRequests(peer);
			this.clearIncompleteBackfillRetry(peer);
		}

		const state = this.snapshotStates.get(peerSiteId);
		const wasSeeding = !!state;
		if (state?.stmt) {
			try {
				state.stmt.finalize();
			} catch {
				/* best effort */
			}
		}
		this.snapshotStates.delete(peerSiteId);
		// The next connection resets last_sent to the durable acknowledgement.
		this.changelogResendNeeded.delete(peerSiteId);
		this.changelogScannedThrough.delete(peerSiteId);
		// A backoff retry for a dead channel has nothing to drain into (#456).
		this.clearSpoolBackoff(peerSiteId);
		this.intakeResendsOwed.delete(peerSiteId);
		this.clearChangelogContinuation(peerSiteId);
		this.changelogRetries.delete(peerSiteId);
		this.snapshotRowsRejected = false;
		this.clearSyncStreamCancelRetries(peerSiteId);
		this.spoolRefusals.delete(peerSiteId);
		this.changelogRefusalWarnings.delete(peerSiteId);
		this.frameStats.delete(peerSiteId);

		this.dropSyncStreams(peerSiteId);

		if (wasSeeding && !getRecoveryObligation(this.config.db, peerSiteId)) {
			// Remove the HLC_ZERO cursor so pruning can resume for other peers.
			this.config.db.run("DELETE FROM sync_state WHERE peer_site_id = ?", [peerSiteId]);
			this.config.logger?.info(
				"[snapshot] Cleaned up stalled snapshot state for disconnected peer",
				{
					peerSiteId,
				},
			);
		}

		this.config.logger?.debug("WsTransport peer removed", { peerSiteId });
	}

	// ── Vault key sync + credentials catch-up (R-CS9, R-CS10) ─────────────

	private reportedVaultKeyConflicts = new Set<string>();

	private sendVaultKeySyncTo(peer: PeerConnection, ring: VaultKeyRing): boolean {
		const payload: VaultKeySyncPayload = { keys: ring.keys };
		try {
			return peer.sendFrame(encodeFrame(WsMessageType.VAULT_KEY_SYNC, payload, peer.symmetricKey));
		} catch (error) {
			this.config.logger?.warn("[vault] VAULT_KEY_SYNC send failed", {
				peerSiteId: peer.peerSiteId,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	/**
	 * Send the current vault key ring to every connected peer (R-CS13,
	 * R-CS13b): called after a local `rotate-key` / `prune-keys` mutates the
	 * ring. Returns the number of peers the frame was sent to; a no-op without
	 * a configured vault key ring.
	 */
	broadcastVaultKeySync(): number {
		const manager = this.config.vaultKeyRing;
		if (!manager) return 0;
		const ring = manager.ring;
		let sent = 0;
		for (const peer of this.peerConnections.values()) {
			if (this.sendVaultKeySyncTo(peer, ring)) sent++;
		}
		return sent;
	}

	private startVaultKeySync(peerSiteId: string): void {
		const manager = this.config.vaultKeyRing;
		const peer = this.peerConnections.get(peerSiteId);
		if (!manager || !peer) return;
		this.sendVaultKeySyncTo(peer, manager.ring);
		if (this.config.isHub) return;
		// Spoke: warn if the peer never answers (older build drops 0x50) and
		// retry on the next reconnect; the session stays open (R-CS9).
		const timeoutMs = this.config.vaultKeySyncTimeoutMs ?? VAULT_KEY_SYNC_TIMEOUT_MS;
		peer.credentials.vaultKeySyncTimer = setTimeout(() => {
			peer.credentials.vaultKeySyncTimer = null;
			if (this.peerConnections.get(peerSiteId) !== peer) return;
			if (peer.credentials.vaultKeySyncApplied) return;
			this.config.logger?.warn("[vault] No VAULT_KEY_SYNC from peer; retrying on next reconnect", {
				peerSiteId,
				timeoutMs,
			});
		}, timeoutMs);
	}

	private resetCredentialsCatchUp(peer: PeerConnection): void {
		const state = peer.credentials;
		if (state.vaultKeySyncTimer) clearTimeout(state.vaultKeySyncTimer);
		const wasComplete = state.complete;
		peer.credentials = freshCredentialsCatchUpState();
		if (wasComplete) this.config.onCredentialsCatchUpChange?.(peer.peerSiteId, false);
	}

	private evaluateCredentialsCatchUp(peer: PeerConnection): void {
		const state = peer.credentials;
		if (state.complete) return;
		if (!state.vaultKeySyncApplied || !state.dataCaughtUp) return;
		state.complete = true;
		this.config.logger?.info("[vault] credentials catch-up complete", {
			peerSiteId: peer.peerSiteId,
		});
		this.config.onCredentialsCatchUpChange?.(peer.peerSiteId, true);
	}

	/**
	 * Merge a peer's ring (R-CS10): persist + fan out on mutation (echo-
	 * suppressing the sender), reply once when the sender is behind, and never
	 * reply about conflicted ids. Accepted only on authenticated links — the
	 * frame decodes only under the post-handshake session key (R-CS29).
	 */
	handleVaultKeySync(peerSiteId: string, payload: VaultKeySyncPayload): void {
		const manager = this.config.vaultKeyRing;
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return;
		if (!manager) {
			this.config.logger?.debug("[vault] VAULT_KEY_SYNC ignored: no local vault", { peerSiteId });
			return;
		}
		const keys =
			payload &&
			typeof payload.keys === "object" &&
			payload.keys !== null &&
			!Array.isArray(payload.keys)
				? (payload.keys as VaultKeyRing["keys"])
				: {};
		let result: ReturnType<VaultKeyRingManager["merge"]>;
		try {
			result = manager.merge({ keys });
		} catch (error) {
			this.config.logger?.error("[vault] Failed to persist merged vault key ring", {
				peerSiteId,
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		if (result.rejected.length > 0) {
			this.config.logger?.warn("[vault] Dropped invalid incoming vault key entries", {
				peerSiteId,
				count: result.rejected.length,
			});
		}
		for (const keyId of result.conflicts) {
			this.config.logger?.error("[vault] Conflicting active key bytes for key_id", {
				peerSiteId,
				keyId,
			});
			if (!this.reportedVaultKeyConflicts.has(keyId)) {
				this.reportedVaultKeyConflicts.add(keyId);
				try {
					this.config.onVaultKeyConflict?.(keyId, peerSiteId);
				} catch {}
			}
		}
		if (result.mutated) {
			for (const [otherSiteId, other] of this.peerConnections) {
				if (otherSiteId === peerSiteId) continue;
				this.sendVaultKeySyncTo(other, result.merged);
			}
		}
		if (result.needsReply) this.sendVaultKeySyncTo(peer, result.merged);

		const state = peer.credentials;
		if (state.vaultKeySyncTimer) {
			clearTimeout(state.vaultKeySyncTimer);
			state.vaultKeySyncTimer = null;
		}
		const firstApply = !state.vaultKeySyncApplied;
		state.vaultKeySyncApplied = true;
		if (this.config.isHub) {
			// The hub is the cluster's credentials authority; it has nothing to
			// catch up from a spoke.
			state.dataCaughtUp = true;
		} else if (firstApply && !state.dataCaughtUp && !state.snapshotPending) {
			this.runCredentialsCatchUp(peerSiteId).catch((error: Error) => {
				this.config.logger?.warn("[vault] credentials catch-up failed", {
					peerSiteId,
					error: error.message,
				});
			});
		}
		this.evaluateCredentialsCatchUp(peer);
	}

	/** Spoke-side: initial snapshot seeding began on this connection (R-CS9). */
	markCredentialsSnapshotStarted(peerSiteId: string): void {
		const peer = this.peerConnections.get(peerSiteId);
		if (peer) peer.credentials.snapshotPending = true;
	}

	/** Spoke-side: SNAPSHOT_ACK sent, so `credentials` is seeded (R-CS9). */
	markCredentialsSnapshotAcked(peerSiteId: string): void {
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return;
		peer.credentials.snapshotPending = false;
		peer.credentials.dataCaughtUp = true;
		this.evaluateCredentialsCatchUp(peer);
	}

	/**
	 * True once this host may run credential refreshes: always on a hub;
	 * on a spoke only after the current connection's catch-up (R-CS9).
	 */
	isCredentialsCatchUpComplete(peerSiteId?: string): boolean {
		if (this.config.isHub) return true;
		if (peerSiteId !== undefined) {
			return this.peerConnections.get(peerSiteId)?.credentials.complete ?? false;
		}
		for (const peer of this.peerConnections.values()) {
			if (peer.credentials.complete) return true;
		}
		return false;
	}

	/**
	 * `CONSISTENCY_REQUEST { tables: ["credentials"] }` plus any row pulls on
	 * the current connection (R-CS9). Runs under the backfill guard; when a
	 * full backfill is already in flight, its completion marks catch-up instead.
	 */
	async runCredentialsCatchUp(peerSiteId: string): Promise<boolean> {
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return false;
		if (this.backfillRunning || this.consistencyResumeState !== null) {
			this.config.logger?.debug("[vault] credentials catch-up deferred to running backfill", {
				peerSiteId,
			});
			return false;
		}
		this.backfillRunning = true;
		const stopGeneration = this.backfillStopGeneration;
		try {
			const result = await this.executeBackfill(undefined, ["credentials"]);
			if (
				stopGeneration !== this.backfillStopGeneration ||
				this.peerConnections.get(peerSiteId) !== peer
			)
				return false;
			if (result.incomplete) this.requestIncompleteBackfillRetry(peer);
			if (!result.coveredTables.has("credentials")) return false;
			peer.credentials.dataCaughtUp = true;
			this.evaluateCredentialsCatchUp(peer);
			return true;
		} catch (error) {
			// A credentials-only exchange must never leave resume state that a
			// later full backfill would misapply to its table list.
			this.consistencyResumeState = null;
			throw error;
		} finally {
			this.backfillRunning = false;
		}
	}

	private markCredentialsCaughtUpByBackfill(peer: PeerConnection | undefined): void {
		if (!peer || this.config.isHub) return;
		if (this.peerConnections.get(peer.peerSiteId) !== peer) return;
		peer.credentials.dataCaughtUp = true;
		this.evaluateCredentialsCatchUp(peer);
	}

	private snapshotRowsRejected = false;

	/** Whether any row since the last call was rejected, so the snapshot must not be acknowledged. */
	takeSnapshotRowsRejected(): boolean {
		const rejected = this.snapshotRowsRejected;
		this.snapshotRowsRejected = false;
		return rejected;
	}

	/**
	 * Apply a snapshot chunk to the local DB (spoke-side).
	 * Delegates to the reducers layer; rows are upserted without changelog entries.
	 * @returns Number of rows applied.
	 */
	applySnapshotChunk(tableName: string, rows: Array<Record<string, unknown>>): number {
		const counts = applySnapshotRowsWithCounts(this.config.db, tableName, rows, this.config.logger);
		// R-ET113: erasures the apply recorded act on queued external wakes after commit.
		drainExternalWakeErasuresAfterCommit(this.config.db, this.config.siteId, this.config.logger);
		// #1112: applied host rows may complete the keyed task merge switch.
		if (this.config.isHub && tableName === "hosts" && counts.applied > 0)
			this.switchOnKeyedTaskMergeIfReady();
		// Forbidden system messages (invariant #19) are dropped by design, not missing.
		const forbidden =
			tableName === "messages" ? rows.filter((row) => row.role === "system").length : 0;
		if (counts.failed > forbidden) this.snapshotRowsRejected = true;
		return counts.applied;
	}

	applyColumnChunk(
		tableName: string,
		pkValue: string,
		columnName: string,
		chunkIndex: number,
		chunkData: string,
	): void {
		applyColumnChunkFn(
			this.config.db,
			tableName,
			pkValue,
			columnName,
			chunkIndex,
			chunkData,
			this.config.logger,
		);
	}

	/**
	 * Start listening for changelog:written and relay:outbox-written events.
	 * - changelog:written events queue entries into the coalescer
	 * - relay:outbox-written events trigger immediate relay send for connected hub
	 */
	start(): void {
		// A second start would register every listener and timer twice.
		if (this.running) return;
		this.changelogWrittenListener = (event) => {
			// Query the full changelog entry from the database
			const entry = findChangeLogEntryByHlc<ChangeLogEntry>(this.config.db, event.hlc);

			if (entry) {
				this.changelogCoalescer.add(entry);
			}
		};

		// Sender push path for the durable-work spool (R-DW10/R-DW11): on a new
		// peer-targeted row, transfer it if the target advertises spool support.
		// Runs on hubs too, so a hub buffering a forwarded row drains it onward.
		// LOCAL_WORK_TARGET rows (dispatch wakeups) are in-process-only and must
		// never transfer — the sentinel is not a peer site id, and shipping such
		// a row away strands the wakeup it carries.
		this.durableWorkWrittenListener = (event) => {
			if (event.target_site_id === this.config.siteId) return;
			if (event.target_site_id === LOCAL_WORK_TARGET) return;
			this.sendDurableWorkToPeer(event.target_site_id, event.id);
		};

		this.config.eventBus.on("changelog:written", this.changelogWrittenListener);
		this.config.eventBus.on("durable_work:written", this.durableWorkWrittenListener);

		// Running-process leg of the stale-durable-work recovery (see
		// sweepAndRedriveStaleDurableWork): reclaim + re-drive transferring rows
		// whose transfer has been outstanding past the transfer-stale window
		// (claimed_at + DURABLE_WORK_TRANSFER_STALE_MS — transfer age, NOT the
		// work's own terminal TTL), so a persistently-connected sender whose ack
		// was dropped is not wedged until the next reconnect. Reconnect-time
		// recovery is covered by the drain call in the ws-client/ws-server open
		// handlers; this timer covers the no-reconnect window. 30s matches the
		// transfer window without hammering the DB.
		this.running = true;
		// #1112: a hub restarted after every host upgraded turns keyed task merging on
		// without waiting for a push.
		if (this.config.isHub) this.switchOnKeyedTaskMergeIfReady();
		// A restarted hub keeps each previously listed peer only until the horizon it
		// last published, capped at one grace period from now, so repeated restarts
		// never extend a listing (#1042).
		if (this.config.isHub && this.config.onConnectedPeersChange) {
			const nowMs = this.config.now?.() ?? Date.now();
			const cap = nowMs + (this.config.connectedPeerGraceMs ?? WsTransport.CONNECTED_PEER_GRACE_MS);
			const previous = this.config.previouslyConnectedPeers?.() ?? {};
			for (const [peerSiteId, until] of Object.entries(previous)) {
				if (!this.peerConnections.has(peerSiteId) && until > nowMs) {
					this.holdDepartedPeer(peerSiteId, Math.min(until, cap));
				}
			}
		}
		this.announceConnectedPeers();
		if (this.config.isHub && this.config.onConnectedPeersChange) {
			// Rewrite on every tick so a connected peer's horizon stays at least
			// grace − refresh ahead, and retry a write that failed. A reroute pass
			// emits connected_peers:refresh before it reads, so the hub's own reroute
			// sees fresh horizons however long a freeze held this timer back (#1042).
			if (this.connectedPeersRefreshTimer) clearInterval(this.connectedPeersRefreshTimer);
			this.connectedPeersRefreshTimer = setInterval(
				() => this.announceConnectedPeers(),
				this.config.connectedPeersRefreshMs ?? WsTransport.CONNECTED_PEERS_REFRESH_MS,
			);
			(this.connectedPeersRefreshTimer as { unref?: () => void }).unref?.();
			if (this.connectedPeersRefreshListener) {
				this.config.eventBus.off("connected_peers:refresh", this.connectedPeersRefreshListener);
			}
			this.connectedPeersRefreshListener = () => this.announceConnectedPeers();
			this.config.eventBus.on("connected_peers:refresh", this.connectedPeersRefreshListener);
		}
		this.staleDurableWorkSweepTimer = setInterval(() => {
			try {
				this.sweepAndRedriveStaleDurableWork();
			} catch (error) {
				this.config.logger?.warn("WsTransport stale durable-work sweep failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			try {
				this.drainUnsentChangelog();
			} catch (error) {
				this.config.logger?.warn("WsTransport unsent changelog drain failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			try {
				this.retryUnacknowledgedChangelog();
			} catch (error) {
				this.config.logger?.warn("WsTransport changelog retry failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}, 30_000);
		// Node/Bun: don't hold the event loop open for the sweep timer alone.
		(this.staleDurableWorkSweepTimer as { unref?: () => void }).unref?.();
		const retryPeer = this.incompleteBackfillRetryPeer;
		if (retryPeer) this.scheduleIncompleteBackfill(retryPeer);
		this.config.logger?.debug("WsTransport started");
	}

	/**
	 * Stop listening for changelog:written and relay:outbox-written events.
	 */
	stop(): void {
		if (this.changelogWrittenListener) {
			this.config.eventBus.off("changelog:written", this.changelogWrittenListener);
			this.changelogWrittenListener = null;
		}
		if (this.durableWorkWrittenListener) {
			this.config.eventBus.off("durable_work:written", this.durableWorkWrittenListener);
			this.durableWorkWrittenListener = null;
		}
		if (this.staleDurableWorkSweepTimer) {
			clearInterval(this.staleDurableWorkSweepTimer);
			this.staleDurableWorkSweepTimer = null;
		}
		this.running = false;
		if (this.connectedPeersRefreshTimer) {
			clearInterval(this.connectedPeersRefreshTimer);
			this.connectedPeersRefreshTimer = null;
		}
		if (this.connectedPeersRefreshListener) {
			this.config.eventBus.off("connected_peers:refresh", this.connectedPeersRefreshListener);
			this.connectedPeersRefreshListener = null;
		}
		this.departedPeers.clear();
		this.backfillStopGeneration++;
		for (const peerSiteId of [...this.spoolBackoff.keys()]) this.clearSpoolBackoff(peerSiteId);
		for (const peerSiteId of [...this.changelogContinuations.keys()]) {
			this.clearChangelogContinuation(peerSiteId);
		}
		for (const peerSiteId of this.syncStreamCancelRetries.keys()) {
			this.clearSyncStreamCancelRetries(peerSiteId);
		}
		this.spoolRefusals.clear();
		this.disarmIncompleteBackfillRetry();
		this.recoveryWaiters?.clear();
		for (const peer of this.peerConnections.values()) {
			this.clearRecoveryTransfer(peer);
			peer.recoverySession?.abort("shutdown");
			peer.recoverySession = undefined;
			this.abandonRowPullRequests(peer);
			this.abandonConsistencyRequests(peer);
		}
		this.config.logger?.debug("WsTransport stopped");
	}

	/**
	 * Send one frame to a peer and record it under its frame class (#596).
	 */
	private sendTracked(
		peer: PeerConnection,
		frame: Uint8Array,
		frameClass: OutboundFrameClass,
	): boolean {
		const sent = peer.sendFrame(frame);
		let perPeer = this.frameStats.get(peer.peerSiteId);
		if (!perPeer) {
			perPeer = new Map();
			this.frameStats.set(peer.peerSiteId, perPeer);
		}
		let stats = perPeer.get(frameClass);
		if (!stats) {
			stats = {
				frames: 0,
				bytes: 0,
				refusedFrames: 0,
				refusedBytes: 0,
				windowFrames: 0,
				windowBytes: 0,
			};
			perPeer.set(frameClass, stats);
		}
		if (sent) {
			stats.frames++;
			stats.bytes += frame.byteLength;
			stats.windowFrames++;
			stats.windowBytes += frame.byteLength;
		} else {
			stats.refusedFrames++;
			stats.refusedBytes += frame.byteLength;
		}
		return sent;
	}

	/** Per-class outbound send counters for a peer (#596). Diagnostics/test seam. */
	getOutboundFrameStats(
		peerSiteId: string,
	): Partial<Record<OutboundFrameClass, OutboundFrameClassStats>> {
		const perPeer = this.frameStats.get(peerSiteId);
		if (!perPeer) return {};
		const out: Partial<Record<OutboundFrameClass, OutboundFrameClassStats>> = {};
		for (const [frameClass, stats] of perPeer) out[frameClass] = { ...stats };
		return out;
	}

	/**
	 * Snapshot and reset each class's accepted-since-mark window, so a refusal log
	 * names which traffic filled the socket buffer ahead of it (#596).
	 */
	private takeFrameWindow(peerSiteId: string): Record<string, { frames: number; bytes: number }> {
		const window: Record<string, { frames: number; bytes: number }> = {};
		for (const [frameClass, stats] of this.frameStats.get(peerSiteId) ?? []) {
			if (stats.windowFrames > 0) {
				window[frameClass] = { frames: stats.windowFrames, bytes: stats.windowBytes };
			}
			stats.windowFrames = 0;
			stats.windowBytes = 0;
		}
		return window;
	}

	/**
	 * Outbound changelog entries for a peer. A hub forwards every entry not
	 * authored by the receiving peer (spoke A -> spoke B fanout). A spoke ships
	 * its own writes, plus remote entries another hub supplied: the peer's ACK is
	 * cumulative, so it must have been sent those too (#916). Remote entries this
	 * hub supplied would be an echo (#603).
	 */
	private isOutboundChangelogEntry(
		entry: { hlc: string; site_id: string },
		peerSiteId: string,
	): boolean {
		if (this.config.isHub) return entry.site_id !== peerSiteId;
		return isSpokeEntryOutbound(this.config.db, entry, this.config.siteId, peerSiteId);
	}

	/**
	 * Push committed changelog entries to all connected peers.
	 * - Echo suppression: see {@link isOutboundChangelogEntry}
	 * - Sends everything after `last_sent`, not only the coalesced batch: a row
	 *   another process (`boundctl`) committed fires no event here, and sending
	 *   only this batch would move `last_sent` and the ACK past it (#888)
	 * - On refusal, marks the peer for an ordered re-drain and holds later live
	 *   pushes until that re-drain completes (#305)
	 */
	private flushChangelogEntries(entries: ChangeLogEntry[]): void {
		for (const peerSiteId of [...this.peerConnections.keys()]) {
			// Skip peers that are mid-snapshot — the post-snapshot drain handles catchup.
			if (this.snapshotStates.has(peerSiteId)) {
				continue;
			}
			// A refused range is outstanding: sending these entries now would let the
			// receiver ACK past it. They are committed, so the re-drain carries them.
			if (this.changelogResendNeeded.has(peerSiteId)) {
				continue;
			}
			if (!entries.some((entry) => this.isOutboundChangelogEntry(entry, peerSiteId))) {
				continue;
			}
			if (this.config.isHub && getRecoveryObligation(this.config.db, peerSiteId)) continue;
			this.drainChangelog(peerSiteId, { live: true });
		}
	}

	/**
	 * Push entries committed after `last_sent` that no in-process event announced,
	 * such as `boundctl` writes (#888). Runs on the transport's 30s timer.
	 */
	drainUnsentChangelog(): void {
		for (const peerSiteId of [...this.peerConnections.keys()]) {
			if (this.snapshotStates.has(peerSiteId) || this.changelogResendNeeded.has(peerSiteId))
				continue;
			if (this.config.isHub && getRecoveryObligation(this.config.db, peerSiteId)) continue;
			this.drainChangelog(peerSiteId, { live: true });
		}
	}

	/** Batch endpoint of the last push stored from each peer, even while its ACK is held. */
	private inboundChangelogHeads = new Map<string, string>();
	private heldChangeWarnings = new Map<string, number>();

	/** Shows that pushes still arrive while a held change (#933) pins `last_received`. */
	getInboundChangelogHead(peerSiteId: string): string | null {
		return this.inboundChangelogHeads.get(peerSiteId) ?? null;
	}

	private warnHeldChanges(peerSiteId: string, tables: string[], recorded: number): void {
		const now = performance.now();
		const last = this.heldChangeWarnings.get(peerSiteId);
		if (last !== undefined && now - last < WsTransport.HELD_CHANGE_WARN_INTERVAL_MS) return;
		this.heldChangeWarnings.set(peerSiteId, now);
		this.config.logger?.warn(
			"[sync] Incoming changes held: another row owns a unique value; see sync-status",
			{ peerSiteId, tables, recorded },
		);
	}

	/**
	 * Handle incoming changelog_push frame from a peer.
	 *
	 * - Replay entries via replayEvents reducer (LWW/append-only logic)
	 * - Advance last_received in the same transaction, never past a held change (#933)
	 * - Send changelog_ack for the part of this batch before the first held change
	 */
	handleChangelogPush(peerSiteId: string, payload: ChangelogPushPayload): void {
		const refused = this.applyChangelogPush(peerSiteId, payload);
		// #1112: the hub turns keyed task merging on once every live host writes the keys.
		// A refused push stored nothing, so it cannot have made the switch ready.
		if (this.config.isHub && !refused) this.switchOnKeyedTaskMergeIfReady();
	}

	/**
	 * Hub only (#1112): at startup, and after a changelog push, snapshot or
	 * row-pull apply. Never throws: a failed switch is retried on the next call.
	 */
	switchOnKeyedTaskMergeIfReady(): void {
		try {
			switchOnKeyedTaskMerge(this.config.db, this.config.siteId);
		} catch (error) {
			this.config.logger?.warn("WsTransport keyed task merge switch failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * #1112: whether sync with `peerSiteId` is refused because keyed task merging
	 * is on and the peer does not write the task ordering keys. `entries`, when
	 * given, is the peer's own batch: its host row there is newer than the stored one.
	 */
	private refusesKeylessPeer(peerSiteId: string, entries?: ChangeLogEntry[]): boolean {
		let advertised: boolean | undefined;
		for (const entry of entries ?? []) {
			if (entry.table_name !== "hosts" || entry.row_id !== peerSiteId) continue;
			try {
				const row = JSON.parse(entry.row_data) as Record<string, unknown> | null;
				// Flag and version (#1112): a rolled-back host's image still carries the flag.
				if (row) advertised = hostRowWritesTaskRowKeys(row);
			} catch {}
		}
		if (!refusesTaskRowKeylessPeer(this.config.db, peerSiteId, advertised)) return false;
		this.noteChangelogRefusal(peerSiteId, taskRowKeysUpgradeRequired(peerSiteId), {
			reason: "task_row_keys_capable",
		});
		return true;
	}

	/** Returns true when the push was refused for lacking task ordering keys (#1112). */
	private applyChangelogPush(peerSiteId: string, payload: ChangelogPushPayload): boolean {
		if (!payload.entries || payload.entries.length === 0) {
			return false;
		}

		// Convert payload entries to ChangeLogEntry format
		const entries: ChangeLogEntry[] = payload.entries.map((entry) => ({
			hlc: entry.hlc,
			// biome-ignore lint/suspicious/noExplicitAny: table_name is string from WS, ChangeLogEntry needs SyncedTableName
			table_name: entry.table_name as any,
			row_id: entry.row_id,
			site_id: entry.site_id,
			timestamp: entry.timestamp,
			row_data: JSON.stringify(entry.row_data),
		}));

		// Before replay, so a crash cannot leave entries credited to another hub.
		// #1112: once keyed task merging is on, a peer that does not write the task
		// ordering keys is refused, and nothing of its batch is stored or acknowledged.
		// Its own host row in this batch speaks for it: an upgraded host's first push
		// carries task_row_keys_capable = 1 and its new version.
		if (this.refusesKeylessPeer(peerSiteId, entries)) return true;
		recordChangeLogSupplier(this.config.db, this.config.isHub ? null : peerSiteId);

		// Replay entries through reducers. onApplied fires (post-commit) for
		// every applied row so the local event bus mirrors what would have been
		// emitted if the row had been produced locally. Without this hook the
		// TUI / web clients don't see messages synced in from remote-model
		// sessions running on another node until they manually refresh.
		const { applied, skipped, inbound } = replayEvents(this.config.db, entries, {
			peerSiteId,
			logger: this.config.logger,
			eventBus: this.config.eventBus,
			onApplied: (info) => {
				if (info.table_name === "messages") {
					// Rehydrate the full row from the DB after commit rather than
					// trusting the wire payload — listeners expect the same shape
					// the rest of the system emits (post-trigger defaults, coerced
					// types, etc.).
					try {
						const message = findMessageForSyncBroadcast<Message>(this.config.db, info.row_id);
						if (!message) return;
						this.config.eventBus.emit("message:broadcast", {
							message,
							thread_id: message.thread_id,
						});
					} catch (err) {
						this.config.logger?.warn("WsTransport onApplied broadcast failed", {
							row_id: info.row_id,
							err: err instanceof Error ? err.message : String(err),
						});
					}
				} else if (info.table_name === "advisories") {
					try {
						this.emitSyncedAdvisoryChange(info.row_id, info.previousRowData);
					} catch (err) {
						this.config.logger?.warn("WsTransport onApplied advisories failed", {
							row_id: info.row_id,
							err: err instanceof Error ? err.message : String(err),
						});
					}
				} else if (info.table_name === "connector_handles") {
					// Notify the platform leader to activate newly synced handles
					try {
						const handle = findConnectorHandleForSyncNotification(this.config.db, info.row_id);
						if (handle && !handle.deleted) {
							this.config.eventBus.emit("connector:handle_synced", {
								handle_id: handle.id,
								server_name: handle.server_name,
							});
						}
					} catch (err) {
						this.config.logger?.warn("WsTransport onApplied connector_handles failed", {
							row_id: info.row_id,
							err: err instanceof Error ? err.message : String(err),
						});
					}
				} else if (info.table_name === "threads") {
					// #540: a title generated or renamed on another host reaches
					// this host's live web views. Only a title change emits.
					try {
						const row = findThreadTitleById(this.config.db, info.row_id);
						const previous = info.previousRowData?.title ?? null;
						if (row && row.title !== previous) {
							this.config.eventBus.emit("thread:updated", {
								thread_id: info.row_id,
								title: row.title,
							});
						}
					} catch (err) {
						this.config.logger?.warn("WsTransport onApplied threads failed", {
							row_id: info.row_id,
							err: err instanceof Error ? err.message : String(err),
						});
					}
				} else if (info.table_name === "tasks") {
					// Mirror a remote task's status locally so the connector leader can
					// end activity for an event turn that ran on another host (#351).
					try {
						const task = findTaskById(this.config.db, info.row_id);
						if (task) {
							this.config.eventBus.emit("task:status", {
								task_id: task.id,
								status: task.status,
								thread_id: task.thread_id ?? null,
							});
						}
					} catch (err) {
						this.config.logger?.warn("WsTransport onApplied tasks failed", {
							row_id: info.row_id,
							err: err instanceof Error ? err.message : String(err),
						});
					}
				}
			},
		});
		// R-ET113: erasures the replay recorded act on queued external wakes after commit.
		drainExternalWakeErasuresAfterCommit(this.config.db, this.config.siteId, this.config.logger);
		this.config.logger?.debug("WsTransport changelog_push received", {
			peerSiteId,
			entryCount: entries.length,
			applied,
			skipped,
		});

		this.inboundChangelogHeads.set(peerSiteId, entries[entries.length - 1].hlc);
		if (!inbound) return false;
		if (inbound.heldTables.length > 0) {
			this.warnHeldChanges(peerSiteId, inbound.heldTables, inbound.newHoles);
		}

		// Send changelog_ack back to peer
		if (inbound.ackHlc !== null) this.sendChangelogAck(peerSiteId, inbound.ackHlc);
		return false;
	}

	/**
	 * Emit `advisory:changed` for a synced advisory row after its replay commit
	 * (#343), so a task waiting on this host wakes when the transition happened
	 * on another host. Re-reads the committed row; a delete of an already
	 * terminal row classifies to null and emits nothing.
	 *
	 * An `applied -> proposed` reopen (#348) classifies as a plain `status`
	 * change, which never wakes `advisory:created:<type>` triagers. Detect the
	 * reopen from the prior row (or, on a backfill/snapshot seed, from the row's
	 * own reopen state) and emit a `created` event too, stamped with the reopen's
	 * `modified_at` so its dedup key is distinct from the original creation and
	 * from a later cycle, while a replay and a subsequent `proposed -> proposed`
	 * edit collapse to the same key (or no reopen) and do not re-wake.
	 */
	private emitSyncedAdvisoryChange(
		advisoryId: string,
		previousRow?: Record<string, unknown> | null,
	): void {
		const row = findAdvisoryById(this.config.db, advisoryId);
		if (!row) return;
		const transition = classifyAppliedAdvisory(row);
		if (transition) {
			this.emitAdvisoryChangeOnce(buildAdvisoryChangedEvent(row, transition));
		}
		if (isAdvisoryReopen(row, previousRow)) {
			this.emitAdvisoryChangeOnce({
				...buildAdvisoryChangedEvent(row, "created"),
				stamp: row.modified_at,
			});
		}
	}

	/**
	 * Emit one synced `advisory:changed` event through the bounded FIFO dedup
	 * (#343/#348). A hub re-forward, a repeated non-status edit, or a replayed
	 * reopen maps to the same `<id>:<transition>:<status>:<stamp>` key and is
	 * dropped; the delivery path's idempotency key is the durable backstop.
	 */
	private emitAdvisoryChangeOnce(event: AdvisoryChangedEvent): void {
		const dedupKey = `${event.id}:${event.transition}:${event.status}:${event.stamp}`;
		if (this.emittedAdvisoryChanges.has(dedupKey)) return;
		this.emittedAdvisoryChanges.add(dedupKey);
		if (this.emittedAdvisoryChanges.size > 1024) {
			const oldest = this.emittedAdvisoryChanges.values().next().value;
			if (oldest !== undefined) this.emittedAdvisoryChanges.delete(oldest);
		}
		this.config.eventBus.emit("advisory:changed", event);
	}

	/**
	 * Handle incoming changelog_ack frame from a peer.
	 *
	 * Advances last_sent to the HLC the peer confirmed, and advances the
	 * authoritative last_confirmed watermark. Both only move forward: a delayed
	 * ACK for an earlier frame must not rewind the drain cursor (#602).
	 * last_confirmed is advanced ONLY here — never on the optimistic send-side
	 * write in flushChangelogEntries — so it is a true acknowledgement watermark
	 * and the sole anchor authority for delegation range segments (R-UD7/R-UD11).
	 * See docs/design/specs/2026-06-29-unified-delegation.md.
	 */
	handleChangelogAck(peerSiteId: string, payload: ChangelogAckPayload): void {
		let { cursor } = payload;

		// While a refused range is outstanding, the receiver's highest HLC can sit
		// past entries it never got (a delivered prefix frame of a partially
		// refused batch). Never let the confirmed watermark cover the gap (#305):
		// clamp to last_sent, which only advances over fully sent batches.
		if (this.changelogResendNeeded.has(peerSiteId)) {
			const lastSent = getPeerCursor(this.config.db, peerSiteId)?.last_sent ?? HLC_ZERO;
			if (cursor > lastSent) cursor = lastSent;
		}

		advancePeerCursorFromAck(this.config.db, peerSiteId, cursor);

		this.config.logger?.debug("WsTransport changelog_ack received", {
			peerSiteId,
			cursor,
		});
	}

	private changelogRetries = new Map<
		string,
		{ confirmed: string; delayMs: number; dueAt: number }
	>();

	/**
	 * Re-send what a connected peer has not acknowledged (#933). A receiver holding a
	 * conflicting change stores no contents, so only the sender can offer it again
	 * once the name is free. Delays double from 5 minutes to an hour while the
	 * acknowledgement stands still; the socket stays open.
	 */
	retryUnacknowledgedChangelog(now = performance.now()): void {
		for (const peerSiteId of [...this.peerConnections.keys()]) {
			const cursor = getPeerCursor(this.config.db, peerSiteId);
			if (!cursor || cursor.last_sent <= cursor.last_confirmed) {
				this.changelogRetries.delete(peerSiteId);
				continue;
			}
			if (this.snapshotStates.has(peerSiteId) || this.changelogResendNeeded.has(peerSiteId))
				continue;
			if (this.config.isHub && getRecoveryObligation(this.config.db, peerSiteId)) continue;
			const confirmed = cursor.last_confirmed;
			const retry = this.changelogRetries.get(peerSiteId);
			if (retry?.confirmed !== confirmed) {
				const delayMs = WsTransport.CHANGELOG_RETRY_MIN_MS;
				this.changelogRetries.set(peerSiteId, { confirmed, delayMs, dueAt: now + delayMs });
				continue;
			}
			if (now < retry.dueAt) continue;
			const delayMs = Math.min(retry.delayMs * 2, WsTransport.CHANGELOG_RETRY_MAX_MS);
			this.changelogRetries.set(peerSiteId, { confirmed, delayMs, dueAt: now + delayMs });
			this.drainChangelog(peerSiteId, { reconnect: true });
		}
	}

	/**
	 * Backpressure-recovery hook (#305): if a changelog push or drain to this
	 * peer was refused, re-drain from `last_sent` in HLC order. No-op otherwise.
	 * Called from the server's `drain` event and the client's liveness tick,
	 * after the writable spool drain (see {@link resumePeerWrites}).
	 */
	resumeChangelogDrain(peerSiteId: string): void {
		if (!this.changelogResendNeeded.has(peerSiteId)) return;
		this.drainChangelog(peerSiteId);
	}

	/**
	 * The socket to this peer accepts writes again: ship latency-sensitive spool
	 * work first (overriding an armed backoff), then resume the bulk changelog
	 * re-drain. A yielded changelog slice continues through this same path, so
	 * every writable window offers the spool the first write (#596 follow-up).
	 */
	resumePeerWrites(peerSiteId: string): void {
		this.drainDurableWorkSpool(peerSiteId, "writable");
		this.resumeChangelogDrain(peerSiteId);
	}

	/**
	 * Rate-limited changelog refusal warning (#596, #1031). A backlog drain that
	 * resumes as soon as the buffer empties is refused once per buffer's worth,
	 * so warn at most once per interval per peer and count the rest.
	 */
	private noteChangelogRefusal(
		peerSiteId: string,
		message: string,
		meta: Record<string, unknown>,
	): void {
		const now = Date.now();
		const state = this.changelogRefusalWarnings.get(peerSiteId);
		if (state && now - state.lastWarnMs < WsTransport.CHANGELOG_REFUSAL_WARN_INTERVAL_MS) {
			state.suppressed++;
			this.config.logger?.debug(message, { peerSiteId, ...meta });
			return;
		}
		this.config.logger?.warn(message, {
			peerSiteId,
			...meta,
			suppressedSinceLastWarning: state?.suppressed ?? 0,
		});
		this.changelogRefusalWarnings.set(peerSiteId, { lastWarnMs: now, suppressed: 0 });
	}

	private scheduleChangelogContinuation(peerSiteId: string): void {
		if (this.changelogContinuations.has(peerSiteId)) return;
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return;
		const timer = setTimeout(() => {
			this.changelogContinuations.delete(peerSiteId);
			if (!this.running || this.peerConnections.get(peerSiteId) !== peer) return;
			try {
				this.resumePeerWrites(peerSiteId);
			} catch (error) {
				this.config.logger?.warn("WsTransport changelog drain continuation failed", {
					peerSiteId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}, 0);
		(timer as { unref?: () => void }).unref?.();
		this.changelogContinuations.set(peerSiteId, timer);
	}

	private clearChangelogContinuation(peerSiteId: string): void {
		const timer = this.changelogContinuations.get(peerSiteId);
		if (timer === undefined) return;
		clearTimeout(timer);
		this.changelogContinuations.delete(peerSiteId);
	}

	/**
	 * Drain changelog entries since last confirmed HLC for a peer.
	 *
	 * Called on reconnection to catch up missed entries.
	 * - Gets last_sent HLC for this peer
	 * - Queries change_log WHERE hlc > last_sent with echo suppression (a hub skips
	 *   the peer's own entries; a spoke skips remote entries this hub supplied, #603)
	 * - Batches entries in chunks of 100
	 * - Sends each chunk as changelog_push frame
	 * - Handles backpressure: if sendFrame returns false, stores pending callback
	 * - Sends drain_complete frame when done
	 */
	drainChangelog(peerSiteId: string, opts?: { reconnect?: boolean; live?: boolean }): void {
		let __replicationDrain: ReturnType<typeof startReplicationDrain> | undefined;
		let __replicationTerminal: [
			"completed" | "empty" | "backpressured" | "yielded" | "skipped",
			number,
		] = ["skipped", 0];
		let __replicationError: unknown;
		let __replicationFailed = false;
		__replicationDrain = startReplicationDrain("changelog");
		try {
			const peer = this.peerConnections.get(peerSiteId);
			if (!peer) {
				this.config.logger?.debug("WsTransport drain skipped - peer not connected", {
					peerSiteId,
				});
				__replicationTerminal = ["skipped", 0];
				return;
			}
			// #1112: a peer refused for lacking task ordering keys is sent nothing.
			if (this.refusesKeylessPeer(peerSiteId)) {
				__replicationTerminal = ["skipped", 0];
				return;
			}

			const gap = this.config.isHub && getRecoveryObligation(this.config.db, peerSiteId);
			if (gap) {
				// A durable gap is not socket backpressure. Only a refused notice
				// needs the writable retry; never claim that replay crossed the gap.
				this.changelogResendNeeded.delete(peerSiteId);
				this.clearChangelogContinuation(peerSiteId);
				const notice = peer.recoveryNotice;
				if (
					notice &&
					!sameRecoveryGap(notice.sent ?? null, gap) &&
					this.recoveryPeers.get(peerSiteId)?.()
				) {
					this.clearRecoveryTransfer(peer);
					if (peer.sendFrame(encodeFrame(WsMessageType.RECOVERY_GAP, gap, peer.symmetricKey))) {
						notice.sent = gap;
					} else {
						this.changelogResendNeeded.add(peerSiteId);
					}
				}
				if (!peer.reportedRecoveryGap) {
					peer.reportedRecoveryGap = true;
					const message = this.recoveryPeers.has(peerSiteId)
						? "[sync] Peer has a pending changelog gap; outbound replay paused"
						: "[sync] Peer cannot recover its changelog gap; cursor pinned";
					this.config.logger?.warn(message, {
						peerSiteId,
						firstMissedHlc: gap.first_missed_hlc,
						prunedThroughHlc: gap.pruned_through_hlc,
					});
				}
				return;
			}
			this.clearRecoveryTransfer(peer);

			// Skip changelog drain while snapshot seeding is in progress — the
			// snapshot already covers all historical data, and the post-snapshot
			// drain in handleSnapshotAck() handles catchup. Draining concurrently
			// causes redundant data transfer and potential ordering issues.
			if (this.snapshotStates.has(peerSiteId)) {
				this.config.logger?.debug("WsTransport drain skipped - snapshot seeding active", {
					peerSiteId,
				});
				__replicationTerminal = ["skipped", 0];
				return;
			}

			const cursor = getPeerCursor(this.config.db, peerSiteId);
			// Socket acceptance is not delivery. A new connection starts at the
			// durable ACK, while writable resumes on this socket use last_sent.
			const cursorStart = opts?.reconnect ? cursor?.last_confirmed : cursor?.last_sent;
			if (opts?.reconnect && cursor && cursor.last_sent !== cursor.last_confirmed) {
				updatePeerCursor(this.config.db, peerSiteId, { last_sent: cursor.last_confirmed });
			}
			let cursorHlc = cursorStart ?? HLC_ZERO;
			const sentAtStart = cursorHlc;
			// Read the tip before the scan: an entry committed after this read gets a
			// later HLC (createChangeLogEntry appends past the tip under the write
			// lock), so it lies after `scanTip` and the next pass still reads it.
			const scanTip = getChangeLogHlcAtOffset(this.config.db, 0);
			if (!this.config.isHub) recordChangeLogSupplier(this.config.db, peerSiteId);
			// A spoke's outbound selection depends on the recorded suppliers; a
			// change there can make skipped rows outbound, so it voids the memo.
			const suppliers = this.config.isHub
				? null
				: getHostMetaValue(this.config.db, "change_log_suppliers");
			const scanned = opts?.live ? this.changelogScannedThrough.get(peerSiteId) : undefined;
			if (
				scanned &&
				scanned.sent === cursorHlc &&
				scanned.suppliers === suppliers &&
				scanned.through > cursorHlc
			) {
				cursorHlc = scanned.through;
			}
			const rememberScan = () => {
				const sent = totalEntries > 0 ? cursorHlc : sentAtStart;
				const through = scanTip !== null && scanTip > cursorHlc ? scanTip : cursorHlc;
				if (through > sent)
					this.changelogScannedThrough.set(peerSiteId, { sent, through, suppliers });
				else this.changelogScannedThrough.delete(peerSiteId);
			};

			// Page through missed entries with echo suppression instead of materializing
			// the entire change_log backlog into memory at once: when a peer is behind
			// by thousands of rows and hits backpressure on the first batch, reading
			// only one page keeps heap and SQLite I/O bounded.
			const batchSize = 100;
			let backpressured = false;
			let totalEntries = 0;
			let batchIndex = 0;
			// #596 follow-up: bound how much one synchronous pass writes, so the
			// spool gets the next write window. Without a running transport there is
			// no continuation timer, so the pass stays unbounded.
			const sliceBudget = this.running
				? (this.config.changelogDrainSliceBytes ?? WsTransport.CHANGELOG_DRAIN_SLICE_BYTES)
				: Number.POSITIVE_INFINITY;
			let sliceBytes = 0;
			let yielded = false;

			for (; !backpressured && !yielded; batchIndex++) {
				type DrainRow = {
					hlc: string;
					table_name: string;
					row_id: string;
					site_id: string;
					timestamp: string;
					row_data: string;
				};
				const rawRows = this.config.isHub
					? listChangeLogEntriesAfterHlcForPeer<DrainRow>(
							this.config.db,
							cursorHlc,
							peerSiteId,
							batchSize,
						)
					: listSpokeChangeLogEntriesAfterHlc<DrainRow>(
							this.config.db,
							cursorHlc,
							this.config.siteId,
							peerSiteId,
							batchSize,
						);

				if (rawRows.length === 0) {
					break;
				}

				const batch: ChangeLogEntry[] = rawRows.map((row) => ({
					hlc: row.hlc,
					// biome-ignore lint/suspicious/noExplicitAny: table_name is string from DB query, ChangeLogEntry needs SyncedTableName
					table_name: row.table_name as any,
					row_id: row.row_id,
					site_id: row.site_id,
					timestamp: row.timestamp,
					row_data: row.row_data,
				}));

				const wireEntries = toChangelogWireEntries(batch);

				const frames = encodeChangelogFrames(wireEntries, peer.symmetricKey);
				for (const [frameIndex, { frame, lastHlc, entryCount }] of frames.entries()) {
					if (!this.sendTracked(peer, frame, "changelog")) {
						this.noteChangelogRefusal(peerSiteId, "WsTransport drain backpressured", {
							batchIndex,
							sentEntries: totalEntries,
						});
						backpressured = true;
						this.changelogResendNeeded.add(peerSiteId);
						break;
					}
					// Advance last_sent per accepted frame so a multi-frame batch that
					// hits backpressure on a later frame never livelocks re-sending
					// frame 0 from the same cursor on every resume.
					cursorHlc = lastHlc;
					totalEntries += entryCount;
					updatePeerCursor(this.config.db, peerSiteId, {
						last_sent: lastHlc,
					});
					sliceBytes += frame.byteLength;
					// Yield only when more may follow; the final frame of the final page
					// completes the drain in this pass.
					const morePossible = frameIndex < frames.length - 1 || rawRows.length === batchSize;
					if (sliceBytes >= sliceBudget && morePossible) {
						yielded = true;
						break;
					}
				}
				if (!backpressured && !yielded && rawRows.length < batchSize) {
					break;
				}
			}

			if (totalEntries === 0 && !backpressured) {
				rememberScan();
				if (opts?.live) {
					__replicationTerminal = ["empty", 0];
					return;
				}
				this.config.logger?.debug("WsTransport drain - no missed entries", {
					peerSiteId,
				});
				this.changelogResendNeeded.delete(peerSiteId);
				__replicationTerminal = ["empty", 0];
				return;
			}

			if (yielded) {
				// The slice is spent, not refused. Keep the ordered-gap protection
				// (live pushes held, ACKs clamped) and continue on the next turn, after
				// the spool has had its chance at the socket.
				this.changelogResendNeeded.add(peerSiteId);
				this.scheduleChangelogContinuation(peerSiteId);
				__replicationTerminal = ["yielded", totalEntries];
				return;
			}

			// Send drain_complete frame
			if (!backpressured && opts?.live) {
				// A live push is not a catch-up; the peer expects no DRAIN_COMPLETE.
				rememberScan();
				this.changelogResendNeeded.delete(peerSiteId);
				__replicationTerminal = ["completed", totalEntries];
			} else if (!backpressured) {
				rememberScan();
				this.changelogResendNeeded.delete(peerSiteId);
				__replicationTerminal = ["completed", totalEntries];
				const drainCompleteFrame = encodeFrame(
					WsMessageType.DRAIN_COMPLETE,
					{ success: true },
					peer.symmetricKey,
				);
				peer.sendFrame(drainCompleteFrame);

				this.config.logger?.debug("WsTransport drain completed", {
					peerSiteId,
					entryCount: totalEntries,
				});
			} else {
				__replicationTerminal = ["backpressured", totalEntries];
			}
		} catch (__drainError) {
			__replicationFailed = true;
			__replicationError = __drainError;
			throw __drainError;
		} finally {
			if (__replicationFailed) {
				__replicationDrain?.fail(__replicationError);
			} else {
				__replicationDrain?.complete(...__replicationTerminal);
			}
		}
	}

	/**
	 * Send a changelog_ack frame to a peer.
	 */
	private sendChangelogAck(peerSiteId: string, cursor: string): void {
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) {
			return;
		}

		const payload: ChangelogAckPayload = { cursor };
		const frame = encodeFrame(WsMessageType.CHANGELOG_ACK, payload, peer.symmetricKey);

		peer.sendFrame(frame);
	}

	/**
	 * Handle an inbound legacy `relay_send` frame (hub-side). After the release
	 * N+1 demolition there is no `relay_inbox`/`relay_outbox` to route into: the
	 * durable work spool is the sole store. A legacy `RELAY_SEND` reaching this
	 * binary can only come from a peer with a STALE `hosts` snapshot (every N+1
	 * host advertises `work_spool_capable`, so a current peer routes spool-only).
	 *
	 * The frame decode is deliberately KEPT (deleting the enum case would close
	 * the connection with 1011 and flap the stale peer); this handler refuses the
	 * PAYLOAD while keeping the SOCKET. Warn-and-drop: no insert, no ack. The
	 * sender's own retry holds its row until it re-reads our advertisement and
	 * re-sends over the spool. Failure mode: bounded stall, never data loss.
	 */
	handleRelaySend(sourceSiteId: string, payload: RelaySendPayload): void {
		if (!payload.entries || payload.entries.length === 0) {
			return;
		}
		this.config.logger?.warn(
			"WsTransport refusing legacy RELAY_SEND on a release-N+1 host; sender has a stale capability snapshot and must re-read our work_spool_capable advertisement and re-send over the spool",
			{
				sourceSiteId,
				kinds: payload.entries.map((e) => e.kind),
				entryCount: payload.entries.length,
			},
		);
		// No insertInbox, no ack: the sender's redelivery is the recovery path.
	}

	/**
	 * Handle an inbound legacy `relay_deliver` frame (spoke-side). After the
	 * release N+1 demolition there is no `relay_inbox` to insert into — the
	 * durable spool carries delivery. A legacy `RELAY_DELIVER` can only reach this
	 * binary from a hub with a stale capability snapshot. Warn-and-drop, keep the
	 * socket (see {@link handleRelaySend}); the hub's redelivery re-sends over the
	 * spool once it re-reads our advertisement.
	 */
	handleRelayDeliver(sourceSiteId: string, payload: RelayDeliverPayload): void {
		if (!payload.entries || payload.entries.length === 0) {
			return;
		}
		this.config.logger?.warn(
			"WsTransport refusing legacy RELAY_DELIVER on a release-N+1 host; sender has a stale capability snapshot and must re-send over the spool",
			{
				sourceSiteId,
				kinds: payload.entries.map((e) => e.kind),
				entryCount: payload.entries.length,
			},
		);
		// No insertInbox, no ack: the sender's redelivery is the recovery path.
	}

	/**
	 * Handle an inbound legacy `relay_ack` frame. After the release N+1
	 * demolition there is no `relay_outbox` to mark delivered — the spool tracks
	 * its own transfer acks. A stray legacy ack is a harmless no-op.
	 */
	handleRelayAck(sourceSiteId: string, payload: RelayAckPayload): void {
		if (!payload.ids || payload.ids.length === 0) {
			return;
		}
		this.config.logger?.debug("WsTransport ignoring legacy relay_ack on a release-N+1 host", {
			sourceSiteId,
			idCount: payload.ids.length,
		});
	}

	/**
	// ── Durable-work spool transfer (R-DW10/R-DW11) ───────────────────────
	//
	// A peer-targeted durable_work row travels host-to-host over SPOOL_TRANSFER.
	// The sender begins a transfer (pending → transferring, token retained),
	// ships immutable identity only, and retires its copy on SPOOL_TRANSFER_ACK.
	// The receiver inserts a fresh pending row under the (kind, idempotency_key)
	// fence — a redelivered transfer dedupes — and acks the ids that are now
	// durable (both newly-inserted AND already-present). This mirrors the relay
	// delivered/processed double-ack in storage-independent terms, and runs on
	// hubs too, so a hub that buffers a forwarded row drains it onward (the
	// mail-spool relay model: one spool per host, rows hop spool to spool).

	/**
	 * Resolve the next-hop peer for a peer-targeted row, mirroring the relay
	 * routing model (see {@link sendRelayOutboxEntry}):
	 *   - Spoke: everything routes to the single hub connection, regardless of
	 *     the row's final `target_site_id`; the hub forwards it onward.
	 *   - Hub: route directly to the connected peer whose siteId equals
	 *     `target_site_id` (a spoke->hub->spoke row's final destination).
	 * Returns null when no eligible next hop is connected, so the row stays
	 * where it is until a reconnect drain retries.
	 */
	private resolveSpoolNextHop(targetSiteId: string): string | null {
		if (!this.config.isHub) {
			// Spoke: the hub is the only peer. Never send back to the row's origin
			// site if that is somehow a peer; pick the first non-self connection.
			for (const [peerSiteId] of this.peerConnections) {
				if (peerSiteId !== this.config.siteId) return peerSiteId;
			}
			return null;
		}
		// Hub: forward to the connected final-destination peer.
		return this.peerConnections.has(targetSiteId) ? targetSiteId : null;
	}

	/**
	 * Wire a single peer-targeted durable_work row into a spool transfer
	 * (push path). The next hop (hub for a spoke, target peer for a hub) must
	 * advertise spool support; an advertising, connected next hop gets the row
	 * begun (transferring) and sent. Otherwise the row is LEFT PENDING — no
	 * legacy-envelope fallback happens here (that is 4D-C's producer-side
	 * decision; no production traffic writes peer-targeted rows yet). A later
	 * reconnect drain retries once the next hop is connected and advertising.
	 */
	private sendDurableWorkToPeer(targetSiteId: string, id: string): void {
		// Defense-in-depth: the written-listener already filters the sentinel,
		// but no caller may ever transfer an in-process-only row.
		if (targetSiteId === LOCAL_WORK_TARGET) return;
		const nextHop = this.resolveSpoolNextHop(targetSiteId);
		if (!nextHop) return;
		// #596: a pressure-latched next hop already has a backoff drain armed that
		// re-reads every pending row; a write-triggered send would only be refused
		// and rolled back again. Leave the row pending for that drain.
		if (this.coalesceIntoSpoolBackoff(nextHop, false)) return;
		const capability = findHostWorkSpoolCapabilityById(this.config.db, nextHop);
		if (!capability?.work_spool_capable) return;

		const row = this.config.db
			.query(
				`SELECT * FROM durable_work WHERE id = ? AND claim_state = 'pending' AND target_site_id = ?`,
			)
			.get(id, targetSiteId) as DurableWorkRow | null;
		if (!row) return;

		const token = beginDurableWorkTransfer(this.config.db, row.id);
		if (!token) return; // Lost the race (claimed/transferred elsewhere) — nothing to send.

		// The row was SELECTed as pending before the begin, so carry the freshly-
		// minted generation token onto it — sendSpoolTransfer ships row.claim_token
		// as the wire token the receiver echoes back for end-to-end fencing.
		//
		// FLIP-ONLY-WHEN-SENDABLE (#253 Defect B): the row is already `transferring`,
		// but the frame may not have reached the socket — a live-but-backpressured
		// channel refuses the send (sendFrame returns false). Leaving the row
		// transferring with no in-flight frame strands it until a reconnect that never
		// comes on a persistently-connected sender, so roll the begun-but-unsent
		// generation back to pending under its token. The next written-push or drain
		// retries; no attempt is charged (nothing went over the wire). A racing ack
		// that retired this generation first makes the rollback a no-op via the fence.
		const begunRow: DurableWorkRow = { ...row, claim_state: "transferring", claim_token: token };
		const sent = this.sendSpoolTransfer(nextHop, [begunRow], new Set([row.id]));
		if (sent === "refused") {
			rollbackUnsentDurableWorkTransfer(this.config.db, row.id, token);
			// #456: nothing else re-drives a pending row on a live, persistently
			// connected channel, so schedule a backoff drain to retry it.
			this.scheduleSpoolBackoffRetry(nextHop, false);
		}
	}

	/**
	 * Schedule (or keep) a per-peer backoff retry of {@link drainDurableWorkSpool}
	 * after a SPOOL_TRANSFER send was refused under backpressure (#456). The first
	 * retry fires after the initial delay; each consecutive refusal doubles it up
	 * to the cap. An already-armed timer is kept, not pushed back. A successful
	 * drain, a genuine reconnect, peer removal, and {@link stop} clear the state.
	 */
	private scheduleSpoolBackoffRetry(peerSiteId: string, resendTransferring: boolean): void {
		if (!this.running) return;
		if (!this.peerConnections.has(peerSiteId)) return;
		const initial = this.config.spoolBackoffInitialMs ?? WsTransport.SPOOL_BACKOFF_INITIAL_MS;
		const max = this.config.spoolBackoffMaxMs ?? WsTransport.SPOOL_BACKOFF_MAX_MS;
		const existing = this.spoolBackoff.get(peerSiteId);
		if (existing?.timer) {
			existing.resendTransferring ||= resendTransferring;
			return;
		}
		const delayMs = existing ? Math.min(existing.delayMs * 2, max) : Math.min(initial, max);
		const state: SpoolBackoffState = {
			timer: null,
			delayMs,
			resendTransferring: (existing?.resendTransferring ?? false) || resendTransferring,
		};
		state.timer = setTimeout(() => {
			state.timer = null;
			if (this.spoolBackoff.get(peerSiteId) !== state) return;
			try {
				this.drainDurableWorkSpool(peerSiteId, "backoff", {
					resendTransferring: state.resendTransferring,
				});
			} catch (error) {
				this.config.logger?.warn("WsTransport spool backoff retry failed", {
					peerSiteId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}, delayMs);
		(state.timer as { unref?: () => void }).unref?.();
		this.spoolBackoff.set(peerSiteId, state);
		this.config.logger?.debug("WsTransport spool backoff retry scheduled", {
			peerSiteId,
			delayMs,
		});
	}

	/**
	 * A drain completed without a refusal. Clear the peer's backoff unless that
	 * drain skipped transferring resends the pending retry still owes.
	 */
	private settleSpoolBackoff(peerSiteId: string, resentTransferring: boolean): void {
		const state = this.spoolBackoff.get(peerSiteId);
		if (!state) return;
		if (state.resendTransferring && !resentTransferring) return;
		this.clearSpoolBackoff(peerSiteId);
	}

	private clearSpoolBackoff(peerSiteId: string): void {
		const state = this.spoolBackoff.get(peerSiteId);
		if (!state) return;
		if (state.timer) clearTimeout(state.timer);
		this.spoolBackoff.delete(peerSiteId);
	}

	/**
	 * If the peer's spool is pressure-latched (a backoff retry is armed), fold
	 * this write- or sweep-triggered drain into that retry instead of running an
	 * independent pass against a socket that is already refusing (#596). Returns
	 * true when the caller must skip its own send.
	 */
	private coalesceIntoSpoolBackoff(peerSiteId: string, resendTransferring: boolean): boolean {
		const state = this.spoolBackoff.get(peerSiteId);
		if (!state?.timer) return false;
		state.resendTransferring ||= resendTransferring;
		const refusal = this.spoolRefusals.get(peerSiteId);
		if (refusal) refusal.coalesced++;
		return true;
	}

	/** Number of peers with spool backoff state (armed or between retries). Test seam. */
	pendingSpoolBackoffCount(): number {
		return this.spoolBackoff.size;
	}

	/**
	 * Transition logging for spool refusals (#596): warn on the first refusal of
	 * a pressure episode, summarize at most once per summary interval while it
	 * lasts, and log recovery with the episode's totals once a send lands.
	 */
	private noteSpoolSendOutcome(
		peerSiteId: string,
		sent: boolean,
		frameClass: OutboundFrameClass,
		rows: number,
		frameBytes: number,
	): void {
		const now = Date.now();
		const state = this.spoolRefusals.get(peerSiteId);
		if (sent) {
			if (!state) return;
			this.spoolRefusals.delete(peerSiteId);
			this.config.logger?.info("WsTransport spool sends recovered", {
				peerSiteId,
				durationMs: now - state.sinceMs,
				refusals: state.refusals,
				refusedRows: state.refusedRows,
				refusedBytes: state.refusedBytes,
				coalescedDrains: state.coalesced,
			});
			return;
		}
		if (!state) {
			this.spoolRefusals.set(peerSiteId, {
				sinceMs: now,
				lastSummaryMs: now,
				refusals: 1,
				refusedRows: rows,
				refusedBytes: frameBytes,
				coalesced: 0,
			});
			// The frame never left this host (spoke-send vs hub-drop, #253). The
			// accepted-since-mark window names the traffic that filled the buffer.
			this.config.logger?.warn("WsTransport spool send refused", {
				peerSiteId,
				frameClass,
				entryCount: rows,
				frameBytes,
				acceptedBeforeRefusal: this.takeFrameWindow(peerSiteId),
			});
			return;
		}
		state.refusals++;
		state.refusedRows += rows;
		state.refusedBytes += frameBytes;
		const summaryMs = this.config.spoolRefusalSummaryMs ?? WsTransport.SPOOL_REFUSAL_SUMMARY_MS;
		if (now - state.lastSummaryMs >= summaryMs) {
			state.lastSummaryMs = now;
			this.config.logger?.warn("WsTransport spool sends still refused", {
				peerSiteId,
				durationMs: now - state.sinceMs,
				refusals: state.refusals,
				refusedRows: state.refusedRows,
				refusedBytes: state.refusedBytes,
				coalescedDrains: state.coalesced,
				acceptedSinceLastSummary: this.takeFrameWindow(peerSiteId),
			});
		}
	}

	/**
	 * Encode rows into budgeted SPOOL_TRANSFER frames (#664) and dead-letter any
	 * row too large for the transport limit. Rows must already be `transferring`.
	 * `freshlyBegun`: rows whose generation began in this call path, so no frame
	 * under their token was handed to a socket; an oversized one is dead-lettered
	 * with that proof (an external wake's record then settles `withdrawn`).
	 */
	private planSpoolTransferFrames(
		peerSiteId: string,
		peer: PeerConnection,
		rows: DurableWorkRow[],
		freshlyBegun: ReadonlySet<string> = new Set(),
	): EncodedSpoolFrame[] {
		const limit = this.config.spoolTransferMaxFrameBytes ?? SPOOL_TRANSFER_MAX_FRAME_BYTES;
		const budget = Math.min(
			this.config.spoolTransferFrameBudgetBytes ?? MAX_SPOOL_FRAME_BYTES,
			limit,
		);
		const { frames, oversized } = encodeSpoolTransferFrames(rows, peer.symmetricKey, budget, limit);
		for (const { row, frameBytes } of oversized) {
			// The peer socket would reject this frame on every retry, so park the row
			// where the operator can see it instead of looping on the wire.
			const error = `spool transfer frame too large: ${frameBytes} encoded bytes exceeds the ${limit}-byte WebSocket payload limit to peer ${peerSiteId}; shrink the ${row.kind} payload (for inference, trim attachments or context) and redrive`;
			deadLetterDurableWork(this.config.db, row.id, error, undefined, {
				unsentToken: freshlyBegun.has(row.id) ? row.claim_token : null,
			});
			this.config.logger?.error("WsTransport spool row too large to transfer; dead-lettered", {
				peerSiteId,
				id: row.id,
				kind: row.kind,
				frameBytes,
				limitBytes: limit,
			});
		}
		return frames;
	}

	/** Send one encoded SPOOL_TRANSFER frame, with #253/#596 send-path observability. */
	private sendSpoolFrame(
		peerSiteId: string,
		peer: PeerConnection,
		{ frame, rows }: EncodedSpoolFrame,
	): boolean {
		const frameClass = classifySpoolBatch(rows);
		const sent = this.sendTracked(peer, frame, frameClass);
		// #253 send-path observability: one debug line per batch send attempt so a wedge can be
		// diagnosed as spoke-send vs hub-drop from the logs alone. Quiet when nothing is
		// sent — the caller only reaches here with a non-empty batch.
		this.config.logger?.debug("WsTransport spool send", {
			peerSiteId,
			ownerId: peer.ownerId,
			frameClass,
			entryCount: rows.length,
			frameBytes: frame.byteLength,
			sent,
			streamIds: [...new Set(rows.flatMap((row) => (row.stream_id ? [row.stream_id] : [])))],
		});
		if (sent && this.config.isHub) this.logStreamRowsForwarded(peerSiteId, rows);
		this.noteSpoolSendOutcome(peerSiteId, sent, frameClass, rows.length, frame.byteLength);
		return sent;
	}

	/**
	 * #1097: on a hub, one info line the first time each `<streamId>:<kind>`
	 * arrives. Response chunks flush every 200ms, so logging every row would be
	 * dozens of lines per reply; first chunk plus `stream_end` is enough to show
	 * when the reply reached the hub.
	 */
	private logStreamRowReceived(
		sourceSiteId: string,
		entry: { id: string; kind: string; stream_id?: string | null; target_site_id: string },
	): void {
		if (!entry.stream_id) return;
		const key = `${entry.stream_id}:${entry.kind}`;
		if (this.streamRowsReceived.has(key)) return;
		rememberBounded(this.streamRowsReceived, key, Date.now());
		this.config.logger?.info("WsTransport stream row received", {
			sourceSiteId,
			targetSiteId: entry.target_site_id,
			streamId: entry.stream_id,
			id: entry.id,
			kind: entry.kind,
		});
	}

	/**
	 * #1097: on a hub, one info line the first time each `<streamId>:<kind>` is
	 * handed to a peer socket, with how long the hub held it since it arrived.
	 */
	private logStreamRowsForwarded(peerSiteId: string, rows: readonly DurableWorkRow[]): void {
		for (const row of rows) {
			if (!row.stream_id) continue;
			const key = `${row.stream_id}:${row.kind}`;
			if (this.streamRowsForwarded.has(key)) continue;
			rememberBounded(this.streamRowsForwarded, key, true);
			const receivedAt = this.streamRowsReceived.get(key);
			this.config.logger?.info("WsTransport stream row forwarded", {
				peerSiteId,
				targetSiteId: row.target_site_id,
				streamId: row.stream_id,
				id: row.id,
				kind: row.kind,
				heldMs: receivedAt === undefined ? null : Date.now() - receivedAt,
			});
		}
	}

	/**
	 * Encode and send SPOOL_TRANSFER frames carrying immutable work identity.
	 * Rows must already be in `transferring` (the caller begins the transfer).
	 * `"oversized"` means every row was dead-lettered and nothing was sent.
	 */
	private sendSpoolTransfer(
		peerSiteId: string,
		rows: DurableWorkRow[],
		freshlyBegun: ReadonlySet<string> = new Set(),
	): "sent" | "refused" | "oversized" {
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return "refused";
		const frames = this.planSpoolTransferFrames(peerSiteId, peer, rows, freshlyBegun);
		if (frames.length === 0) return "oversized";
		for (const frame of frames) {
			if (!this.sendSpoolFrame(peerSiteId, peer, frame)) return "refused";
		}
		return "sent";
	}

	/**
	 * Reconnect/boot drain for the durable-work spool over a just-connected peer.
	 * Re-sends any rows already transferring whose next hop is this peer, then
	 * begins transfers for pending peer-targeted rows whose next hop is this peer.
	 * Next-hop resolution matches {@link resolveSpoolNextHop}: on a spoke the peer
	 * is the hub and carries every peer-targeted row; on a hub only rows whose
	 * final destination equals the peer route to it. Batched 100/frame. Runs on
	 * both spokes and hubs.
	 */
	drainDurableWorkSpool(
		peerSiteId: string,
		reason: "reconnect" | "sweep" | "backoff" | "writable" = "sweep",
		options: { resendTransferring?: boolean } = {},
	): void {
		let resendTransferring = options.resendTransferring ?? true;
		// A genuine reconnect is a fresh channel: restart the backoff ladder so a
		// refusal on it retries promptly rather than at the old channel's delay.
		if (reason === "reconnect") this.clearSpoolBackoff(peerSiteId);
		// #596 follow-up: a writable notification proves the socket accepts writes
		// NOW. Fire the armed backoff retry early instead of folding into it, or a
		// bulk changelog re-drain refills the socket before the timer fires. The
		// ladder delay is kept, so a refusal here keeps backing off. Transferring
		// rows re-send only when a refused pass still owes them.
		if (reason === "writable") {
			// Only override when this pass can actually send; otherwise the armed
			// retry stays the row's owner.
			if (!this.peerConnections.has(peerSiteId)) return;
			if (!findHostWorkSpoolCapabilityById(this.config.db, peerSiteId)?.work_spool_capable) return;
			const state = this.spoolBackoff.get(peerSiteId);
			if (state?.timer) {
				clearTimeout(state.timer);
				state.timer = null;
			}
			resendTransferring = options.resendTransferring ?? state?.resendTransferring ?? false;
		}
		// #596: a sweep against a pressure-latched peer folds into the armed backoff
		// retry (which re-reads every pending row) instead of a separate pass.
		if (reason === "sweep" && this.coalesceIntoSpoolBackoff(peerSiteId, resendTransferring)) {
			return;
		}

		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return;

		const capability = findHostWorkSpoolCapabilityById(this.config.db, peerSiteId);
		if (!capability?.work_spool_capable) return;

		// #253 reconnect auto-redrive (BEFORE draining): the client dead-socket
		// detector force-closes an OPEN-but-dead socket so this reconnect fires, but it
		// cannot be made provably faster than the 30s transfer sweep's 3-attempt cap
		// under independent timer phases — a row near the cap when the socket silently
		// died can be re-pended onto it and dead-lettered before the detector's second
		// observation. Return exactly those dead letters (transfer-exhausted last_error,
		// this peer, recent) to pending so this fresh live channel re-drives them; real
		// dead letters (expiry, consumer failures, older exhaustion) are untouched and
		// stay a workspool-redrive decision. Runs before the drain so a reclassified row
		// is picked up as pending in the same pass.
		//
		// GATED TO GENUINE RECONNECTS (#253): the reclassify budget (reclassify_count,
		// capped at three) is the auto-redrive's terminal deadline. The periodic sweep
		// calls this drain on EVERY 30s tick for each live peer, so running the
		// reclassify here would burn all three budgeted redrives in ~90s against a
		// persistently-connected peer that never actually dropped — dead-lettering the
		// row for good long before any operator could triage it. Only a fresh peer
		// connection (ws-client handleOpen / ws-server open) is a genuine reconnect that
		// proves the prior channel was dead; the sweep re-drives transferring/pending
		// rows but must NOT reclassify dead letters.
		if (reason === "reconnect") {
			const redriven = reclassifyTransferExhaustedDeadLetters(
				this.config.db,
				peerSiteId,
				WsTransport.DEAD_SOCKET_REDRIVE_WINDOW_MS,
			);
			if (redriven > 0) {
				this.config.logger?.info(
					"WsTransport reconnect auto-redrive: returned transfer-exhausted dead letters to pending",
					{ peerSiteId, count: redriven },
				);
			}
		}

		// Recovery first: re-send rows already transferring whose next hop is this
		// peer. The retained token stays valid (beginDurableWorkTransfer is not
		// re-run), and the receiver's fence makes the redelivery idempotent. Boot
		// recovery (resetProcessingDurableWork) only touches `processing`, never
		// `transferring`, so a crashed sender resumes rather than double-inserting.
		const transferring = resendTransferring
			? readTransferringDurableWork(this.config.db).filter(
					(row) => this.resolveSpoolNextHop(row.target_site_id) === peerSiteId,
				)
			: [];

		// Then begin transfers for pending rows whose next hop is this peer.
		const pending = readPendingPeerTargetedDurableWork(this.config.db, this.config.siteId).filter(
			(row) => this.resolveSpoolNextHop(row.target_site_id) === peerSiteId,
		);
		const begun: DurableWorkRow[] = [];
		for (const row of pending) {
			const token = beginDurableWorkTransfer(this.config.db, row.id);
			if (token) begun.push({ ...row, claim_state: "transferring", claim_token: token });
		}

		const all = [...transferring, ...begun];
		const begunIds = new Set(begun.map((row) => row.id));
		if (all.length === 0) {
			this.settleSpoolBackoff(peerSiteId, resendTransferring);
			return;
		}

		let sentCount = 0;
		let rolledBack = 0;
		let refused = false;

		// Row count caps how much one pass encodes at a time; the encoded byte
		// budget decides frame boundaries (#664).
		const batchSize = 100;
		const settled = new Set<string>();
		let frameIndex = 0;
		drain: for (let i = 0; i < all.length; i += batchSize) {
			const batch = all.slice(i, i + batchSize);
			const frames = this.planSpoolTransferFrames(peerSiteId, peer, batch, begunIds);
			const framed = new Set(frames.flatMap((frame) => frame.rows.map((row) => row.id)));
			// Rows dropped from the plan were dead-lettered as oversized.
			for (const row of batch) if (!framed.has(row.id)) settled.add(row.id);
			for (const frame of frames) {
				if (!this.sendSpoolFrame(peerSiteId, peer, frame)) {
					this.config.logger?.debug("WsTransport spool drain backpressured", {
						peerSiteId,
						batchIndex: frameIndex,
					});
					refused = true;
					break drain;
				}
				frameIndex++;
				sentCount += frame.rows.length;
				for (const row of frame.rows) settled.add(row.id);
			}
		}

		// The first resend after a reconnect restarts the wait, whichever pass gets it out.
		// Later resends do not, or a peer that never answers would hold the message back.
		const intakeIds = transferring.filter((row) => row.kind === "intake").map((row) => row.id);
		if (reason === "reconnect") this.intakeResendsOwed.set(peerSiteId, new Set(intakeIds));
		const owed = this.intakeResendsOwed.get(peerSiteId);
		if (owed) {
			const resent = intakeIds.filter((id) => settled.has(id) && owed.delete(id));
			restartIntakeTransferWait(this.config.db, resent);
			if (owed.size === 0) this.intakeResendsOwed.delete(peerSiteId);
		}
		if (refused) {
			// FLIP-ONLY-WHEN-SENDABLE (#253 Defect B): roll every row this drain just
			// BEGAN whose frame never left (the refused frame and everything after it)
			// back to pending under its token, so nothing is stranded transferring
			// with no frame on the wire. Rows already transferring at entry keep their
			// state — they had a prior in-flight generation and their recovery is the
			// reconnect/sweep path, not this drain.
			for (const row of begun) {
				if (settled.has(row.id) || !row.claim_token) continue;
				if (rollbackUnsentDurableWorkTransfer(this.config.db, row.id, row.claim_token)) {
					rolledBack++;
				}
			}
		}

		// #456: a refused batch left rows unsent on a live channel. Retry on a
		// bounded per-peer backoff instead of waiting for a reconnect or the next
		// stale-transfer sweep. The retry re-sends transferring rows only when this
		// refused pass was carrying them (their frame never left either).
		if (refused) {
			this.scheduleSpoolBackoffRetry(peerSiteId, transferring.length > 0);
		} else {
			this.settleSpoolBackoff(peerSiteId, resendTransferring);
		}

		// #253 send-path observability: one debug line per completed drain that shipped work.
		// Quiet when the spool was empty (early return above). `begun` counts pending
		// rows this pass flipped to transferring; `sent` counts rows whose batch reached
		// the socket; `rolledBack` counts begun rows re-pended after a refused batch.
		this.config.logger?.debug("WsTransport spool drain", {
			peerSiteId,
			reason,
			begun: begun.length,
			transferringResends: transferring.length,
			sent: sentCount,
			rolledBack,
		});
	}

	/**
	 * Periodic + on-reconnect recovery for peer-targeted durable-work rows stuck
	 * in `transferring` after their transfer timeout lapsed. `drainDurableWorkSpool`
	 * only re-sends `transferring` rows on a fresh peer connection, so a
	 * persistently-connected sender whose SPOOL_TRANSFER_ACK was dropped has no
	 * retry path — the row wedges at `transferring` forever (the #253 incident:
	 * 200+ platform_request rows, attempt_count=0). This sweep is the missing
	 * running-process leg: reclaim stale `transferring` rows to `pending` (charging
	 * an attempt, dead-lettering at the attempt cap so a poisoned row does not loop
	 * forever), then re-drive every live peer so the reclaimed rows re-send at once
	 * rather than waiting for the next reconnect. Called from a periodic timer and
	 * whenever a peer (re)connects. Idempotent: with nothing stale it re-drives
	 * connected peers, which is itself a no-op when their spools are empty.
	 *
	 * Staleness for the TRANSFER sweep is keyed on the TRANSFER clock (`claimed_at`
	 * + the transfer timeout), never on the terminal `expires_at`. A `processing`
	 * row is NOT transfer-swept here: an expired `processing` row does not prove its
	 * consumer died (the token fence protects the row, not the consumer's external
	 * side effects), so returning it to `pending` could double-execute. Processing
	 * recovery stays scoped to boot/generation liveness per R-DW10; a genuinely
	 * wedged processing row is investigated and redriven by id, not auto-swept.
	 *
	 * TERMINAL EXPIRY (R-DW12) runs FIRST, and unconditionally. A short-TTL kind
	 * (platform_request sets `expires_at = created_at + request timeoutMs`, ~15s)
	 * that wedges at `transferring` is terminally expired LONG before it is 30s
	 * transfer-stale, so the transfer sweep's `expires_at > now` guard excludes it
	 * from BOTH branches forever. `deadLetterExpiredDurableWork` is that row's only
	 * owner: it dead-letters every non-`dead_letter` row past `expires_at` (a
	 * transferring row whose deadline lapsed, a pending row never sent, or a
	 * processing row whose consumer deadline passed) into a seven-day,
	 * workspool-redrivable dead letter. This is the principled home for the call —
	 * the periodic sweep is the running-process RECOVERY leg (the pruning loop is
	 * retention/vacuum, which must not also make terminal-lifecycle decisions), and
	 * terminal expiry is the recovery leg's natural companion: an expired row can
	 * never be recovered, only preserved. Without it the incident's short-TTL rows
	 * are excluded by the transfer sweep and orphaned by the prune loop.
	 */
	sweepAndRedriveStaleDurableWork(now = new Date().toISOString()): void {
		// Terminal expiry first (R-DW12): dead-letter every non-`dead_letter` row past
		// its `expires_at`, in any state, so a short-TTL row the transfer sweep can
		// never reach (expired before it is transfer-stale) still lands in a
		// workspool-redrivable dead letter. Runs unconditionally — its eligibility is
		// disjoint from the transfer sweep's.
		deadLetterExpiredDurableWork(this.config.db, now);
		const reclaimed = sweepStaleTransferringDurableWork(
			this.config.db,
			DURABLE_WORK_MAX_ATTEMPTS,
			now,
		);
		// Each reclaimed transferring row is now pending. The drain re-begins + ships
		// pending peer-targeted rows, so one drain per live peer re-sends everything
		// the sweep freed (a row dead-lettered at the cap is not pending, so the drain
		// correctly leaves it alone).
		//
		// With nothing reclaimed, still drain PENDING rows for every live peer (#456):
		// a row rolled back under backpressure is pending with no frame on the wire,
		// and this tick is the safety net behind the per-peer backoff retry. Fresh
		// transferring rows are NOT re-sent in that case — their frame is in flight
		// and the transfer-stale reclaim above owns their recovery. A drain over an
		// empty spool is a cheap no-op.
		const resendTransferring = reclaimed > 0;
		for (const [peerSiteId] of this.peerConnections) {
			if (peerSiteId === this.config.siteId) continue;
			this.drainDurableWorkSpool(peerSiteId, "sweep", { resendTransferring });
		}
	}

	/**
	 * Receive a SPOOL_TRANSFER frame. Insert each entry into the local
	 * durable_work table as a fresh PENDING row under the (kind, idempotency_key)
	 * fence (INSERT OR IGNORE), preserving source metadata. Ack the ids that are
	 * now durable — both newly-inserted AND already-present duplicates — so the
	 * sender retires either way. Emit `relay:inbox` to wake the local durable
	 * consumer lane (the 4D-A relay-processor tick).
	 *
	 * HUB FORWARDING: a row whose target_site_id is NOT this host is still
	 * inserted locally with its ORIGINAL target — the hub's own durable buffer
	 * IS the durability the upstream ack promises (same model as today's
	 * response-kind hub buffering). The hub's own sender-drain forwards it to the
	 * final destination when that peer is connected and advertising.
	 */
	/**
	 * @param senderIsOriginator when the frame sender is provably the row's
	 *   originator (a hub receiving on an authenticated inbound spoke connection:
	 *   spokes never forward, so the sender IS the origin). Only then may a MISSING
	 *   source_site be backfilled with the sender. False on the ws-client path (a
	 *   spoke receiving from the hub), where the row may be a hub-forwarded
	 *   multi-hop request whose true origin is upstream of the sender.
	 */
	handleSpoolTransfer(
		sourceSiteId: string,
		payload: SpoolTransferPayload,
		senderIsOriginator = false,
	): void {
		// Receive-path observability: one line per batch BEFORE the empty-entries
		// guard so an empty batch names itself (entryCount 0) instead of returning
		// silently — a wedge is then visible from logs alone (before this the receive
		// side was entirely silent, which is why every incident layer needed a live
		// deploy to diagnose).
		this.config.logger?.debug("WsTransport spool received", {
			sourceSiteId,
			entryCount: payload.entries?.length ?? 0,
		});
		if (!payload.entries || payload.entries.length === 0) return;

		const acked: Array<{ id: string; token: string }> = [];
		for (const entry of payload.entries) {
			// INSERT OR IGNORE: a new row returns true; a duplicate under the fence
			// returns false. Both mean the id is now durable here, so both ack.
			//
			// A validation failure here (InvalidDurableWorkRowError) is malformed peer
			// INPUT — a falsy identity field, or a payload that decoded to undefined /
			// non-JSON on the wire. That is the peer's fault, not a local storage or
			// invariant breach, so it must NOT escape to the ws-server dispatch catch
			// that closes on local dispatch failure (ws.close(1011)) — closing the
			// connection on a poison entry aborts the batch, drops every sibling ack,
			// and the spoke re-sends the identical batch forever. So we guard per entry:
			// skip the poison, DON'T ack it, and continue. With no ack the sender's own
			// retry-to-cap / transfer-exhaustion dead-letter machinery gives a genuinely
			// malformed row the correct disposition, while the good siblings insert and
			// ack normally.
			//
			// EVERY OTHER error is a genuine LOCAL fault — the insert failed past
			// validation inside the SQLite write itself (disk full, corruption, schema
			// drift, closed database, constraint failure). Those are local storage /
			// invariant failures and MUST propagate to the dispatch catch, whose
			// ws.close(1011) is the correct policy for local faults: a hub with a broken
			// DB should sever the connection, not warn once per entry per retry forever
			// while the sender keeps re-sending.
			// #1097: log arrival BEFORE the insert. insertDurableWork emits
			// durable_work:written, and a hub's drain can forward the row
			// synchronously inside that emit, so the arrival time must already be
			// recorded for the forward line's heldMs.
			if (this.config.isHub) this.logStreamRowReceived(sourceSiteId, entry);
			try {
				// Version-skew safety net (#253): an old spoke that predates the
				// producer source_site fix ships REQUEST rows with source_site absent;
				// a new hub would then dead-letter them at the sync-dispatch guard
				// ("response cannot be addressed"). Backfill a MISSING source_site with
				// the authenticated frame sender ONLY when that sender is provably the
				// originator (senderIsOriginator) — a hub receiving on an inbound spoke
				// connection, which is always first-hop because spokes never forward.
				// On the spoke→hub path the sender IS the origin, so the stamp is
				// correct. On the hub→spoke path (senderIsOriginator=false) the row may
				// be a hub-FORWARDED multi-hop request (old spoke A → old hub B → new
				// spoke C): stamping source_site=B there would misaddress C's response
				// to the forwarder B instead of the real requester A, so we leave a
				// blank row blank (it dead-letters exactly as it does pre-fix until the
				// origin spoke upgrades). The backfill is also absent-only: a present
				// source_site (a producer-stamped origin) is never overwritten.
				const backfillMissing = senderIsOriginator && !entry.source_site;
				const backfilledSourceSite = backfillMissing ? sourceSiteId : (entry.source_site ?? null);
				if (backfillMissing) {
					this.config.logger?.info("WsTransport backfilled missing source_site", {
						sourceSiteId,
						id: entry.id,
						kind: entry.kind,
					});
				}
				insertDurableWork(this.config.db, {
					id: entry.id,
					target_site_id: entry.target_site_id,
					kind: entry.kind,
					// Step 5: a wake this host already knows is erased is stored as its stub
					// (still acked, fence kept); every other row is stored as sent.
					payload: JSON.stringify(externalWakePayloadToStore(this.config.db, entry)),
					idempotency_key: entry.idempotency_key,
					expires_at: entry.expires_at ?? null,
					ref_id: entry.ref_id ?? null,
					source_site: backfilledSourceSite,
					received_at: entry.received_at ?? null,
					stream_id: entry.stream_id ?? null,
					trace_context: entry.trace_context ?? null,
				});
			} catch (error) {
				if (!(error instanceof InvalidDurableWorkRowError)) {
					// Local storage / invariant fault — let it escape to the ws-server
					// dispatch catch that closes on local dispatch failure.
					throw error;
				}
				this.config.logger?.warn("WsTransport spool insert failed", {
					sourceSiteId,
					id: entry.id,
					kind: entry.kind,
					streamId: entry.stream_id,
					error_class: error.constructor.name,
				});
				continue;
			}
			// Echo the sender's transfer-generation token verbatim so the sender
			// retires EXACTLY the generation it shipped (see handleSpoolTransferAck).
			// The token is opaque to this receiver — it never inspects or trusts it,
			// only reflects it — so no new trust surface crosses the channel.
			acked.push({ id: entry.id, token: entry.token });
			if (entry.stream_id) {
				this.config.logger?.debug("WsTransport stream row accepted", {
					sourceSiteId,
					targetSiteId: entry.target_site_id,
					streamId: entry.stream_id,
					id: entry.id,
					kind: entry.kind,
				});
			}

			// Wake the local durable consumer lane for rows this host consumes. The
			// 4D-A lane runs on the relay-processor tick, nudged by relay:inbox. For
			// a hub-forwarded row (target != self), insertDurableWork already emitted
			// durable_work:written, which the hub's own sender-drain listens on.
			if (entry.target_site_id === this.config.siteId) {
				this.config.eventBus.emit("relay:inbox", {
					ref_id: entry.ref_id ?? undefined,
					stream_id: entry.stream_id ?? undefined,
					kind: entry.kind as RelayKind,
				});
			}
		}

		this.sendSpoolTransferAck(sourceSiteId, acked);
	}

	/** Send a SPOOL_TRANSFER_ACK echoing each id + the sender's transfer token. */
	private sendSpoolTransferAck(
		peerSiteId: string,
		entries: Array<{ id: string; token: string }>,
	): void {
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer || entries.length === 0) return;
		const payload: SpoolTransferAckPayload = { entries };
		const frame = encodeFrame(WsMessageType.SPOOL_TRANSFER_ACK, payload, peer.symmetricKey);
		peer.sendFrame(frame);
	}

	/**
	 * Receive a SPOOL_TRANSFER_ACK: each entry names an id now durable on the peer
	 * plus the exact transfer-generation token the sender shipped. Retire this
	 * host's transferring copy by passing the ECHOED token straight to
	 * {@link acknowledgeDurableWorkTransfer} — never the row's current DB token.
	 * The fence is (id, transferring, echoed-token): a stale ack for a row that
	 * was reclaimed by boot recovery and re-begun with a new generation carries
	 * the OLD token, so the delete matches nothing and the row stays transferring
	 * under its new token. Reading the current DB token here instead would
	 * silently convert any ack into an ack for whatever generation is live now,
	 * defeating the fence end-to-end.
	 */
	handleSpoolTransferAck(_sourceSiteId: string, payload: SpoolTransferAckPayload): void {
		// #253 send-path observability: name an empty ack batch too, so a batch that
		// arrives and retires nothing because it carried no entries is visible instead
		// of returning silently. Log then return — the guard's behavior is unchanged.
		if (!payload.entries || payload.entries.length === 0) {
			this.config.logger?.debug("WsTransport spool ack received (empty)", {
				sourceSiteId: _sourceSiteId,
			});
			return;
		}
		let retired = 0;
		for (const entry of payload.entries) {
			if (!entry.token) continue;
			if (acknowledgeDurableWorkTransfer(this.config.db, entry.id, entry.token)) retired++;
		}
		// #253 send-path observability: one info when acks actually retire rows, so an ack
		// arriving is visible in the logs. Quiet when the fence rejected every echoed token
		// (a stale ack for a re-begun generation) — nothing was retired, nothing to report.
		if (retired > 0) {
			this.config.logger?.debug("WsTransport spool ack", { retired });
		}
	}

	// ── Snapshot seeding (new-spoke initial state handoff) ────────────────

	/**
	 * Seed a newly-connected peer with a full snapshot of all synced tables.
	 *
	 * Detects whether the peer needs seeding (cursor is HLC_ZERO, meaning it has
	 * never received any data from this node). If so, sends a SNAPSHOT_BEGIN frame
	 * followed by chunked SNAPSHOT_CHUNK frames for every synced table.
	 *
	 * On the hub, this is called from ws-server's open handler right after addPeer().
	 * On a spoke, this is a no-op (spokes don't seed other spokes).
	 */
	seedNewPeer(peerSiteId: string): void {
		// No-op: spoke-initiated consistency pull replaces hub-initiated snapshot seeding.
		// The spoke calls runBackfill() on connect, which handles first-connect via row pull.
		if (!this.config.isHub) return;

		// Ensure a sync_state row exists so the peer is tracked for changelog drain.
		updatePeerCursor(this.config.db, peerSiteId, {});

		this.config.logger?.debug("[snapshot] seedNewPeer is no-op — spoke will pull via consistency", {
			peerSiteId,
		});
	}

	/**
	 * Called by the hub when the spoke sends SNAPSHOT_ACK (all snapshot rows applied).
	 * Cleans up seeding state and triggers the normal changelog drain to catch up
	 * on any entries that arrived during seeding.
	 */
	handleSnapshotAck(peerSiteId: string, _payload: SnapshotAckPayload): void {
		const state = this.snapshotStates.get(peerSiteId);
		const snapshotHlc = state?.snapshotHlc;
		this.snapshotStates.delete(peerSiteId);
		this.config.logger?.info("[snapshot] Spoke acknowledged snapshot", { peerSiteId });

		// Advance cursors to the snapshot HLC so the changelog drain starts
		// from the right point and the pruner knows the spoke has everything
		// up to this HLC. Without this, last_sent stays at HLC_ZERO and the
		// drain relies on un-pruned changelog entries that may already be gone.
		// SNAPSHOT_ACK is a genuine acknowledgement that the spoke applied every
		// snapshot row up to snapshotHlc, so it advances last_confirmed (the
		// peer-acknowledged watermark) too — distinct from the optimistic
		// send-side write in flushChangelogEntries, which never advances it
		// (R-UD7). Without this, last_confirmed would stay HLC_ZERO after a
		// fresh snapshot, forcing all delegated history inline until the first
		// post-snapshot changelog ack.
		if (snapshotHlc) {
			// This proves only what the peer received. Its own changes are certified
			// by replay alone, so last_received stays put (#933).
			updatePeerCursor(this.config.db, peerSiteId, {
				last_sent: snapshotHlc,
				last_confirmed: snapshotHlc,
			});
		}

		this.drainChangelog(peerSiteId);
	}

	/**
	 * Handle a RESEED_REQUEST from a spoke that wants a full DB snapshot.
	 *
	 * Used when a spoke has an existing cursor but knows its local state is
	 * incomplete (e.g. it was restored from an old backup or missed pruned
	 * changelog entries). Clears the peer's sync_state so seedNewPeer()
	 * treats it as a fresh node and sends the full snapshot.
	 */
	handleReseedRequest(peerSiteId: string, _payload: unknown): void {
		// Only the hub handles reseed requests.
		if (!this.config.isHub) return;

		// Guard against duplicate reseed requests while a snapshot is already
		// in progress (race: hub auto-starts seeding on connect, spoke sends
		// RESEED_REQUEST before receiving SNAPSHOT_BEGIN).
		if (this.snapshotStates.has(peerSiteId)) {
			this.config.logger?.debug("[reseed] Ignoring duplicate request — snapshot already active", {
				peerSiteId,
			});
			return;
		}

		this.config.logger?.info("[reseed] Spoke requested full reseed", { peerSiteId });

		// Reset the peer's cursor to HLC_ZERO so seedNewPeer triggers.
		updatePeerCursor(this.config.db, peerSiteId, {
			last_received: HLC_ZERO,
			last_sent: HLC_ZERO,
		});

		// Now seed as if this were a brand-new peer.
		this.seedNewPeer(peerSiteId);
	}

	/**
	 * Resume snapshot seeding after backpressure clears.
	 * Called by ws-server's drain handler when the WebSocket buffer flushes.
	 */
	continueSnapshotSeed(peerSiteId: string): void {
		const state = this.snapshotStates.get(peerSiteId);
		if (!state) return;
		if (!state.draining) return;

		state.draining = false;
		this.sendSnapshotChunks(peerSiteId);
	}

	// ── Private snapshot helpers ──────────────────────────────────────────

	/**
	 * Send chunks for the current table (and subsequent tables) until
	 * backpressure or completion.
	 */
	private sendSnapshotChunks(peerSiteId: string): void {
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) {
			this.snapshotStates.delete(peerSiteId);
			return;
		}

		const state = this.snapshotStates.get(peerSiteId);
		if (!state) return;

		// Send a WebSocket ping to reset the server-side idle timer.
		// uWebSockets (underlying Bun's WS) does NOT reset its idle timer
		// on application-level message frames from the client. Only sends
		// from the server (including ping frames) reset it. During long
		// snapshot transfers the hub may pause between tables (DB queries,
		// backpressure waits), and without this ping the idle timer fires
		// and kills the connection mid-seed.
		peer.ping();

		while (state.tableIndex < SNAPSHOT_TABLE_ORDER.length) {
			const table = SNAPSHOT_TABLE_ORDER[state.tableIndex];
			if (!this.sendSnapshotTableChunks(peerSiteId, table)) {
				// Backpressure or yielded to event loop — stop for now.
				return;
			}

			// Table fully sent — advance to next.
			state.tableIndex++;
			state.offset = 0;
			state.lastRowid = 0;
			state.stmt = null;
			this.clearPendingRows(state);
			this.config.logger?.debug("[snapshot] Advancing to next table", {
				peerSiteId,
				nextTable: SNAPSHOT_TABLE_ORDER[state.tableIndex],
			});
		}

		// All tables done.
		this.sendSnapshotEnd(peerSiteId);
	}

	/**
	 * Send exactly one chunk for a single table. Returns false if we should stop
	 * (backpressured or yielded to event loop), true if table is fully sent.
	 *
	 * The prepared statement is stored in SnapshotState.stmt and reused across
	 * calls for the same table. This avoids re-parsing SQL on every chunk while
	 * still yielding to the event loop after each chunk so WebSocket keepalives
	 * can fire.
	 */
	private sendSnapshotTableChunks(peerSiteId: string, table: string): boolean {
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return false;

		const state = this.snapshotStates.get(peerSiteId);
		if (!state) return false;

		// If we have pending rows from a previous invocation (batch was split
		// across multiple event-loop yields), continue from where we left off
		// instead of re-querying the DB.
		if (state.pendingRows && state.pendingCursor !== undefined) {
			return this.sendOneSubChunk(peerSiteId, table, peer, state);
		}

		const chunkSize = 100;

		if (!state.stmt) {
			try {
				// Raw read justification: snapshot seeding reads a runtime-selected synchronized table.
				state.stmt = this.config.db.prepare(
					`SELECT rowid AS _bound_rowid, * FROM ${table} WHERE deleted = 0 AND rowid > ? ORDER BY rowid LIMIT ?`,
				);
			} catch {
				this.config.logger?.warn("[snapshot] Skipping missing table during seed", {
					table,
					peerSiteId,
				});
				return true;
			}
		}

		const rowsRaw = state.stmt.all(state.lastRowid, chunkSize) as Array<Record<string, unknown>>;

		if (rowsRaw.length === 0) {
			state.stmt.finalize();
			state.stmt = null;
			return true;
		}

		const lastRowid = rowsRaw[rowsRaw.length - 1]?._bound_rowid as number;
		if (typeof lastRowid === "number") {
			state.lastRowid = lastRowid;
		}

		const allRows = rowsRaw.map((r) => {
			const { _bound_rowid, ...rest } = r;
			return rest;
		});

		const isLastBatch = rowsRaw.length < chunkSize;

		// Store the batch for incremental sub-chunk sending. Each invocation
		// sends exactly ONE sub-chunk then yields to the event loop. This
		// prevents flooding the TCP send buffer with multiple multi-MB frames
		// in a tight loop (which causes ws.send() to return 0 = dropped).
		state.pendingRows = allRows;
		state.pendingCursor = 0;
		state.pendingRowsRaw = rowsRaw;
		state.pendingIsLastBatch = isLastBatch;

		return this.sendOneSubChunk(peerSiteId, table, peer, state);
	}

	private sendOneSubChunk(
		peerSiteId: string,
		table: string,
		peer: PeerConnection,
		state: SnapshotState,
	): boolean {
		if (!state.pendingRows || state.pendingCursor === undefined) {
			return true;
		}
		const rows = state.pendingRows;
		const isLastBatch = state.pendingIsLastBatch ?? false;
		const rowCursor = state.pendingCursor;

		let sliceEnd = rows.length;
		let frame: Uint8Array | null = null;

		while (sliceEnd > rowCursor) {
			const slice = rows.slice(rowCursor, sliceEnd);
			const isLast = isLastBatch && sliceEnd === rows.length;
			const payload: SnapshotChunkPayload = {
				table_name: table,
				offset: state.offset,
				rows: slice,
				last: isLast,
			};

			const candidate = encodeFrame(WsMessageType.SNAPSHOT_CHUNK, payload, peer.symmetricKey);

			if (candidate.length <= MAX_SNAPSHOT_FRAME_BYTES) {
				frame = candidate;
				break;
			}

			if (sliceEnd - rowCursor === 1) {
				const isLastRow = isLastBatch && sliceEnd === rows.length;
				const result = this.sendOversizedRow(peerSiteId, table, rows[rowCursor], state, isLastRow);
				if (!result) {
					state.draining = true;
					return false;
				}
				state.offset += 1;
				state.pendingCursor = sliceEnd;
				return this.finishSubChunk(peerSiteId, state);
			}

			sliceEnd = rowCursor + Math.max(1, Math.floor((sliceEnd - rowCursor) / 2));
		}

		if (!frame) {
			this.clearPendingRows(state);
			return true;
		}

		const sent = this.sendTracked(peer, frame, "snapshot");
		if (!sent) {
			// Keep pendingRows intact — continueSnapshotSeed will resume from
			// the current pendingCursor after the drain event fires.
			state.draining = true;
			this.config.logger?.debug("[snapshot] Backpressured, waiting for drain", {
				peerSiteId,
				table,
				offset: state.offset,
				lastRowid: state.lastRowid,
			});
			return false;
		}

		const sentCount = sliceEnd - rowCursor;
		state.offset += sentCount;
		state.pendingCursor = sliceEnd;

		this.config.logger?.debug("[snapshot] Sent chunk", {
			peerSiteId,
			table,
			rows: sentCount,
			totalOffset: state.offset,
			lastRowid: state.lastRowid,
			frameBytes: frame.length,
		});

		return this.finishSubChunk(peerSiteId, state);
	}

	private finishSubChunk(peerSiteId: string, state: SnapshotState): boolean {
		if ((state.pendingCursor ?? 0) >= (state.pendingRows?.length ?? 0)) {
			const isLastBatch = state.pendingIsLastBatch;
			this.clearPendingRows(state);
			if (isLastBatch) {
				state.stmt?.finalize();
				state.stmt = null;
				return true;
			}
		}
		// Yield to event loop after each sub-chunk so Bun can flush the TCP
		// send buffer and process ping/pong frames.
		setTimeout(() => this.sendSnapshotChunks(peerSiteId), 100);
		return false;
	}

	private clearPendingRows(state: SnapshotState): void {
		state.pendingRows = undefined;
		state.pendingCursor = undefined;
		state.pendingRowsRaw = undefined;
		state.pendingIsLastBatch = undefined;
	}

	/**
	 * Send a single oversized row using skeleton-then-column-chunk protocol.
	 * Returns true if all frames sent successfully, false on backpressure.
	 */
	private sendOversizedRow(
		peerSiteId: string,
		table: string,
		row: Record<string, unknown>,
		state: SnapshotState,
		isLastRowInTable: boolean,
	): boolean {
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return false;

		const pkColumn = getPkColumn(table);
		const pkValue = String(row[pkColumn] ?? "");

		// Identify oversized TEXT columns (encoded size > half the frame budget).
		const oversizedColumns: Array<{ column: string; value: string }> = [];
		for (const [col, val] of Object.entries(row)) {
			if (typeof val === "string" && val.length > MAX_SNAPSHOT_FRAME_BYTES / 4) {
				oversizedColumns.push({ column: col, value: val });
			}
		}

		// Build skeleton row with oversized columns replaced by empty strings.
		const skeleton: Record<string, unknown> = { ...row };
		for (const { column } of oversizedColumns) {
			skeleton[column] = "";
		}

		// Send skeleton row. last=true only if there are no column chunks to follow.
		const skeletonIsLast = isLastRowInTable && oversizedColumns.length === 0;
		const skeletonPayload: SnapshotChunkPayload = {
			table_name: table,
			offset: state.offset,
			rows: [skeleton],
			last: skeletonIsLast,
		};
		const skeletonFrame = encodeFrame(
			WsMessageType.SNAPSHOT_CHUNK,
			skeletonPayload,
			peer.symmetricKey,
		);
		if (!this.sendTracked(peer, skeletonFrame, "snapshot")) return false;

		this.config.logger?.debug("[snapshot] Sent oversized row skeleton", {
			peerSiteId,
			table,
			pkValue,
			oversizedColumns: oversizedColumns.map((c) => c.column),
		});

		// Send column chunks for each oversized column.
		for (let colIdx = 0; colIdx < oversizedColumns.length; colIdx++) {
			const { column, value } = oversizedColumns[colIdx];
			const isLastColumn = colIdx === oversizedColumns.length - 1;

			let charOffset = 0;
			let chunkIndex = 0;
			while (charOffset < value.length) {
				// Binary-search for the largest substring that fits in a frame.
				let lo = 1;
				let hi = value.length - charOffset;
				let bestLen = 1;

				while (lo <= hi) {
					const mid = Math.floor((lo + hi) / 2);
					const candidate = value.slice(charOffset, charOffset + mid);
					const isFinal = charOffset + mid >= value.length;
					const isLast = isLastRowInTable && isLastColumn && isFinal;
					const payload: SnapshotChunkPayload = {
						table_name: table,
						offset: state.offset,
						rows: [],
						last: isLast,
						col_chunk_row_id: pkValue,
						col_chunk_column: column,
						col_chunk_index: chunkIndex,
						col_chunk_final: isFinal,
						col_chunk_data: candidate,
					};
					const frame = encodeFrame(WsMessageType.SNAPSHOT_CHUNK, payload, peer.symmetricKey);
					if (frame.length <= MAX_SNAPSHOT_FRAME_BYTES) {
						bestLen = mid;
						lo = mid + 1;
					} else {
						hi = mid - 1;
					}
				}

				const chunk = value.slice(charOffset, charOffset + bestLen);
				const isFinal = charOffset + bestLen >= value.length;
				const isLast = isLastRowInTable && isLastColumn && isFinal;
				const payload: SnapshotChunkPayload = {
					table_name: table,
					offset: state.offset,
					rows: [],
					last: isLast,
					col_chunk_row_id: pkValue,
					col_chunk_column: column,
					col_chunk_index: chunkIndex,
					col_chunk_final: isFinal,
					col_chunk_data: chunk,
				};
				const frame = encodeFrame(WsMessageType.SNAPSHOT_CHUNK, payload, peer.symmetricKey);
				if (!this.sendTracked(peer, frame, "snapshot")) return false;

				this.config.logger?.debug("[snapshot] Sent column chunk", {
					peerSiteId,
					table,
					pkValue,
					column,
					chunkIndex,
					charOffset,
					chunkLen: bestLen,
					isFinal,
					frameBytes: frame.length,
				});

				charOffset += bestLen;
				chunkIndex++;
			}
		}

		return true;
	}

	/**
	 * Send SNAPSHOT_END frame indicating all tables have been seeded.
	 */
	private sendSnapshotEnd(peerSiteId: string): void {
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return;

		const state = this.snapshotStates.get(peerSiteId);
		if (!state) return;

		const totalRows = SNAPSHOT_TABLE_ORDER.reduce((sum, table) => {
			try {
				const row = this.config.db
					.query(`SELECT COUNT(*) as cnt FROM ${table} WHERE deleted = 0`)
					.get() as { cnt: number } | null;
				return sum + (row?.cnt ?? 0);
			} catch {
				this.config.logger?.warn("[snapshot] Skipping missing table during row count", {
					table,
					peerSiteId,
				});
				return sum;
			}
		}, 0);

		const endPayload: SnapshotEndPayload = {
			table_count: SNAPSHOT_TABLE_ORDER.length,
			row_count: totalRows,
		};
		const frame = encodeFrame(WsMessageType.SNAPSHOT_END, endPayload, peer.symmetricKey);
		peer.sendFrame(frame);

		this.config.logger?.info("[snapshot] Snapshot seeding complete", {
			peerSiteId,
			tables: SNAPSHOT_TABLE_ORDER.length,
			rows: totalRows,
		});
	}

	// ── Consistency check ────────────────────────────────────────────────

	private static readonly CONSISTENCY_PAGE_SIZE = 5000;

	/**
	 * Longest stretch of cold bucket-digest rebuilding done in one event-loop
	 * turn before yielding. Each bucket commits in its own short transaction, so
	 * the yield lets changelog pushes, heartbeats, and other writers through
	 * while a large table (hundreds of thousands of rows after a cache reset)
	 * rebuilds. At least one bucket is rebuilt per turn.
	 */
	private static BUCKET_REFRESH_SLICE_MS = 20;

	/**
	 * Cap on warm-up turns per table. Writers can re-dirty buckets while the
	 * table warms; past the cap the digest computation finishes the remainder
	 * synchronously rather than chasing them forever.
	 */
	private static readonly BUCKET_REFRESH_MAX_ROUNDS = TABLE_DIGEST_BUCKET_COUNT * 2;

	/**
	 * Rebuild stale bucket digests of `table` for up to one time slice. Returns
	 * true when stale buckets remain and the caller should yield and come back.
	 * Errors end the warm-up; the digest computation that follows reports them
	 * and falls back to the v1 digest.
	 */
	private refreshBucketDigestSlice(table: SyncedTableName): boolean {
		const deadline = performance.now() + WsTransport.BUCKET_REFRESH_SLICE_MS;
		try {
			for (;;) {
				const step = refreshTableBucketDigests(this.config.db, table, { maxBuckets: 1 });
				if (step.remainingBuckets === 0) return false;
				if (performance.now() >= deadline) return true;
			}
		} catch (error) {
			this.config.logger?.debug("[consistency] Bucket digest warm-up failed", {
				table,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	/**
	 * Run one warm-up slice for each requested table and return the tables that
	 * still have stale buckets.
	 */
	private refreshLocalBucketDigestSlices(tables: readonly string[]): SyncedTableName[] {
		const wanted = tables.length > 0 ? new Set(tables) : undefined;
		const pending: SyncedTableName[] = [];
		for (const table of CONSISTENCY_TABLES) {
			if (wanted && !wanted.has(table)) continue;
			if (this.refreshBucketDigestSlice(table)) pending.push(table);
		}
		return pending;
	}

	/**
	 * Requester-side warm-up for tables still stale after their first slice:
	 * keep rebuilding in time slices, yielding between them, so building the
	 * request afterwards is a lock-free cached read instead of one long
	 * synchronous rebuild that stalls the event loop.
	 */
	private async warmLocalBucketDigests(
		tables: readonly SyncedTableName[],
		stopGeneration: number,
	): Promise<void> {
		for (const table of tables) {
			for (let round = 1; round < WsTransport.BUCKET_REFRESH_MAX_ROUNDS; round++) {
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				this.checkBackfillNotStopped(stopGeneration);
				if (!this.refreshBucketDigestSlice(table)) break;
			}
		}
	}

	handleConsistencyRequest(
		peerSiteId: string,
		payload: {
			tables: string[];
			request_id?: string;
			resume_table_index?: number;
			resume_offset?: number;
			trace_context?: { traceparent: string; tracestate?: string };
			table_digests?: unknown;
			table_bucket_digests?: unknown;
			resume_bucket_scope?: unknown;
		},
	): void {
		const peer = this.peerConnections.get(peerSiteId);
		if (!this.config.isHub || !peer) return;
		// #1112: a peer refused for lacking task ordering keys is served no consistency stream.
		if (this.refusesKeylessPeer(peerSiteId)) return;

		// An empty table list from v0.0.333 means its original default list.
		// New full requests name the tables so mixed-version resumes retain order.
		const tables =
			payload.tables.length === 0
				? LEGACY_CONSISTENCY_TABLES
				: CONSISTENCY_TABLES.filter((table) => payload.tables.includes(table));

		if (tables.length === 0) {
			this.config.logger?.warn("[consistency] No valid tables in request", {
				peerSiteId,
			});
			return;
		}

		this.config.logger?.debug("[consistency] Starting PK stream", {
			peerSiteId,
			tableCount: tables.length,
		});

		const resumeTable = payload.resume_table_index ?? 0;
		const resumeOffset = payload.resume_offset ?? 0;
		const remoteDigests = WsTransport.parseTableDigests(payload.table_digests, tables);
		const remoteBucketDigests = WsTransport.parseTableBucketDigests(
			payload.table_bucket_digests,
			tables,
		);
		const resumeBucketScope =
			resumeOffset > 0 && isBucketScope(payload.resume_bucket_scope)
				? payload.resume_bucket_scope
				: undefined;
		if (resumeTable > 0 || resumeOffset > 0) {
			this.config.logger?.debug("[consistency] Resuming from cursor", {
				peerSiteId,
				tableIndex: resumeTable,
				offset: resumeOffset,
			});
		}
		const requestId = payload.request_id;
		let streams = this.consistencyStreams.get(peerSiteId);
		if (!streams) {
			streams = new Map();
			this.consistencyStreams.set(peerSiteId, streams);
		}
		// A replay must not create a second continuation for the same request.
		if (streams.has(requestId)) return;
		const carrier = validateConsistencyTraceCarrier(payload.trace_context);
		const collector = carrier ? createScopedTraceCollector(this.config.siteId) : undefined;
		const serving = startConsistencyServing(
			payload.trace_context,
			collector
				? (name, attributes, parentContext) =>
						collector.getTracer("bound.sync").startSpan(name, { attributes }, parentContext)
				: undefined,
			collector
				? () => {
						const spans = collector.serialize();
						void collector.shutdown();
						return spans.length > 0 ? JSON.stringify(spans) : undefined;
					}
				: undefined,
		);
		const stream = { peer, serving };
		streams.set(requestId, stream);
		serving.requestReceived();
		try {
			this.streamConsistencyPages(
				peerSiteId,
				tables,
				resumeTable,
				resumeOffset,
				undefined,
				requestId,
				stream,
				new Map(),
				remoteDigests,
				{ remote: remoteBucketDigests, scope: resumeBucketScope },
				newConsistencyStreamProgress(),
			);
		} catch (error) {
			this.failConsistencyServing(peerSiteId, requestId, stream, error);
			throw error;
		}
	}

	/**
	 * Keep only well-formed digests for tables in this exchange (#248). Anything
	 * else — an older requester's absent field, a non-object, a malformed or
	 * unknown-table entry — is dropped, which keeps that table's row stream.
	 */
	private static parseTableDigests(
		value: unknown,
		tables: readonly SyncedTableName[],
	): Map<string, string> {
		const digests = new Map<string, string>();
		if (typeof value !== "object" || value === null || Array.isArray(value)) return digests;
		const record = value as Record<string, unknown>;
		for (const table of tables) {
			const digest = Object.hasOwn(record, table) ? record[table] : undefined;
			if (isTableStateDigest(digest)) digests.set(table, digest);
		}
		return digests;
	}

	/**
	 * Keep only well-formed bucket digest lists for tables in this exchange
	 * (#410). A table without one falls back to its v1 table digest, then to the
	 * full row stream.
	 */
	private static parseTableBucketDigests(
		value: unknown,
		tables: readonly SyncedTableName[],
	): Map<string, string[]> {
		const digests = new Map<string, string[]>();
		if (typeof value !== "object" || value === null || Array.isArray(value)) return digests;
		const record = value as Record<string, unknown>;
		for (const table of tables) {
			const buckets = Object.hasOwn(record, table) ? record[table] : undefined;
			if (isTableBucketDigests(buckets)) digests.set(table, buckets);
		}
		return digests;
	}

	private failConsistencyServing(
		peerSiteId: string,
		requestId: string | undefined,
		stream: ConsistencyStream,
		error: unknown,
	): void {
		if (!this.isConsistencyStreamCurrent(peerSiteId, requestId, stream)) return;
		this.removeConsistencyStream(peerSiteId, requestId);
		const { peer, serving } = stream;
		if (!stream.servingCompleted) serving.fail(error);
		const message = error instanceof Error ? error.message : String(error);
		const sent = peer.sendFrame(
			encodeFrame(
				WsMessageType.ERROR,
				{
					code: "consistency_error",
					message,
					request_id: requestId,
					trace_data: serving.getTraceData?.(),
				},
				peer.symmetricKey,
			),
		);
		this.config.logger?.warn(
			sent
				? "[consistency] Serving failed; error frame sent"
				: "[consistency] Serving failed; error frame refused, requester waits for its deadline",
			{ peerSiteId, requestId, error: message },
		);
	}

	private consistencyStreams = new Map<string, Map<string | undefined, ConsistencyStream>>();

	private isConsistencyStreamCurrent(
		peerSiteId: string,
		requestId: string | undefined,
		stream: ConsistencyStream,
	): boolean {
		return (
			this.peerConnections.get(peerSiteId) === stream.peer &&
			this.consistencyStreams.get(peerSiteId)?.get(requestId) === stream
		);
	}

	private removeConsistencyStream(peerSiteId: string, requestId: string | undefined): void {
		const streams = this.consistencyStreams.get(peerSiteId);
		streams?.delete(requestId);
		if (streams?.size === 0) this.consistencyStreams.delete(peerSiteId);
		const parked = this.pendingConsistencyStream.get(peerSiteId);
		parked?.delete(requestId);
		if (parked?.size === 0) this.pendingConsistencyStream.delete(peerSiteId);
	}

	private dropSyncStreams(peerSiteId: string): void {
		for (const stream of this.consistencyStreams.get(peerSiteId)?.values() ?? []) {
			if (!stream.servingCompleted) stream.serving.fail(new Error("Consistency connection closed"));
		}
		this.consistencyStreams.delete(peerSiteId);
		this.pendingConsistencyStream.delete(peerSiteId);
		for (const stream of this.pendingRowPullState.get(peerSiteId)?.values() ?? []) {
			clearTimeout(stream.timer);
		}
		this.pendingRowPullState.delete(peerSiteId);
	}

	handleSyncStreamCancel(
		peerSiteId: string,
		{ stream, request_id }: SyncStreamCancelPayload,
	): void {
		if (!this.config.isHub) return;
		if (stream === "row_pull") {
			const pull = this.pendingRowPullState.get(peerSiteId)?.get(request_id);
			if (pull) this.removeRowPullStream(pull);
			return;
		}
		const active = this.consistencyStreams.get(peerSiteId)?.get(request_id);
		if (!active) return;
		this.removeConsistencyStream(peerSiteId, request_id);
		if (!active.servingCompleted) {
			active.serving.fail(new Error("Consistency requester deadline expired"));
		}
	}

	private syncStreamCancelRetries = new Map<string, Set<ReturnType<typeof setTimeout>>>();

	private clearSyncStreamCancelRetries(peerSiteId: string): void {
		for (const timer of this.syncStreamCancelRetries.get(peerSiteId) ?? []) clearTimeout(timer);
		this.syncStreamCancelRetries.delete(peerSiteId);
	}

	private sendSyncStreamCancel(peer: PeerConnection, payload: SyncStreamCancelPayload): void {
		if (this.peerConnections.get(peer.peerSiteId) !== peer) return;
		const frame = encodeFrame(WsMessageType.SYNC_STREAM_CANCEL, payload, peer.symmetricKey);
		const send = () => {
			if (this.peerConnections.get(peer.peerSiteId) !== peer) return;
			// Older hubs ignore the unknown frame. A refused local send is not queued;
			// retry only on this connection, whose closure also drops the stream.
			if (this.sendTracked(peer, frame, "consistency")) return;
			const retries = this.syncStreamCancelRetries.get(peer.peerSiteId) ?? new Set();
			const timer = setTimeout(() => {
				retries.delete(timer);
				if (retries.size === 0) this.syncStreamCancelRetries.delete(peer.peerSiteId);
				send();
			}, 1000).unref();
			retries.add(timer);
			this.syncStreamCancelRetries.set(peer.peerSiteId, retries);
		};
		send();
	}

	/**
	 * Streams parked on a refused send, per peer and then per request key
	 * (`request_id`, or undefined for a legacy requester). One peer can have
	 * several streams in flight, such as a backfill plus an operator check.
	 * Keying per request keeps one parked stream from displacing (or, on
	 * completion, clearing) another; a displaced stream is never resumed and its
	 * requester waits out the full deadline.
	 */
	private pendingConsistencyStream = new Map<
		string,
		Map<string | undefined, ParkedConsistencyStream>
	>();

	/** Park a refused stream; returns how many streams are now parked for the peer. */
	private parkConsistencyStream(peerSiteId: string, stream: ParkedConsistencyStream): number {
		let parked = this.pendingConsistencyStream.get(peerSiteId);
		if (!parked) {
			parked = new Map();
			this.pendingConsistencyStream.set(peerSiteId, parked);
		}
		parked.set(stream.requestId, stream);
		return parked.size;
	}

	private logConsistencyStreamComplete(
		peerSiteId: string,
		requestId: string | undefined,
		progress: ConsistencyStreamProgress,
	): void {
		this.config.logger?.info("[consistency] Response stream complete", {
			peerSiteId,
			requestId,
			pagesSent: progress.pagesSent,
			pauses: progress.pauses,
			pausedMs: Math.round(progress.pausedMs),
			elapsedMs: Math.round(performance.now() - progress.startedAt),
		});
	}

	/**
	 * Compare the requester's bucket digests with ours at the start of a table
	 * (#410). Returns `undefined` when this table has no usable bucket digests
	 * (absent, malformed, or locally uncomputable), which falls back to the v1
	 * table digest.
	 */
	private compareBucketDigests(
		table: SyncedTableName,
		remote: readonly string[],
		serving: ConsistencyServingSpan | undefined,
	): { matchDigest?: string; scope?: number[]; rowCount: number } | undefined {
		const startedAt = performance.now();
		let local: ReturnType<typeof computeTableBucketDigests>;
		try {
			local = computeTableBucketDigests(this.config.db, table);
		} catch (error) {
			this.config.logger?.debug("[consistency] Bucket digests unavailable; using v1 digest", {
				table,
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
		const scope = mismatchedBuckets(local.digests, remote);
		serving?.digest?.({
			matched: scope.length === 0,
			durationMs: performance.now() - startedAt,
			cacheHitCount: local.cacheHitCount,
			cacheMissCount: local.cacheMissCount,
		});
		if (scope.length === 0) {
			return {
				matchDigest: summarizeBucketDigests(local.digests),
				rowCount: local.rowCounts.reduce((sum, count) => sum + count, 0),
			};
		}
		return {
			scope,
			rowCount: scope.reduce((sum, bucket) => sum + (local.rowCounts[bucket] ?? 0), 0),
		};
	}

	private streamConsistencyPages(
		peerSiteId: string,
		tables: SyncedTableName[],
		tableIndex: number,
		offset: number,
		cursor: string | undefined,
		requestId: string | undefined,
		stream: ConsistencyStream,
		counts: Map<number, number> = new Map(),
		remoteDigests: Map<string, string> = new Map(),
		bucketState: ConsistencyBucketStreamState = { remote: new Map() },
		progress: ConsistencyStreamProgress = newConsistencyStreamProgress(),
	): void {
		if (!this.isConsistencyStreamCurrent(peerSiteId, requestId, stream)) return;
		const { peer, serving } = stream;

		const table = tables[tableIndex];
		const pkCol = getPkColumn(table);
		validateColumnName(pkCol);
		const pageSize = WsTransport.CONSISTENCY_PAGE_SIZE;

		// Exclude unsyncable rows (invariant #19: role='system' messages) from
		// both the count and the page. This MUST match the comparing side's
		// `getBackfillable*` filter — advertising rows the peer's diff view
		// excludes makes them perpetually `remoteOnly`, so every backfill cycle
		// re-pulls the same rows without converging. Route through the shared
		// `syncableWhereClause` so the two sides cannot drift apart again.
		const whereClause = syncableWhereClause(table);

		// At the start of a table, compare digests. Bucket digests (#410) come
		// first: all-equal answers the table with one row-free frame, otherwise
		// only the mismatched buckets stream. Without usable bucket digests the
		// #248 v1 table digest decides between one row-free frame and the full
		// table. A table resumed mid-stream keeps the scope it was streaming.
		const atTableStart = offset === 0 && cursor === undefined && bucketState.after === undefined;
		let digestMatch: { digest: string; rowCount: number } | undefined;
		let bucketScope = atTableStart ? undefined : bucketState.scope;
		const remoteBuckets = atTableStart ? bucketState.remote.get(table) : undefined;
		// A cold table (cache reset, column migration) rebuilds its bucket digests
		// in slices across event-loop turns before comparing, so changelog pushes
		// and heartbeats are not starved behind one long synchronous rebuild.
		const refreshRounds = bucketState.refreshRounds ?? 0;
		if (
			remoteBuckets !== undefined &&
			refreshRounds < WsTransport.BUCKET_REFRESH_MAX_ROUNDS &&
			this.refreshBucketDigestSlice(table)
		) {
			const deferredState: ConsistencyBucketStreamState = {
				...bucketState,
				refreshRounds: refreshRounds + 1,
			};
			setTimeout(() => {
				if (!this.isConsistencyStreamCurrent(peerSiteId, requestId, stream)) return;
				try {
					this.streamConsistencyPages(
						peerSiteId,
						tables,
						tableIndex,
						offset,
						cursor,
						requestId,
						stream,
						counts,
						remoteDigests,
						deferredState,
						progress,
					);
				} catch (error) {
					this.failConsistencyServing(peerSiteId, requestId, stream, error);
				}
			}, 0);
			return;
		}
		const bucketResult =
			remoteBuckets === undefined
				? undefined
				: this.compareBucketDigests(table, remoteBuckets, serving);
		if (bucketResult?.matchDigest !== undefined) {
			digestMatch = { digest: bucketResult.matchDigest, rowCount: bucketResult.rowCount };
		} else if (bucketResult?.scope !== undefined) {
			bucketScope = bucketResult.scope;
			counts.set(tableIndex, bucketResult.rowCount);
		}
		const remoteDigest =
			atTableStart && bucketResult === undefined ? remoteDigests.get(table) : undefined;
		if (remoteDigest !== undefined) {
			const digestStartedAt = performance.now();
			const local = computeTableStateDigest(this.config.db, table);
			const matched = local.digest === remoteDigest;
			serving?.digest?.({
				matched,
				durationMs: performance.now() - digestStartedAt,
				cacheHitCount: local.cacheHitCount,
				cacheMissCount: local.cacheMissCount,
			});
			if (matched) digestMatch = { digest: local.digest, rowCount: local.rowCount };
		}

		const countStartedAt = performance.now();
		let count = digestMatch?.rowCount ?? counts.get(tableIndex);
		if (count === undefined) {
			if (bucketScope !== undefined) {
				// A reconnect resume inside a bucket scope: the scope's row count
				// comes from the (cached) bucket digests.
				const scope = bucketScope;
				const local = computeTableBucketDigests(this.config.db, table);
				count = scope.reduce((sum, bucket) => sum + (local.rowCounts[bucket] ?? 0), 0);
			} else {
				const countRow = this.config.db
					.query(`SELECT COUNT(*) AS c FROM ${table}${whereClause}`)
					.get() as { c: number };
				count = countRow.c;
			}
			counts.set(tableIndex, count);
		}
		const countMs = performance.now() - countStartedAt;

		// Metadata paging remains narrow; only cache misses read full rows.
		const selectStartedAt = performance.now();
		let rows: Array<{ pk: string; modified_at: string | null; bucket?: number }>;
		if (digestMatch) {
			rows = [];
		} else if (bucketScope !== undefined) {
			rows = getBucketScopePage(
				this.config.db,
				table,
				bucketScope,
				{ after: bucketState.after, offset },
				pageSize + 1,
			);
		} else {
			const raw =
				cursor === undefined && offset > 0
					? (this.config.db
							.query(
								`SELECT ${pkCol}, ${consistencyOrderingSelect(table)} FROM ${table}${whereClause} ORDER BY ${pkCol} ASC LIMIT ? OFFSET ?`,
							)
							.all(pageSize + 1, offset) as Array<Record<string, unknown>>)
					: (this.config.db
							.query(
								`SELECT ${pkCol}, ${consistencyOrderingSelect(table)} FROM ${table}${cursor === undefined ? whereClause : `${whereClause ? `${whereClause} AND` : " WHERE"} ${pkCol} > ?`} ORDER BY ${pkCol} ASC LIMIT ?`,
							)
							.all(...(cursor === undefined ? [pageSize + 1] : [cursor, pageSize + 1])) as Array<
							Record<string, unknown>
						>);
			rows = raw.map((row) => ({
				pk: String(row[pkCol]),
				modified_at: typeof row.modified_at === "string" ? row.modified_at : null,
			}));
		}
		const selectMs = performance.now() - selectStartedAt;
		const hasMore = rows.length > pageSize;
		const pageRows = rows.slice(0, pageSize);
		const pks = pageRows.map((row) => row.pk);
		const hashStartedAt = performance.now();
		const cached = getCachedRowStateHashes(
			this.config.db,
			table,
			pks,
			bucketScope === undefined ? undefined : "by-pk",
		);
		const entries = pageRows.flatMap((row) => {
			const hash = cached.hashes.get(row.pk);
			return hash ? [{ pk: row.pk, hash, modified_at: row.modified_at }] : [];
		});
		const hashMs = performance.now() - hashStartedAt;
		const isLastTable = tableIndex === tables.length - 1;
		const allDone = isLastTable && !hasMore;
		const nextTableIndex = hasMore ? tableIndex : tableIndex + 1;
		const nextOffset = hasMore ? offset + pageSize : 0;
		const lastRow = pageRows.at(-1);
		const nextCursor = hasMore && bucketScope === undefined ? lastRow?.pk : undefined;
		const nextBucketState: ConsistencyBucketStreamState = {
			remote: bucketState.remote,
			...(hasMore && bucketScope !== undefined && lastRow?.bucket !== undefined
				? { scope: bucketScope, after: { bucket: lastRow.bucket, pk: lastRow.pk } }
				: {}),
		};
		const scopeFields = bucketScope !== undefined ? { bucket_scope: bucketScope } : {};

		const encodeStartedAt = performance.now();
		let frame = encodeFrame(
			WsMessageType.CONSISTENCY_RESPONSE,
			{
				table,
				pks,
				entries,
				count,
				has_more: hasMore,
				table_index: tableIndex,
				table_count: tables.length,
				all_done: allDone,
				request_id: requestId,
				next_table_index: allDone ? undefined : nextTableIndex,
				next_offset: allDone ? undefined : nextOffset,
				trace_data: undefined,
				...(digestMatch ? { digest_match: true, digest: digestMatch.digest } : {}),
				...scopeFields,
			},
			peer.symmetricKey,
		);
		const encodeMs = performance.now() - encodeStartedAt;
		// Record the terminal page before ending the scoped span. Its serialized
		// representation must include this page's aggregate telemetry.
		serving?.page({
			countMs,
			selectMs,
			hashMs,
			encodeMs,
			sendMs: 0,
			rows: pageRows.length,
			cacheHitCount: cached.cacheHitCount,
			cacheMissCount: cached.cacheMissCount,
			tableIndex,
		});
		if (allDone) {
			// Completing before encoding makes the span available in the terminal frame,
			// even if the frame itself has to wait for a drain.
			stream.servingCompleted = true;
			serving?.complete("all_done");
			frame = encodeFrame(
				WsMessageType.CONSISTENCY_RESPONSE,
				{
					table,
					pks,
					entries,
					count,
					has_more: hasMore,
					table_index: tableIndex,
					table_count: tables.length,
					all_done: true,
					request_id: requestId,
					trace_data: serving?.getTraceData?.(),
					...(digestMatch ? { digest_match: true, digest: digestMatch.digest } : {}),
					...scopeFields,
				},
				peer.symmetricKey,
			);
		}
		const sent = this.sendTracked(peer, frame, "consistency");
		if (!sent) {
			if (!stream.servingCompleted) serving?.backpressured();
			progress.pauses++;
			const parkedStreams = this.parkConsistencyStream(peerSiteId, {
				frame,
				allDone,
				nextTableIndex,
				nextOffset,
				nextCursor,
				tables,
				requestId,
				stream,
				backpressureStartedAt: performance.now(),
				counts,
				remoteDigests,
				bucketState: nextBucketState,
				progress,
			});
			const fields = {
				peerSiteId,
				requestId,
				table,
				tableIndex,
				pagesSent: progress.pagesSent,
				pauses: progress.pauses,
				parkedStreams,
			};
			if (progress.pauses === 1) {
				this.config.logger?.info("[consistency] Response stream paused under backpressure", fields);
			} else {
				this.config.logger?.debug(
					"[consistency] Response stream paused under backpressure",
					fields,
				);
			}
			return;
		}
		progress.pagesSent++;

		if (allDone) {
			this.removeConsistencyStream(peerSiteId, requestId);
			this.logConsistencyStreamComplete(peerSiteId, requestId, progress);
			return;
		}

		setTimeout(() => {
			if (!this.isConsistencyStreamCurrent(peerSiteId, requestId, stream)) return;
			try {
				this.streamConsistencyPages(
					peerSiteId,
					tables,
					nextTableIndex,
					nextOffset,
					nextCursor,
					requestId,
					stream,
					counts,
					remoteDigests,
					nextBucketState,
					progress,
				);
			} catch (error) {
				this.failConsistencyServing(peerSiteId, requestId, stream, error);
			}
		}, 0);
	}

	/**
	 * The socket accepts writes again: resend each parked stream's frame in park
	 * order and continue it, stopping at the first refusal (the socket is still
	 * pressured; the next drain or send retry comes back for the rest).
	 */
	continueConsistencyStream(peerSiteId: string): void {
		const parked = this.pendingConsistencyStream.get(peerSiteId);
		if (!parked) return;

		if (!this.peerConnections.has(peerSiteId)) {
			this.dropSyncStreams(peerSiteId);
			return;
		}

		for (const [key, state] of parked) {
			const { stream } = state;
			if (!this.isConsistencyStreamCurrent(peerSiteId, key, stream)) continue;
			const sent = this.sendTracked(stream.peer, state.frame, "consistency");
			if (!sent) {
				this.config.logger?.debug("[consistency] Resume refused; socket still pressured", {
					peerSiteId,
					requestId: state.requestId,
					parkedStreams: parked.size,
				});
				break;
			}
			const pausedMs = performance.now() - (state.backpressureStartedAt ?? performance.now());
			if (!stream.servingCompleted) stream.serving.resumed(pausedMs);
			state.progress.pausedMs += pausedMs;
			state.progress.pagesSent++;
			parked.delete(key);
			this.config.logger?.debug("[consistency] Response stream resumed", {
				peerSiteId,
				requestId: state.requestId,
				pausedMs: Math.round(pausedMs),
				pagesSent: state.progress.pagesSent,
			});

			if (state.allDone) {
				this.removeConsistencyStream(peerSiteId, key);
				this.logConsistencyStreamComplete(peerSiteId, state.requestId, state.progress);
				continue;
			}

			setTimeout(() => {
				if (!this.isConsistencyStreamCurrent(peerSiteId, key, stream)) return;
				try {
					this.streamConsistencyPages(
						peerSiteId,
						state.tables,
						state.nextTableIndex,
						state.nextOffset,
						state.nextCursor,
						key,
						stream,
						state.counts,
						state.remoteDigests,
						state.bucketState,
						state.progress,
					);
				} catch (error) {
					this.failConsistencyServing(peerSiteId, key, stream, error);
				}
			}, 0);
		}
		if (parked.size === 0 && this.pendingConsistencyStream.get(peerSiteId) === parked) {
			this.pendingConsistencyStream.delete(peerSiteId);
		}
	}

	// ── Spoke-side: request + collect ────────────────────────────────────

	/**
	 * Resume state for the consistency exchange. When the connection drops
	 * mid-stream and the 5-minute timeout fires, we save the accumulated data
	 * and the last-seen position so the next request can resume from there
	 * instead of restarting from table 0, offset 0. Without this, an unstable
	 * connection makes the all-or-nothing exchange impossible to complete.
	 */
	private consistencyResumeState: {
		cursor: ConsistencyCursor;
		data: Map<string, ConsistencyTableData>;
	} | null = null;

	/**
	 * Peer site ids whose responder has answered with bucket-digest semantics
	 * (#410). Once a peer proves it, requests to it omit the O(N) v1 table
	 * digest. Keyed by site id rather than connection so a WebSocket reconnect
	 * does not re-send full v1 digests (#649); a response that ignores the bucket
	 * digests sent (a downgraded hub) clears the entry so v1 digests return.
	 */
	private bucketDigestPeers = new Set<string>();

	/**
	 * How long a requested consistency check or row pull may go without progress
	 * before it is abandoned and cancelled on the hub (#1033). A transfer that
	 * keeps advancing has no total limit.
	 */
	private static readonly CATCHUP_IDLE_MS = 300_000;

	private pendingConsistencyRequests = new Map<
		string,
		{
			resolve: (data: Map<string, ConsistencyTableData>) => void;
			reject: (err: Error) => void;
			data: Map<string, ConsistencyTableData>;
			timer: Timer;
			/** Starts a fresh no-progress deadline (#1033). */
			rearm: () => Timer;
			/**
			 * Furthest cursor any response of this request has reached. Only a
			 * response past it is progress, so a hub that repeats or rewinds pages
			 * cannot keep the request alive.
			 */
			progressMark: { tableIndex: number; offset: number };
			cursor: ConsistencyCursor;
			observer?: ConsistencyObserver;
			/** Connection the request was sent on; responses can only arrive over it. */
			peer: PeerConnection;
			/** Table digests sent with this request; a `digest_match` must echo one. */
			sentDigests: Map<string, string>;
			/** `bt1:` summaries of the bucket digests sent; also gate bucket scopes. */
			sentBucketSummaries: Map<string, string>;
			/** `performance.now()` when the request frame was sent. */
			sentAt: number;
			responseCount: number;
			lastResponse?: {
				table: string;
				tableIndex?: number;
				hasMore: boolean;
				rows: number;
				at: number;
			};
		}
	>();

	/**
	 * Recently timed-out request ids and when they expired (bounded). A response
	 * that still arrives for one shows the responder was slow rather than stalled.
	 */
	private expiredConsistencyRequests = new Map<string, number>();
	private static readonly EXPIRED_CONSISTENCY_REQUEST_LIMIT = 32;

	private rememberExpiredConsistencyRequest(requestId: string): void {
		this.expiredConsistencyRequests.set(requestId, performance.now());
		while (this.expiredConsistencyRequests.size > WsTransport.EXPIRED_CONSISTENCY_REQUEST_LIMIT) {
			const oldest = this.expiredConsistencyRequests.keys().next().value;
			if (oldest === undefined) break;
			this.expiredConsistencyRequests.delete(oldest);
		}
	}

	private noteLateConsistencyResponse(
		requestId: string,
		payload: { table: string; table_index?: number; all_done?: boolean },
	): void {
		const expiredAt = this.expiredConsistencyRequests.get(requestId);
		if (expiredAt === undefined) return;
		this.expiredConsistencyRequests.delete(requestId);
		this.config.logger?.info("[consistency] Response arrived after the request timed out", {
			requestId,
			msAfterTimeout: Math.round(performance.now() - expiredAt),
			table: payload.table,
			tableIndex: payload.table_index,
			allDone: payload.all_done === true,
		});
	}

	/**
	 * Settle every pending consistency request that was sent on `peer` (#306).
	 * The connection is gone, so no response can arrive: clear the deadline,
	 * keep the partial pages and cursor as resume state for the next attempt,
	 * and reject so `runBackfill` releases its guard. Requests on other
	 * connections — unrelated peers or a newer socket for the same peer — are
	 * untouched, and any late frame for an abandoned id is ignored because the
	 * id is no longer pending.
	 */
	private abandonConsistencyRequests(peer: PeerConnection): void {
		for (const [requestId, req] of this.pendingConsistencyRequests) {
			if (req.peer !== peer) continue;
			clearTimeout(req.timer);
			this.pendingConsistencyRequests.delete(requestId);
			this.consistencyResumeState = { cursor: { ...req.cursor }, data: req.data };
			req.observer?.disconnected(this.consistencyResumeState.cursor);
			this.config.logger?.debug("[consistency] Request abandoned — connection closed", {
				requestId,
				peerSiteId: peer.peerSiteId,
				cursor: req.cursor,
			});
			req.reject(new Error("Consistency request abandoned: connection closed"));
		}
	}

	requestConsistency(
		tables: string[],
		observer?: ConsistencyObserver,
	): Promise<Map<string, ConsistencyTableData>> {
		const hubPeer = this.peerConnections.values().next().value as PeerConnection | undefined;
		if (!hubPeer) {
			observer?.sendFailed();
			return Promise.reject(new Error("Not connected to hub"));
		}

		const resume = this.consistencyResumeState;
		const initialData = resume?.data ?? new Map();
		const resumeTableIndex = resume?.cursor.tableIndex ?? 0;
		const resumeOffset = resume?.cursor.offset ?? 0;
		const resumeBucketScope = resumeOffset > 0 ? resume?.cursor.bucketScope : undefined;

		const requestId = `cr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
		const framePayload: {
			tables: string[];
			request_id: string;
			resume_table_index?: number;
			resume_offset?: number;
			trace_context?: { traceparent: string; tracestate?: string };
			table_digests?: Record<string, string>;
			table_bucket_digests?: Record<string, string[]>;
			resume_bucket_scope?: number[];
		} = { tables, request_id: requestId, trace_context: injectConsistencyTraceCarrier() };
		const local = this.computeLocalTableDigests(
			tables,
			!this.bucketDigestPeers.has(hubPeer.peerSiteId),
		);
		const sentDigests = local.digests;
		const sentBucketSummaries = new Map<string, string>();
		for (const [table, buckets] of local.bucketDigests) {
			sentBucketSummaries.set(table, summarizeBucketDigests(buckets));
		}
		if (sentDigests.size > 0) framePayload.table_digests = Object.fromEntries(sentDigests);
		if (local.bucketDigests.size > 0) {
			framePayload.table_bucket_digests = Object.fromEntries(local.bucketDigests);
		}
		if (resumeTableIndex > 0 || resumeOffset > 0) {
			framePayload.resume_table_index = resumeTableIndex;
			framePayload.resume_offset = resumeOffset;
			if (resumeBucketScope !== undefined) framePayload.resume_bucket_scope = resumeBucketScope;
		}
		const frame = encodeFrame(
			WsMessageType.CONSISTENCY_REQUEST,
			framePayload,
			hubPeer.symmetricKey,
		);
		if (!this.sendTracked(hubPeer, frame, "consistency")) {
			observer?.sendFailed();
			return Promise.reject(new Error("Failed to send consistency request"));
		}
		observer?.requestSent({
			resumeUsed: resume !== null,
			resumeTableIndex,
			resumeOffset,
			digestCount: sentDigests.size + local.bucketDigests.size,
		});

		this.config.logger?.debug("[consistency] Request sent", {
			requestId,
			resumeTableIndex,
			resumeOffset,
		});

		const sentAt = performance.now();
		return new Promise((resolve, reject) => {
			const expire = () => {
				const req = this.pendingConsistencyRequests.get(requestId);
				let details: ConsistencyTimeoutDetails | undefined;
				if (req) {
					this.consistencyResumeState = {
						cursor: { ...req.cursor },
						data: req.data,
					};
					req.observer?.timeout(this.consistencyResumeState.cursor);
					const firedAt = performance.now();
					const last = req.lastResponse;
					details = {
						requestId,
						elapsedMs: firedAt - req.sentAt,
						responseCount: req.responseCount,
						lastPhase: last ? "between_pages" : "awaiting_first_response",
						cursor: { tableIndex: req.cursor.tableIndex, offset: req.cursor.offset },
						...(last
							? {
									lastResponse: {
										table: last.table,
										tableIndex: last.tableIndex,
										hasMore: last.hasMore,
										rows: last.rows,
										agoMs: firedAt - last.at,
									},
								}
							: {}),
					};
					this.rememberExpiredConsistencyRequest(requestId);
					this.config.logger?.warn("[consistency] Request timed out", {
						...details,
						elapsedMs: Math.round(details.elapsedMs),
						peerSiteId: req.peer.peerSiteId,
					});
				}
				this.pendingConsistencyRequests.delete(requestId);
				reject(new ConsistencyTimeoutError(details));
				if (req)
					this.sendSyncStreamCancel(req.peer, { stream: "consistency", request_id: requestId });
			};
			const rearm = () => setTimeout(expire, WsTransport.CATCHUP_IDLE_MS);
			this.pendingConsistencyRequests.set(requestId, {
				resolve,
				reject,
				data: initialData,
				timer: rearm(),
				rearm,
				progressMark: { tableIndex: resumeTableIndex, offset: resumeOffset },
				cursor: {
					tableIndex: resumeTableIndex,
					offset: resumeOffset,
					...(resumeBucketScope !== undefined ? { bucketScope: resumeBucketScope } : {}),
				},
				observer,
				peer: hubPeer,
				sentDigests,
				sentBucketSummaries,
				sentAt,
				responseCount: 0,
			});
		});
	}

	/**
	 * Local digests for the requested tables. Bucket digests (#410) are computed
	 * for every table; the v1 table digest (#248) only when `includeV1` (the
	 * responder has not yet shown it understands buckets) or when a table's
	 * bucket digests are unavailable. A table with neither keeps its full row
	 * advertisement.
	 */
	private computeLocalTableDigests(
		tables: readonly string[],
		includeV1: boolean,
	): { digests: Map<string, string>; bucketDigests: Map<string, string[]> } {
		const digests = new Map<string, string>();
		const bucketDigests = new Map<string, string[]>();
		const wanted = tables.length > 0 ? new Set(tables) : undefined;
		for (const table of CONSISTENCY_TABLES) {
			if (wanted && !wanted.has(table)) continue;
			let bucketed = false;
			try {
				bucketDigests.set(table, computeTableBucketDigests(this.config.db, table).digests);
				bucketed = true;
			} catch (error) {
				this.config.logger?.debug("[consistency] Bucket digests unavailable; using v1 digest", {
					table,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			if (bucketed && !includeV1) continue;
			try {
				digests.set(table, computeTableStateDigest(this.config.db, table).digest);
			} catch (error) {
				this.config.logger?.debug("[consistency] Table digest unavailable; streaming rows", {
					table,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return { digests, bucketDigests };
	}

	handleConsistencyResponse(payload: {
		table: string;
		pks: string[];
		entries?: ConsistencyEntry[];
		count: number;
		has_more?: boolean;
		table_index?: number;
		table_count?: number;
		all_done?: boolean;
		request_id?: string;
		next_table_index?: number;
		next_offset?: number;
		trace_data?: string;
		digest_match?: boolean;
		digest?: string;
		bucket_scope?: unknown;
	}): void {
		const rid = payload.request_id;
		if (!rid) return;
		const req = this.pendingConsistencyRequests.get(rid);
		if (!req) {
			this.noteLateConsistencyResponse(rid, payload);
			return;
		}
		req.responseCount++;
		req.lastResponse = {
			table: payload.table,
			tableIndex: payload.table_index,
			hasMore: payload.has_more === true,
			rows: payload.pks.length,
			at: performance.now(),
		};
		// A bucket scope narrows the diff, so it is trusted only for a table we
		// sent bucket digests for, and only in canonical form.
		const rawScope = payload.bucket_scope;
		const scope =
			rawScope !== undefined &&
			isBucketScope(rawScope) &&
			req.sentBucketSummaries.has(payload.table)
				? rawScope
				: undefined;
		const scopeRejected = rawScope !== undefined && scope === undefined;
		if (scope !== undefined || isBucketDigestSummary(payload.digest)) {
			this.bucketDigestPeers.add(req.peer.peerSiteId);
		} else if (req.sentBucketSummaries.has(payload.table)) {
			this.bucketDigestPeers.delete(req.peer.peerSiteId);
		}
		// Track the cursor so that if this exchange times out, we can resume
		// from where the hub left off rather than restarting from scratch. A
		// cursor still inside a bucket-scoped table carries that scope.
		if (typeof payload.next_table_index === "number" && typeof payload.next_offset === "number") {
			const sameTable = payload.next_table_index === payload.table_index && payload.next_offset > 0;
			req.cursor = {
				tableIndex: payload.next_table_index,
				offset: payload.next_offset,
				...(sameTable && scope !== undefined ? { bucketScope: scope } : {}),
			};
		}
		// #1033: the deadline covers a lack of progress, not the whole exchange.
		// Only a cursor past the furthest one seen restarts it; repeated or
		// rewound pages are traffic without progress.
		const mark = req.progressMark;
		if (
			req.cursor.tableIndex > mark.tableIndex ||
			(req.cursor.tableIndex === mark.tableIndex && req.cursor.offset > mark.offset)
		) {
			req.progressMark = { tableIndex: req.cursor.tableIndex, offset: req.cursor.offset };
			clearTimeout(req.timer);
			req.timer = req.rearm();
		}
		req.observer?.response({
			tableIndex: req.cursor.tableIndex,
			nextOffset: req.cursor.offset,
			rowCount: payload.pks.length,
			digestMatch: payload.digest_match === true,
		});

		const existing = req.data.get(payload.table);
		const rejectTable = (reason: string) => {
			this.config.logger?.warn(reason, { table: payload.table });
			req.data.set(payload.table, {
				count: payload.count,
				pks: [],
				entries: [],
				digestRejected: true,
			});
		};
		if (payload.digest_match === true) {
			// #248/#410: the hub answered this table with a row-free frame. Trust it
			// only when it echoes a digest we sent (v1 table digest or bucket
			// summary); either way the table carries no rows, so it must never
			// reach the diff as an empty advertisement.
			const verified =
				(isTableStateDigest(payload.digest) &&
					req.sentDigests.get(payload.table) === payload.digest) ||
				(isBucketDigestSummary(payload.digest) &&
					req.sentBucketSummaries.get(payload.table) === payload.digest);
			if (verified) {
				req.data.set(payload.table, {
					count: payload.count,
					pks: [],
					entries: [],
					digestMatch: true,
				});
			} else {
				rejectTable("[consistency] Unverifiable digest match; skipping table");
			}
		} else if (scopeRejected) {
			rejectTable("[consistency] Unverifiable bucket scope; skipping table");
		} else if (existing?.digestRejected) {
			// Later pages of a rejected table stay rejected for this cycle.
		} else if (existing) {
			if (!sameBucketScope(existing.bucketScope, scope)) {
				// A resumed stream switched row sets mid-table; the accumulated
				// pages no longer describe one ordered advertisement.
				rejectTable("[consistency] Bucket scope changed mid-table; skipping table");
			} else {
				existing.pks.push(...payload.pks);
				if (payload.entries) {
					existing.entries = (existing.entries ?? []).concat(payload.entries);
				}
				existing.count = payload.count;
			}
		} else {
			req.data.set(payload.table, {
				count: payload.count,
				pks: [...payload.pks],
				entries: payload.entries ? [...payload.entries] : undefined,
				...(scope !== undefined ? { bucketScope: scope } : {}),
			});
		}

		if (payload.all_done) {
			forwardConsistencyTraceData(payload.trace_data, getTraceExporter(), this.config.logger);
			this.resolveConsistency(rid, "all_done");
			return;
		}

		const tc = payload.table_count;
		if (!payload.has_more && typeof tc === "number" && tc > 0 && req.data.size >= tc) {
			this.resolveConsistency(rid, "table_count_match");
			return;
		}
	}

	handleConsistencyError(payload: { request_id?: string; trace_data?: string }): void {
		const requestId = payload.request_id;
		if (!requestId) return;
		const request = this.pendingConsistencyRequests.get(requestId);
		if (!request) return;
		// Clear before re-exporting: duplicate terminal error frames are harmless.
		clearTimeout(request.timer);
		this.pendingConsistencyRequests.delete(requestId);
		forwardConsistencyTraceData(payload.trace_data, getTraceExporter(), this.config.logger);
		request.reject(new Error("Consistency request failed"));
	}

	private resolveConsistency(requestId: string, reason: string): void {
		const req = this.pendingConsistencyRequests.get(requestId);
		if (!req) return;
		this.config.logger?.debug("[consistency] Resolving", {
			reason,
			requestId,
			tables: req.data.size,
		});
		clearTimeout(req.timer);
		this.pendingConsistencyRequests.delete(requestId);
		this.consistencyResumeState = null;
		req.observer?.complete(reason === "all_done" ? "all_done" : "table_count_match");
		req.resolve(req.data);
	}

	private requestConsistencyWithWarmup(
		tables: string[],
		observer: ConsistencyObserver,
		stopGeneration: number,
	): Promise<Map<string, ConsistencyTableData>> {
		// A warm cache (the steady state) sends the request in the same turn; only
		// a table with stale buckets left after one slice yields to the event loop.
		const pending = this.refreshLocalBucketDigestSlices(tables);
		if (pending.length === 0) return this.requestConsistency(tables, observer);
		return this.warmLocalBucketDigests(pending, stopGeneration).then(() => {
			this.checkBackfillNotStopped(stopGeneration);
			return this.requestConsistency(tables, observer);
		});
	}

	// ── Auto-backfill: push local-only rows as changelog entries ─────────

	private static readonly BACKFILL_BATCH_SIZE = 1000;

	clearSyncedTables(): void {
		this.config.db.exec("BEGIN IMMEDIATE");
		try {
			// A legacy hub cannot restore the appended tables. Keep explicit reseed
			// at its original destructive scope; routine backfill merges all tables.
			for (const table of LEGACY_CONSISTENCY_TABLES) {
				this.config.db.exec(`DELETE FROM ${table}`);
			}
			this.config.db.exec("COMMIT");
		} catch (err) {
			rollbackKeepingOriginalError(this.config.db);
			throw err;
		}
		this.config.logger?.info("[reseed] Consistency tables cleared");
	}
	/**
	 * Recent window for the #253 reconnect auto-redrive leg. On reconnect,
	 * {@link reclassifyTransferExhaustedDeadLetters} returns transfer-exhausted dead
	 * letters targeted at the reconnected peer to `pending` only if they were
	 * dead-lettered within this window. Sized to cover the dead-but-OPEN socket's
	 * worst-case lifetime (the 300s receive-liveness ceiling before the idle
	 * watchdog forces reconnect) plus the ~60s dead-socket-detector latency plus
	 * sweep/reconnect/drain slack — while staying short enough that a dead letter an
	 * operator triaged more than 15 minutes ago is never silently resurrected.
	 */
	private static readonly DEAD_SOCKET_REDRIVE_WINDOW_MS = 15 * 60 * 1000;
	private static readonly BACKFILL_COOLDOWN_MS = 5 * 60 * 1000;
	private backfillRunning = false;
	private tasksCaughtUp = false;

	/**
	 * True once a backfill in this process has covered `tasks`, so any takeover the
	 * hub knew of is applied here (#942). Never true on a hub, which does not pull.
	 * A spoke asks for `tasks` alone before the rest of its first backfill, so a
	 * long backfill after days offline does not delay this (#954).
	 */
	hasCaughtUpTasks(): boolean {
		return this.tasksCaughtUp;
	}
	// Detect stop across an await even if the transport has already restarted.
	private backfillStopGeneration = 0;

	private checkBackfillNotStopped(generation: number): void {
		if (generation !== this.backfillStopGeneration) {
			throw new Error("Backfill interrupted by transport stop");
		}
	}
	private lastBackfillAt = 0;
	// Keep the retry intent for a retained peer across stop/start, but never keep
	// a live timer while stopped. A disconnected or replaced peer loses its intent.
	private incompleteBackfillRetryPeer?: PeerConnection;
	private incompleteBackfillRetryTimer?: Timer;

	private disarmIncompleteBackfillRetry(): void {
		clearTimeout(this.incompleteBackfillRetryTimer);
		this.incompleteBackfillRetryTimer = undefined;
	}

	private clearIncompleteBackfillRetry(peer: PeerConnection): void {
		if (this.incompleteBackfillRetryPeer !== peer) return;
		this.incompleteBackfillRetryPeer = undefined;
		this.disarmIncompleteBackfillRetry();
	}

	private requestIncompleteBackfillRetry(peer: PeerConnection): void {
		if (this.peerConnections.get(peer.peerSiteId) !== peer) return;
		this.incompleteBackfillRetryPeer = peer;
		this.scheduleIncompleteBackfill(peer);
	}

	private scheduleIncompleteBackfill(peer: PeerConnection): void {
		if (
			!this.running ||
			this.incompleteBackfillRetryTimer ||
			this.incompleteBackfillRetryPeer !== peer
		)
			return;
		const timer = setTimeout(() => {
			if (!this.running || this.incompleteBackfillRetryTimer !== timer) return;
			this.incompleteBackfillRetryTimer = undefined;
			if (this.peerConnections.get(peer.peerSiteId) !== peer) return;
			void this.runBackfill({ trigger: "periodic" })
				.then((result) => {
					if (result.skipped) this.scheduleIncompleteBackfill(peer);
				})
				.catch(() => {
					this.config.logger?.warn("[backfill] Retry of incomplete backfill failed");
					this.scheduleIncompleteBackfill(peer);
				});
		}, WsTransport.BACKFILL_COOLDOWN_MS);
		timer.unref();
		this.incompleteBackfillRetryTimer = timer;
	}
	async runBackfill(opts?: { isFirstConnect?: boolean; trigger?: BackfillTrigger }): Promise<{
		backfilled: number;
		tables: number;
		requested: number;
		pulled: number;
		incomplete?: true;
		rowPull?: RowPullResult;
		/** Set when no consistency pass ran, so the zero counts are not an observation. */
		skipped?: "running" | "cooldown";
	}> {
		const trigger = opts?.trigger ?? (opts?.isFirstConnect ? "initial" : "periodic");
		if (this.backfillRunning) {
			// A concurrent backfill is normal on slow or unstable connections (#160):
			// a periodic timer fire can overlap an in-flight on-connect backfill. Treat
			// it like the cooldown path — a benign no-op — rather than throwing, so the
			// callers don't log warn-level noise for an expected condition.
			this.config.logger?.debug("[backfill] Skipping — already in progress");
			startBackfill.skip("running", trigger);
			return { backfilled: 0, tables: 0, requested: 0, pulled: 0, skipped: "running" };
		}
		const elapsed = Date.now() - this.lastBackfillAt;
		if (this.lastBackfillAt > 0 && elapsed < WsTransport.BACKFILL_COOLDOWN_MS) {
			this.config.logger?.debug("[backfill] Skipping — cooldown active", {
				remainingMs: WsTransport.BACKFILL_COOLDOWN_MS - elapsed,
			});
			startBackfill.skip("cooldown", trigger);
			return { backfilled: 0, tables: 0, requested: 0, pulled: 0, skipped: "cooldown" };
		}
		this.backfillRunning = true;
		const operation = startBackfill(trigger);
		const hubPeer = this.peerConnections.values().next().value as PeerConnection | undefined;
		const stopGeneration = this.backfillStopGeneration;
		try {
			// #954: `tasks` alone first, on the initial and reconnect passes the
			// startup hold waits on. Not while a full exchange is being resumed, whose
			// cursor belongs to the full table list.
			let early = { backfilled: 0, requested: 0, pulled: 0 };
			if (
				!this.config.isHub &&
				!this.tasksCaughtUp &&
				trigger !== "periodic" &&
				this.consistencyResumeState === null
			) {
				try {
					const tasks = await this.executeBackfill(undefined, ["tasks"]);
					early = tasks;
					if (stopGeneration === this.backfillStopGeneration && tasks.coveredTables.has("tasks")) {
						this.tasksCaughtUp = true;
					}
				} catch (error) {
					// Its cursor belongs to `tasks` alone, never to the full list.
					this.consistencyResumeState = null;
					this.checkBackfillNotStopped(stopGeneration);
					// The connection is gone, so the full exchange cannot run either.
					if (this.peerConnections.values().next().value !== hubPeer) throw error;
					this.config.logger?.warn("[backfill] Tasks catch-up failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			const { coveredTables, ...full } = await operation.run(() => this.executeBackfill(operation));
			const result = {
				...full,
				backfilled: full.backfilled + early.backfilled,
				// The full pass sees the same `tasks` drift again; count it once.
				tables: full.tables,
				requested: full.requested + early.requested,
				pulled: full.pulled + early.pulled,
			};
			if (stopGeneration === this.backfillStopGeneration && coveredTables.has("credentials")) {
				this.markCredentialsCaughtUpByBackfill(hubPeer);
			}
			if (stopGeneration === this.backfillStopGeneration && coveredTables.has("tasks")) {
				this.tasksCaughtUp = true;
			}
			this.lastBackfillAt = Date.now();
			if (result.incomplete) {
				operation.incomplete();
				if (hubPeer) this.requestIncompleteBackfillRetry(hubPeer);
				return result;
			}
			if (hubPeer) this.clearIncompleteBackfillRetry(hubPeer);
			operation.complete({
				localPushCount: result.backfilled,
				remotePullRequestedCount: result.requested,
				remotePullAppliedCount: result.pulled,
				driftTableCount: result.tables,
			});
			return result;
		} catch (error) {
			operation.fail(error);
			throw error;
		} finally {
			this.backfillRunning = false;
		}
	}

	private async executeBackfill(
		operation?: BackfillSpan,
		onlyTables?: string[],
	): Promise<{
		backfilled: number;
		tables: number;
		pulled: number;
		requested: number;
		incomplete?: true;
		rowPull?: RowPullResult;
		/** Tables the responder advertised (diffed or digest-matched). */
		coveredTables: Set<string>;
	}> {
		const stopGeneration = this.backfillStopGeneration;
		const consistency = operation?.consistency();
		let frameCount = 0;
		let tableCount = 0;
		let completionReason:
			"all_done" | "table_count_match" | "timeout" | "disconnected" | "send_failed" = "send_failed";
		let requestSentAt = 0;
		let firstResponseAt: number | undefined;
		let lastResponseAt: number | undefined;
		let maxGapMs = 0;
		let resumeUsed = false;
		let digestSentCount = 0;
		let digestMatchFrameCount = 0;
		let rowAdvertisementCount = 0;
		let resumeTableIndex = 0;
		let resumeOffset = 0;
		let lastTableIndex = 0;
		let lastOffset = 0;
		const now = () => performance.now();
		const diagnostics: ConsistencyObserver = {
			requestSent(details) {
				requestSentAt = now();
				resumeUsed = details.resumeUsed;
				resumeTableIndex = details.resumeTableIndex;
				resumeOffset = details.resumeOffset;
				digestSentCount = details.digestCount ?? 0;
				consistency?.addEvent("sync.consistency.request_sent", {
					resume_used: resumeUsed,
					resume_table_index: resumeTableIndex,
					resume_offset: resumeOffset,
				});
			},
			response(details) {
				const observedAt = details.observedAt ?? now();
				frameCount++;
				rowAdvertisementCount += details.rowCount;
				if (details.digestMatch) digestMatchFrameCount++;
				tableCount = Math.max(tableCount, details.tableIndex + 1);
				lastTableIndex = details.tableIndex;
				lastOffset = details.nextOffset;
				if (firstResponseAt === undefined) {
					firstResponseAt = observedAt;
					consistency?.addEvent("sync.consistency.first_response", {
						delay_ms: observedAt - requestSentAt,
					});
				}
				const gapMs = lastResponseAt === undefined ? 0 : observedAt - lastResponseAt;
				maxGapMs = Math.max(maxGapMs, gapMs);
				if (gapMs > 1_000) {
					consistency?.addEvent("sync.consistency.response_gap", {
						gap_ms: gapMs,
						table_index: details.tableIndex,
						offset: details.nextOffset,
						row_count: details.rowCount,
					});
				}
				lastResponseAt = observedAt;
			},
			complete(reason, observedAt = now()) {
				completionReason = reason;
				consistency?.addEvent("sync.consistency.complete", {
					completion_reason: reason,
					last_response_to_completion_ms: observedAt - (lastResponseAt ?? observedAt),
				});
			},
			timeout(cursor) {
				completionReason = "timeout";
				lastTableIndex = cursor.tableIndex;
				lastOffset = cursor.offset;
			},
			disconnected(cursor) {
				completionReason = "disconnected";
				lastTableIndex = cursor.tableIndex;
				lastOffset = cursor.offset;
			},
			sendFailed() {
				completionReason = "send_failed";
			},
		};
		const attributes = () => ({
			"consistency.completion_reason": completionReason,
			"consistency.received_table_count": tableCount,
			"consistency.received_page_count": frameCount,
			"consistency.response_frame_count": frameCount,
			"consistency.resume_used": resumeUsed,
			"consistency.resume_table_index": resumeTableIndex,
			"consistency.resume_offset": resumeOffset,
			"consistency.first_response_delay_ms":
				firstResponseAt === undefined ? -1 : firstResponseAt - requestSentAt,
			"consistency.max_inter_frame_gap_ms": maxGapMs,
			"consistency.last_response_to_completion_ms":
				lastResponseAt === undefined ? -1 : now() - lastResponseAt,
			"consistency.last_table_index": lastTableIndex,
			"consistency.last_offset": lastOffset,
			"consistency.digest_sent_count": digestSentCount,
			"consistency.digest_match_count": digestMatchFrameCount,
			"consistency.row_advertisement_count": rowAdvertisementCount,
		});
		let remoteTables: Map<string, ConsistencyTableData>;
		const request = () =>
			this.requestConsistencyWithWarmup(
				onlyTables ?? [...CONSISTENCY_TABLES],
				diagnostics,
				stopGeneration,
			);
		try {
			remoteTables = await (consistency?.run(request) ?? request());
			this.checkBackfillNotStopped(stopGeneration);
			consistency?.complete({
				...attributes(),
				"consistency.received_table_count": remoteTables.size,
			});
		} catch (error) {
			if (error instanceof Error && error.message.includes("timed out"))
				completionReason = "timeout";
			consistency?.fail(error, attributes());
			throw error;
		}
		const coveredTables = new Set<string>();
		for (const [table, data] of remoteTables) {
			if (onlyTables && !onlyTables.includes(table)) continue;
			if (!data.digestRejected) coveredTables.add(table);
		}

		let backfilled = 0;
		let tablesWithDrift = 0;
		const remoteOnlyByTable: Array<{ table: string; pks: string[] }> = [];
		// #1083: the peer this pass diffs against, and per table the pre-pull
		// local hashes and advertised entries of rows pulled on a hash mismatch.
		const backfillPeer = (this.peerConnections.values().next().value as PeerConnection | undefined)
			?.peerSiteId;
		const noOpCandidates = new Map<string, NoOpCandidate>();

		for (const table of CONSISTENCY_TABLES) {
			// A narrowed exchange acts only on what it asked for.
			if (onlyTables && !onlyTables.includes(table)) continue;
			const remote = remoteTables.get(table);
			if (!remote) continue;
			// #248: a verified digest match means both sides hold identical state;
			// an unverifiable claim carries no rows. Neither may be diffed — an empty
			// advertisement would classify every local row as localOnly and push it.
			if (remote.digestMatch || remote.digestRejected) continue;

			const pkCol = getPkColumnTyped(table);

			// A1 state-aware backfill: if the peer sent per-row entries (hash +
			// modified_at), detect divergence on rows present on both sides and
			// route by modified_at direction. Otherwise fall back to PK-only diff
			// (legacy peers; will miss tier flips, soft-deletes, value mutations).
			let pushPks: string[];
			let pullPks: string[];
			let localOnlyCount: number;
			let remoteOnlyCount: number;
			let localNewerMismatchCount = 0;
			let remoteNewerMismatchCount = 0;

			if (remote.entries) {
				// #410: a bucket-scoped advertisement covers only its buckets, so the
				// local side of the diff is narrowed to the same buckets.
				const localEntries = getBackfillableEntriesSorted(
					this.config.db,
					table,
					remote.bucketScope,
				);
				const remoteEntriesSorted = remote.entries
					.slice()
					.sort((a, b) => (a.pk < b.pk ? -1 : a.pk > b.pk ? 1 : 0));
				// #1083: pairs recorded after an earlier pull that changed nothing.
				const equivalences = backfillPeer
					? this.loadEquivalencesSafely(backfillPeer, table)
					: undefined;
				const diff = mergeDiffEntries(localEntries, remoteEntriesSorted, equivalences);
				const pulling = new Set(diff.remoteNewerMismatch);
				if (backfillPeer && pulling.size > 0) {
					noOpCandidates.set(table, {
						before: new Map(
							localEntries.filter((e) => pulling.has(e.pk)).map((e) => [e.pk, e.hash]),
						),
						remote: new Map(
							remoteEntriesSorted.filter((e) => pulling.has(e.pk)).map((e) => [e.pk, e]),
						),
						existing: equivalences,
					});
				}
				pushPks = diff.localOnly.concat(diff.localNewerMismatch);
				pullPks = diff.remoteOnly.concat(diff.remoteNewerMismatch);
				localOnlyCount = diff.localOnly.length;
				remoteOnlyCount = diff.remoteOnly.length;
				localNewerMismatchCount = diff.localNewerMismatch.length;
				remoteNewerMismatchCount = diff.remoteNewerMismatch.length;
			} else {
				this.config.logger?.warn(
					"[backfill] Peer omitted state hashes; falling back to PK-only diff",
					{ table },
				);
				const localPks =
					remote.bucketScope === undefined
						? getBackfillablePksSorted(this.config.db, table)
						: getBackfillableEntriesSorted(this.config.db, table, remote.bucketScope).map(
								(entry) => entry.pk,
							);
				const remotePksSorted = remote.pks.slice().sort();
				const diff = mergeDiffPks(localPks, remotePksSorted);
				pushPks = diff.localOnly;
				pullPks = diff.remoteOnly;
				localOnlyCount = diff.localOnly.length;
				remoteOnlyCount = diff.remoteOnly.length;
			}

			if (pullPks.length > 0) {
				remoteOnlyByTable.push({ table, pks: pullPks });
			}
			if (pushPks.length > 0 || pullPks.length > 0) {
				tablesWithDrift++;
				operation?.drift(table, pushPks.length, pullPks.length);
			}

			if (pushPks.length === 0) continue;

			this.config.logger?.info("[backfill] Table needs backfill", {
				table,
				localOnly: localOnlyCount,
				remoteOnly: remoteOnlyCount,
				localNewerMismatch: localNewerMismatchCount,
				remoteNewerMismatch: remoteNewerMismatchCount,
			});

			const batchSize = WsTransport.BACKFILL_BATCH_SIZE;
			for (let i = 0; i < pushPks.length; i += batchSize) {
				const batch = pushPks.slice(i, i + batchSize);
				const hlcs: string[] = [];

				this.config.db.exec("BEGIN IMMEDIATE");
				try {
					for (const pk of batch) {
						const row = this.config.db
							.query(`SELECT * FROM ${table} WHERE ${pkCol} = ?`)
							.get(pk) as Record<string, unknown> | null;
						if (!row || this.isVersionAwaitingAck(table, pk, row)) continue;
						const hlc = createChangeLogEntry(this.config.db, table, pk, this.config.siteId, row);
						hlcs.push(hlc);
					}
					this.config.db.exec("COMMIT");
				} catch (err) {
					rollbackKeepingOriginalError(this.config.db);
					throw err;
				}

				for (const hlc of hlcs) {
					this.config.eventBus.emit("changelog:written", {
						hlc,
						tableName: table,
						siteId: this.config.siteId,
					});
				}

				backfilled += hlcs.length;

				await new Promise((r) => setTimeout(r, 0));
				this.checkBackfillNotStopped(stopGeneration);
			}
		}

		let pullResult: RowPullResult | undefined;
		let pulled = 0;
		let requested = 0;
		if (remoteOnlyByTable.length > 0) {
			const totalRemoteOnly = remoteOnlyByTable.reduce((sum, t) => sum + t.pks.length, 0);
			requested = totalRemoteOnly;
			this.config.logger?.info("[backfill] Pulling remote rows", {
				tables: remoteOnlyByTable.length,
				rows: totalRemoteOnly,
			});
			const rowPull = operation?.rowPull();
			let frameCount = 0;
			try {
				// #1083: each page's no-op rows are recorded as it is applied, and the
				// request settles only after those recordings.
				pullResult = await this.requestRowPull(
					remoteOnlyByTable,
					() => frameCount++,
					backfillPeer ? { peer: backfillPeer, candidates: noOpCandidates } : undefined,
				);
				pulled = pullResult.applied;
				const counts = {
					"row_pull.requested_count": requested,
					"row_pull.response_frame_count": frameCount,
					"row_pull.applied_count": pulled,
					"row_pull.skipped_count": pullResult.skipped,
					"row_pull.failed_count": pullResult.failed,
				};
				if (pullResult.failed > 0) rowPull?.fail(new Error("Incomplete row pull"), counts);
				else rowPull?.complete(counts);
			} catch (error) {
				rowPull?.fail(error, {
					"row_pull.requested_count": requested,
					"row_pull.response_frame_count": frameCount,
				});
				throw error;
			}
		}

		if (pullResult && pullResult.failed > 0) {
			for (const [table, counts] of Object.entries(pullResult.by_table)) {
				if (counts.failed > 0) coveredTables.delete(table);
			}
			this.config.logger?.warn("[backfill] Incomplete row pull", { byTable: pullResult.by_table });
			return {
				backfilled,
				tables: tablesWithDrift,
				pulled,
				requested,
				coveredTables,
				incomplete: true,
				rowPull: pullResult,
			};
		}

		if (backfilled > 0 || pulled > 0) {
			this.config.logger?.info("[backfill] Complete", {
				backfilled,
				pulled,
				tables: tablesWithDrift,
			});
		}

		return {
			backfilled,
			tables: tablesWithDrift,
			pulled,
			requested,
			coveredTables,
			...(pullResult && { rowPull: pullResult }),
		};
	}

	/**
	 * Whether the hub has yet to acknowledge this same version of a row. While it
	 * holds a conflict (#933), every backfill finds the row missing there; the logged
	 * entry is already retried, and a copy would only grow the pinned log.
	 */
	private isVersionAwaitingAck(table: string, pk: string, row: Record<string, unknown>): boolean {
		const hub = this.peerConnections.values().next().value?.peerSiteId;
		if (hub === undefined) return false;
		const confirmed = getPeerCursor(this.config.db, hub)?.last_confirmed ?? HLC_ZERO;
		const logged = findLatestChangeForRowAfterHlc(this.config.db, table, pk, confirmed);
		if (!logged || !isSpokeEntryOutbound(this.config.db, logged, this.config.siteId, hub)) {
			return false;
		}
		if (row.modified_at == null) return logged.row_data === JSON.stringify(row);
		const sent: unknown = JSON.parse(logged.row_data);
		return (
			isRecord(sent) &&
			sent.modified_at === row.modified_at &&
			// Credentials order on these too; other tables have neither.
			sent.generation === row.generation &&
			sent.updated_by === row.updated_by
		);
	}

	// ── Hub-side: row pull ───────────────────────────────────────────────

	private static readonly ROW_PULL_BATCH_SIZE = 100;

	handleRowPullRequest(peerSiteId: string, payload: RowPullRequestPayload): void {
		if (!this.config.isHub) return;

		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return;
		// #1112: a peer refused for lacking task ordering keys is served no rows.
		if (this.refusesKeylessPeer(peerSiteId)) return;

		for (const { table } of payload.tables) {
			if (!validateTableName(table)) {
				this.config.logger?.warn("[row-pull] Rejecting request for invalid table", {
					peerSiteId,
					requestId: payload.request_id,
					table,
				});
				const frame = encodeFrame(
					WsMessageType.ERROR,
					{
						code: "invalid_table",
						message: "Row pull requested an unknown table",
					},
					peer.symmetricKey,
				);
				peer.sendFrame(frame);
				return;
			}
		}

		const totalPks = payload.tables.reduce((sum, t) => sum + t.pks.length, 0);
		this.config.logger?.info("[row-pull] Request received", {
			peerSiteId,
			requestId: payload.request_id,
			tables: payload.tables.length,
			totalPks,
			breakdown: payload.tables.map((t) => `${t.table}:${t.pks.length}`).join(", "),
		});

		let streams = this.pendingRowPullState.get(peerSiteId);
		if (!streams) {
			streams = new Map();
			this.pendingRowPullState.set(peerSiteId, streams);
		}
		if (streams.has(payload.request_id)) return;
		const stream: RowPullStream = {
			peer,
			requestId: payload.request_id,
			tables: payload.tables,
			applyReport: payload.apply_report === true,
		};
		streams.set(stream.requestId, stream);
		try {
			this.streamRowPullPages(stream, 0, 0);
		} catch (error) {
			this.removeRowPullStream(stream);
			throw error;
		}
	}

	private pendingRowPullState = new Map<string, Map<string, RowPullStream>>();

	private removeRowPullStream(stream: RowPullStream): void {
		const { peer, requestId } = stream;
		const streams = this.pendingRowPullState.get(peer.peerSiteId);
		if (streams?.get(requestId) !== stream) return;
		clearTimeout(stream.timer);
		streams.delete(requestId);
		if (streams.size === 0) this.pendingRowPullState.delete(peer.peerSiteId);
	}

	private scheduleRowPull(stream: RowPullStream, next: () => void): void {
		const { peer, requestId } = stream;
		stream.timer = setTimeout(() => {
			stream.timer = undefined;
			if (
				this.peerConnections.get(peer.peerSiteId) !== peer ||
				this.pendingRowPullState.get(peer.peerSiteId)?.get(requestId) !== stream
			)
				return;
			try {
				next();
			} catch (error) {
				this.removeRowPullStream(stream);
				throw error;
			}
		}, 0);
	}

	private streamRowPullPages(stream: RowPullStream, tableIndex: number, pkOffset: number): void {
		const { tables } = stream;
		const current = tables[tableIndex];
		if (!current) {
			this.sendRowPullSubChunk(stream, "", [], true, () => {});
			return;
		}

		const { table, pks } = current;
		const pkCol = getPkColumn(table);
		const batchSize = WsTransport.ROW_PULL_BATCH_SIZE;
		const batch = pks.slice(pkOffset, pkOffset + batchSize);
		if (batch.length === 0) {
			this.scheduleRowPull(stream, () => this.streamRowPullPages(stream, tableIndex + 1, 0));
			return;
		}

		const placeholders = batch.map(() => "?").join(", ");
		const rows = this.config.db
			.query(`SELECT * FROM ${table} WHERE ${pkCol} IN (${placeholders})`)
			.all(...batch) as Array<Record<string, unknown>>;

		const nextPkOffset = pkOffset + batchSize;
		const hasMoreInTable = nextPkOffset < pks.length;
		const isLast = !hasMoreInTable && tableIndex === tables.length - 1;
		const next = () =>
			this.streamRowPullPages(
				stream,
				hasMoreInTable ? tableIndex : tableIndex + 1,
				hasMoreInTable ? nextPkOffset : 0,
			);
		if (rows.length || isLast) this.sendRowPullSubChunk(stream, table, rows, isLast, next);
		else this.scheduleRowPull(stream, next);
	}

	private sendRowPullSubChunk(
		stream: RowPullStream,
		table: string,
		remaining: Array<Record<string, unknown>>,
		isLast: boolean,
		nextPage: () => void,
	): void {
		const { peer, requestId } = stream;
		let count = remaining.length;
		let frame: Uint8Array;
		for (;;) {
			frame = encodeFrame(
				WsMessageType.ROW_PULL_RESPONSE,
				{
					request_id: requestId,
					table_name: table,
					rows: remaining.slice(0, count),
					last: isLast && count === remaining.length,
					...(stream.applyReport && { apply_report: true }),
				},
				peer.symmetricKey,
			);
			if (frame.length <= MAX_CHANGELOG_FRAME_BYTES || count <= 1) break;
			count = Math.floor(count / 2);
		}

		const send = () => {
			if (!this.sendTracked(peer, frame, "consistency")) return false;
			stream.resume = undefined;
			if (count < remaining.length) {
				this.scheduleRowPull(stream, () =>
					this.sendRowPullSubChunk(stream, table, remaining.slice(count), isLast, nextPage),
				);
			} else if (isLast) {
				this.removeRowPullStream(stream);
			} else {
				this.scheduleRowPull(stream, nextPage);
			}
			return true;
		};
		if (!send()) stream.resume = send;
	}

	continueRowPull(peerSiteId: string): void {
		const streams = this.pendingRowPullState.get(peerSiteId);
		if (!streams) return;
		const peer = this.peerConnections.get(peerSiteId);
		for (const stream of streams.values()) {
			// Scheduled continuations already own their next send; drain only resumes refused ones.
			if (stream.peer === peer && stream.resume && !stream.resume()) break;
		}
	}

	handleRowPullAck(peerSiteId: string, payload: RowPullAckPayload): void {
		if (!this.config.isHub) return;

		// Row pull merges materialized state; it proves neither that the inbound
		// outbox drained nor that the spoke applied an outbound HLC prefix. No
		// row-pull outcome (including zero failures) can retire a recovery obligation.
		if (Number.isSafeInteger(payload.failed) && (payload.failed ?? 0) > 0) {
			this.config.logger?.warn("[row-pull] Peer reported incomplete apply", {
				peerSiteId,
				failed: payload.failed,
			});
		}
		this.drainChangelog(peerSiteId);
	}

	// ── Spoke-side: row pull request + response ──────────────────────────

	private pendingRowPullRequests = new Map<string, IncomingRowPull>();

	private abandonRowPullRequests(peer: PeerConnection): void {
		for (const [id, request] of this.pendingRowPullRequests) {
			if (request.peer !== peer) continue;
			clearTimeout(request.timer);
			this.pendingRowPullRequests.delete(id);
			void request.recording.then(() => request.reject(new Error("Row pull connection closed")));
		}
	}

	/**
	 * #1102: the socket to this peer accepts writes again. Send the row-pull
	 * requests a backpressured socket refused, oldest first, stopping at the next
	 * refusal. Called from the spoke client's refused-send resume poll and
	 * liveness tick (`WsSyncClient.recoverRefusedSends`); the hub never sends
	 * row-pull requests, so its `drain(ws)` hook does not need it.
	 */
	resumeRowPullRequests(peerSiteId: string): void {
		const peer = this.peerConnections.get(peerSiteId);
		if (!peer) return;
		for (const req of this.pendingRowPullRequests.values()) {
			if (req.peer !== peer || !req.unsentFrame) continue;
			if (!this.sendTracked(peer, req.unsentFrame, "consistency")) return;
			req.unsentFrame = undefined;
			// The hub has the request only now; give it a full deadline to answer.
			clearTimeout(req.timer);
			req.timer = req.rearm();
		}
	}

	/** Makes every row-pull request id unique within this transport (#1102). */
	private rowPullSequence = 0;

	requestRowPull(
		tables: Array<{ table: string; pks: string[] }>,
		onFrame?: () => void,
		noOp?: { peer: string; candidates: ReadonlyMap<string, NoOpCandidate> },
		/** Sees each page's requested rows as the hub sent them, before they are applied. */
		onRows?: (table: string, rows: Array<Record<string, unknown>>) => void,
	): Promise<RowPullResult> {
		const hubPeer = this.peerConnections.values().next().value as PeerConnection | undefined;
		if (!hubPeer) return Promise.reject(new Error("Not connected to hub"));
		for (const { table } of tables) {
			if (!validateTableName(table)) return Promise.reject(new Error("Invalid row pull table"));
		}
		const budget = this.config.rowPullRequestFrameBytes ?? MAX_ROW_PULL_REQUEST_FRAME_BYTES;
		const parts = this.packRowPullTables(tables, budget);
		if (parts.length > 1) {
			this.config.logger?.info("[row-pull] Splitting request", {
				requests: parts.length,
				keys: rowPullKeyCount(tables),
			});
		}
		return this.runRowPull(hubPeer, parts, budget, onFrame, noOp, onRows);
	}

	/**
	 * #1102: pack a pull's keys into parts whose request frame should fit
	 * `budget`, by serialized size and without encoding anything. A pull that
	 * fits is one part. Each part is still measured once encoded ({@link runRowPull}).
	 */
	private packRowPullTables(
		tables: RowPullRequestPayload["tables"],
		budget: number,
	): Array<RowPullRequestPayload["tables"]> {
		// Type byte, nonce and auth tag, plus the JSON around a request id of up to 64 characters.
		const envelope =
			1 +
			24 +
			16 +
			Buffer.byteLength(
				JSON.stringify({ request_id: "x".repeat(64), tables: [], apply_report: true }),
			);
		const groups: Array<RowPullRequestPayload["tables"]> = [];
		let current: RowPullRequestPayload["tables"] = [];
		let size = envelope;
		for (const { table, pks } of tables) {
			const entryBytes = Buffer.byteLength(JSON.stringify({ table, pks: [] })) + 1;
			let entry: { table: string; pks: string[] } | undefined;
			for (const pk of pks) {
				const keyBytes = Buffer.byteLength(JSON.stringify(pk)) + 1;
				const adds = keyBytes + (entry ? 0 : entryBytes);
				if (size + adds > budget && (entry || current.length > 0)) {
					if (entry) current.push(entry);
					groups.push(current);
					current = [];
					entry = undefined;
					size = envelope;
				}
				if (!entry) {
					entry = { table, pks: [] };
					size += entryBytes;
				}
				entry.pks.push(pk);
				size += keyBytes;
			}
			if (entry) current.push(entry);
		}
		if (current.length > 0 || groups.length === 0) groups.push(current);
		return groups;
	}

	private encodeRowPullRequest(
		tables: RowPullRequestPayload["tables"],
		key: Uint8Array,
	): EncodedRowPullRequest {
		// The sequence keeps ids unique even when the clock and random part repeat.
		const requestId = `rp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${++this.rowPullSequence}`;
		return {
			requestId,
			tables,
			frame: encodeFrame(
				WsMessageType.ROW_PULL_REQUEST,
				{ request_id: requestId, tables, apply_report: true },
				key,
			),
		};
	}

	/**
	 * #1102: send a pull's parts one after another; each is encoded and sent when
	 * the previous one's last page arrives, and a part whose frame is still over
	 * `budget` is halved first. Every part keeps its own deadline, cancel and ACK.
	 * The pull resolves with the summed outcome once every part has, or rejects
	 * with the first failure once every sent part has settled. Rows applied by
	 * finished parts stay applied either way. A pull that fits is one part.
	 */
	private runRowPull(
		hubPeer: PeerConnection,
		parts: Array<RowPullRequestPayload["tables"]>,
		budget: number,
		onFrame?: () => void,
		noOp?: { peer: string; candidates: ReadonlyMap<string, NoOpCandidate> },
		onRows?: (table: string, rows: Array<Record<string, unknown>>) => void,
	): Promise<RowPullResult> {
		const split: RowPullSplit = { queue: [...parts] };
		return new Promise((resolve, reject) => {
			const total: RowPullResult = { applied: 0, skipped: 0, failed: 0, by_table: {} };
			let started = 0;
			let settled = 0;
			let failure: Error | undefined;
			const settle = () => {
				settled++;
				if (settled < started) return;
				if (failure) reject(failure);
				else if (split.queue.length === 0) resolve(total);
			};
			const encodeNext = (): EncodedRowPullRequest | undefined => {
				for (;;) {
					const part = split.queue.shift();
					if (!part) return undefined;
					const request = this.encodeRowPullRequest(part, hubPeer.symmetricKey);
					const keys = rowPullKeyCount(part);
					if (request.frame.byteLength <= budget || keys <= 1) return request;
					// Packing misjudged this part: halve it and encode the halves in turn.
					split.queue.unshift(...splitRowPullTables(part, Math.floor(keys / 2)));
				}
			};
			const send = () => {
				if (failure) return;
				const request = encodeNext();
				if (!request) return;
				started++;
				const next = split.queue.length > 0 ? send : undefined;
				this.startRowPullRequest(hubPeer, request, onFrame, noOp, split, next, onRows).then(
					(result) => {
						total.applied += result.applied;
						total.skipped += result.skipped;
						total.failed += result.failed;
						for (const [table, counts] of Object.entries(result.by_table)) {
							const sum = total.by_table[table] ?? { applied: 0, skipped: 0, failed: 0 };
							sum.applied += counts.applied;
							sum.skipped += counts.skipped;
							sum.failed += counts.failed;
							total.by_table[table] = sum;
						}
						settle();
					},
					(error: Error) => {
						failure ??= error;
						// Later parts will never be sent: release the live rows they held.
						split.queue.length = 0;
						this.finishRowPullRequests();
						settle();
					},
				);
			};
			send();
		});
	}

	private startRowPullRequest(
		hubPeer: PeerConnection,
		request: EncodedRowPullRequest,
		onFrame?: () => void,
		noOp?: { peer: string; candidates: ReadonlyMap<string, NoOpCandidate> },
		split?: RowPullSplit,
		onFinished?: () => void,
		onRows?: (table: string, rows: Array<Record<string, unknown>>) => void,
	): Promise<RowPullResult> {
		const { requestId, frame, tables } = request;
		const tableStates = new Map<string, IncomingRowPullTable>();
		for (const { table, pks } of tables) {
			const state: IncomingRowPullTable = tableStates.get(table) ?? {
				remaining: new Set<string>(),
				counts: { applied: 0, skipped: 0, failed: 0 },
				livePages: [],
			};
			const candidate = noOp?.candidates.get(table);
			if (noOp && candidate && !state.noOp) {
				state.noOp = { peer: noOp.peer, candidate, chunked: new Set<string>() };
			}
			for (const pk of pks) state.remaining.add(pk);
			tableStates.set(table, state);
		}
		const idleSeconds = Math.round(WsTransport.CATCHUP_IDLE_MS / 1000);
		return new Promise((resolve, reject) => {
			// #1033: the deadline covers a lack of progress. A page that adds a
			// requested row restarts it; repeats and unrequested rows do not.
			const expire = () => {
				const entry = this.pendingRowPullRequests.get(requestId);
				this.pendingRowPullRequests.delete(requestId);
				const error = new Error(`Row pull request timed out (${idleSeconds}s without progress)`);
				// #1083: pages applied before the timeout keep their records.
				void (entry?.recording ?? Promise.resolve()).then(() => reject(error));
				// #1102: the hub never saw a request still waiting for a drain.
				if (!entry?.unsentFrame) {
					this.sendSyncStreamCancel(hubPeer, { stream: "row_pull", request_id: requestId });
				}
				this.finishRowPullRequests();
			};
			const rearm = () => setTimeout(expire, WsTransport.CATCHUP_IDLE_MS);
			const timer = rearm();
			this.pendingRowPullRequests.set(requestId, {
				peer: hubPeer,
				resolve,
				reject,
				timer,
				rearm,
				tables: tableStates,
				onFrame,
				finished: false,
				applyReport: false,
				recording: Promise.resolve(),
				...(onFinished && { onFinished }),
				...(onRows && { onRows }),
				...(split && { split }),
			});
			if (!this.sendTracked(hubPeer, frame, "consistency")) {
				const entry = this.pendingRowPullRequests.get(requestId);
				// A removePeer() or stop() during the send has already settled it.
				if (!entry) return;
				if (this.peerConnections.get(hubPeer.peerSiteId) === hubPeer) {
					// #1102: backpressure. Keep the request for resumeRowPullRequests();
					// the no-progress deadline, removePeer() and stop() still settle it.
					entry.unsentFrame = frame;
					this.config.logger?.debug("[row-pull] Request refused; waiting for the socket to drain", {
						requestId,
					});
					return;
				}
				clearTimeout(entry.timer);
				this.pendingRowPullRequests.delete(requestId);
				reject(new Error("Failed to send row pull request"));
			}
		});
	}

	private applyPulledRows(
		table: string,
		state: IncomingRowPullTable,
		rows: Array<Record<string, unknown>>,
		req?: IncomingRowPull,
	): number {
		if (rows.length === 0) return 0;
		// #1083: hash each image as received, before the apply drops columns.
		const received = state.noOp ? new Map<string, string>() : undefined;
		const written = state.noOp ? new Set<string>() : undefined;
		if (received) {
			const pkColumn = getPkColumn(table);
			for (const row of rows) {
				received.set(String(row[pkColumn]), computeRowStateHash(row, table as SyncedTableName));
			}
		}
		try {
			const counts = applySnapshotRowsWithCounts(
				this.config.db,
				table,
				rows,
				this.config.logger,
				written,
			);
			state.counts.applied += counts.applied;
			drainExternalWakeErasuresAfterCommit(this.config.db, this.config.siteId, this.config.logger);
			// #1112: applied host rows may complete the keyed task merge switch.
			if (this.config.isHub && table === "hosts" && counts.applied > 0)
				this.switchOnKeyedTaskMergeIfReady();
			state.counts.skipped += counts.skipped;
			state.counts.failed += counts.failed;
			return counts.applied;
		} catch {
			written?.clear();
			state.counts.failed += rows.length;
			this.config.logger?.warn("[row-pull] Could not apply row batch", {
				table,
				failed: rows.length,
			});
			return 0;
		} finally {
			if (req && state.noOp && received && written) {
				this.queueNoOpRecording(req, table, state.noOp, received, written);
			}
		}
	}

	/**
	 * #1083: record this page's rows that changed nothing, after the pages before
	 * it. Only the page's own pks are passed, so stale-record cleanup cannot touch
	 * rows on other pages, and the page's evidence is dropped from the candidate.
	 */
	private queueNoOpRecording(
		req: IncomingRowPull,
		table: string,
		noOp: NonNullable<IncomingRowPullTable["noOp"]>,
		received: Map<string, string>,
		written: Set<string>,
	): void {
		const { candidate } = noOp;
		const before = new Map<string, string>();
		const remote: ConsistencyEntry[] = [];
		for (const pk of received.keys()) {
			const local = candidate.before.get(pk);
			const entry = candidate.remote.get(pk);
			candidate.before.delete(pk);
			candidate.remote.delete(pk);
			if (local === undefined || entry === undefined) continue;
			before.set(pk, local);
			remote.push(entry);
		}
		if (before.size === 0) return;
		const evidence = {
			applied: written,
			receivedHashes: received,
			chunked: noOp.chunked,
			existing: candidate.existing,
		};
		// Captured now: stop() between queueing and starting must still mean no write.
		const generation = this.backfillStopGeneration;
		req.recording = req.recording.then(() =>
			this.recordNoOpPullsSafely(noOp.peer, table, before, remote, evidence, generation),
		);
	}

	handleRowPullResponse(payload: RowPullResponsePayload): number {
		const req = this.pendingRowPullRequests.get(payload.request_id);
		if (!req || req.finished) return 0;
		req.onFrame?.();
		const table = payload.table_name;
		const state = req.tables.get(table);
		let applied = 0;
		if (state) {
			const pkColumn = getPkColumn(table);
			const requestedRows = payload.rows.filter((row) => {
				if (!isRecord(row)) return false;
				const pk = row[pkColumn];
				return typeof pk === "string" && state.remaining.delete(pk);
			});
			if (requestedRows.length > 0) {
				clearTimeout(req.timer);
				req.timer = req.rearm();
				req.onRows?.(table, requestedRows);
			}
			if (ROW_PULL_UNIQUE_NAME_TABLES.has(table)) {
				const tombstones = requestedRows.filter((row) => row.deleted === 1);
				const live = requestedRows.filter((row) => row.deleted !== 1);
				applied = this.applyPulledRows(table, state, tombstones, req);
				if (live.length > 0) state.livePages.push(live);
			} else {
				applied = this.applyPulledRows(table, state, requestedRows, req);
			}
			// Neither current nor v0.0.333 hubs emit column chunks for row pulls.
			// Never treat a partial row image as a successful pull.
			if (payload.col_chunk_row_id !== undefined || payload.col_chunk_data !== undefined) {
				state.counts.failed++;
				// #1083: a chunked row's image is not final; never record it. Its
				// skeleton cannot have been recorded either: an oversized column
				// arrives blank, so the skeleton never hashes to the advertised hash.
				if (typeof payload.col_chunk_row_id === "string") {
					state.noOp?.chunked.add(payload.col_chunk_row_id);
				}
			}
		}
		if (payload.last) {
			req.finished = true;
			req.applyReport = payload.apply_report === true;
			// A finished request makes no more progress. Held live rows are released
			// by the requests they wait on, which keep their own deadlines (#1102).
			clearTimeout(req.timer);
			// #1102: send the next part first, so its tables count as open below.
			const next = req.onFinished;
			req.onFinished = undefined;
			next?.();
			this.finishRowPullRequests();
		}
		return applied;
	}

	/** #1083: a failed read only costs the shortcut; the pass diffs as before. */
	private loadEquivalencesSafely(peer: string, table: string): RowEquivalences | undefined {
		try {
			return loadRowEquivalences(this.config.db, peer, table);
		} catch {
			this.config.logger?.warn("[backfill] Could not read row hash equivalences", { table });
			return undefined;
		}
	}

	/**
	 * #1083: recording is best effort; the pull already counts as applied. Nothing
	 * is written once the transport stopped (its database may be closing).
	 */
	private async recordNoOpPullsSafely(
		peer: string,
		table: string,
		before: Map<string, string>,
		remote: ConsistencyEntry[],
		evidence: NoOpPullEvidence,
		/** `backfillStopGeneration` when the recording was queued. */
		generation: number,
	): Promise<void> {
		// stop() bumps the generation, so a recording queued before it writes nothing.
		const isOpen = () => generation === this.backfillStopGeneration;
		if (!isOpen()) return;
		try {
			const recorded = await recordNoOpPulls(this.config.db, peer, table, before, remote, {
				...evidence,
				isOpen,
			});
			if (recorded > 0) {
				this.config.logger?.debug("[backfill] Recorded pulls that changed nothing", {
					table,
					recorded,
				});
			}
		} catch {
			this.config.logger?.warn("[backfill] Could not record row hash equivalences", { table });
		}
	}

	private retireHolesAfterPull(table: string): void {
		try {
			retireSatisfiedReplayHoles(this.config.db, table);
		} catch {
			// The hole stays, so the acknowledgement stays held; replay retries it.
			this.config.logger?.warn("[row-pull] Could not check held changes", { table });
		}
	}

	private finishRowPullRequests(): void {
		const openTables = new Set<string>();
		for (const req of this.pendingRowPullRequests.values()) {
			if (!req.finished) {
				for (const table of req.tables.keys()) openTables.add(table);
			}
			// #1102: a unique-name table a later part of the same pull will ask for
			// stays open, so its tombstones land before its live rows.
			for (const part of req.split?.queue ?? []) {
				for (const { table } of part) {
					if (ROW_PULL_UNIQUE_NAME_TABLES.has(table)) openTables.add(table);
				}
			}
		}
		for (const [id, req] of this.pendingRowPullRequests) {
			if (!req.finished) continue;
			for (const [table, state] of req.tables) {
				if (openTables.has(table)) continue;
				for (const rows of state.livePages) this.applyPulledRows(table, state, rows, req);
				state.livePages = [];
			}
			if ([...req.tables.values()].some((state) => state.livePages.length > 0)) continue;
			clearTimeout(req.timer);
			this.pendingRowPullRequests.delete(id);
			const result: RowPullResult = { applied: 0, skipped: 0, failed: 0, by_table: {} };
			for (const [table, state] of req.tables) {
				state.counts.failed += state.remaining.size;
				if (state.counts.failed === 0) this.retireHolesAfterPull(table);
				result.by_table[table] = state.counts;
				result.applied += state.counts.applied;
				result.skipped += state.counts.skipped;
				result.failed += state.counts.failed;
			}
			if (result.failed > 0) {
				this.config.logger?.warn("[row-pull] Incomplete apply", {
					requestId: id,
					byTable: result.by_table,
				});
			}
			// A v0.0.333 hub treats every ACK as permission to advance cursors to
			// wall-clock time. Its normal socket-open drain already runs without one.
			if (req.applyReport) this.sendRowPullAck(id, result);
			// #1083: settle only once every page's recording is done.
			void req.recording.then(() => req.resolve(result));
		}
	}

	sendRowPullAck(requestId: string, result?: RowPullResult): void {
		const hubPeer = this.peerConnections.values().next().value as PeerConnection | undefined;
		if (!hubPeer) return;

		const frame = encodeFrame(
			WsMessageType.ROW_PULL_ACK,
			{ request_id: requestId, ...result },
			hubPeer.symmetricKey,
		);
		hubPeer.sendFrame(frame);
	}
}

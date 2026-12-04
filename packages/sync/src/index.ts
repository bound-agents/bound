// @bound/sync — Event-sourced sync protocol with suite-selected authentication and encryption

// Crypto and signing
export {
	deriveSiteId,
	encodeKeyringPublicKey,
	ensureKeypair,
	exportPublicKey,
	generateHostKeypair,
	type HostKeypair,
	importPrivateKey,
	importPublicKey,
	loadKeypair,
	loadSuiteKeypair,
} from "./crypto.js";
// Encryption and key management
export {
	decryptBody,
	deriveSharedSecret,
	ed25519ToX25519Private,
	ed25519ToX25519Public,
	encryptBody,
} from "./encryption.js";
export { HandshakeCloseCode } from "./handshake.js";
export { KeyManager } from "./key-manager.js";
// Partial-wedge detection (#377)
export {
	DEFAULT_PARTIAL_WEDGE_THRESHOLD,
	PartialWedgeDetector,
	type PartialWedgeObservation,
	type PartialWedgeVerdict,
} from "./partial-wedge.js";
// Peer sync cursors — getConfirmedSyncWatermark is the sole anchor authority
// for delegation range segments (R-UD11).
export { getConfirmedSyncWatermark, getPeerCursor, updatePeerCursor } from "./peer-cursor.js";
// Pruning
export { drainFreelistOnStartup, startPruningLoop } from "./pruning.js";
// Optional pre-shared keys (#403)
export { buildPskMap, generateLocalPsk, LOCAL_PSK_FILE, loadLocalPsk } from "./psk.js";
// Reducers and column cache
export { applyLWWReducer, clearColumnCache } from "./reducers.js";
export { signRequest } from "./signing.js";
// WebSocket client
export { type WsClientConfig, WsSyncClient } from "./ws-client.js";
// WebSocket frame codec
export {
	type ChangelogAckPayload,
	type ChangelogPushPayload,
	type ConsistencyRequestPayload,
	type ConsistencyResponsePayload,
	type DrainCompletePayload,
	type DrainRequestPayload,
	decodeFrame,
	type ErrorPayload,
	encodeFrame,
	type RelayAckPayload,
	type RelayDeliverPayload,
	type RelaySendPayload,
	type ReseedRequestPayload,
	type RowPullAckPayload,
	type RowPullRequestPayload,
	type RowPullResponsePayload,
	type SnapshotAckPayload,
	type SnapshotBeginPayload,
	type SnapshotChunkPayload,
	type SnapshotEndPayload,
	type SpoolTransferAckPayload,
	type SpoolTransferPayload,
	type WsFrame,
	type WsFrameError,
	WsMessageType,
} from "./ws-frames.js";
// WebSocket server
export {
	authenticateWsUpgrade,
	createWsHandlers,
	type WsConnectionData,
	WsConnectionManager,
	type WsServerConfig,
} from "./ws-server.js";
// WebSocket transport (push-on-write changelog replication)
export { WsTransport, type WsTransportConfig } from "./ws-transport.js";

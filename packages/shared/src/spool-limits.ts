/**
 * Hard ceiling for one SPOOL_TRANSFER frame: Bun's WebSocket
 * `maxPayloadLength` (16 MiB), which neither sync endpoint overrides. A larger
 * message is rejected by the receiving socket, so sending it would only loop.
 */
export const SPOOL_TRANSFER_MAX_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * Room kept for what one hop adds around an external wake's payload: the
 * SPOOL_TRANSFER entry's other fields (ids, idempotency key, timestamps, trace
 * carrier, token), the JSON envelope, the encryption tag and nonce and the
 * frame type byte. Measured at under 1 KiB per hop; both hops (starting host
 * to hub, hub to route host) carry the payload byte-for-byte.
 */
const EXTERNAL_WAKE_FRAME_RESERVE_BYTES = 64 * 1024;

/**
 * The most UTF-8 bytes an external wake's serialized payload may take so its
 * frame fits {@link SPOOL_TRANSFER_MAX_FRAME_BYTES} on every hop (R-ET37).
 */
export const EXTERNAL_WAKE_MAX_PAYLOAD_BYTES =
	SPOOL_TRANSFER_MAX_FRAME_BYTES - EXTERNAL_WAKE_FRAME_RESERVE_BYTES;

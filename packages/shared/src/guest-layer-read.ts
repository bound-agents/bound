import { z } from "zod";

/**
 * `guest_layer_read` relay kind (#817): a host fetching a replicated guest root
 * layer asks the layer's origin for one byte range of one content-addressed
 * object. The request names the manifest the object belongs to, so the owner
 * serves only objects of a manifest it published or holds, by hash, never by
 * path. The answer is base64 in the JSON `stdout` of a `result` response.
 */

/** Largest range one request asks for; its base64 fits one spool frame. */
export const GUEST_LAYER_READ_MAX_BYTES = 384 * 1024;

/** First release whose relay processor serves `guest_layer_read`; older peers are never sent it. */
export const GUEST_LAYER_READ_MIN_VERSION = "0.0.342";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const guestLayerReadRequestPayloadSchema = z.strictObject({
	/** Manifest the object belongs to (or the manifest itself). */
	manifest: sha256,
	/** Object to read. */
	hash: sha256,
	offset: z.number().int().nonnegative(),
	length: z.number().int().positive().max(GUEST_LAYER_READ_MAX_BYTES),
});

export type GuestLayerReadRequest = z.infer<typeof guestLayerReadRequestPayloadSchema>;

export const guestLayerReadResultSchema = z.strictObject({
	/** Total size of the object, so a receiver can fetch an object of unknown size. */
	size: z.number().int().nonnegative(),
	/** Base64 bytes from `offset`; shorter than `length` only at the end of the object. */
	data: z.string().max(Math.ceil(GUEST_LAYER_READ_MAX_BYTES / 3) * 4),
});

export type GuestLayerReadResult = z.infer<typeof guestLayerReadResultSchema>;

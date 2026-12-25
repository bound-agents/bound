/**
 * Replicated guest root layer pointer (#817).
 *
 * One synced `cluster_config` row per distro, keyed
 * `sandbox.guest_layer.<distro>`, names the layer a host published: the
 * manifest's sha256, the publishing host, a generation counter and size
 * totals. The row never holds file bytes; hosts fetch the objects it names
 * from its origin. It arrives from peers, so it is validated on every read
 * as well as on write.
 */
import { z } from "zod";

/** Format version of the row value. */
export const CLUSTER_GUEST_LAYER_VERSION = 1;

/** Key prefix; the distro name follows. */
export const CLUSTER_GUEST_LAYER_KEY_PREFIX = "sandbox.guest_layer.";

/** A distro name as `/usr/lib/kw-distro` spells it. */
export const guestLayerDistroSchema = z.string().regex(/^[a-z0-9]{1,32}$/, {
	message: "must be a distro name (lowercase letters and digits)",
});

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, { message: "must be a sha256 hex digest" });
const countSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** The stored `cluster_config['sandbox.guest_layer.<distro>']` value. */
export const clusterGuestLayerSchema = z.strictObject({
	v: z.literal(CLUSTER_GUEST_LAYER_VERSION),
	generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	manifest: sha256Schema,
	origin: z.string().min(1).max(128),
	files: countSchema,
	bytes: countSchema,
	arch: z.string().regex(/^[a-z0-9_]{1,32}$/),
	image: z.string().max(128),
});

export type ClusterGuestLayer = z.infer<typeof clusterGuestLayerSchema>;

/** The `cluster_config` key of `distro`'s layer. Throws on an invalid distro name. */
export function clusterGuestLayerKey(distro: string): string {
	return `${CLUSTER_GUEST_LAYER_KEY_PREFIX}${guestLayerDistroSchema.parse(distro)}`;
}

/** Parse a stored value: the row, or `"invalid"`. */
export function parseClusterGuestLayer(value: string): ClusterGuestLayer | "invalid" {
	let raw: unknown;
	try {
		raw = JSON.parse(value);
	} catch {
		return "invalid";
	}
	const parsed = clusterGuestLayerSchema.safeParse(raw);
	return parsed.success ? parsed.data : "invalid";
}

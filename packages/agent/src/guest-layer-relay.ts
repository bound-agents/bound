import type { Database } from "bun:sqlite";
import { findHostNameAndVersionById } from "@bound/core";
import {
	GuestLayerPeerUnavailableError,
	GuestLayerPeerUnsupportedError,
	type GuestLayerRangeReader,
	GuestLayerReadRefusedError,
} from "@bound/sandbox";
import {
	compareSemver,
	GUEST_LAYER_READ_MIN_VERSION,
	guestLayerReadRequestPayloadSchema,
	guestLayerReadResultSchema,
} from "@bound/shared";
import { awaitPlatformRequestResponse } from "./relay-await-helpers.js";
import { routeRelayRequest } from "./relay-router.js";

/** Wait for one range answer; a slow origin counts as offline and is retried later. */
const GUEST_LAYER_READ_TIMEOUT_MS = 30_000;

export interface GuestLayerRelayDeps {
	db: Database;
	siteId: string;
	topologyRole?: "hub" | "spoke";
	timeoutMs?: number;
	pollIntervalMs?: number;
}

/**
 * Reader that relays `guest_layer_read` (#817) to `origin`. A peer whose
 * advertised release predates {@link GUEST_LAYER_READ_MIN_VERSION} is never
 * sent the request ({@link GuestLayerPeerUnsupportedError}); an unreachable or
 * silent origin is {@link GuestLayerPeerUnavailableError}; a refusal is
 * {@link GuestLayerReadRefusedError}.
 */
export function createGuestLayerRelayReader(
	deps: GuestLayerRelayDeps,
	origin: string,
): GuestLayerRangeReader {
	return async (request) => {
		const host = findHostNameAndVersionById(deps.db, origin);
		if (!host)
			throw new GuestLayerPeerUnavailableError(`guest layer origin ${origin} is not a known host`);
		if (!host.version || compareSemver(host.version, GUEST_LAYER_READ_MIN_VERSION) === -1) {
			throw new GuestLayerPeerUnsupportedError(
				`host ${host.host_name} (version ${host.version || "unknown"}) does not serve guest layer reads; needs ${GUEST_LAYER_READ_MIN_VERSION} or later`,
			);
		}
		const payload = guestLayerReadRequestPayloadSchema.parse(request);
		const timeoutMs = deps.timeoutMs ?? GUEST_LAYER_READ_TIMEOUT_MS;
		const routed = routeRelayRequest(deps.db, {
			targetSiteId: origin,
			sourceSiteId: deps.siteId,
			kind: "guest_layer_read",
			payload: JSON.stringify(payload),
			timeoutMs,
			topologyRole: deps.topologyRole,
		});
		if (routed.path === "error") throw new GuestLayerPeerUnavailableError(routed.reason);
		let raw: unknown;
		try {
			raw = await awaitPlatformRequestResponse({ db: deps.db, siteId: deps.siteId }, routed.id, {
				deadline: Date.now() + timeoutMs,
				targetSiteId: origin,
				pollIntervalMs: deps.pollIntervalMs ?? 100,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/^Timeout waiting/.test(message)) {
				throw new GuestLayerPeerUnavailableError(
					`guest layer origin ${host.host_name}: ${message}`,
				);
			}
			if (/does not support relay kind/.test(message))
				throw new GuestLayerPeerUnsupportedError(message);
			throw new GuestLayerReadRefusedError(message);
		}
		const parsed = guestLayerReadResultSchema.safeParse(raw);
		if (!parsed.success) {
			throw new GuestLayerReadRefusedError(
				`invalid guest_layer_read answer from ${host.host_name}: ${parsed.error.message}`,
			);
		}
		const data = new Uint8Array(Buffer.from(parsed.data.data, "base64"));
		if (data.length > payload.length) {
			throw new GuestLayerReadRefusedError(
				`guest_layer_read answer from ${host.host_name} is oversized`,
			);
		}
		return { size: parsed.data.size, data };
	};
}

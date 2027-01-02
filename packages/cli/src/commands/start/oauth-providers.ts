// Web-UI OAuth provider login wiring (#329). Builds the `oauthProviders`
// dependency the web router's `/api/oauth/providers` routes use: the live list
// of declared backends (with token store paths resolved exactly as
// `toRouterConfig` resolves them) and the post-login hook that makes the
// running backend pick the new tokens up.

import type { Database } from "bun:sqlite";
import {
	awaitPlatformRequestResponse,
	type OAuthCallbackConsumer,
	type OAuthProviderRequestConsumer,
	resolveTopologyRole,
	routeRelayRequest,
} from "@bound/agent";
import {
	type AppContext,
	listHostSiteIdAndName,
	listWorkSpoolPeersWithLiveness,
} from "@bound/core";
import type { ModelRouter } from "@bound/llm";
import { resolveTokenStorePath } from "@bound/llm";
import {
	type ModelBackendsConfig,
	type OAuthCallbackDeliverPayload,
	type OAuthCallbackListenPayload,
	type OAuthCallbackListenResult,
	type OAuthProviderRequestPayload,
	type OAuthProviderRequestResult,
	oauthCallbackListenResultSchema,
	oauthProviderRequestResultSchema,
} from "@bound/shared";
import {
	type AntigravityOAuthDeps,
	type CaptureHostInfo,
	createOAuthCallbackCaptureHost,
	type OAuthCallbackCaptureHost,
	type OAuthCallbackRelay,
	type OAuthProviderRelay,
} from "@bound/web";

export interface OAuthProvidersWiringOptions {
	/** Live getter: SIGHUP reassigns `appContext.config.modelBackends` in place. */
	getModelBackends: () => Pick<ModelBackendsConfig, "backends">;
	modelRouter: Pick<ModelRouter, "listAllBackendIds" | "tryGetBackend">;
	configDir: string;
	/**
	 * Rebuild the router from the current model_backends config. Used when the
	 * signed-in backend has no live instance (it had no tokens at boot, so its
	 * construction failed and it was never registered).
	 */
	reloadModelBackends?: () => Promise<void>;
	callbackRelay?: OAuthCallbackRelay;
	/** Cross-host login (#448); see {@link createOAuthCallbackRelayWiring}. */
	providerRelay?: OAuthProviderRelay;
	localHost?: CaptureHostInfo;
	/**
	 * Antigravity sign-in (R-ET67–R-ET69), keyed by backend id `antigravity`.
	 * Its `leaderSiteId` names the Antigravity leader every sign-in action runs on.
	 */
	antigravity?: AntigravityOAuthDeps;
}

export interface OAuthProvidersWiring {
	listBackends: () => Array<{ id: string; provider: string; tokenStorePath?: string }>;
	onTokensSaved: (backendId: string) => Promise<boolean>;
	/** Spoke-relayed callback capture; see {@link createOAuthCallbackRelayWiring}. */
	callbackRelay?: OAuthCallbackRelay;
	/** Cross-host login against peers' declared backends (#448). */
	providerRelay?: OAuthProviderRelay;
	localHost?: CaptureHostInfo;
	antigravity?: AntigravityOAuthDeps;
}

/**
 * Router ids owned by declared backend `id`: the id itself (concrete backend
 * or namespace placeholder) plus namespace expansions `${id}-<model>`, minus
 * any expansion a longer declared id claims (`ns` vs `ns-2`).
 */
export function routerIdsForBackend(
	id: string,
	routerIds: string[],
	declaredIds: string[],
): string[] {
	const longer = declaredIds.filter((d) => d !== id && d.startsWith(`${id}-`));
	return routerIds.filter((rid) => {
		if (rid === id) return true;
		if (!rid.startsWith(`${id}-`)) return false;
		return !longer.some((d) => rid === d || rid.startsWith(`${d}-`));
	});
}

export function createOAuthProvidersWiring(
	opts: OAuthProvidersWiringOptions,
): OAuthProvidersWiring {
	return {
		...(opts.callbackRelay && { callbackRelay: opts.callbackRelay }),
		...(opts.providerRelay && { providerRelay: opts.providerRelay }),
		...(opts.localHost && { localHost: opts.localHost }),
		...(opts.antigravity && { antigravity: opts.antigravity }),
		listBackends: () =>
			opts.getModelBackends().backends.map((b) => ({
				id: b.id,
				provider: b.provider,
				...((b.provider === "chatgpt-oauth" || b.provider === "github-copilot") && {
					tokenStorePath: resolveTokenStorePath(opts.configDir, b.provider, b.token_store_path),
				}),
			})),
		onTokensSaved: async (backendId) => {
			const declared = opts.getModelBackends().backends.map((b) => b.id);
			const ids = routerIdsForBackend(backendId, opts.modelRouter.listAllBackendIds(), declared);
			// Every instance over one store shares one token manager, so one
			// refreshAuth() reaches them all; a second call would rotate again.
			for (const id of ids) {
				const backend = opts.modelRouter.tryGetBackend(id);
				if (backend?.refreshAuth) return backend.refreshAuth();
			}
			if (!opts.reloadModelBackends) return false;
			await opts.reloadModelBackends();
			return true;
		},
	};
}

/** Bound on one `oauth_callback_listen` round trip. */
const CALLBACK_LISTEN_TIMEOUT_MS = 15_000;
/**
 * Bound on one `oauth_provider_request` round trip. A `start` can include the
 * owner's own `oauth_callback_listen` hop and a device-code request to GitHub.
 */
const PROVIDER_REQUEST_TIMEOUT_MS = 30_000;
/**
 * Bound on a forwarded Antigravity `start` or `complete` (R-ET67). The leader
 * answers `start` after a guest boot, a memory wait of up to 60 s and a 30 s
 * URL wait, and `complete` after up to 120 s of `agy login` plus 120 s of
 * `agy login --status`, so the requester must outwait both.
 */
const ANTIGRAVITY_PROVIDER_REQUEST_TIMEOUT_MS = 270_000;

function providerRequestTimeoutMs(payload: OAuthProviderRequestPayload): number {
	if (payload.action === "list") return PROVIDER_LIST_TIMEOUT_MS;
	if (
		payload.backend_id === "antigravity" &&
		(payload.action === "start" || payload.action === "complete")
	) {
		return ANTIGRAVITY_PROVIDER_REQUEST_TIMEOUT_MS;
	}
	return PROVIDER_REQUEST_TIMEOUT_MS;
}
/** A `list` fans out to every peer on each panel load, so it fails faster. */
const PROVIDER_LIST_TIMEOUT_MS = 10_000;
/** Matches the relay router's liveness threshold (spec R-RT8). */
const CAPTURE_HOST_LIVENESS_MS = 5 * 60_000;

export interface OAuthCallbackRelayWiringOptions {
	db: Database;
	siteId: string;
	optionalConfig: AppContext["optionalConfig"];
	/** Wall clock for host liveness. Injectable for tests. */
	now?: () => number;
	/** Relay request routing. Injectable for tests. */
	routeRequest?: typeof routeRelayRequest;
	/** Response awaiter. Injectable for tests. */
	awaitResponse?: typeof awaitPlatformRequestResponse;
	/** Capture-host listener factory. Injectable for tests. */
	captureHost?: OAuthCallbackCaptureHost;
}

export interface OAuthCallbackRelayWiring {
	/** The session-owner side, handed to the web OAuth providers route. */
	relay: OAuthCallbackRelay;
	/** Both relay kinds' consumer, handed to `relayProcessor.setOAuthCallbackConsumer`. */
	consumer: OAuthCallbackConsumer;
	/** The requester side of cross-host model provider login (#448). */
	providerRelay: OAuthProviderRelay;
	/** The owner side, handed to `relayProcessor.setOAuthProviderRequestConsumer`. */
	providerConsumer: OAuthProviderRequestConsumer;
	/** Release this host's capture listener (shutdown). */
	stop: () => void;
}

/**
 * Spoke-relayed ChatGPT OAuth callback capture (#329). The session owner (the
 * host serving the web UI) asks a peer to bind 127.0.0.1:1455 over
 * `oauth_callback_listen`; the peer relays the caught callback back over
 * `oauth_callback_deliver`. Both kinds ride the handshake-authenticated durable
 * work spool, so a capture host can only deliver to the owner that asked it
 * and the owner matches the delivering peer, the session, and the state.
 */
export function createOAuthCallbackRelayWiring(
	opts: OAuthCallbackRelayWiringOptions,
): OAuthCallbackRelayWiring {
	const now = opts.now ?? Date.now;
	const route = opts.routeRequest ?? routeRelayRequest;
	const awaitResponse = opts.awaitResponse ?? awaitPlatformRequestResponse;
	let deliverHandler:
		((payload: OAuthCallbackDeliverPayload, sourceSiteId: string) => Promise<void>) | null = null;
	let providerHandler:
		((payload: OAuthProviderRequestPayload) => Promise<OAuthProviderRequestResult>) | null = null;

	const sendRequest = (
		targetSiteId: string,
		kind: "oauth_callback_listen" | "oauth_callback_deliver" | "oauth_provider_request",
		payload: OAuthCallbackListenPayload | OAuthCallbackDeliverPayload | OAuthProviderRequestPayload,
		timeoutMs: number = CALLBACK_LISTEN_TIMEOUT_MS,
	): string => {
		const routed = route(opts.db, {
			targetSiteId,
			sourceSiteId: opts.siteId,
			kind,
			payload: JSON.stringify(payload),
			timeoutMs,
			topologyRole: resolveTopologyRole(opts.optionalConfig),
		});
		if (routed.path === "error") throw new Error(routed.reason);
		return routed.id;
	};

	const listen = async (
		targetSiteId: string,
		payload: OAuthCallbackListenPayload,
	): Promise<OAuthCallbackListenResult> => {
		const id = sendRequest(targetSiteId, "oauth_callback_listen", payload);
		const raw = await awaitResponse({ db: opts.db, siteId: opts.siteId }, id, {
			deadline: Date.now() + CALLBACK_LISTEN_TIMEOUT_MS,
			targetSiteId,
			pollIntervalMs: 50,
		});
		const parsed = oauthCallbackListenResultSchema.safeParse(raw);
		if (!parsed.success) {
			throw new Error(`Invalid oauth_callback_listen answer from ${targetSiteId}`);
		}
		return parsed.data;
	};

	const providerRequest = async (
		targetSiteId: string,
		payload: OAuthProviderRequestPayload,
	): Promise<OAuthProviderRequestResult> => {
		const timeoutMs = providerRequestTimeoutMs(payload);
		const id = sendRequest(targetSiteId, "oauth_provider_request", payload, timeoutMs);
		const raw = await awaitResponse({ db: opts.db, siteId: opts.siteId }, id, {
			deadline: Date.now() + timeoutMs,
			targetSiteId,
			pollIntervalMs: 50,
		});
		const parsed = oauthProviderRequestResultSchema.safeParse(raw);
		if (!parsed.success) {
			throw new Error(`Invalid oauth_provider_request answer from ${targetSiteId}`);
		}
		return parsed.data;
	};

	const listPeers = (): CaptureHostInfo[] => {
		const cutoff = now() - CAPTURE_HOST_LIVENESS_MS;
		return listWorkSpoolPeersWithLiveness(opts.db, opts.siteId)
			.map((h) => ({ ...h, at: h.online_at ? Date.parse(h.online_at) : Number.NaN }))
			.filter((h) => Number.isFinite(h.at) && h.at >= cutoff)
			.sort((a, b) => b.at - a.at || a.host_name.localeCompare(b.host_name))
			.map((h) => ({ siteId: h.site_id, hostName: h.host_name }));
	};

	const hostName = (siteId: string) =>
		listHostSiteIdAndName(opts.db).find((h) => h.site_id === siteId)?.host_name;

	const captureHost =
		opts.captureHost ??
		createOAuthCallbackCaptureHost({
			sendDeliver: async (targetSiteId, payload) => {
				sendRequest(targetSiteId, "oauth_callback_deliver", payload);
			},
			hostNameFor: hostName,
		});

	return {
		relay: {
			listHosts: listPeers,
			listen: (siteId, payload) => listen(siteId, { action: "start", ...payload }),
			stop: async (siteId, sessionId) => {
				await listen(siteId, { action: "stop", session_id: sessionId });
			},
			onDeliver: (handler) => {
				deliverHandler = handler;
			},
		},
		consumer: {
			listen: (payload, sourceSiteId) => captureHost.listen(payload, sourceSiteId),
			deliver: async (payload, sourceSiteId) => {
				if (!deliverHandler) {
					throw new Error("no OAuth login session consumer is wired on this host");
				}
				await deliverHandler(payload, sourceSiteId);
			},
		},
		providerRelay: {
			listHosts: listPeers,
			request: providerRequest,
			onRequest: (handler) => {
				providerHandler = handler;
			},
		},
		providerConsumer: {
			request: async (payload) => {
				// No web server on this host: nothing declares the login routes.
				if (!providerHandler) {
					return {
						status: 503,
						body: { error: "OAuth provider login is not available on this host" },
					};
				}
				return providerHandler(payload);
			},
		},
		stop: () => captureHost.stopAll(),
	};
}

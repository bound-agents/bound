/**
 * WebSocket sync subsystem: WsTransport (push-on-write changelog replication),
 * WsSyncClient (spoke to hub connection), and pruning loop.
 */

import type { AppContext, VaultKeyRingManager } from "@bound/core";
import {
	publishConnectedPeers,
	readPublishedConnectedPeers,
	reconcileSyncRecoveryLocalState,
	setChangelogEventBus,
	setDurableWorkEventBus,
} from "@bound/core";
import { formatError, wsSchema } from "@bound/shared";
import type {
	KeyManager,
	WsSyncClient as WsSyncClientType,
	WsTransport as WsTransportType,
} from "@bound/sync";
import { findKeyringHubSiteId } from "./relay.js";

export interface SyncResult {
	pruningHandle: { stop: () => void } | null;
	wsTransport: WsTransportType | undefined;
	wsClient: WsSyncClientType | null;
}

/** Replicated credential store hooks threaded into WsTransport (#493). */
export interface SyncCredentialOptions {
	/** Local vault key ring; every authenticated peer link exchanges VAULT_KEY_SYNC (R-CS9). */
	vaultKeyRing?: VaultKeyRingManager | null;
	/** One call per newly observed conflicting `key_id` (R-CS10). */
	onVaultKeyConflict?: (keyId: string, peerSiteId: string) => void;
	enableRecoveryVerifier?: boolean;
}

export async function initSync(
	appContext: AppContext,
	keypair: { privateKey: CryptoKey; siteId: string },
	keyManager: KeyManager | undefined,
	reseed?: boolean,
	credentials: SyncCredentialOptions = {},
): Promise<SyncResult> {
	let wsTransport: WsTransportType | undefined;
	let wsClient: WsSyncClientType | null = null;

	appContext.logger.info("Initializing sync...");
	try {
		const keyring = appContext.optionalConfig.keyring;
		const sync = appContext.optionalConfig.sync;
		// Invalid configuration is not evidence that the operator removed a peer or hub.
		const hubSiteId =
			(keyring && !keyring.ok) || (sync && !sync.ok)
				? undefined
				: keyring?.ok && sync?.ok && sync.value.hub
					? (findKeyringHubSiteId(keyring.value, new URL(sync.value.hub).toString()) ?? null)
					: null;
		reconcileSyncRecoveryLocalState(
			appContext.db,
			keyring?.ok
				? new Set(Object.keys(keyring.value.hosts))
				: keyring === undefined
					? new Set()
					: undefined,
			hubSiteId,
		);
	} catch {
		appContext.logger.warn("[sync] Could not reconcile host-local recovery state");
	}
	const syncResult = appContext.optionalConfig.sync;
	if (syncResult?.ok) {
		const syncConfig = syncResult.value;
		try {
			const { WsSyncClient, WsTransport: WT } = await import("@bound/sync");
			const keyringResult = appContext.optionalConfig.keyring;
			const keyring = keyringResult?.ok ? keyringResult.value : { hosts: {} };

			// Initialize WsTransport if keyring has peers
			const hasKeyringPeers = Object.keys(keyring.hosts).length > 0;
			if (hasKeyringPeers && keyManager) {
				const verifyRecovery =
					!syncConfig.hub && credentials.enableRecoveryVerifier
						? (await import("@bound/sync/src/recovery-verification")).verifyRecoveryState
						: undefined;
				wsTransport = new WT({
					db: appContext.db,
					siteId: appContext.siteId,
					eventBus: appContext.eventBus,
					logger: appContext.logger,
					isHub: !syncConfig.hub, // Hub if no hub URL configured, spoke if hub URL configured
					verifyRecovery,
					recoveryPages: credentials.enableRecoveryVerifier,
					...(credentials.vaultKeyRing && { vaultKeyRing: credentials.vaultKeyRing }),
					...(credentials.onVaultKeyConflict && {
						onVaultKeyConflict: credentials.onVaultKeyConflict,
					}),
					// The hub publishes its connected peers so every host can tell a connected
					// host whose heartbeat is behind in the changelog from an offline one (#1042).
					...(!syncConfig.hub && {
						onConnectedPeersChange: (horizons: Record<string, number>, nowMs: number) =>
							publishConnectedPeers(appContext.db, appContext.siteId, horizons, nowMs),
						previouslyConnectedPeers: () =>
							readPublishedConnectedPeers(appContext.db, appContext.siteId),
					}),
				});
				// Enable push-on-write for the changelog and the durable-work spool.
				setChangelogEventBus(appContext.eventBus);
				setDurableWorkEventBus(appContext.eventBus);
				wsTransport.start();
				appContext.logger.info("[sync] WsTransport started");
			}

			// AC2.7: Create WsSyncClient for spoke mode (hub_url configured)
			if (syncConfig.hub && keyManager) {
				try {
					const hubUrl = new URL(syncConfig.hub).toString();
					const hubSiteId = findKeyringHubSiteId(keyring, hubUrl);

					if (!hubSiteId) {
						appContext.logger.warn(
							"[sync] Hub URL in sync config not found in keyring, cannot create WS client",
						);
					} else {
						const wsConfig = wsSchema.parse(syncConfig.ws ?? {});
						const reconnectMaxInterval = wsConfig.reconnect_max_interval;
						const backpressureLimit = wsConfig.backpressure_limit;
						const backfillIntervalSeconds = wsConfig.backfill_interval;
						const receiveTimeoutMs = wsConfig.receive_timeout_ms;
						const handshakeTimeoutMs = wsConfig.handshake_timeout_ms;
						const partialWedgeThreshold = wsConfig.partial_wedge_threshold;

						const wsClientInstance = new WsSyncClient({
							hubUrl,
							privateKey: keypair.privateKey,
							siteId: appContext.siteId,
							keyManager,
							hubSiteId,
							wsTransport,
							logger: appContext.logger,
							reconnectMaxInterval,
							backpressureLimit,
							backfillIntervalSeconds,
							receiveTimeoutMs,
							handshakeTimeoutMs,
							...(partialWedgeThreshold !== undefined && { partialWedgeThreshold }),
							// Surfaces handshake failures on sync_state.sync_errors so clusterinfo
							// and the web UI stop reporting a clean mesh over a dark link.
							db: appContext.db,
							reseed,
							recoveryPages: credentials.enableRecoveryVerifier,
							verifyRecovery: credentials.enableRecoveryVerifier
								? (await import("@bound/sync/src/recovery-verification")).verifyRecoveryState
								: undefined,
						});

						await wsClientInstance.connect();
						wsClient = wsClientInstance;
						appContext.logger.info("[sync] WebSocket client connected to hub");
					}
				} catch (error) {
					appContext.logger.warn(`[sync] Failed to create WS client: ${formatError(error)}`);
				}
			}
		} catch (error) {
			appContext.logger.warn(`[sync] Failed to start: ${formatError(error)}`);
		}
	} else {
		appContext.logger.info("[sync] Not configured");
	}

	// Change-log pruning runs in both single-host and multi-host modes.
	let pruningHandle: { stop: () => void } | null = null;
	try {
		const { startPruningLoop } = await import("@bound/sync");
		// #1039: freelist reclamation runs in bounded background passes owned by the
		// pruning loop, so startup never waits for it.
		pruningHandle = startPruningLoop(appContext.db, 300_000, appContext.logger);
		appContext.logger.info("[sync] Change-log pruning started (5m interval)");
	} catch (error) {
		appContext.logger.warn(`[sync] Failed to start pruning: ${formatError(error)}`);
	}

	return { pruningHandle, wsTransport, wsClient };
}

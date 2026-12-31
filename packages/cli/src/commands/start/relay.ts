/** Relay subsystem: relay processor, KeyManager, and hub site ID resolution. */

import type { MCPClient } from "@bound/agent";
import { RelayProcessor, reconcileWaitersOnBoot } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { resolveRelayConfig } from "@bound/core";
import type { ModelRouter } from "@bound/llm";
import type { ClusterFsResult } from "@bound/sandbox";
import { DEFAULT_CRYPTO_SUITE, type KeyringConfig } from "@bound/shared";
import type { HostKeypair, KeyManager } from "@bound/sync";

/** Host keypair shape returned by loadSuiteKeypair from @bound/sync. */
export type Keypair = Pick<HostKeypair, "publicKey" | "privateKey" | "siteId"> &
	Partial<Pick<HostKeypair, "algorithm" | "publicKeySpki">>;

/**
 * The keyring site id whose URL is the configured hub. Read from the keyring,
 * not `sync_state`: a spoke needs the hub's id to open its first connection,
 * before any sync_state row exists. Entries without a URL are inbound-only and
 * never match.
 */
export function findKeyringHubSiteId(keyring: KeyringConfig, hub: string): string | undefined {
	const normalize = (url: string): string | undefined => {
		try {
			return new URL(url).toString();
		} catch {
			return undefined;
		}
	};
	const hubUrl = normalize(hub);
	if (!hubUrl) return undefined;
	for (const [siteId, entry] of Object.entries(keyring.hosts ?? {})) {
		if (entry.url !== undefined && normalize(entry.url) === hubUrl) return siteId;
	}
	return undefined;
}

export interface RelayResult {
	relayProcessor: RelayProcessor;
	relayProcessorHandle: { stop: () => void };
	keyManager: KeyManager | undefined;
	hubSiteId: string | undefined;
	keyring: KeyringConfig | undefined;
}

export async function initRelay(
	appContext: AppContext,
	keypair: Keypair,
	mcpClientsMap: Map<string, MCPClient>,
	modelRouter: ModelRouter | null,
	clusterFsObj: ClusterFsResult | null,
	confirmGates: Map<string, string[]> = new Map(),
): Promise<RelayResult> {
	appContext.logger.info("Initializing relay processor...");

	const keyringResult = appContext.optionalConfig.keyring;
	const keyring = keyringResult?.ok ? keyringResult.value : undefined;

	if (!keyring) {
		appContext.logger.info("[relay] No keyring configured, relay processor disabled");
	}

	const syncConfigResult = appContext.optionalConfig.sync;
	const syncConfig = syncConfigResult?.ok ? syncConfigResult.value : undefined;
	const relayConfig = resolveRelayConfig(syncConfig);
	// In single-host mode (no keyring), trust only self; in multi-host, trust all keyring peers.
	const relayProcessor = new RelayProcessor(
		appContext.db,
		appContext.siteId,
		mcpClientsMap,
		modelRouter ?? null,
		appContext.logger,
		appContext.eventBus,
		appContext,
		relayConfig,
	);
	relayProcessor.setMcpConfirmationGates(confirmGates);

	// Wire the virtual filesystem reader so discord_send_message can read files
	// created by bash commands in the sandbox.
	if (clusterFsObj) {
		relayProcessor.setFileReader(async (path: string): Promise<Uint8Array> => {
			const content = await clusterFsObj.fs.readFile(path);
			return new TextEncoder().encode(content);
		});
	}

	const relayProcessorHandle = relayProcessor.start();
	appContext.logger.info("[relay] Relay processor started");

	// MCP OAuth settle-and-wake (R-MO16/R-MO16b). When a challenge row reaches a
	// terminal status via the sync change event, wake every local thread waiting
	// on it; a boot-time reconciliation sweep catches challenges that resolved
	// while this requester was down. The wake rides routeNotificationWakeup, so a
	// thread whose live session is on another host wakes there (no #91 detached
	// loop). topologyRole is left undefined here (resolved per-wake by the router).
	appContext.eventBus.on("changelog:written", (entry) => {
		if (entry.tableName !== "mcp_auth_challenges") return;
		// The change event does not carry the row id, so sweep every unconsumed
		// waiter whose challenge is now terminal — cheap (indexed, requester-local)
		// and idempotent via the notification fence.
		try {
			reconcileWaitersOnBoot(appContext.db, appContext.eventBus, appContext.siteId);
		} catch (err) {
			appContext.logger.warn("[mcp-oauth] wake sweep on challenge sync failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	});
	// Boot-time reconciliation (R-MO16b): a requester restart during the consent
	// window loses no wake.
	try {
		const woken = reconcileWaitersOnBoot(appContext.db, appContext.eventBus, appContext.siteId);
		if (woken > 0) {
			appContext.logger.info("[mcp-oauth] boot reconciliation woke waiting threads", { woken });
		}
	} catch (err) {
		appContext.logger.warn("[mcp-oauth] boot waiter reconciliation failed", {
			error: err instanceof Error ? err.message : String(err),
		});
	}

	const hubSiteId =
		syncConfig?.hub && keyring ? findKeyringHubSiteId(keyring, syncConfig.hub) : undefined;

	// KeyManager for the encrypted sync middleware
	let keyManager: KeyManager | undefined;
	if (keyringResult?.ok) {
		const kr = keyringResult.value;
		const hasKeyringPeers = Object.keys(kr.hosts).length > 0;
		if (hasKeyringPeers) {
			try {
				const { KeyManager: KM } = await import("@bound/sync");
				const cryptoSuite = syncConfig?.crypto_suite ?? DEFAULT_CRYPTO_SUITE;
				keyManager = new KM(keypair, appContext.siteId, cryptoSuite);
				await keyManager.init(kr);
				appContext.logger.info(
					`Encryption initialized (${cryptoSuite}): ${Object.keys(kr.hosts).length} peers, local fingerprint ${keyManager.getLocalFingerprint()}`,
				);
			} catch (err) {
				// R-SE19: Key derivation failure is FATAL
				appContext.logger.error(
					"FATAL: Failed to initialize encryption key manager. Sync encryption requires valid host and keyring keys for the booted crypto suite.",
					{
						error: err instanceof Error ? err.message : String(err),
					},
				);
				// R-SE19: key derivation failure is fatal. Throw instead of
				// process.exit so startNode (and the in-process boot tests) surface it
				// as a catchable error rather than killing the host process; runStart's
				// top-level catch exits non-zero.
				throw new Error(
					`FATAL: Failed to initialize encryption key manager: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	// Check for plaintext logging debug mode
	if (process.env.BOUND_LOG_SYNC_PLAINTEXT === "1") {
		appContext.logger.warn(
			"BOUND_LOG_SYNC_PLAINTEXT=1 is set. Decrypted sync request bodies will be logged. " +
				"This should only be used for debugging and NEVER in production.",
		);
	}

	return {
		relayProcessor,
		relayProcessorHandle,
		keyManager,
		hubSiteId,
		keyring,
	};
}

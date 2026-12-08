/**
 * Replicated credential store startup wiring (#493,
 * docs/design/specs/2026-12-07-replicated-credential-store.md): opens the vault
 * key ring before any listener starts (R-CS8, R-CS9, R-CS31), raises one
 * deduplicated advisory per conflicting key id (R-CS10), and builds the
 * `CredentialService` the relay processor and web routes share.
 */

import { join } from "node:path";
import { CredentialService, createAdvisory, resolveTopologyRole } from "@bound/agent";
import {
	type AppContext,
	countLiveCredentials,
	findLiveAdvisoryByTitle,
	migrateWebhookSecrets,
	VaultKeyRingManager,
	type VaultKeyRingRole,
} from "@bound/core";

/** File name of the vault key ring inside the data dir (R-CS3). */
const VAULT_KEY_FILE = "vault.key";

/** hub | standalone | spoke, from `sync.hub` (a spoke is any host configured with a hub). */
function resolveVaultKeyRingRole(appContext: Pick<AppContext, "optionalConfig">): VaultKeyRingRole {
	const role = resolveTopologyRole(appContext.optionalConfig);
	if (role === "spoke") return "spoke";
	return role === "hub" ? "hub" : "standalone";
}

/**
 * Open `<data_dir>/vault.key` (R-CS8, R-CS9, R-CS31). Throws — failing startup
 * closed — on a corrupted file, or on a missing file while live credentials
 * exist on a hub/standalone host. A spoke without a file starts with an empty
 * in-memory ring and waits for `VAULT_KEY_SYNC`.
 */
export function openVaultKeyRing(
	appContext: Pick<AppContext, "db" | "optionalConfig" | "logger">,
	dataDir: string,
): VaultKeyRingManager {
	const role = resolveVaultKeyRingRole(appContext);
	const manager = VaultKeyRingManager.open({
		path: join(dataDir, VAULT_KEY_FILE),
		role,
		liveCredentialCount: countLiveCredentials(appContext.db),
	});
	const active = manager.activeSealingKey();
	appContext.logger.info("[credentials] vault key ring loaded", {
		role,
		keys: Object.keys(manager.ring.keys).length,
		activeKeyId: active?.keyId ?? null,
	});
	return manager;
}

/** Advisory title for a conflicting vault key (one per key id, R-CS10). */
function vaultKeyConflictTitle(keyId: string): string {
	return `Vault key conflict: ${keyId}`;
}

/**
 * Build the `onVaultKeyConflict` callback: logs an ERROR and raises one
 * operator advisory per conflicting `key_id`, deduplicated against any live
 * advisory with the same title. Names the key id and peer only, never key bytes.
 */
export function createVaultKeyConflictHandler(
	appContext: Pick<AppContext, "db" | "siteId" | "logger" | "eventBus">,
): (keyId: string, peerSiteId: string) => void {
	return (keyId, peerSiteId) => {
		appContext.logger.error("[credentials] conflicting vault key bytes for key_id", {
			keyId,
			peerSiteId,
		});
		const title = vaultKeyConflictTitle(keyId);
		try {
			if (findLiveAdvisoryByTitle(appContext.db, title)) return;
			createAdvisory(
				appContext.db,
				{
					type: "general",
					status: "proposed",
					title,
					detail: `Peer ${peerSiteId} holds active vault key ${keyId} with different key bytes than this host. The key was excluded from the ring merge; credentials sealed under it on either side may not decrypt cluster-wide.`,
					action:
						"Rotate the vault key (boundctl credential rotate-key) on one host, re-seal credentials, then prune the conflicting key.",
					impact: "Credentials sealed under the conflicting key may fail to decrypt on some hosts.",
					evidence: null,
				},
				appContext.siteId,
				null,
				appContext.eventBus,
			);
		} catch (error) {
			appContext.logger.warn("[credentials] failed to raise vault key conflict advisory", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
}

/** Cadence of the plaintext `webhooks.secret` migration sweep (R-CS25). */
const WEBHOOK_SECRET_SWEEP_MS = 60_000;

/**
 * Seal plaintext `webhooks.secret` rows into `credentials` (R-CS25) once at
 * startup and then every {@link WEBHOOK_SECRET_SWEEP_MS}. A host without an
 * active sealing key (a spoke awaiting `VAULT_KEY_SYNC`) skips each pass; a
 * failing pass logs and retries on the next tick.
 */
export function startWebhookSecretMigrationSweep(
	appContext: Pick<AppContext, "db" | "siteId" | "logger">,
	vaultKeyRing: Pick<VaultKeyRingManager, "activeSealingKey">,
	intervalMs: number = WEBHOOK_SECRET_SWEEP_MS,
): { runOnce: () => number; stop: () => void } {
	const runOnce = (): number => {
		try {
			const migrated = migrateWebhookSecrets(
				appContext.db,
				appContext.siteId,
				vaultKeyRing.activeSealingKey(),
			);
			if (migrated > 0) {
				appContext.logger.info("[credentials] sealed plaintext webhook secrets", { migrated });
			}
			return migrated;
		} catch (error) {
			appContext.logger.warn("[credentials] webhook secret migration failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return 0;
		}
	};
	runOnce();
	const timer = setInterval(runOnce, intervalMs);
	timer.unref?.();
	return { runOnce, stop: () => clearInterval(timer) };
}

/** The parts of WsTransport the credential service reads late-bound. */
export interface CredentialTransport {
	isCredentialsCatchUpComplete(peerSiteId?: string): boolean;
	broadcastVaultKeySync(): number;
}

/**
 * Construct the shared `CredentialService`. `transport` is read per call: the
 * WsTransport is created in the sync phase, after the web server and relay
 * processor are wired, so until it exists a spoke reports catch-up incomplete
 * (fail closed, R-CS9) and gossip is a no-op.
 *
 * Relay dispatch uses the service's default sender, which routes a durable-work
 * `credential_refresh` / `credential_mutate` request and awaits
 * `response:<requestId>` — the same path `createRouteHealthRelay` uses.
 */
export function createCredentialService(
	appContext: Pick<AppContext, "db" | "siteId" | "logger" | "eventBus" | "optionalConfig">,
	vaultKeyRing: VaultKeyRingManager,
	transport: () => CredentialTransport | undefined,
	hubSiteId?: string,
): CredentialService {
	const topologyRole = resolveTopologyRole(appContext.optionalConfig);
	const isHub = topologyRole !== "spoke";
	return new CredentialService({
		db: appContext.db,
		siteId: appContext.siteId,
		logger: appContext.logger,
		eventBus: appContext.eventBus,
		vaultKeyRing,
		isHub,
		// A spoke's hub is the keyring peer at `sync.hub`; the hub/standalone
		// default resolves to this host or `cluster_config.cluster_hub`.
		...(!isHub && hubSiteId && { hubSiteId: () => hubSiteId }),
		isCatchUpComplete: () => transport()?.isCredentialsCatchUpComplete() ?? isHub,
		broadcastVaultKeySync: () => {
			transport()?.broadcastVaultKeySync();
		},
		...(topologyRole && { topologyRole }),
	});
}

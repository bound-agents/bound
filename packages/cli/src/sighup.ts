import { loadModelBackendsConfig } from "@bound/agent";
import type { AppContext, OptionalConfigMap } from "@bound/core";
import { collectConfigWarnings, loadOptionalConfigs } from "@bound/core";
import {
	DEFAULT_CRYPTO_SUITE,
	type KeyringConfig,
	type Logger,
	type McpConfig,
	type ModelBackendsConfig,
	type SyncConfig,
	type WsConfig,
} from "@bound/shared";
import type { KeyManager } from "@bound/sync";

interface SighupHandlerConfig {
	appContext: AppContext;
	configDir: string;
	keyManager?: KeyManager;
	logger: Logger;
	/**
	 * Callback invoked when the MCP config changes during a reload.
	 * Receives the old and new configs so the caller can run reloadMcpServers().
	 */
	onMcpConfigChanged?: (oldConfig: McpConfig, newConfig: McpConfig) => Promise<void>;
	/**
	 * Callback invoked when the WS config changes during a reload.
	 * Allows the caller to update WsSyncClient and WS server config.
	 * idle_timeout changes take effect on next connection only.
	 */
	onWsConfigChanged?: (newWsConfig: WsConfig | undefined) => Promise<void>;
	/**
	 * Callback invoked when network.json changes during a reload, after
	 * appContext.optionalConfig.network holds the new value. The composition
	 * root re-applies the bms_bash guest's network jail policy from it. Unlike
	 * every other section, a network section that fails validation replaces the
	 * previous value with the failed result and fires this, so the guest fails
	 * closed to a jail instead of keeping host network access.
	 */
	onNetworkConfigChanged?: () => Promise<void>;
	/**
	 * Callback invoked when the selected model backends config changes during a reload.
	 * Allows the caller to rebuild the ModelRouter in place (see
	 * ModelRouter.reload) and refresh anything that captured derived state
	 * (hosts.models advertisement, commandContext.modelRouter, etc.).
	 *
	 * Parse failures are non-fatal: the previous modelBackends value is
	 * retained on appContext.config and this callback is NOT invoked.
	 */
	onModelBackendsChanged?: (
		oldConfig: ModelBackendsConfig,
		newConfig: ModelBackendsConfig,
	) => Promise<void>;
	/**
	 * Callback invoked when keyring.json changes during a reload, after
	 * KeyManager has been updated. Receives the new keyring so callers can
	 * refresh any derived state (e.g. relay processor's trusted site-ID set)
	 * that was baked in at construction time.
	 */
	onKeyringChanged?: (newKeyring: KeyringConfig) => void;
	/**
	 * Resolve the candidate pre-shared key set, including the spoke's host.psk.
	 * Invoked on every reload, even when the config files have not changed.
	 */
	loadPsks?: (pskConfig: OptionalConfigMap["psk"]) => ReadonlyMap<string, Uint8Array>;
	/** Discard affected sessions after both the keyring and PSKs are installed. */
	onPeerCredentialsChanged?: (siteIds: string[], changedPsks: string[]) => void;
	/**
	 * Called once at the start of every reload, before any config file is read,
	 * regardless of what (if anything) changed. The composition root uses this
	 * to invalidate process-global caches that a reload should refresh — today,
	 * the AWS shared-config credential cache (a new/edited `~/.aws` profile is
	 * invisible to a running process until the smithy ini cache is busted). Kept
	 * generic here so the reload mechanism stays free of provider specifics.
	 */
	onReloadStart?: () => void;
	// For testing: inject a delay into the reload work to allow true concurrency testing
	delayMs?: number;
}

let reloadInProgress = false;

/**
 * Reload all optional configs and update appContext in place.
 * Bad config files are non-fatal — errors are logged and previous values kept,
 * except `network`, which stores the failed result so the guest fails closed.
 * KeyManager is reloaded only when keyring config actually changed.
 * Concurrent reloads are prevented by reloadInProgress flag (AC12.6).
 */
export async function reloadConfigs(config: SighupHandlerConfig): Promise<void> {
	const {
		appContext,
		configDir,
		keyManager,
		onMcpConfigChanged,
		onWsConfigChanged,
		onNetworkConfigChanged,
		onModelBackendsChanged,
		onKeyringChanged,
		loadPsks,
		onPeerCredentialsChanged,
		onReloadStart,
		logger,
		delayMs,
	} = config;

	// Yield control to allow concurrent calls to be scheduled.
	// Use setTimeout to ensure the check happens in the next event loop tick.
	await new Promise((resolve) => setTimeout(resolve, 0));

	if (reloadInProgress) {
		logger.warn("Config reload already in progress, skipping");
		return;
	}

	reloadInProgress = true;
	logger.info("Reloading optional configs...");

	// Fire before any config file is read so process-global caches are
	// invalidated regardless of what changed (e.g. the AWS shared-config
	// credential cache — a SIGHUP should pick up an edited ~/.aws profile).
	try {
		onReloadStart?.();
	} catch (err) {
		logger.warn("onReloadStart hook threw; continuing reload", {
			error: err instanceof Error ? err.message : String(err),
		});
	}

	try {
		// Yield to allow concurrent calls a chance to check reloadInProgress before we finish
		await Promise.resolve();

		// For testing: inject optional delay to force true concurrency
		if (delayMs) {
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}

		const newOptionalConfigs = await loadOptionalConfigs(configDir);
		// Sections resolve per file: config.{js,json} first, legacy files as a
		// deprecated fallback. Re-announce shadowed/deprecated files on reload.
		for (const warning of await collectConfigWarnings(configDir)) {
			logger.warn(warning);
		}

		// Capture old MCP and sync configs before they get overwritten
		const oldMcpResult = appContext.optionalConfig.mcp;
		const oldMcpConfig: McpConfig | null = oldMcpResult?.ok ? oldMcpResult.value : null;
		const oldSyncResult = appContext.optionalConfig.sync;
		const oldSyncConfig = oldSyncResult?.ok ? oldSyncResult.value : null;

		// Track what changed for logging
		const changes: string[] = [];
		const errors: string[] = [];

		// Update each optional config in appContext
		for (const key of Object.keys(newOptionalConfigs) as Array<keyof OptionalConfigMap>) {
			const newResult = newOptionalConfigs[key];
			if (!newResult) continue;

			if (!newResult.ok) {
				errors.push(key);
				logger.error(`Failed to reload ${key} config`, {
					error: newResult.error,
				});
				if (key === "network") {
					// Fail closed: keeping a previous jail-off value would leave the
					// guest on host network after a reload onto a rejected section.
					// Store the failed result so the network policy resolves to deny.
					const previous = appContext.optionalConfig.network;
					(appContext.optionalConfig as Record<string, typeof newResult>)[key] = newResult;
					if (previous?.ok !== false) changes.push(key);
				}
				// Every other section: non-fatal, keep previous value (AC12.5)
				continue;
			}

			// Publish these together only after validating the sync credentials.
			if (keyManager && (key === "keyring" || key === "psk")) continue;

			// crypto_suite is latched at boot: keep the booted suite and warn.
			if (key === "sync") {
				const bootSuite = oldSyncConfig?.crypto_suite ?? DEFAULT_CRYPTO_SUITE;
				const syncValue = newResult.value as SyncConfig;
				if (syncValue.crypto_suite !== bootSuite) {
					logger.warn(
						"sync.crypto_suite changed on reload; ignoring until restart (crypto suite is fixed at boot)",
						{ booted: bootSuite, requested: syncValue.crypto_suite },
					);
					(newResult as { value: SyncConfig }).value = { ...syncValue, crypto_suite: bootSuite };
				}
			}

			// Check if config actually changed
			const oldResult = appContext.optionalConfig[key];
			const oldValue = oldResult?.ok ? JSON.stringify(oldResult.value) : null;
			const newValue = JSON.stringify(newResult.value);

			if (oldValue !== newValue) {
				changes.push(key);
				(appContext.optionalConfig as Record<string, typeof newResult>)[key] = newResult;
			}
		}

		// Handle MCP config changes — reconnect servers
		if (onMcpConfigChanged && changes.includes("mcp")) {
			const mcpResult = appContext.optionalConfig.mcp;
			if (mcpResult?.ok) {
				const newConfig = mcpResult.value;
				try {
					await onMcpConfigChanged(oldMcpConfig ?? { servers: [] }, newConfig);
				} catch (err) {
					errors.push("mcp");
					logger.error("MCP reload failed", {
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}

		// The JS loader evaluates, schema-validates, and sample-validates pricing
		// before returning a candidate. Do not publish it to appContext until the
		// router callback has accepted the same candidate.
		if (appContext.config?.modelBackends) {
			const oldModelBackends = appContext.config.modelBackends;
			try {
				const newModelBackends = await loadModelBackendsConfig(configDir);
				if (JSON.stringify(oldModelBackends) !== JSON.stringify(newModelBackends)) {
					if (onModelBackendsChanged) {
						await onModelBackendsChanged(oldModelBackends, newModelBackends);
					}
					(appContext.config as { modelBackends: ModelBackendsConfig }).modelBackends =
						newModelBackends;
					changes.push("model_backends");
				}
			} catch (err) {
				errors.push("model_backends");
				logger.error("Failed to reload model_backends config", {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		// Handle network config changes — re-apply the sandbox network jail
		if (onNetworkConfigChanged && changes.includes("network")) {
			try {
				await onNetworkConfigChanged();
			} catch (err) {
				errors.push("network");
				logger.error("Network config reload failed", {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		// Handle WS config changes — update client and server config
		if (onWsConfigChanged && changes.includes("sync")) {
			const syncResult = appContext.optionalConfig.sync;
			if (syncResult?.ok) {
				const newSyncConfig = syncResult.value;
				const newWsConfig = newSyncConfig.ws as WsConfig | undefined;
				const oldWsConfig = oldSyncConfig?.ws as WsConfig | undefined;
				// Only invoke callback if ws config actually changed
				if (JSON.stringify(oldWsConfig) !== JSON.stringify(newWsConfig)) {
					try {
						await onWsConfigChanged(newWsConfig);
					} catch (err) {
						errors.push("sync");
						logger.error("WS config reload failed", {
							error: err instanceof Error ? err.message : String(err),
						});
					}
				}
			}
		}

		// Do not change the active trust set if any reload validation or apply step failed.
		if (keyManager && errors.length === 0) {
			const { keyring, psk } = newOptionalConfigs;
			const previousKeyring = appContext.optionalConfig.keyring;
			const newKeyring = keyring?.ok ? keyring.value : { hosts: {} };
			const keyringChanged =
				JSON.stringify(keyring?.ok ? keyring.value : undefined) !==
				JSON.stringify(previousKeyring?.ok ? previousKeyring.value : undefined);
			let psks: ReadonlyMap<string, Uint8Array> | undefined;
			try {
				psks = loadPsks?.(psk);
			} catch (err) {
				errors.push("psk");
				logger.error("Failed to reload pre-shared keys; keeping previous set", {
					error: err instanceof Error ? err.message : String(err),
				});
			}
			let changedKeys: string[] = [];
			if (errors.length === 0 && keyringChanged) {
				try {
					changedKeys = await keyManager.reloadKeyring(newKeyring);
				} catch (err) {
					errors.push("keyring");
					logger.error("Failed to reload keyring; keeping previous sync credentials", {
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
			if (errors.length === 0) {
				const changedPsks = psks ? keyManager.setPsks(psks) : [];
				appContext.optionalConfig.keyring = keyringChanged ? keyring : previousKeyring;
				appContext.optionalConfig.psk = psk;
				if (keyringChanged) changes.push("keyring");
				if (changedPsks.length > 0) changes.push("psk");
				const affected = [...new Set([...changedKeys, ...changedPsks])];
				if (affected.length > 0) onPeerCredentialsChanged?.(affected, changedPsks);
				if (keyringChanged) onKeyringChanged?.(newKeyring);
			}
		}

		const deferred = keyManager && errors.length > 0 ? ["keyring", "psk"] : [];
		if (deferred.length > 0) {
			logger.warn("Sync credentials were not applied because config reload failed", {
				errors,
				deferred,
			});
		}
		logger.info("Config reload complete", {
			changed: changes,
			errors,
			deferred,
			unchanged: Object.keys(newOptionalConfigs).filter(
				(k) => !changes.includes(k) && !errors.includes(k) && !deferred.includes(k),
			),
		});
	} catch (err) {
		logger.error("Unexpected error during config reload", {
			error: err instanceof Error ? err.message : String(err),
		});
	} finally {
		reloadInProgress = false;
	}
}

/**
 * Register SIGHUP signal handler for config hot-reload.
 * The handler calls reloadConfigs() to reload all optional configs and update KeyManager.
 * Returns a function that removes the listener; node shutdown calls it so a
 * process that boots several nodes (tests) does not accumulate listeners.
 */
export function registerSighupHandler(config: SighupHandlerConfig): () => void {
	const { logger } = config;

	const onSighup = async () => {
		await reloadConfigs(config);
	};
	process.on("SIGHUP", onSighup);

	logger.info("SIGHUP handler registered for config reload");
	return () => {
		process.off("SIGHUP", onSighup);
	};
}

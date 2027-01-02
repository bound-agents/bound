import { collectModelBackendsConfigWarnings, loadModelBackendsConfig } from "@bound/agent";
import type { AppContext, OptionalConfigMap } from "@bound/core";
import {
	clearSyncRecoveryPeer,
	clearSyncRecoveryTransfer,
	collectConfigWarnings,
	loadOptionalConfigs,
} from "@bound/core";
import {
	DEFAULT_CRYPTO_SUITE,
	type KeyringConfig,
	type Logger,
	type McpConfig,
	type ModelBackendsConfig,
	type PlatformsConfig,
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
	 * Callback invoked on every reload whose `platforms` section validates (#900).
	 * Applies `allowed_users` to live connectors and returns the changes that
	 * only take effect on restart, which the reload then reports. Not invoked for
	 * an invalid section: the previous settings stay in force.
	 */
	onPlatformsConfigChanged?: (newConfig: PlatformsConfig) => { restartRequired: string[] };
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
	/**
	 * Started once after every reload has applied its sections, and not
	 * awaited. The composition root re-reads leadership candidacy here
	 * (antigravity spec R-ET59). A rejection is logged.
	 */
	onReloadComplete?: () => Promise<void>;
}

// optionalConfig.mcp is the desired config: merge and OAuth routing read it
// during apply. A rejected callback leaves that desired state unapplied.
const pendingMcpApplies = new WeakMap<AppContext, McpConfig>();
const RELOAD_SHUTDOWN_TIMEOUT_MS = 5_000;

/**
 * Run one full reload of optional configs and update appContext in place.
 * Bad config files are non-fatal — errors are logged and previous values kept,
 * except `network`, which stores the failed result so the guest fails closed.
 * KeyManager is reloaded only when keyring config actually changed.
 */
export async function reloadConfigs(
	config: SighupHandlerConfig,
	signal?: AbortSignal,
): Promise<void> {
	const {
		appContext,
		configDir,
		keyManager,
		onMcpConfigChanged,
		onWsConfigChanged,
		onNetworkConfigChanged,
		onModelBackendsChanged,
		onKeyringChanged,
		onPlatformsConfigChanged,
		loadPsks,
		onPeerCredentialsChanged,
		onReloadStart,
		onReloadComplete,
		logger,
	} = config;

	try {
		logger.info("Reloading optional configs...");

		// Invalidate process-global caches before reading any config files.
		try {
			onReloadStart?.();
		} catch (err) {
			logger.warn("onReloadStart hook threw; continuing reload", {
				error: err instanceof Error ? err.message : String(err),
			});
		}

		const newOptionalConfigs = await loadOptionalConfigs(configDir);
		// Sections resolve per file: config.{js,json} first, legacy files as a
		// deprecated fallback. Re-announce shadowed/deprecated files on reload.
		const warnings = await collectConfigWarnings(configDir);
		if (signal?.aborted) return;
		for (const warning of warnings) logger.warn(warning);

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

		// Reconcile a changed candidate or one whose last apply was rejected.
		if (onMcpConfigChanged && newOptionalConfigs.mcp?.ok) {
			const priorApplied = pendingMcpApplies.get(appContext);
			if (priorApplied || changes.includes("mcp")) {
				const previous = priorApplied ?? oldMcpConfig ?? { servers: [] };
				pendingMcpApplies.set(appContext, previous);
				try {
					await onMcpConfigChanged(previous, newOptionalConfigs.mcp.value);
					pendingMcpApplies.delete(appContext);
				} catch (err) {
					errors.push("mcp");
					logger.error("MCP reload failed", {
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}
		if (signal?.aborted) return;

		// The JS loader evaluates, schema-validates, and sample-validates pricing
		// before returning a candidate. Do not publish it to appContext until the
		// router callback has accepted the same candidate.
		if (appContext.config?.modelBackends) {
			const oldModelBackends = appContext.config.modelBackends;
			try {
				const newModelBackends = await loadModelBackendsConfig(configDir);
				if (signal?.aborted) return;
				for (const warning of collectModelBackendsConfigWarnings(newModelBackends)) {
					logger.warn(warning);
				}
				if (JSON.stringify(oldModelBackends) !== JSON.stringify(newModelBackends)) {
					if (onModelBackendsChanged) {
						await onModelBackendsChanged(oldModelBackends, newModelBackends);
					}
					// A successful rebuild must publish the same config even during shutdown.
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
		if (signal?.aborted) return;

		// Platform connectors apply allowed_users live; everything else they
		// report as restart-only, and the reload says so instead of plain success.
		const restartRequired: string[] = [];
		if (onPlatformsConfigChanged && newOptionalConfigs.platforms?.ok) {
			try {
				const outcome = onPlatformsConfigChanged(newOptionalConfigs.platforms.value);
				restartRequired.push(...outcome.restartRequired.map((field) => `platforms: ${field}`));
			} catch (err) {
				errors.push("platforms");
				logger.error("Platforms config reload failed", {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		if (restartRequired.length > 0) {
			logger.warn("Some config changes were not applied and take effect after a restart", {
				restartRequired,
			});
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
		if (signal?.aborted) return;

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
		if (signal?.aborted) return;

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
			if (signal?.aborted) return;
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
			// Once the keyring has swapped, finish the credential update synchronously
			// before closing sessions, even if shutdown aborted while we awaited it.
			if (errors.length === 0) {
				const changedPsks = psks ? keyManager.setPsks(psks) : [];
				appContext.optionalConfig.keyring = keyringChanged ? keyring : previousKeyring;
				appContext.optionalConfig.psk = psk;
				if (keyringChanged) changes.push("keyring");
				if (changedPsks.length > 0) changes.push("psk");
				const affected = [...new Set([...changedKeys, ...changedPsks])];
				if (affected.length > 0) onPeerCredentialsChanged?.(affected, changedPsks);
				if (keyringChanged) {
					onKeyringChanged?.(newKeyring);
					// Only removal from the installed trust set clears the diagnostic.
					// Rotation, a socket close and cursor cleanup do not retire it.
					for (const siteId of changedKeys) {
						if (Object.hasOwn(newKeyring.hosts, siteId)) continue;
						try {
							appContext.db
								.transaction(() => {
									clearSyncRecoveryPeer(appContext.db, siteId);
									clearSyncRecoveryTransfer(appContext.db, siteId);
								})
								.immediate();
						} catch {
							logger.warn("Could not clear removed peer's recovery verification diagnostic", {
								siteId,
							});
						}
					}
				}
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
			restartRequired,
			unchanged: Object.keys(newOptionalConfigs).filter(
				(k) => !changes.includes(k) && !errors.includes(k) && !deferred.includes(k),
			),
		});
		// Not awaited: a reconcile may wait on a service drain, and the next
		// reload must not queue behind it.
		if (onReloadComplete) {
			void Promise.resolve()
				.then(onReloadComplete)
				.catch((err) => {
					logger.warn("onReloadComplete hook failed", {
						error: err instanceof Error ? err.message : String(err),
					});
				});
		}
	} catch (err) {
		logger.error("Unexpected error during config reload", {
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

/**
 * Register a serial reload drain for this node. Requests during a pass share one
 * pending follow-up. Stopping discards pending work and gives the active pass
 * a bounded grace period before fencing off its remaining steps.
 */
export function registerSighupHandler(
	config: SighupHandlerConfig,
	shutdownTimeoutMs = RELOAD_SHUTDOWN_TIMEOUT_MS,
): () => Promise<void> {
	const { logger } = config;
	let active: Promise<void> | undefined;
	let pending = false;
	let stopped = false;
	const shutdown = new AbortController();
	let stopping: Promise<void> | undefined;

	const onSighup = () => {
		if (stopped) return Promise.resolve();
		if (active && !pending) logger.info("SIGHUP queued a config reload behind the active pass");
		pending = true;
		active ??= Promise.resolve().then(async () => {
			try {
				while (pending && !stopped) {
					pending = false;
					await reloadConfigs(config, shutdown.signal);
				}
			} finally {
				active = undefined;
			}
		});
		return active;
	};
	process.on("SIGHUP", onSighup);

	logger.info("SIGHUP handler registered for config reload");
	return () => {
		if (stopping) return stopping;
		stopped = true;
		if (active && pending) logger.info("Discarding pending SIGHUP config reload on shutdown");
		pending = false;
		process.off("SIGHUP", onSighup);
		const inFlight = active;
		stopping = inFlight
			? waitForReloadShutdown(
					inFlight,
					() => {
						shutdown.abort();
						logger.warn("Timed out waiting for active SIGHUP config reload on shutdown");
					},
					shutdownTimeoutMs,
				)
			: Promise.resolve();
		return stopping;
	};
}

/** A timeout fences later steps; it cannot preempt an operation already awaiting I/O. */
export async function waitForReloadShutdown(
	inFlight: Promise<unknown>,
	onTimeout: () => void,
	timeoutMs = RELOAD_SHUTDOWN_TIMEOUT_MS,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			inFlight,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs);
			}).then(onTimeout),
		]);
	} finally {
		clearTimeout(timer);
	}
}

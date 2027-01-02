import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
	allowlistSchema,
	type CommandRegistryEntry,
	createLogger,
	type Logger,
	type ModelBackendsConfig,
	modelBackendsSchema,
	TypedEventEmitter,
} from "@bound/shared";
import type { OptionalConfigMap, RequiredConfig } from "./config-loader";
import { collectConfigWarnings, loadOptionalConfigs, loadRequiredConfigs } from "./config-loader";
import { createDatabase } from "./database";
import { applyMetricsSchema } from "./metrics-schema";
import { ensureHostMetaSiteId, recordSchemaMigrationFingerprint } from "./repositories/host-meta";
import { applySchema } from "./schema";
import { SCHEMA_MIGRATION_FINGERPRINT } from "./schema-fingerprint";
import { InMemoryTurnStateStore, type TurnStateStore } from "./turn-state-store";

export interface AppContext {
	db: Database;
	config: RequiredConfig;
	optionalConfig: OptionalConfigMap;
	eventBus: TypedEventEmitter;
	logger: Logger;
	siteId: string;
	/**
	 * True when this boot minted the `host_meta.site_id` placeholder (first
	 * boot). Bootstrap then adopts the site id derived from the host key; an
	 * established site id is never replaced.
	 */
	siteIdMinted?: boolean;
	hostName: string;
	/**
	 * Keyed by threadId. Outlives MainAgentLoop instances so warm-path cache
	 * reuse survives client-tool defer/wakeup cycles; its TTL stays shorter
	 * than the upstream prompt-cache TTL.
	 */
	turnStateStore: TurnStateStore;
	/** MCP commands registered at startup and replaced on hot-reload. */
	commandRegistry: CommandRegistryEntry[];
	/**
	 * Deferred performance indexes (#620) the schema step skipped on a large
	 * table; `bound start` builds them with `buildDeferredIndexesOffThread` once
	 * the web server listens. Empty unless `deferLargeIndexes` was requested.
	 */
	pendingDeferredIndexes?: string[];
	/** Filesystem path the database was opened from (`:memory:` in tests). */
	dbPath?: string;
}

export interface CreateAppContextOptions {
	/** Leave {@link DEFERRED_INDEXES}-listed indexes on large tables for after boot (#620). */
	deferLargeIndexes?: boolean;
}

/**
 * Loads and validates the required config sections exactly as
 * {@link createAppContext} does, throwing the same error when one fails.
 * `bound service preflight --read-only-live` calls it to validate the config
 * without opening the database for writing.
 */
export async function loadAppContextRequiredConfig(
	configDir: string,
	modelBackends?: ModelBackendsConfig,
): Promise<RequiredConfig> {
	const configResult = await loadRequiredConfigs(
		configDir,
		allowlistSchema,
		modelBackendsSchema,
		modelBackends,
	);
	if (!configResult.ok) {
		const errors = configResult.error.map((e) => `${e.filename}: ${e.message}`).join("; ");
		throw new Error(`Failed to load configuration: ${errors}`);
	}
	return configResult.value;
}

export async function createAppContext(
	configDir: string,
	dbPath: string,
	modelBackends?: ModelBackendsConfig,
	options: CreateAppContextOptions = {},
): Promise<AppContext> {
	const config = await loadAppContextRequiredConfig(configDir, modelBackends);

	const logger = createLogger("@bound/core", "app-context");
	// Per-section migration to config.{js,json}: name every shadowed or
	// deprecated legacy file once at boot.
	for (const warning of await collectConfigWarnings(configDir)) {
		logger.warn(warning);
	}
	// #440: log BEFORE opening the DB so a slow open or migration is attributed
	// to the database, not to whichever phase logged last.
	logger.info("Initializing database", { dbPath });
	const dbStartedAt = performance.now();
	const db = createDatabase(dbPath);
	const schemaStartedAt = performance.now();
	const pendingDeferredIndexes = applySchema(db, {
		deferLargeIndexes: options.deferLargeIndexes === true,
	});
	applyMetricsSchema(db);
	const readyAt = performance.now();
	logger.info("Database ready", {
		open_ms: Math.round(schemaStartedAt - dbStartedAt),
		schema_ms: Math.round(readyAt - schemaStartedAt),
		duration_ms: Math.round(readyAt - dbStartedAt),
		...(pendingDeferredIndexes.length > 0 ? { deferred_indexes: pendingDeferredIndexes } : {}),
	});

	const { siteId, created } = ensureHostMetaSiteId(db, randomUUID);
	if (created) logger.info("Generated new site_id", { siteId });
	// #1116: the schema this binary brought the database to. A later upgrade
	// whose binary has the same fingerprint skips the database copy.
	recordSchemaMigrationFingerprint(db, SCHEMA_MIGRATION_FINGERPRINT);

	return {
		db,
		config,
		optionalConfig: await loadOptionalConfigs(configDir),
		eventBus: new TypedEventEmitter(),
		logger,
		siteId,
		siteIdMinted: created,
		hostName: hostname() || "localhost",
		turnStateStore: new InMemoryTurnStateStore(55 * 60 * 1000),
		commandRegistry: [],
		pendingDeferredIndexes,
		dbPath,
	};
}

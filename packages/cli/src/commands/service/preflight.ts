// `bound service preflight`: load the config and open a database the way
// `bound start` does (config load, schema, metrics schema, startup migrations
// and refusal checks), then close it. No servers, no loops. `bound service
// upgrade` runs the staged binary's preflight against a scratch copy of the
// live database before it swaps the binary in.
//
// With `--read-only-live` (#1116) it validates the same config and then only
// reads the live database: exit 0 when opening it would migrate nothing, 2
// when a full preflight against a copy is needed, 1 when the config fails.

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type CliIO, defaultCliIO, errorMessage } from "../../lib/cli-app.js";
import { readServiceEnvFile } from "./env-file.js";
import { resolveServicePaths } from "./paths.js";

/** `--read-only-live` exit code: the database needs the full preflight on a copy (#1116). */
const PREFLIGHT_NEEDS_FULL_SNAPSHOT = 2;

/** Config files `bound start` refuses to run without. */
const REQUIRED_CONFIGS = ["allowlist", "model_backends"] as const;

/** Required config basenames with neither a `.js` nor a `.json` file. Never loads them. */
export function missingConfigs(configDir: string): string[] {
	// A unified config.{js,json} may supply either section; the full load in
	// openContext reports a section missing from both sources.
	if (existsSync(join(configDir, "config.js")) || existsSync(join(configDir, "config.json"))) {
		return [];
	}
	return REQUIRED_CONFIGS.filter(
		(name) =>
			!existsSync(join(configDir, `${name}.js`)) && !existsSync(join(configDir, `${name}.json`)),
	);
}

export interface ServicePreflightArgs {
	readonly configDir: string;
	/** Database to open; `bound service upgrade` passes a scratch copy. */
	readonly dbPath: string;
	/**
	 * Validate the config, then only read `dbPath` (the live database) to check
	 * that opening it migrates nothing (#1116).
	 */
	readonly readOnlyLive?: boolean;
}

/** What preflight needs from an opened context: a database to close. */
interface PreflightContext {
	db: { close: () => void };
}

export interface ServicePreflightDeps {
	io: CliIO;
	/** `createAppContext` from `@bound/core`, with `bound start`'s model_backends loader in front. */
	openContext: (configDir: string, dbPath: string) => Promise<PreflightContext>;
	/** Validates the config exactly as `openContext` does, without opening a database. */
	validateConfig: (configDir: string) => Promise<void>;
	/** Reason opening the read-only `db` would migrate it, or null when it is current. */
	pendingMigration: (db: Database) => Promise<string | null>;
	/** Platform of the filesystem holding service.env, for POSIX permission checks. */
	fsPlatform: NodeJS.Platform;
}

/** Loads model_backends exactly as bootstrap does (JS price callbacks included), then opens the context. */
async function openAppContext(configDir: string, dbPath: string): Promise<PreflightContext> {
	const [{ createAppContext }, { loadModelBackendsConfig }] = await Promise.all([
		import("@bound/core"),
		import("@bound/agent"),
	]);
	return createAppContext(configDir, dbPath, await loadModelBackendsConfig(configDir));
}

/** The config half of `createAppContext`: required sections, warnings, and optional sections. */
async function validateAppConfig(configDir: string): Promise<void> {
	const [core, { loadModelBackendsConfig }] = await Promise.all([
		import("@bound/core"),
		import("@bound/agent"),
	]);
	await core.loadAppContextRequiredConfig(configDir, await loadModelBackendsConfig(configDir));
	await core.collectConfigWarnings(configDir);
	await core.loadOptionalConfigs(configDir);
}

async function pendingSchemaMigration(db: Database): Promise<string | null> {
	const { findPendingSchemaMigration, SCHEMA_MIGRATION_FINGERPRINT } = await import("@bound/core");
	return findPendingSchemaMigration(db, SCHEMA_MIGRATION_FINGERPRINT);
}

/** Runs `fn` with service.env's variables layered over process.env, restoring it afterwards. */
async function withServiceEnv<T>(
	values: ReadonlyMap<string, string> | Iterable<[string, string]>,
	fn: () => Promise<T>,
): Promise<T> {
	const previousEnv = new Map<string, string | undefined>();
	for (const [key, value] of values) {
		previousEnv.set(key, process.env[key]);
		process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, prev] of previousEnv) {
			if (prev === undefined) delete process.env[key];
			else process.env[key] = prev;
		}
	}
}

export async function runServicePreflight(
	args: ServicePreflightArgs,
	overrides: Partial<ServicePreflightDeps> = {},
): Promise<number> {
	const deps: ServicePreflightDeps = {
		io: defaultCliIO(),
		openContext: openAppContext,
		validateConfig: validateAppConfig,
		pendingMigration: pendingSchemaMigration,
		fsPlatform: process.platform,
		...overrides,
	};
	const configDir = resolve(args.configDir);
	if (!existsSync(configDir)) {
		deps.io.error(`preflight failed: config directory ${configDir} does not exist`);
		return 1;
	}
	const missing = missingConfigs(configDir);
	if (missing.length > 0) {
		deps.io.error(
			`preflight failed: ${configDir} is missing ${missing.map((m) => `${m}.js/.json`).join(", ")}`,
		);
		return 1;
	}

	const serviceEnv = readServiceEnvFile(resolveServicePaths(configDir).envFile, deps.fsPlatform);
	if (!serviceEnv.ok) {
		deps.io.error(`preflight failed: ${serviceEnv.error}`);
		return 1;
	}

	if (args.readOnlyLive === true)
		return readOnlyLivePreflight(args.dbPath, configDir, serviceEnv.value, deps);

	let context: PreflightContext;
	try {
		context = await withServiceEnv(serviceEnv.value, () =>
			deps.openContext(configDir, args.dbPath),
		);
	} catch (error) {
		deps.io.error(`preflight failed: ${errorMessage(error)}`);
		return 1;
	}
	try {
		context.db.close();
	} catch (error) {
		deps.io.error(`preflight failed: closing ${args.dbPath}: ${errorMessage(error)}`);
		return 1;
	}
	deps.io.log(
		`Preflight passed: ${configDir} loads and ${args.dbPath} opens at the current schema.`,
	);
	return 0;
}

/**
 * `--read-only-live` (#1116): the config validation of the full preflight,
 * then a read-only look at the live database. Never writes to it.
 */
async function readOnlyLivePreflight(
	dbPath: string,
	configDir: string,
	serviceEnv: Iterable<[string, string]>,
	deps: ServicePreflightDeps,
): Promise<number> {
	try {
		await withServiceEnv(serviceEnv, () => deps.validateConfig(configDir));
	} catch (error) {
		deps.io.error(`preflight failed: ${errorMessage(error)}`);
		return 1;
	}
	const needsFull = (reason: string): number => {
		deps.io.log(`Full snapshot preflight required: ${reason}.`);
		return PREFLIGHT_NEEDS_FULL_SNAPSHOT;
	};
	if (!existsSync(dbPath)) return needsFull(`${dbPath} does not exist`);
	let db: Database | null = null;
	let reason: string | null;
	try {
		db = new Database(dbPath, { readonly: true });
		reason = await deps.pendingMigration(db);
	} catch (error) {
		reason = `reading ${dbPath} failed: ${errorMessage(error)}`;
	} finally {
		try {
			db?.close();
		} catch {
			// A read-only handle has nothing to flush.
		}
	}
	if (reason !== null) return needsFull(reason);
	deps.io.log(
		`Preflight passed (read-only fast path, no schema migration pending): ${configDir} loads and ${dbPath} is at the current schema.`,
	);
	return 0;
}

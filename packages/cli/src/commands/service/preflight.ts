// `bound service preflight`: load the config and open a database the way
// `bound start` does (config load, schema, metrics schema, startup migrations
// and refusal checks), then close it. No servers, no loops. `bound service
// upgrade` runs the staged binary's preflight against a scratch copy of the
// live database before it swaps the binary in.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type CliIO, defaultCliIO, errorMessage } from "../../lib/cli-app.js";
import { readServiceEnvFile } from "./env-file.js";
import { resolveServicePaths } from "./paths.js";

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
}

/** What preflight needs from an opened context: a database to close. */
interface PreflightContext {
	db: { close: () => void };
}

export interface ServicePreflightDeps {
	io: CliIO;
	/** `createAppContext` from `@bound/core`, with `bound start`'s model_backends loader in front. */
	openContext: (configDir: string, dbPath: string) => Promise<PreflightContext>;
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

export async function runServicePreflight(
	args: ServicePreflightArgs,
	overrides: Partial<ServicePreflightDeps> = {},
): Promise<number> {
	const deps: ServicePreflightDeps = {
		io: defaultCliIO(),
		openContext: openAppContext,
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

	const previousEnv = new Map<string, string | undefined>();
	for (const [key, value] of serviceEnv.value) {
		previousEnv.set(key, process.env[key]);
		process.env[key] = value;
	}

	let context: PreflightContext;
	try {
		context = await deps.openContext(configDir, args.dbPath);
	} catch (error) {
		deps.io.error(`preflight failed: ${errorMessage(error)}`);
		return 1;
	} finally {
		for (const [key, prev] of previousEnv) {
			if (prev === undefined) delete process.env[key];
			else process.env[key] = prev;
		}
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

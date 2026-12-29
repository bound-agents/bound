import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadModelBackendsConfig } from "@bound/agent";
import { loadConfigWithPrecedence } from "@bound/core";
import {
	keyringSchema,
	mcpSchema,
	memoryConfigSchema,
	networkSchema,
	platformsSchema,
	pskSchema,
	syncSchema,
} from "@bound/shared";
import { resolveDataDir } from "../lib/db";

/**
 * Optional configs the daemon's SIGHUP handler (`reloadConfigs` in sighup.ts)
 * re-reads in place. `model_backends` is required at boot but also hot-reloads.
 */
const OPTIONAL_RELOAD_SCHEMAS = {
	mcp: mcpSchema,
	keyring: keyringSchema,
	psk: pskSchema,
	sync: syncSchema,
	platforms: platformsSchema,
	network: networkSchema,
	memory: memoryConfigSchema,
} as const;

type OptionalReloadTarget = keyof typeof OPTIONAL_RELOAD_SCHEMAS;

const CONFIG_RELOAD_TARGETS = [
	"all",
	"model_backends",
	...(Object.keys(OPTIONAL_RELOAD_SCHEMAS) as OptionalReloadTarget[]),
] as const;

/** Configs read once at boot; a running daemon never re-reads them. */
const BOOT_ONLY_TARGETS = new Set(["allowlist"]);

export interface ConfigReloadArgs {
	target: string;
	configDir?: string;
}

export interface ConfigReloadDeps {
	platform?: NodeJS.Platform;
	kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
	log?: (line: string) => void;
}

function isReloadTarget(target: string): target is (typeof CONFIG_RELOAD_TARGETS)[number] {
	return (CONFIG_RELOAD_TARGETS as readonly string[]).includes(target);
}

async function validateOptional(
	configDir: string,
	key: OptionalReloadTarget,
	requirePresent: boolean,
): Promise<boolean> {
	const result = await loadConfigWithPrecedence(
		configDir,
		key,
		OPTIONAL_RELOAD_SCHEMAS[key] as Parameters<typeof loadConfigWithPrecedence<unknown>>[2],
	);
	if (!result.ok) {
		if (result.error.notFound && !requirePresent) return false;
		throw new Error(`Failed to load ${result.error.filename}: ${result.error.message}`);
	}
	if (key === "mcp") {
		const serverNames = new Set<string>();
		for (const server of (result.value as { servers: Array<{ name: string }> }).servers) {
			if (serverNames.has(server.name)) {
				throw new Error(`duplicate server name: ${server.name}`);
			}
			serverNames.add(server.name);
		}
	}
	return true;
}

/** Return the live daemon pid from `<dataDir>/bound.pid`, or null when none is running. */
function findRunningDaemon(
	dataDir: string,
	kill: NonNullable<ConfigReloadDeps["kill"]>,
): number | null {
	const pidFile = join(dataDir, "bound.pid");
	if (!existsSync(pidFile)) return null;
	const pid = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
	if (!Number.isInteger(pid) || pid <= 0) return null;
	try {
		kill(pid, 0);
		return pid;
	} catch (err) {
		// EPERM: the process exists but belongs to another user — surface it.
		if ((err as NodeJS.ErrnoException).code === "EPERM") {
			throw new Error(`bound (pid ${pid}) is running but this user may not signal it`);
		}
		return null;
	}
}

/**
 * Validate the selected config(s) with the same precedence loader the daemon
 * uses, then send SIGHUP to the running `bound` process recorded in
 * `<dataDir>/bound.pid`. The daemon reloads every hot-reloadable config on
 * SIGHUP; the target only scopes the pre-flight validation, so a broken file
 * never triggers a reload.
 */
export async function runConfigReload(
	args: ConfigReloadArgs,
	deps: ConfigReloadDeps = {},
): Promise<void> {
	const configDir = args.configDir || "config";
	const platform = deps.platform ?? process.platform;
	const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
	const log = deps.log ?? ((line) => console.log(line));
	const { target } = args;

	if (BOOT_ONLY_TARGETS.has(target)) {
		throw new Error(`${target} is read once at boot and cannot be hot-reloaded; restart bound`);
	}
	if (!isReloadTarget(target)) {
		throw new Error(
			`unsupported config target: ${target} (supported targets: ${CONFIG_RELOAD_TARGETS.join(", ")})`,
		);
	}

	const validated: string[] = [];
	if (target === "all" || target === "model_backends") {
		await loadModelBackendsConfig(configDir).catch((err: unknown) => {
			throw new Error(
				`Failed to load model_backends: ${err instanceof Error ? err.message : String(err)}`,
			);
		});
		validated.push("model_backends");
	}
	for (const key of Object.keys(OPTIONAL_RELOAD_SCHEMAS) as OptionalReloadTarget[]) {
		if (target !== "all" && target !== key) continue;
		if (await validateOptional(configDir, key, target !== "all")) validated.push(key);
	}
	log(`Validated: ${validated.join(", ")}`);

	const pid = findRunningDaemon(resolveDataDir(configDir), kill);
	if (pid === null) {
		log("No running bound daemon found; the configuration applies on the next start.");
		return;
	}
	if (platform === "win32") {
		throw new Error(
			"Windows has no SIGHUP; restart bound to apply the change (bound service restart)",
		);
	}
	kill(pid, "SIGHUP");
	log(
		`Sent SIGHUP to bound (pid ${pid}). The daemon reloads all hot-reloadable configs; a file that fails to load keeps its previous value, and changes that need a restart are listed as restartRequired (see the daemon log).`,
	);
}

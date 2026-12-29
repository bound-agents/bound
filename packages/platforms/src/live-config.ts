import type { PlatformConnectorConfig, PlatformsConfig } from "@bound/shared";

/** Outcome of comparing the running `platforms` config with a reloaded one (#900). */
export interface PlatformsReloadPlan {
	/**
	 * The config to treat as running after the reload: the new `allowed_users`
	 * for every connector that still exists, and the running value of every
	 * setting that only applies on restart.
	 */
	applied: PlatformsConfig;
	/** Platforms whose `allowed_users` changed and are applied live. */
	allowedUsersChanged: string[];
	/** Changes a running connector cannot apply; they take effect on restart. */
	restartRequired: string[];
}

const RESTART_ONLY_FIELDS = [
	"token",
	"signing_secret",
	"leadership",
	"failover_threshold_ms",
] as const satisfies ReadonlyArray<keyof PlatformConnectorConfig>;

function sameList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Split a `platforms` reload into the part live connectors apply
 * (`allowed_users`) and the part that needs a restart: credentials, leader
 * election settings, and adding, removing, or reordering connectors (the
 * first connector's settings drive leader election).
 */
export function planPlatformsConfigReload(
	running: PlatformsConfig,
	next: PlatformsConfig,
): PlatformsReloadPlan {
	const restartRequired: string[] = [];
	const allowedUsersChanged: string[] = [];
	const nextByPlatform = new Map(next.connectors.map((c) => [c.platform, c]));
	const runningPlatforms = new Set(running.connectors.map((c) => c.platform));

	for (const connector of next.connectors) {
		if (!runningPlatforms.has(connector.platform)) {
			restartRequired.push(`${connector.platform} (added)`);
		}
	}
	for (const connector of running.connectors) {
		if (!nextByPlatform.has(connector.platform)) {
			restartRequired.push(`${connector.platform} (removed)`);
		}
	}
	const keptRunning = running.connectors
		.map((c) => c.platform)
		.filter((p) => nextByPlatform.has(p));
	const keptNext = next.connectors.map((c) => c.platform).filter((p) => runningPlatforms.has(p));
	if (!sameList(keptRunning, keptNext)) restartRequired.push("connector order");

	const applied: PlatformConnectorConfig[] = [];
	for (const current of running.connectors) {
		const candidate = nextByPlatform.get(current.platform);
		if (!candidate) {
			applied.push(current);
			continue;
		}
		for (const field of RESTART_ONLY_FIELDS) {
			if (current[field] !== candidate[field]) {
				restartRequired.push(`${current.platform}.${field}`);
			}
		}
		if (!sameList(current.allowed_users, candidate.allowed_users)) {
			allowedUsersChanged.push(current.platform);
		}
		applied.push({ ...current, allowed_users: [...candidate.allowed_users] });
	}

	return { applied: { ...running, connectors: applied }, allowedUsersChanged, restartRequired };
}

// Staged-rollout reconciler (#344). Every host runs one: each tick reads the
// synced `release.target`, `release.halt` and `hosts`, and when the canary
// order reaches this host, starts this host's upgrade through the #27 path
// (`bound service upgrade`: verify, preflight a DB copy, swap, restart, watch,
// roll back) or through an operator hook for hosts that cannot replace their
// own binary (a Docker hub). The upgrade outlives the daemon it replaces, so
// it reports through a local outcome file that the next daemon (the new one,
// or the old one after a rollback) reads and publishes.

import type { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { haltRollout, readRolloutSnapshot, recordRolloutStatus } from "@bound/core";
import { bareVersion, evaluateRolloutStep, type ReleaseTarget, versionsMatch } from "@bound/shared";
import { resolveServicePaths } from "./paths.js";
import type { UpgradeOutcome } from "./upgrade.js";

/** Env var naming a host command that performs the upgrade instead of `bound service upgrade`. */
const ROLLOUT_HOOK_ENV = "BOUND_ROLLOUT_HOOK";
/** Env var overriding the reconciler interval in milliseconds. */
const ROLLOUT_INTERVAL_ENV = "BOUND_ROLLOUT_INTERVAL_MS";

const DEFAULT_INTERVAL_MS = 60_000;
/** An attempt that has produced no outcome after this long counts as failed. */
const DEFAULT_ATTEMPT_TIMEOUT_MS = 30 * 60_000;

export interface RolloutReconcilerDeps {
	db: Database;
	siteId: string;
	hostName: string;
	/** The version this daemon runs (`getBuildInfo().version`). */
	localVersion: string;
	now: () => Date;
	/** Starts this host's upgrade. A throw counts as a failed attempt. */
	launch: (target: ReleaseTarget) => Promise<void>;
	/** The outcome a finished upgrade left behind, if any. */
	readOutcome: () => UpgradeOutcome | null;
	clearOutcome: () => void;
	attemptTimeoutMs?: number;
	log?: (message: string, meta?: Record<string, unknown>) => void;
}

export type RolloutTick =
	| { action: "idle" }
	| { action: "halted" }
	| { action: "waiting"; waitingOn?: string }
	| { action: "upgraded" }
	| { action: "upgrading" }
	| { action: "launched"; version: string }
	| { action: "failed"; error: string };

function halt(deps: RolloutReconcilerDeps, version: string, error: string): RolloutTick {
	const advisoryId = haltRollout(
		deps.db,
		{
			site_id: deps.siteId,
			host_name: deps.hostName,
			version,
			error,
			halted_at: deps.now().toISOString(),
		},
		deps.siteId,
	);
	deps.log?.("[rollout] Upgrade failed; rollout halted", { version, error, advisoryId });
	return { action: "failed", error };
}

function recordUpgraded(deps: RolloutReconcilerDeps, target: ReleaseTarget): RolloutTick {
	recordRolloutStatus(
		deps.db,
		{
			site_id: deps.siteId,
			version: bareVersion(target.version),
			state: "upgraded",
			at: deps.now().toISOString(),
		},
		deps.siteId,
	);
	return { action: "upgraded" };
}

/**
 * One reconciler pass. Never throws on a failed upgrade; it halts the rollout instead.
 *
 * A host this rollout upgraded records `upgraded` only after it reads an
 * `ok: true` outcome for the target. The new daemon boots, and registers the
 * target version, before the upgrade that started it finishes its stability
 * watch; until that outcome lands the host stays `upgrading`, so the next host
 * in canary order keeps waiting and a rollback inside the window still halts.
 */
export async function reconcileRolloutOnce(deps: RolloutReconcilerDeps): Promise<RolloutTick> {
	const snapshot = readRolloutSnapshot(deps.db);
	const { target } = snapshot;
	const upgraded = target !== null && versionsMatch(deps.localVersion, target.version);
	const own = snapshot.statuses.find((s) => s.site_id === deps.siteId);

	const outcome = deps.readOutcome();
	if (outcome !== null) {
		if (target === null || !versionsMatch(outcome.version, target.version)) {
			deps.clearOutcome();
		} else if (outcome.ok && upgraded) {
			const tick =
				own?.state === "upgraded" && versionsMatch(own.version, target.version)
					? ({ action: "upgraded" } as const)
					: recordUpgraded(deps, target);
			deps.clearOutcome();
			return tick;
		} else {
			const tick =
				snapshot.halt !== null
					? ({ action: "halted" } as const)
					: halt(
							deps,
							target.version,
							outcome.ok
								? `the upgrade reported success but this host still runs ${deps.localVersion}`
								: (outcome.error ?? "upgrade failed"),
						);
			deps.clearOutcome();
			return tick;
		}
	}

	if (target === null) return { action: "idle" };
	const inFlight = own?.state === "upgrading" && versionsMatch(own.version, target.version);
	if (upgraded) {
		if (own?.state === "upgraded" && versionsMatch(own.version, target.version)) {
			return { action: "upgraded" };
		}
		// A host that already ran the target without an attempt from this
		// rollout has nothing left to verify.
		if (!inFlight) return recordUpgraded(deps, target);
	}
	if (snapshot.halt !== null) return { action: "halted" };

	if (inFlight && own !== undefined) {
		// Either the old daemon waits for the detached upgrade, or the new daemon
		// waits for the upgrade's stability watch to report.
		const age = deps.now().getTime() - Date.parse(own.at);
		const timeout = deps.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
		if (age < timeout) return { action: "upgrading" };
		return halt(
			deps,
			target.version,
			`the upgrade started at ${own.at} reported no outcome within ${timeout}ms`,
		);
	}

	const gate = evaluateRolloutStep({
		target,
		halt: snapshot.halt,
		statuses: snapshot.statuses,
		hosts: snapshot.hosts,
		hubSiteId: snapshot.hubSiteId,
		siteId: deps.siteId,
		localVersion: deps.localVersion,
	});
	if (!gate.eligible) {
		return gate.reason === "waiting"
			? { action: "waiting", waitingOn: gate.waitingOn }
			: { action: "waiting" };
	}

	recordRolloutStatus(
		deps.db,
		{
			site_id: deps.siteId,
			version: bareVersion(target.version),
			state: "upgrading",
			at: deps.now().toISOString(),
		},
		deps.siteId,
	);
	deps.log?.("[rollout] Starting this host's upgrade", { version: target.version });
	try {
		await deps.launch(target);
	} catch (error) {
		return halt(deps, target.version, error instanceof Error ? error.message : String(error));
	}
	return { action: "launched", version: target.version };
}

export interface RolloutReconcilerHandle {
	stop(): void;
	/** Runs one pass now (skipped while a pass is in flight). */
	tick(): Promise<RolloutTick | null>;
}

/** Runs {@link reconcileRolloutOnce} every `intervalMs`, one pass at a time. */
export function startRolloutReconciler(
	deps: RolloutReconcilerDeps,
	intervalMs = DEFAULT_INTERVAL_MS,
): RolloutReconcilerHandle {
	let running = false;
	let stopped = false;
	const tick = async (): Promise<RolloutTick | null> => {
		if (running || stopped) return null;
		running = true;
		try {
			return await reconcileRolloutOnce(deps);
		} catch (error) {
			deps.log?.("[rollout] Reconciler pass failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		} finally {
			running = false;
		}
	};
	const timer = setInterval(() => void tick(), intervalMs);
	timer.unref?.();
	return {
		stop() {
			stopped = true;
			clearInterval(timer);
		},
		tick,
	};
}

/** Where a host keeps its rollout outcome file. */
export function rolloutOutcomePath(dataDir: string): string {
	return join(dataDir, "rollout-outcome.json");
}

export function readOutcomeFile(path: string): UpgradeOutcome | null {
	if (!existsSync(path)) return null;
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<UpgradeOutcome>;
		if (typeof raw.version !== "string" || typeof raw.ok !== "boolean") return null;
		return {
			version: raw.version,
			ok: raw.ok,
			error: typeof raw.error === "string" ? raw.error : null,
			finished_at: typeof raw.finished_at === "string" ? raw.finished_at : "",
		};
	} catch {
		return null;
	}
}

/** `bound service upgrade` argv for a target, run by the detached upgrade process. */
export function upgradeArgv(
	target: ReleaseTarget,
	configDir: string,
	outcomeFile: string,
): string[] {
	const argv = [
		"service",
		"upgrade",
		"--config-dir",
		configDir,
		"--version",
		target.version,
		"--artifact-url-template",
		target.artifact_url_template,
		"--sha256sums-url",
		target.sha256sums_url,
		"--outcome-file",
		outcomeFile,
	];
	if (target.sha256sums_sig_url !== undefined && target.signing_public_key !== undefined) {
		argv.push(
			"--sha256sums-sig-url",
			target.sha256sums_sig_url,
			"--signing-public-key",
			target.signing_public_key,
		);
	}
	return argv;
}

/** The environment a rollout hook receives. */
export function rolloutHookEnv(target: ReleaseTarget, outcomeFile: string): Record<string, string> {
	const bare = bareVersion(target.version);
	return {
		BOUND_ROLLOUT_VERSION: bare,
		BOUND_ROLLOUT_TAG: `v${bare}`,
		BOUND_ROLLOUT_ARTIFACT_URL_TEMPLATE: target.artifact_url_template,
		BOUND_ROLLOUT_SHA256SUMS_URL: target.sha256sums_url,
		BOUND_ROLLOUT_SHA256SUMS_SIG_URL: target.sha256sums_sig_url ?? "",
		BOUND_ROLLOUT_SIGNING_PUBLIC_KEY: target.signing_public_key ?? "",
		BOUND_ROLLOUT_OUTCOME_FILE: outcomeFile,
	};
}

export interface ProductionLauncherOptions {
	configDir: string;
	dataDir: string;
	execPath: string;
	main: string;
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
}

/**
 * The argv that runs `hook` through the platform shell. On Windows the hook
 * is handed to `cmd.exe /s /c` as one verbatim, outer-quoted string: Bun's
 * default MSVC-style quoting escapes inner `"` as `\"`, which cmd.exe does not
 * understand, so a hook like `echo x> "C:\path\file"` would see a filename
 * beginning with a backslash-quote. `/s` strips exactly the outer quote pair
 * and leaves the hook's own quoting intact.
 */
export function rolloutHookSpawnArgs(
	platform: NodeJS.Platform,
	hook: string,
): { cmd: string[]; windowsVerbatimArguments: boolean } {
	if (platform === "win32") {
		return { cmd: ["cmd.exe", "/d", "/s", "/c", `"${hook}"`], windowsVerbatimArguments: true };
	}
	return { cmd: ["/bin/sh", "-c", hook], windowsVerbatimArguments: false };
}

/**
 * The production launcher. With `BOUND_ROLLOUT_HOOK` set it runs the hook
 * through the shell and waits: a non-zero exit fails the attempt. The hook
 * owns the outcome: it must write an {@link UpgradeOutcome} to
 * `BOUND_ROLLOUT_OUTCOME_FILE` once the new daemon has proven stable (or the
 * upgrade failed), because a hook that recreates this daemon's container never
 * returns here. Otherwise it starts a detached `bound service upgrade` that
 * survives the daemon restart and leaves its result in the outcome file.
 */
export function createRolloutLauncher(
	options: ProductionLauncherOptions,
): (target: ReleaseTarget) => Promise<void> {
	const outcomeFile = rolloutOutcomePath(options.dataDir);
	const logFile = join(options.dataDir, "rollout-upgrade.log");
	return async (target) => {
		rmSync(outcomeFile, { force: true });
		const hook = options.env[ROLLOUT_HOOK_ENV];
		if (hook !== undefined && hook.trim() !== "") {
			const { cmd, windowsVerbatimArguments } = rolloutHookSpawnArgs(options.platform, hook);
			const proc = Bun.spawn({
				cmd,
				windowsVerbatimArguments,
				env: { ...options.env, ...rolloutHookEnv(target, outcomeFile) },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			if (code !== 0) {
				const detail = (stderr.trim() || stdout.trim()).split("\n").slice(-5).join("\n");
				throw new Error(`${ROLLOUT_HOOK_ENV} exited ${code}${detail ? `:\n${detail}` : ""}`);
			}
			return;
		}
		const paths = resolveServicePaths(options.configDir, options.execPath, options.main);
		if (paths.scriptPath !== null) {
			throw new Error(
				`this host runs bound from source (${paths.scriptPath}); install a release binary under \`bound service install\` or set ${ROLLOUT_HOOK_ENV}`,
			);
		}
		const log = openSync(logFile, "a");
		try {
			const child = spawn(paths.execPath, upgradeArgv(target, paths.configDir, outcomeFile), {
				detached: true,
				stdio: ["ignore", log, log],
				env: options.env,
			});
			child.unref();
		} finally {
			closeSync(log);
		}
	};
}

/** The reconciler interval from `BOUND_ROLLOUT_INTERVAL_MS`, or the default. */
export function rolloutIntervalMs(env: NodeJS.ProcessEnv): number {
	const raw = env[ROLLOUT_INTERVAL_ENV];
	const parsed = raw === undefined ? Number.NaN : Number(raw);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_INTERVAL_MS;
}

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
import {
	clearCompletedRolloutTarget,
	clearRolloutHalt,
	haltRollout,
	type RolloutSnapshot,
	readRolloutSnapshot,
	recordRolloutStatus,
	setRolloutTarget,
} from "@bound/core";
import {
	type AutoRolloutConfig,
	bareVersion,
	checkRolloutTargetTrust,
	compareSemver,
	DEFAULT_ROLLOUT_TRUST,
	evaluateRolloutStep,
	isDevVersion,
	isHostEligibleForRollout,
	isRolloutHaltStale,
	type ReleaseHalt,
	type ReleaseTarget,
	type RolloutTrust,
	statusSkippedFor,
	statusUpgradedTo,
	type TrustedRolloutPlan,
	versionsMatch,
} from "@bound/shared";
import { buildRolloutTarget } from "../rollout.js";
import { resolveServicePaths } from "./paths.js";
import type { UpgradeOutcome } from "./upgrade.js";

/** Env var naming a host command that performs the upgrade instead of `bound service upgrade`. */
const ROLLOUT_HOOK_ENV = "BOUND_ROLLOUT_HOOK";
/** Env var overriding the reconciler interval in milliseconds. */
const ROLLOUT_INTERVAL_ENV = "BOUND_ROLLOUT_INTERVAL_MS";

const DEFAULT_INTERVAL_MS = 60_000;
/** An attempt that has produced no outcome after this long counts as failed. */
const DEFAULT_ATTEMPT_TIMEOUT_MS = 30 * 60_000;

/**
 * Whether this host's `dev` build can take part in a rollout under cluster
 * dev-mode. `eligible`: a compiled binary under `bound supervise`, or any host
 * with `BOUND_ROLLOUT_HOOK`. `from-source`: the daemon runs a TypeScript entry
 * point and is always skipped. `unsupervised`: a compiled binary with no
 * supervisor to restart it and no hook.
 */
export type DevRolloutParticipation = "eligible" | "from-source" | "unsupervised";

/** Classifies a `dev` daemon for {@link DevRolloutParticipation}. */
export function resolveDevRolloutParticipation(input: {
	scriptPath: string | null;
	env: NodeJS.ProcessEnv;
}): DevRolloutParticipation {
	if (input.scriptPath !== null) return "from-source";
	const hook = input.env[ROLLOUT_HOOK_ENV];
	if (hook !== undefined && hook.trim() !== "") return "eligible";
	return input.env.BOUND_SUPERVISED === "1" ? "eligible" : "unsupervised";
}

/** A rollout outcome as read from disk; `malformed` marks an unreadable file. */
export type RolloutOutcome = UpgradeOutcome & { malformed?: true };

export interface RolloutReconcilerDeps {
	db: Database;
	siteId: string;
	hostName: string;
	/** The version this daemon runs (`getBuildInfo().version`). */
	localVersion: string;
	/** Resolved hub site_id from daemon topology; overrides `cluster_hub` name lookup when set. */
	hubSiteId?: string | null;
	now: () => Date;
	/** Starts this host's upgrade. A throw counts as a failed attempt. */
	launch: (target: ReleaseTarget) => Promise<void>;
	/** The outcome a finished upgrade left behind, if any. */
	readOutcome: () => RolloutOutcome | null;
	clearOutcome: () => void;
	/** How a `dev` build of this daemon takes part under cluster dev-mode (default `from-source`). */
	devParticipation?: DevRolloutParticipation;
	attemptTimeoutMs?: number;
	log?: (message: string, meta?: Record<string, unknown>) => void;
}

export type RolloutTick =
	| { action: "idle" }
	| { action: "halted" }
	| { action: "waiting"; waitingOn?: string }
	| { action: "skipped" }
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

function recordUpgraded(
	deps: RolloutReconcilerDeps,
	target: ReleaseTarget,
	halt: ReleaseHalt | null,
): RolloutTick {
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
	if (halt !== null && halt.site_id === deps.siteId) {
		if (clearRolloutHalt(deps.db, deps.siteId)) {
			deps.log?.("[rollout] Cleared own rollout halt after reaching target version", {
				version: target.version,
			});
		}
	}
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
 *
 * After the pass, a target every in-scope host has finished is retired
 * (#670), so a completed rollout stops driving reconciliation without an
 * operator `boundctl rollout clear`.
 */
export async function reconcileRolloutOnce(deps: RolloutReconcilerDeps): Promise<RolloutTick> {
	const snapshot = readRolloutSnapshot(deps.db, deps.hubSiteId);
	const tick = await reconcileRolloutPass(deps, snapshot);
	if (
		snapshot.target !== null &&
		clearCompletedRolloutTarget(deps.db, snapshot.target, deps.siteId, deps.hubSiteId)
	) {
		deps.log?.("[rollout] Rollout complete on every host; cleared the target", {
			version: snapshot.target.version,
		});
	}
	return tick;
}

async function reconcileRolloutPass(
	deps: RolloutReconcilerDeps,
	snapshot: RolloutSnapshot,
): Promise<RolloutTick> {
	const { target } = snapshot;
	let effectiveHalt = snapshot.halt;
	if (effectiveHalt !== null && isRolloutHaltStale(effectiveHalt, target, snapshot.statuses)) {
		if (clearRolloutHalt(deps.db, deps.siteId)) {
			deps.log?.("[rollout] Cleared stale rollout halt", {
				haltVersion: effectiveHalt.version,
				targetVersion: target?.version ?? null,
			});
		}
		effectiveHalt = null;
	}
	const upgraded = target !== null && versionsMatch(deps.localVersion, target.version);
	const own = snapshot.statuses.find((s) => s.site_id === deps.siteId);

	const outcome = deps.readOutcome();
	if (outcome?.malformed === true) {
		// #621: an unreadable outcome is a failed attempt, not a missing one.
		let tick: RolloutTick | null = null;
		if (
			target !== null &&
			own?.state === "upgrading" &&
			versionsMatch(own.version, target.version)
		) {
			tick =
				effectiveHalt !== null
					? { action: "halted" }
					: halt(deps, target.version, outcome.error ?? "malformed rollout outcome");
		}
		deps.clearOutcome();
		if (tick !== null) return tick;
	} else if (outcome !== null) {
		if (target === null || !versionsMatch(outcome.version, target.version)) {
			deps.clearOutcome();
		} else if (outcome.ok && upgraded) {
			if (outcome.replaced !== undefined || outcome.skipped !== undefined) {
				deps.log?.("[rollout] Upgrade replaced binaries", {
					version: target.version,
					replaced: outcome.replaced ?? [],
					skipped: outcome.skipped ?? [],
				});
			}
			const tick = statusUpgradedTo(own, target)
				? ({ action: "upgraded" } as const)
				: recordUpgraded(deps, target, effectiveHalt);
			deps.clearOutcome();
			return tick;
		} else {
			const tick =
				effectiveHalt !== null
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
	if (
		!isHostEligibleForRollout(
			{ site_id: deps.siteId, version: deps.localVersion },
			target,
			snapshot.hubSiteId,
			snapshot.devMode,
		)
	) {
		return { action: "skipped" };
	}
	if (isDevVersion(deps.localVersion)) {
		const participation = deps.devParticipation ?? "from-source";
		if (participation !== "eligible") {
			// Record the opt-out so later hosts in canary order do not wait on this one.
			if (!statusSkippedFor(own, target)) {
				recordRolloutStatus(
					deps.db,
					{
						site_id: deps.siteId,
						version: bareVersion(target.version),
						state: "skipped",
						at: deps.now().toISOString(),
						error:
							participation === "from-source"
								? "dev daemon runs from source"
								: "dev binary is not under `bound supervise` and has no BOUND_ROLLOUT_HOOK",
					},
					deps.siteId,
				);
			}
			return { action: "skipped" };
		}
	}
	const inFlight = own?.state === "upgrading" && versionsMatch(own.version, target.version);
	if (upgraded) {
		if (statusUpgradedTo(own, target)) {
			return { action: "upgraded" };
		}
		// A host that already ran the target without an attempt from this
		// rollout has nothing left to verify.
		if (!inFlight) return recordUpgraded(deps, target, effectiveHalt);
	}
	if (effectiveHalt !== null) return { action: "halted" };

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
		halt: effectiveHalt,
		statuses: snapshot.statuses,
		hosts: snapshot.hosts,
		hubSiteId: snapshot.hubSiteId,
		siteId: deps.siteId,
		localVersion: deps.localVersion,
		devMode: snapshot.devMode,
	});
	if (!gate.eligible) {
		if (gate.reason === "skipped") return { action: "skipped" };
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

/**
 * Reads the outcome an upgrade left behind. A missing or empty file (a write
 * still in progress) is `null`. A non-empty file that is not valid JSON or
 * lacks `version` / `ok` is logged through `warn` and returned as a failed,
 * `malformed` outcome so the reconciler halts instead of waiting out the
 * attempt timeout (#621).
 */
export function readOutcomeFile(
	path: string,
	warn?: (message: string, meta?: Record<string, unknown>) => void,
): RolloutOutcome | null {
	if (!existsSync(path)) return null;
	let text: string;
	try {
		text = readFileSync(path, "utf-8");
	} catch {
		return null;
	}
	if (text.trim() === "") return null;
	const malformed = (reason: string): RolloutOutcome => {
		warn?.("[rollout] Malformed rollout outcome file; treating the attempt as failed", {
			path,
			error: reason,
		});
		return {
			version: "",
			ok: false,
			error: `malformed rollout outcome file ${path}: ${reason}`,
			finished_at: "",
			malformed: true,
		};
	};
	let raw: Partial<UpgradeOutcome> | null;
	try {
		raw = JSON.parse(text) as Partial<UpgradeOutcome> | null;
	} catch (error) {
		return malformed(error instanceof Error ? error.message : String(error));
	}
	if (raw === null || typeof raw !== "object") return malformed("not a JSON object");
	if (typeof raw.version !== "string" || typeof raw.ok !== "boolean") {
		return malformed("missing string `version` or boolean `ok`");
	}
	const replaced = Array.isArray(raw.replaced)
		? raw.replaced.filter((p): p is string => typeof p === "string")
		: undefined;
	const skipped = Array.isArray(raw.skipped)
		? raw.skipped.filter(
				(s): s is { path: string; reason: string } =>
					typeof s?.path === "string" && typeof s.reason === "string",
			)
		: undefined;
	return {
		version: raw.version,
		ok: raw.ok,
		error: typeof raw.error === "string" ? raw.error : null,
		finished_at: typeof raw.finished_at === "string" ? raw.finished_at : "",
		...(replaced ? { replaced } : {}),
		...(skipped ? { skipped } : {}),
	};
}

/** The signature an upgrade must verify, as decided by this host's rollout trust. */
export type RolloutSignature = TrustedRolloutPlan["signature"];

/**
 * `bound service upgrade` argv for a target, run by the detached upgrade
 * process. `signature` comes from {@link checkRolloutTargetTrust}, never from
 * the target itself, so a target cannot drop or swap the host's signing key.
 */
export function upgradeArgv(
	target: ReleaseTarget,
	configDir: string,
	outcomeFile: string,
	signature?: RolloutSignature,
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
	if (signature !== undefined) {
		argv.push("--sha256sums-sig-url", signature.url, "--signing-public-key", signature.publicKey);
	}
	return argv;
}

/** The environment a rollout hook receives; the signature fields carry the host-enforced key. */
export function rolloutHookEnv(
	target: ReleaseTarget,
	outcomeFile: string,
	signature?: RolloutSignature,
): Record<string, string> {
	const bare = bareVersion(target.version);
	return {
		BOUND_ROLLOUT_VERSION: bare,
		BOUND_ROLLOUT_TAG: `v${bare}`,
		BOUND_ROLLOUT_ARTIFACT_URL_TEMPLATE: target.artifact_url_template,
		BOUND_ROLLOUT_SHA256SUMS_URL: target.sha256sums_url,
		BOUND_ROLLOUT_SHA256SUMS_SIG_URL: signature?.url ?? "",
		BOUND_ROLLOUT_SIGNING_PUBLIC_KEY: signature?.publicKey ?? "",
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
	/** The version this daemon runs; a target older than it is a downgrade. */
	localVersion: string;
	/** Reads this host's current `service.rollout` settings. */
	getTrust?: () => RolloutTrust | undefined;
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
		// Decide trust before anything is downloaded, executed, or handed to the hook.
		const trust = options.getTrust?.() ?? DEFAULT_ROLLOUT_TRUST;
		const plan = checkRolloutTargetTrust(target, trust, options.localVersion);
		if (!plan.ok) throw new Error(`refusing rollout target: ${plan.error}`);
		const signature = plan.value.signature;
		rmSync(outcomeFile, { force: true });
		const hook = options.env[ROLLOUT_HOOK_ENV];
		if (hook !== undefined && hook.trim() !== "") {
			const { cmd, windowsVerbatimArguments } = rolloutHookSpawnArgs(options.platform, hook);
			const proc = Bun.spawn({
				cmd,
				windowsVerbatimArguments,
				env: { ...options.env, ...rolloutHookEnv(target, outcomeFile, signature) },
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
			const child = spawn(
				paths.execPath,
				upgradeArgv(target, paths.configDir, outcomeFile, signature),
				{
					detached: true,
					stdio: ["ignore", log, log],
					env: options.env,
				},
			);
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

export interface AutoRolloutDeps {
	db: Database;
	siteId: string;
	localVersion: string;
	config: AutoRolloutConfig;
	getTrust?: () => RolloutTrust | undefined;
	now: () => Date;
	fetch?: typeof fetch;
	log?: (message: string, meta?: Record<string, unknown>) => void;
}

export type AutoRolloutTick =
	| {
			action: "skipped";
			reason:
				| "dev-build"
				| "not-modified"
				| "no-release"
				| "prerelease"
				| "incomplete-assets"
				| "untrusted-target";
	  }
	| { action: "up-to-date"; latest: string }
	| { action: "already-targeted"; latest: string }
	| { action: "targeted"; version: string }
	| { action: "error"; error: string };

interface GithubLatestRelease {
	tag_name?: unknown;
	draft?: unknown;
	prerelease?: unknown;
	assets?: Array<{ name?: unknown }>;
}

/**
 * Polls the configured GitHub repository's latest release once and writes
 * `release.target` when a newer, complete release has been published.
 */
export async function pollAutoRolloutOnce(
	deps: AutoRolloutDeps,
	etagState?: { etag?: string },
): Promise<AutoRolloutTick> {
	if (
		isDevVersion(deps.localVersion) ||
		compareSemver(deps.localVersion, deps.localVersion) === null
	) {
		return { action: "skipped", reason: "dev-build" };
	}
	const url = `https://api.github.com/repos/${deps.config.repo}/releases/latest`;
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "bound-auto-rollout",
	};
	if (etagState?.etag) headers["If-None-Match"] = etagState.etag;

	const fetchFn = deps.fetch ?? fetch;
	let response: Response;
	try {
		response = await fetchFn(url, { headers });
	} catch (error) {
		return { action: "error", error: error instanceof Error ? error.message : String(error) };
	}
	if (response.status === 304) return { action: "skipped", reason: "not-modified" };
	if (response.status === 404) return { action: "skipped", reason: "no-release" };
	if (!response.ok)
		return { action: "error", error: `GitHub API returned HTTP ${response.status}` };

	const nextEtag = response.headers.get("etag");
	if (etagState && nextEtag) etagState.etag = nextEtag;

	let body: GithubLatestRelease;
	try {
		body = (await response.json()) as GithubLatestRelease;
	} catch (error) {
		return { action: "error", error: error instanceof Error ? error.message : String(error) };
	}
	if (body.draft === true || body.prerelease === true) {
		return { action: "skipped", reason: "prerelease" };
	}
	if (typeof body.tag_name !== "string") {
		return { action: "skipped", reason: "no-release" };
	}
	const latest = bareVersion(body.tag_name);
	const cmpLocal = compareSemver(latest, deps.localVersion);
	if (cmpLocal === null) return { action: "skipped", reason: "no-release" };
	if (cmpLocal <= 0) return { action: "up-to-date", latest };

	const hasChecksums =
		Array.isArray(body.assets) && body.assets.some((a) => a?.name === "SHA256SUMS");
	if (!hasChecksums) return { action: "skipped", reason: "incomplete-assets" };

	const snapshot = readRolloutSnapshot(deps.db);
	if (snapshot.target !== null) {
		const cmpTarget = compareSemver(latest, snapshot.target.version);
		if (cmpTarget !== null && cmpTarget <= 0) {
			return { action: "already-targeted", latest };
		}
	}

	const target = buildRolloutTarget(
		{
			version: latest,
			repo: deps.config.repo,
			hubFirst: deps.config.hub_first,
			hubOnly: deps.config.scope === "hub",
		},
		deps.now(),
	);
	const trust = deps.getTrust?.() ?? DEFAULT_ROLLOUT_TRUST;
	const plan = checkRolloutTargetTrust(target, trust, deps.localVersion);
	if (!plan.ok) {
		// Retry this release after a local trust edit, even if GitHub's ETag hasn't changed.
		if (etagState) delete etagState.etag;
		deps.log?.("[rollout] Auto-rollout refused to set an untrusted target", {
			version: target.version,
			repo: deps.config.repo,
			error: plan.error,
		});
		return { action: "skipped", reason: "untrusted-target" };
	}
	setRolloutTarget(deps.db, target, deps.siteId);
	deps.log?.("[rollout] Auto-rollout targeted new release", {
		version: target.version,
		scope: deps.config.scope,
		repo: deps.config.repo,
	});
	return { action: "targeted", version: target.version };
}

export interface AutoRolloutHandle {
	stop(): void;
	tick(): Promise<AutoRolloutTick | null>;
}

/** Runs {@link pollAutoRolloutOnce} on `deps.config.interval_ms`, one poll at a time. */
export function startAutoRolloutPoller(deps: AutoRolloutDeps): AutoRolloutHandle {
	let running = false;
	let stopped = false;
	const etagState: { etag?: string } = {};
	const tick = async (): Promise<AutoRolloutTick | null> => {
		if (running || stopped) return null;
		running = true;
		try {
			const res = await pollAutoRolloutOnce(deps, etagState);
			if (res.action === "error") {
				deps.log?.("[rollout] Auto-rollout poll failed", { error: res.error });
			}
			return res;
		} catch (error) {
			deps.log?.("[rollout] Auto-rollout poll failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		} finally {
			running = false;
		}
	};
	const timer = setInterval(() => void tick(), deps.config.interval_ms);
	timer.unref?.();
	return {
		stop() {
			stopped = true;
			clearInterval(timer);
		},
		tick,
	};
}

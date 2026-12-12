/**
 * Cluster-wide staged rollout (#344): the synced `cluster_config` records that
 * drive it and the pure functions every host evaluates over them.
 *
 * - `release.target` names the version every host should run, where its
 *   artifacts and `SHA256SUMS` live, and (optionally) an ML-DSA-87 key that
 *   signs `SHA256SUMS`.
 * - `release.halt` records the first host whose upgrade failed. While it is
 *   live no further host upgrades.
 * - `release.status:<site_id>` records each host's own progress. A host is
 *   `upgraded` only once its upgrade reported success for the target, after
 *   the post-restart stability watch, not when the new daemon first boots.
 *
 * Hosts upgrade one at a time in canary order: spokes in lexical `site_id`
 * order, then the hub (or the hub first when the target sets `hub_first`).
 */

import { z } from "zod";

export const RELEASE_TARGET_KEY = "release.target";
export const RELEASE_HALT_KEY = "release.halt";
export const RELEASE_STATUS_KEY_PREFIX = "release.status:";
/**
 * `cluster_config` key holding cluster dev-mode (`"true"` / `"false"`, default
 * off). With dev-mode on, compiled `dev` builds that can replace their own
 * binary (under `bound supervise` or with `BOUND_ROLLOUT_HOOK`) take part in
 * rollouts, and agents may drive rollouts through the `daemon` tool.
 */
export const CLUSTER_DEV_MODE_KEY = "cluster.dev_mode";

/**
 * Header every mutating `/api/rollout` request must carry (`1`). A custom
 * header forces a CORS preflight the web server never answers, so a page on
 * another origin cannot set a rollout target or flip dev-mode.
 */
export const ROLLOUT_CONTROL_HEADER = "x-bound-rollout-control";

/** Parses a stored dev-mode value; anything but `true` reads as off. */
export function parseClusterDevMode(raw: string | null | undefined): boolean {
	if (raw === null || raw === undefined) return false;
	const trimmed = raw.trim().toLowerCase();
	return trimmed === "true" || trimmed === "1";
}

/** The `cluster_config` key holding one host's rollout status. */
export function releaseStatusKey(siteId: string): string {
	return `${RELEASE_STATUS_KEY_PREFIX}${siteId}`;
}

const nonEmpty = z.string().min(1);

export const releaseTargetSchema = z
	.object({
		/** Release version, `0.0.280` or `v0.0.280`; compared without the `v`. */
		version: nonEmpty,
		/** Per-asset download URL; `{asset}`, `{tag}` and `{version}` are substituted. */
		artifact_url_template: nonEmpty,
		sha256sums_url: nonEmpty,
		/** Detached ML-DSA-87 signature over the exact `SHA256SUMS` bytes. */
		sha256sums_sig_url: nonEmpty.optional(),
		/** Base64 SPKI ML-DSA-87 public key that verifies `sha256sums_sig_url`. */
		signing_public_key: nonEmpty.optional(),
		/** Upgrade the hub before the spokes. */
		hub_first: z.boolean().optional(),
		/** Upgrade only the hub; skip all spokes. */
		hub_only: z.boolean().optional(),
		/** ISO 8601 time the target was set; gates `online_at` of upgraded hosts. */
		set_at: nonEmpty,
	})
	.strict()
	.refine((t) => (t.sha256sums_sig_url === undefined) === (t.signing_public_key === undefined), {
		message: "sha256sums_sig_url and signing_public_key must be set together",
	});
export type ReleaseTarget = z.infer<typeof releaseTargetSchema>;

export const releaseHaltSchema = z
	.object({
		site_id: nonEmpty,
		host_name: nonEmpty,
		version: nonEmpty,
		error: z.string(),
		halted_at: nonEmpty,
	})
	.strict();
export type ReleaseHalt = z.infer<typeof releaseHaltSchema>;

export const releaseHostStatusSchema = z
	.object({
		site_id: nonEmpty,
		version: nonEmpty,
		/** `skipped`: a dev-mode host that cannot upgrade itself (e.g. runs from source). */
		state: z.enum(["upgrading", "upgraded", "failed", "skipped"]),
		at: nonEmpty,
		error: z.string().optional(),
	})
	.strict();
export type ReleaseHostStatus = z.infer<typeof releaseHostStatusSchema>;

/** Parses a stored JSON value against `schema`; null when absent, unparseable or invalid. */
export function parseRolloutRecord<T>(
	schema: z.ZodType<T>,
	raw: string | null | undefined,
): T | null {
	if (raw === null || raw === undefined) return null;
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return null;
	}
	const parsed = schema.safeParse(json);
	return parsed.success ? parsed.data : null;
}

/** `v0.0.280` and `0.0.280` name the same release. */
export function bareVersion(version: string): string {
	return version.startsWith("v") && /^v\d/.test(version) ? version.slice(1) : version;
}

export function versionsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
	if (!a || !b) return false;
	return bareVersion(a) === bareVersion(b);
}

/** True when `version` marks an unversioned local/source dev build. */
export function isDevVersion(version: string | null | undefined): boolean {
	return version !== null && version !== undefined && version.trim().toLowerCase() === "dev";
}

/**
 * Compares two `v?MAJOR.MINOR.PATCH` release versions. Returns -1, 0, or 1,
 * or null when either input is not a three-part release semver (e.g. `"dev"`).
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
	const parse = (v: string): [number, number, number] | null => {
		const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
		if (!m) return null;
		return [Number(m[1]), Number(m[2]), Number(m[3])];
	};
	const pa = parse(a);
	const pb = parse(b);
	if (pa === null || pb === null) return null;
	const [a0, a1, a2] = pa;
	const [b0, b1, b2] = pb;
	if (a0 !== b0) return a0 < b0 ? -1 : 1;
	if (a1 !== b1) return a1 < b1 ? -1 : 1;
	if (a2 !== b2) return a2 < b2 ? -1 : 1;
	return 0;
}

/** Fields an operator (CLI, web UI, or agent) supplies to set a rollout target. */
export interface ReleaseTargetArgs {
	version: string;
	artifactUrlTemplate?: string;
	sha256sumsUrl?: string;
	sha256sumsSigUrl?: string;
	signingPublicKey?: string;
	hubFirst?: boolean;
	hubOnly?: boolean;
	repo?: string;
}

/** GitHub repository whose releases a target defaults to. */
export const DEFAULT_RELEASE_REPO = "bound-agents/bound";

/** Builds a validated target, filling GitHub-release defaults for omitted URLs. */
export function buildReleaseTarget(args: ReleaseTargetArgs, now: Date): ReleaseTarget {
	const repo = args.repo ?? DEFAULT_RELEASE_REPO;
	const tag = `v${bareVersion(args.version)}`;
	const base = `https://github.com/${repo}/releases/download/${tag}`;
	return releaseTargetSchema.parse({
		version: bareVersion(args.version),
		artifact_url_template:
			args.artifactUrlTemplate ?? `https://github.com/${repo}/releases/download/{tag}/{asset}`,
		sha256sums_url: args.sha256sumsUrl ?? `${base}/SHA256SUMS`,
		...(args.sha256sumsSigUrl !== undefined ? { sha256sums_sig_url: args.sha256sumsSigUrl } : {}),
		...(args.signingPublicKey !== undefined ? { signing_public_key: args.signingPublicKey } : {}),
		...(args.hubFirst ? { hub_first: true } : {}),
		...(args.hubOnly ? { hub_only: true } : {}),
		set_at: now.toISOString(),
	});
}

/**
 * Whether `host` participates in `target`: dev builds participate only with
 * cluster dev-mode on, and `hub_only` targets include only the resolved hub.
 */
export function isHostEligibleForRollout(
	host: Pick<RolloutHost, "site_id" | "version">,
	target: ReleaseTarget | null,
	hubSiteId: string | null,
	devMode = false,
): boolean {
	if (isDevVersion(host.version) && !devMode) return false;
	if (target?.hub_only === true) return hubSiteId !== null && host.site_id === hubSiteId;
	return true;
}

/** True when `status` records that the host opted out of `target` (dev-mode, cannot self-upgrade). */
export function statusSkippedFor(
	status: ReleaseHostStatus | undefined,
	target: ReleaseTarget,
): boolean {
	return status?.state === "skipped" && versionsMatch(status.version, target.version);
}

/** Substitutes `{asset}`, `{tag}` (`v`-prefixed) and `{version}` (bare) in an artifact URL template. */
export function expandArtifactUrl(template: string, version: string, asset: string): string {
	const bare = bareVersion(version);
	return template
		.replaceAll("{asset}", asset)
		.replaceAll("{tag}", `v${bare}`)
		.replaceAll("{version}", bare);
}

/** The `hosts` columns the rollout reads. */
export interface RolloutHost {
	site_id: string;
	host_name: string;
	version: string | null;
	online_at: string | null;
}

/**
 * Deterministic canary order: spokes in lexical `site_id` order, then the hub;
 * the hub first instead when `hubFirst`. An unknown hub orders every host as a spoke.
 */
export function canaryOrder(
	hosts: readonly RolloutHost[],
	hubSiteId: string | null,
	hubFirst = false,
): RolloutHost[] {
	const byId = (a: RolloutHost, b: RolloutHost) =>
		a.site_id < b.site_id ? -1 : a.site_id > b.site_id ? 1 : 0;
	const spokes = hosts.filter((h) => h.site_id !== hubSiteId).sort(byId);
	const hub = hosts.filter((h) => h.site_id === hubSiteId);
	return hubFirst ? [...hub, ...spokes] : [...spokes, ...hub];
}

/** True when a host runs the target and has come online since the target was set. */
export function hostCompletedTarget(host: RolloutHost, target: ReleaseTarget): boolean {
	if (!versionsMatch(host.version, target.version)) return false;
	if (host.online_at === null) return false;
	return Date.parse(host.online_at) >= Date.parse(target.set_at);
}

/** True when `status` records a finished, successful upgrade to the target. */
export function statusUpgradedTo(
	status: ReleaseHostStatus | undefined,
	target: ReleaseTarget,
): boolean {
	return status?.state === "upgraded" && versionsMatch(status.version, target.version);
}

/**
 * True when `halt` no longer applies to `target`: there is no target, the halt
 * was recorded for a different version, it predates `target.set_at` (e.g. an
 * out-of-order sync write from an earlier attempt), or the halted host itself
 * has since recorded `upgraded` for `target`.
 */
export function isRolloutHaltStale(
	halt: ReleaseHalt,
	target: ReleaseTarget | null,
	statuses: readonly ReleaseHostStatus[] = [],
): boolean {
	if (target === null) return true;
	if (!versionsMatch(halt.version, target.version)) return true;
	const haltedMs = Date.parse(halt.halted_at);
	const setAtMs = Date.parse(target.set_at);
	if (Number.isFinite(haltedMs) && Number.isFinite(setAtMs) && haltedMs < setAtMs) return true;
	const haltedStatus = statuses.find((s) => s.site_id === halt.site_id);
	return statusUpgradedTo(haltedStatus, target);
}

export type RolloutGate =
	| { eligible: true }
	| {
			eligible: false;
			reason: "no-target" | "halted" | "already-upgraded" | "waiting" | "unknown-host" | "skipped";
			/** For `waiting`: the earlier host that has not finished yet. */
			waitingOn?: string;
	  };

export interface RolloutGateInput {
	target: ReleaseTarget | null;
	halt: ReleaseHalt | null;
	statuses: readonly ReleaseHostStatus[];
	hosts: readonly RolloutHost[];
	hubSiteId: string | null;
	siteId: string;
	/** This host's running version (authoritative over its possibly stale `hosts` row). */
	localVersion: string;
	/** Cluster dev-mode: dev builds take part in the canary order. */
	devMode?: boolean;
}

/**
 * Whether `siteId` may start its upgrade now: a target is set, no halt is
 * live, this host does not already run the target, and every host before it
 * in canary order runs the target, has come online since it was set, and has
 * recorded `upgraded` for it. The status is what closes the stability window:
 * a new daemon registers its version at boot, before the upgrade that started
 * it has finished watching it, and a rollback inside that window must still
 * stop the next host.
 */
export function evaluateRolloutStep(input: RolloutGateInput): RolloutGate {
	const { target, halt, statuses, hosts, hubSiteId, siteId, localVersion } = input;
	const devMode = input.devMode === true;
	if (target === null) return { eligible: false, reason: "no-target" };
	if (isDevVersion(localVersion) && !devMode) return { eligible: false, reason: "skipped" };
	if (target.hub_only === true && (hubSiteId === null || siteId !== hubSiteId)) {
		return { eligible: false, reason: "skipped" };
	}
	const effectiveHalt = halt !== null && !isRolloutHaltStale(halt, target, statuses) ? halt : null;
	if (effectiveHalt !== null) return { eligible: false, reason: "halted" };
	if (versionsMatch(localVersion, target.version)) {
		return { eligible: false, reason: "already-upgraded" };
	}
	const order = canaryOrder(hosts, hubSiteId, target.hub_first === true).filter((h) =>
		isHostEligibleForRollout(h, target, hubSiteId, devMode),
	);
	const index = order.findIndex((h) => h.site_id === siteId);
	if (index === -1) return { eligible: false, reason: "unknown-host" };
	const statusBySite = new Map(statuses.map((s) => [s.site_id, s]));
	for (const prior of order.slice(0, index)) {
		const priorStatus = statusBySite.get(prior.site_id);
		if (statusSkippedFor(priorStatus, target)) continue;
		if (!hostCompletedTarget(prior, target) || !statusUpgradedTo(priorStatus, target)) {
			return { eligible: false, reason: "waiting", waitingOn: prior.site_id };
		}
	}
	return { eligible: true };
}

export type RolloutHostState = "upgraded" | "pending" | "upgrading" | "halted" | "skipped";

export interface RolloutHostView {
	site_id: string;
	host_name: string;
	version: string | null;
	online_at: string | null;
	is_hub: boolean;
	state: RolloutHostState;
	error?: string;
}

export interface RolloutView {
	target: ReleaseTarget | null;
	halt: ReleaseHalt | null;
	hosts: RolloutHostView[];
	/** Cluster dev-mode (`cluster.dev_mode`). */
	dev_mode: boolean;
}

export interface RolloutViewInput {
	target: ReleaseTarget | null;
	halt: ReleaseHalt | null;
	statuses: readonly ReleaseHostStatus[];
	hosts: readonly RolloutHost[];
	hubSiteId: string | null;
	devMode?: boolean;
}

/** Per-host rollout state in canary order, for `boundctl rollout status` and `/api/rollout`. */
export function computeRolloutView(input: RolloutViewInput): RolloutView {
	const { target, halt, statuses, hosts, hubSiteId } = input;
	const devMode = input.devMode === true;
	const effectiveHalt = halt !== null && !isRolloutHaltStale(halt, target, statuses) ? halt : null;
	const order = canaryOrder(hosts, hubSiteId, target?.hub_first === true);
	const statusBySite = new Map(statuses.map((s) => [s.site_id, s]));
	const views = order.map((host): RolloutHostView => {
		const base = {
			site_id: host.site_id,
			host_name: host.host_name,
			version: host.version,
			online_at: host.online_at,
			is_hub: host.site_id === hubSiteId,
		};
		if (target === null) return { ...base, state: "pending" };
		if (effectiveHalt !== null && effectiveHalt.site_id === host.site_id) {
			return { ...base, state: "halted", error: effectiveHalt.error };
		}
		if (!isHostEligibleForRollout(host, target, hubSiteId, devMode)) {
			return { ...base, state: "skipped" };
		}
		const status = statusBySite.get(host.site_id);
		if (statusSkippedFor(status, target)) return { ...base, state: "skipped" };
		if (statusUpgradedTo(status, target)) return { ...base, state: "upgraded" };
		if (status && versionsMatch(status.version, target.version) && status.state === "upgrading") {
			return { ...base, state: "upgrading" };
		}
		return { ...base, state: "pending" };
	});
	return { target, halt: effectiveHalt, hosts: views, dev_mode: devMode };
}

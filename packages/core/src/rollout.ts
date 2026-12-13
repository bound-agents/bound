/**
 * Read and write the synced staged-rollout records (#344). Every write goes
 * through `insertRow` / `updateRow` / `softDelete` (invariant #1) so the
 * target, halt and per-host statuses replicate to every host.
 */

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	CLUSTER_DEV_MODE_KEY,
	computeRolloutView,
	isRolloutComplete,
	parseClusterDevMode,
	parseRolloutRecord,
	RELEASE_HALT_KEY,
	RELEASE_STATUS_KEY_PREFIX,
	RELEASE_TARGET_KEY,
	type ReleaseHalt,
	type ReleaseHostStatus,
	type ReleaseTarget,
	type RolloutHost,
	type RolloutView,
	releaseHaltSchema,
	releaseHostStatusSchema,
	releaseStatusKey,
	releaseTargetSchema,
	versionsMatch,
} from "@bound/shared";
import { insertRow, softDelete, updateRow, withTx } from "./change-log";
import { findLiveAdvisoryByTitle } from "./repositories/advisories";
import {
	findClusterConfigKeyByKeyIncludingDeleted,
	findClusterConfigValueByKey,
	listClusterConfigEntriesByPrefix,
} from "./repositories/cluster-config";
import { findHostSiteIdByName, listHostRolloutRows } from "./repositories/hosts";

/** `cluster_config` key naming the hub host (set by `boundctl set-hub`). */
const CLUSTER_HUB_KEY = "cluster_hub";

/** Advisory type for a halted rollout. */
export const ROLLOUT_HALT_ADVISORY_TYPE = "rollout";

/** Everything a host needs to evaluate the rollout. */
export interface RolloutSnapshot {
	target: ReleaseTarget | null;
	halt: ReleaseHalt | null;
	statuses: ReleaseHostStatus[];
	hosts: RolloutHost[];
	hubSiteId: string | null;
	/** Cluster dev-mode (`cluster.dev_mode`). */
	devMode: boolean;
}

/** Whether cluster dev-mode is on (`cluster.dev_mode`; off when unset). */
export function getClusterDevMode(db: Database): boolean {
	return parseClusterDevMode(findClusterConfigValueByKey(db, CLUSTER_DEV_MODE_KEY)?.value);
}

/** Turns cluster dev-mode on or off; the value replicates to every host. */
export function setClusterDevMode(db: Database, enabled: boolean, siteId: string): void {
	upsertClusterConfigValue(db, CLUSTER_DEV_MODE_KEY, enabled ? "true" : "false", siteId);
}

function readRolloutTarget(db: Database): ReleaseTarget | null {
	return parseRolloutRecord(
		releaseTargetSchema,
		findClusterConfigValueByKey(db, RELEASE_TARGET_KEY)?.value,
	);
}

function readRolloutHalt(db: Database): ReleaseHalt | null {
	return parseRolloutRecord(
		releaseHaltSchema,
		findClusterConfigValueByKey(db, RELEASE_HALT_KEY)?.value,
	);
}

function listRolloutStatuses(db: Database): ReleaseHostStatus[] {
	const statuses: ReleaseHostStatus[] = [];
	for (const row of listClusterConfigEntriesByPrefix(db, RELEASE_STATUS_KEY_PREFIX)) {
		const status = parseRolloutRecord(releaseHostStatusSchema, row.value);
		if (status) statuses.push(status);
	}
	return statuses;
}

/** The hub's site id: `cluster_hub` names a host, resolved through `hosts`. */
function resolveHubSiteId(db: Database): string | null {
	const hubName = findClusterConfigValueByKey(db, CLUSTER_HUB_KEY)?.value;
	if (!hubName) return null;
	return findHostSiteIdByName(db, hubName)?.site_id ?? null;
}

export function readRolloutSnapshot(db: Database, hubSiteId?: string | null): RolloutSnapshot {
	return {
		target: readRolloutTarget(db),
		halt: readRolloutHalt(db),
		statuses: listRolloutStatuses(db),
		hosts: listHostRolloutRows(db),
		hubSiteId: hubSiteId === undefined ? resolveHubSiteId(db) : hubSiteId,
		devMode: getClusterDevMode(db),
	};
}

export function loadRolloutView(db: Database, hubSiteId?: string | null): RolloutView {
	return computeRolloutView(readRolloutSnapshot(db, hubSiteId));
}

/** Upserts a cluster_config row; a tombstoned key is un-tombstoned by UPDATE, never re-INSERTed. */
function upsertClusterConfigValue(db: Database, key: string, value: string, siteId: string): void {
	if (findClusterConfigKeyByKeyIncludingDeleted(db, key) !== null) {
		updateRow(db, "cluster_config", key, { value, deleted: 0 }, siteId);
	} else {
		insertRow(
			db,
			"cluster_config",
			{ key, value, modified_at: new Date().toISOString(), deleted: 0 },
			siteId,
		);
	}
}

function softDeleteIfLive(db: Database, key: string, siteId: string): void {
	if (findClusterConfigValueByKey(db, key) !== null) {
		softDelete(db, "cluster_config", key, siteId);
	}
}

function clearStatuses(db: Database, siteId: string, preserveInFlightVersion?: string): void {
	for (const row of listClusterConfigEntriesByPrefix(db, RELEASE_STATUS_KEY_PREFIX)) {
		const status = parseRolloutRecord(releaseHostStatusSchema, row.value);
		if (status?.state === "upgrading" && versionsMatch(status.version, preserveInFlightVersion))
			continue;
		softDelete(db, "cluster_config", row.key, siteId);
	}
}

/**
 * Sets the rollout target, clearing the halt and prior acknowledgements.
 * Keep same-version attempts in flight: the new daemon may already be running
 * while the previous launch is still watching for a rollback.
 */
export function setRolloutTarget(db: Database, target: ReleaseTarget, siteId: string): void {
	const parsed = releaseTargetSchema.parse(target);
	withTx(db, () => {
		const previous = readRolloutTarget(db);
		upsertClusterConfigValue(db, RELEASE_TARGET_KEY, JSON.stringify(parsed), siteId);
		softDeleteIfLive(db, RELEASE_HALT_KEY, siteId);
		clearStatuses(
			db,
			siteId,
			versionsMatch(previous?.version, parsed.version) ? parsed.version : undefined,
		);
	});
}

/** Clears the target, any halt, and every per-host status. */
export function clearRolloutTarget(db: Database, siteId: string): void {
	db.transaction(() => {
		softDeleteIfLive(db, RELEASE_TARGET_KEY, siteId);
		softDeleteIfLive(db, RELEASE_HALT_KEY, siteId);
		clearStatuses(db, siteId);
	})();
}

/**
 * Retires a completed rollout (#670): clears the target, halt and per-host
 * statuses only while `expected` (matched by version and `set_at`) is still
 * the live target and {@link isRolloutComplete} holds over a snapshot read in
 * the same transaction. A target replaced since `expected` was read, including
 * a new rollout of the same version, is left alone. Returns whether it cleared.
 */
export function clearCompletedRolloutTarget(
	db: Database,
	expected: ReleaseTarget,
	siteId: string,
	hubSiteId?: string | null,
): boolean {
	return withTx(db, () => {
		const snapshot = readRolloutSnapshot(db, hubSiteId);
		const live = snapshot.target;
		if (
			live === null ||
			!versionsMatch(live.version, expected.version) ||
			live.set_at !== expected.set_at
		) {
			return false;
		}
		if (!isRolloutComplete(snapshot)) return false;
		softDeleteIfLive(db, RELEASE_TARGET_KEY, siteId);
		softDeleteIfLive(db, RELEASE_HALT_KEY, siteId);
		clearStatuses(db, siteId);
		return true;
	});
}

/** Lifts a halt without changing the target; the failed host retries on its next tick. */
export function resumeRollout(db: Database, siteId: string): boolean {
	const halt = readRolloutHalt(db);
	db.transaction(() => {
		softDeleteIfLive(db, RELEASE_HALT_KEY, siteId);
		if (halt) softDeleteIfLive(db, releaseStatusKey(halt.site_id), siteId);
	})();
	return halt !== null;
}

/**
 * Soft-deletes `release.halt` without touching any host's `release.status:*`
 * row. Used by the reconciler to clear a stale halt once the halted host has
 * reached `upgraded` on the target or a newer target superseded the halt.
 */
export function clearRolloutHalt(db: Database, siteId: string): boolean {
	const halt = readRolloutHalt(db);
	if (halt === null) return false;
	softDeleteIfLive(db, RELEASE_HALT_KEY, siteId);
	return true;
}

export function recordRolloutStatus(db: Database, status: ReleaseHostStatus, siteId: string): void {
	const parsed = releaseHostStatusSchema.parse(status);
	upsertClusterConfigValue(db, releaseStatusKey(parsed.site_id), JSON.stringify(parsed), siteId);
}

/** Title of the advisory filed for a halt; one advisory per (host, version). */
export function rolloutHaltAdvisoryTitle(halt: Pick<ReleaseHalt, "host_name" | "version">): string {
	return `Rollout to ${halt.version} halted: ${halt.host_name} failed to upgrade`;
}

/**
 * Halts the rollout cluster-wide: writes `release.halt` (unless one is already
 * live), marks this host's status failed, and files one advisory. Returns the
 * advisory id, or null when an advisory with the same title already exists.
 */
export function haltRollout(db: Database, halt: ReleaseHalt, siteId: string): string | null {
	const parsed = releaseHaltSchema.parse(halt);
	const title = rolloutHaltAdvisoryTitle(parsed);
	let advisoryId: string | null = null;
	db.transaction(() => {
		if (readRolloutHalt(db) === null) {
			upsertClusterConfigValue(db, RELEASE_HALT_KEY, JSON.stringify(parsed), siteId);
		}
		recordRolloutStatus(
			db,
			{
				site_id: parsed.site_id,
				version: parsed.version,
				state: "failed",
				at: parsed.halted_at,
				error: parsed.error,
			},
			siteId,
		);
		if (findLiveAdvisoryByTitle(db, title) !== null) return;
		advisoryId = randomUUID();
		insertRow(
			db,
			"advisories",
			{
				id: advisoryId,
				type: ROLLOUT_HALT_ADVISORY_TYPE,
				status: "proposed",
				title,
				detail: `${parsed.host_name} (${parsed.site_id}) could not upgrade to ${parsed.version} and rolled back. Later hosts were left on their current version.\n\n${parsed.error}`,
				action:
					"Fix the release or the host, then `boundctl rollout resume` (retry the same target) or `boundctl rollout set` (a new target). `boundctl rollout clear` abandons the rollout.",
				impact:
					"The cluster-wide rollout is halted until the target is resumed, re-set or cleared.",
				evidence: JSON.stringify(parsed),
				proposed_at: parsed.halted_at,
				defer_until: null,
				resolved_at: null,
				modified_at: parsed.halted_at,
				created_by: siteId,
				thread_id: null,
				resolved_by: null,
				resolution_note: null,
				deleted: 0,
			},
			siteId,
		);
	})();
	return advisoryId;
}

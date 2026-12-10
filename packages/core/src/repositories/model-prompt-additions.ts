import type { Database } from "bun:sqlite";
import {
	composePromptAdditionText,
	computeEffectiveModelGroups,
	deriveFamilyGroups,
	type EffectiveModelGroup,
	type FamilySeedSource,
	parseStoredModelGroups,
	parseStoredPromptAdditions,
	type ResolvedPromptAddition,
	ROUTING_MODEL_GROUPS_KEY,
	ROUTING_PROMPT_ADDITIONS_KEY,
	resolvePromptAdditionsForModel,
	type StoredModelGroups,
	type StoredPromptAdditions,
} from "@bound/shared";
import { insertRow, softDelete, updateRow } from "../change-log";
import {
	findClusterConfigKeyByKeyIncludingDeleted,
	findClusterConfigValueByKey,
} from "./cluster-config";
import { listHostSiteIdNameAndModels } from "./hosts";

/**
 * Replicated model groups and attachable prompt additions (#568). Both live in
 * `cluster_config` (LWW): `routing.model_groups` holds operator group edits and
 * `routing.prompt_additions` holds the named additions with their attachments.
 * Family-seeded groups are derived from the `family` every host advertises on
 * its `hosts.models` routes, so they track the live catalog without a write.
 */

/** Operator group edits; empty when unset or malformed. */
export function getStoredModelGroups(db: Database): StoredModelGroups {
	return parseStoredModelGroups(findClusterConfigValueByKey(db, ROUTING_MODEL_GROUPS_KEY)?.value);
}

/** Stored prompt additions; empty when unset or malformed. */
export function getStoredPromptAdditions(db: Database): StoredPromptAdditions {
	return parseStoredPromptAdditions(
		findClusterConfigValueByKey(db, ROUTING_PROMPT_ADDITIONS_KEY)?.value,
	);
}

/** Every advertised route's `(logical_model, family)` across live host rows. */
export function listAdvertisedFamilySources(db: Database): FamilySeedSource[] {
	const out: FamilySeedSource[] = [];
	for (const host of listHostSiteIdNameAndModels(db)) {
		if (!host.models) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(host.models);
		} catch {
			continue;
		}
		if (!Array.isArray(parsed)) continue;
		for (const entry of parsed) {
			if (!entry || typeof entry !== "object") continue;
			const { logical_model, family } = entry as Record<string, unknown>;
			if (typeof logical_model === "string" && typeof family === "string") {
				out.push({ logical_model, family });
			}
		}
	}
	return out;
}

/** Family seeds (group id → sorted logical models) from the advertised catalog. */
export function getFamilyGroupSeeds(db: Database): Map<string, string[]> {
	return deriveFamilyGroups(listAdvertisedFamilySources(db));
}

/** Effective groups: family seeds merged with operator edits, sorted by id. */
export function getEffectiveModelGroups(db: Database): EffectiveModelGroup[] {
	return computeEffectiveModelGroups(getFamilyGroupSeeds(db), getStoredModelGroups(db));
}

/**
 * The prompt additions that apply to `logicalModel`. Returns `[]` without
 * scanning `hosts` when no addition exists, so the per-turn cost of an
 * unconfigured cluster is one `cluster_config` lookup.
 */
export function resolveModelPromptAdditions(
	db: Database,
	logicalModel: string | undefined,
): ResolvedPromptAddition[] {
	if (!logicalModel) return [];
	const additions = getStoredPromptAdditions(db);
	if (Object.keys(additions).length === 0) return [];
	const needsGroups = Object.values(additions).some((a) => a.groups.length > 0);
	const groups = needsGroups ? getEffectiveModelGroups(db) : [];
	return resolvePromptAdditionsForModel(logicalModel, groups, additions);
}

/** {@link resolveModelPromptAdditions} composed into one prompt block, or `undefined`. */
export function resolveModelPromptAdditionText(
	db: Database,
	logicalModel: string | undefined,
): string | undefined {
	return composePromptAdditionText(resolveModelPromptAdditions(db, logicalModel));
}

function writeJsonKey(db: Database, key: string, value: object, siteId: string): void {
	const existing = findClusterConfigKeyByKeyIncludingDeleted(db, key);
	if (Object.keys(value).length === 0) {
		if (existing && findClusterConfigValueByKey(db, key)) {
			softDelete(db, "cluster_config", key, siteId);
		}
		return;
	}
	const serialized = JSON.stringify(sortKeys(value));
	if (existing) {
		updateRow(db, "cluster_config", key, { value: serialized, deleted: 0 }, siteId);
	} else {
		insertRow(
			db,
			"cluster_config",
			{ key, value: serialized, modified_at: new Date().toISOString(), deleted: 0 },
			siteId,
		);
	}
}

function sortKeys<T extends object>(value: T): T {
	const out: Record<string, unknown> = {};
	for (const k of Object.keys(value).sort()) out[k] = (value as Record<string, unknown>)[k];
	return out as T;
}

/** Replace the stored group edits (an empty map tombstones the row). */
export function saveStoredModelGroups(
	db: Database,
	groups: StoredModelGroups,
	siteId: string,
): void {
	writeJsonKey(db, ROUTING_MODEL_GROUPS_KEY, groups, siteId);
}

/** Replace the stored prompt additions (an empty map tombstones the row). */
export function saveStoredPromptAdditions(
	db: Database,
	additions: StoredPromptAdditions,
	siteId: string,
): void {
	writeJsonKey(db, ROUTING_PROMPT_ADDITIONS_KEY, additions, siteId);
}

import type { Database } from "bun:sqlite";
import { insertRow, softDelete, updateRow } from "../change-log";
import {
	findClusterConfigKeyByKeyIncludingDeleted,
	findClusterConfigValueByKey,
} from "./cluster-config";

/**
 * Operator skill toggles (#514): one `cluster_config` row keyed
 * `skills.disabled` whose value is a sorted JSON array of disabled skill keys.
 * A key is the name the agent sees — a local skill's `name`, or an MCP skill's
 * source-qualified `<server>/<name>`. Disabled skills drop out of the agent's
 * skill index, `skill list`, and activation. The row replicates, so one toggle
 * governs every host. An empty list tombstones the row; re-disabling
 * un-tombstones it.
 */
const SKILLS_DISABLED_KEY = "skills.disabled";

function parseKeyList(value: string): string[] {
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string");
	} catch {
		// Malformed row — treat as nothing disabled rather than hiding every skill.
		return [];
	}
}

/** Skill keys the operator disabled; empty when none. */
export function getDisabledSkillKeys(db: Database): Set<string> {
	const row = findClusterConfigValueByKey(db, SKILLS_DISABLED_KEY);
	return new Set(row ? parseKeyList(row.value) : []);
}

/**
 * Enable or disable one skill key. Returns the disabled set after the write,
 * sorted. A no-op toggle writes nothing.
 */
export function setSkillEnabled(
	db: Database,
	skillKey: string,
	enabled: boolean,
	siteId: string,
): string[] {
	const current = getDisabledSkillKeys(db);
	if (current.has(skillKey) !== enabled) return [...current].sort();
	if (enabled) current.delete(skillKey);
	else current.add(skillKey);
	const next = [...current].sort();
	const existing = findClusterConfigKeyByKeyIncludingDeleted(db, SKILLS_DISABLED_KEY);
	if (next.length === 0) {
		if (existing) softDelete(db, "cluster_config", SKILLS_DISABLED_KEY, siteId);
		return next;
	}
	const value = JSON.stringify(next);
	if (existing) {
		updateRow(db, "cluster_config", SKILLS_DISABLED_KEY, { value, deleted: 0 }, siteId);
	} else {
		insertRow(
			db,
			"cluster_config",
			{ key: SKILLS_DISABLED_KEY, value, modified_at: new Date().toISOString(), deleted: 0 },
			siteId,
		);
	}
	return next;
}

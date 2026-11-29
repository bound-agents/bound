import type { Database } from "bun:sqlite";
import { findClusterConfigValueByKey } from "@bound/core";
import { AGENT_NAME_CLUSTER_CONFIG_KEY } from "@bound/shared";

/**
 * Load the main agent's configured name (#339) from the synced
 * `cluster_config['agent_name']` row, trimmed, or null when unset or blank.
 *
 * No cache, for the same reason as `loadPersona`: the value is a synced LWW
 * row, and a peer's edit lands via changelog replay with no local signal to
 * invalidate a memoized copy. The lookup is a one-row primary-key read.
 */
export function loadAgentName(db: Database): string | null {
	const value = findClusterConfigValueByKey(db, AGENT_NAME_CLUSTER_CONFIG_KEY)?.value.trim();
	return value ? value : null;
}

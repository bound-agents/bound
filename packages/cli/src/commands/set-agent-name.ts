import { findClusterConfigValueByKey, softDelete } from "@bound/core";
import { AGENT_NAME_CLUSTER_CONFIG_KEY } from "@bound/shared";
import { normalizeAgentName } from "@bound/shared/agent-name";
import { openBoundDBWithSite, resolveDataDir, upsertClusterConfig } from "../lib/db";

export interface SetAgentNameArgs {
	/** The new name. Ignored when `clear` is set. */
	name?: string;
	/** Clear the configured name (soft-delete the row). */
	clear?: boolean;
	configDir?: string;
}

/**
 * Set or clear the cluster-wide main-agent name (`cluster_config['agent_name']`, #339).
 *
 * The name is a single synced LWW row, read live (no cache). It is stamped onto
 * each main→aux seed message at insert, so aux threads see the main agent as
 * the named sender. Clearing soft-deletes the row; a later set un-tombstones it.
 */
export async function runSetAgentName(args: SetAgentNameArgs): Promise<void> {
	let value: string | null = null;
	if (!args.clear) {
		if (args.name === undefined) {
			throw new Error("A name is required. Pass <name>, or --clear to remove the name.");
		}
		const normalized = normalizeAgentName(args.name);
		if (!normalized.ok) throw new Error(normalized.error);
		value = normalized.value;
	}

	const dataDir = resolveDataDir(args.configDir);
	const { db, siteId } = openBoundDBWithSite(dataDir);
	try {
		if (value === null) {
			if (findClusterConfigValueByKey(db, AGENT_NAME_CLUSTER_CONFIG_KEY)) {
				softDelete(db, "cluster_config", AGENT_NAME_CLUSTER_CONFIG_KEY, siteId);
			}
			console.log("Agent name cleared. It will propagate to all hosts on next sync.");
			return;
		}
		upsertClusterConfig(db, AGENT_NAME_CLUSTER_CONFIG_KEY, value, siteId);
		console.log(`Agent name set to "${value}". It will propagate to all hosts on next sync.`);
	} finally {
		db.close();
	}
}

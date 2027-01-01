/**
 * The cluster-wide switch from modified_at merging of `tasks` copies to keyed
 * merging (#1112, task-row-merge.ts).
 *
 * The switch is one `cluster_config` row. Only the hub writes it, and only once
 * every live host row shows the host writes the task ordering keys: it carries
 * `task_row_keys_capable = 1` AND a `version` at least TASK_ROW_KEYS_MIN_VERSION
 * (repositories/hosts.ts). The flag alone is not enough: a host rolled back to an
 * older release keeps the 1 in its own row, since that release's bootstrap never
 * resets a column it does not know, and keeps advertising it while writing
 * un-bumped keys. The hub holds every host row, while a spoke that has not
 * finished syncing may not. The row replicates like any other. Once it exists,
 * tombstoned or not, keyed merging stays on: a host row that later fails the
 * check (a stale host returning, or a host rolled back) cannot move the cluster
 * back. Such a host is refused sync instead, until it runs a release that writes
 * the keys.
 */

import type { Database } from "bun:sqlite";
import { insertRow } from "./change-log";
import { findClusterConfigRowByKeyIncludingDeleted } from "./repositories/cluster-config";
import {
	allLiveHostsWriteTaskRowKeys,
	findHostTaskRowKeysCapabilityById,
} from "./repositories/hosts";

export const KEYED_TASK_MERGE_KEY = "sync.keyed_task_merge";

/** Whether this host merges `tasks` copies by their keys. */
export function isKeyedTaskMergeOn(db: Database): boolean {
	// Partial test schemas may omit cluster_config; production always has it.
	const hasTable =
		db
			.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cluster_config'")
			.get() !== null;
	return hasTable && findClusterConfigRowByKeyIncludingDeleted(db, KEYED_TASK_MERGE_KEY) !== null;
}

/**
 * Hub only: turn keyed merging on when every live host writes the keys.
 * Returns whether it is on afterwards. Writes at most once per cluster.
 */
export function switchOnKeyedTaskMerge(db: Database, siteId: string): boolean {
	if (isKeyedTaskMergeOn(db)) return true;
	if (!allLiveHostsWriteTaskRowKeys(db)) return false;
	insertRow(
		db,
		"cluster_config",
		{ key: KEYED_TASK_MERGE_KEY, value: "on", modified_at: new Date().toISOString(), deleted: 0 },
		siteId,
	);
	return true;
}

/**
 * Whether sync with `peerSiteId` must be refused: keyed merging is on and the
 * peer does not write the keys (flag and version, see above). `advertised` is
 * the verdict on the peer's own host row in the frame being handled, which is
 * newer than the stored one. A peer with no live host row is not refused: a
 * joining host's first batch carries its row.
 */
export function refusesTaskRowKeylessPeer(
	db: Database,
	peerSiteId: string,
	advertised?: boolean,
): boolean {
	if (!isKeyedTaskMergeOn(db)) return false;
	const capable = advertised ?? findHostTaskRowKeysCapabilityById(db, peerSiteId);
	return capable === false;
}

/** The refusal message every sync path logs or throws. */
export function taskRowKeysUpgradeRequired(peerSiteId: string): string {
	return `Sync refused: keyed task merging is on and host ${peerSiteId} does not write task ordering keys (task_row_keys_capable); upgrade it to resume sync`;
}

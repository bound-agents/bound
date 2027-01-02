/** #1085 R-ET178, R-ET179: eviction-probe wiring between the relay processor and the scheduler. */

import {
	createExternalWakeEvictionProbe,
	createPeerExternalWakeProbeAsker,
	type ExternalWakeEvictionProbe,
	isTaskEvictable,
	type RelayProcessor,
} from "@bound/agent";
import type { AppContext } from "@bound/core";

type TopologyRole = Parameters<typeof createPeerExternalWakeProbeAsker>[0]["topologyRole"];

/**
 * Sets the route host's eviction rule (R-ET179) to the scheduler's eviction selector for one
 * task, with the same thresholds, and returns the probe the scheduler asks before it evicts
 * a marked task (R-ET178). The probe always asks the route host and holds the task when it
 * does not answer (R-ET184).
 */
export function wireExternalWakeEviction(
	appContext: Pick<AppContext, "db" | "siteId">,
	relay: Pick<RelayProcessor, "setExternalWakeEvictionRule">,
	topologyRole: TopologyRole,
): ExternalWakeEvictionProbe {
	const { db, siteId } = appContext;
	relay.setExternalWakeEvictionRule((task) =>
		typeof task.id === "string" ? isTaskEvictable(db, task.id) : false,
	);
	return createExternalWakeEvictionProbe({
		db,
		siteId,
		askPeer: createPeerExternalWakeProbeAsker({ db, siteId, topologyRole }),
	});
}

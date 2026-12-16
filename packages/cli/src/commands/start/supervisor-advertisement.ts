import type { Database } from "bun:sqlite";
import { findHostSupervisorById, updateRow } from "@bound/core";
import {
	type DaemonControlStatus,
	type HostSupervisorAdvertisement,
	serializeHostSupervisor,
} from "@bound/shared";

/**
 * The supervisor this daemon advertises (#754): the supervisor.json record when
 * `bound supervise` runs this daemon, otherwise null (a leftover supervisor.json
 * from an earlier service run is not this daemon's supervisor).
 */
export function supervisorAdvertisementFrom(
	status: Pick<DaemonControlStatus, "supervised" | "supervisor">,
): HostSupervisorAdvertisement | null {
	if (!status.supervised || !status.supervisor) return null;
	const { pid, startedAt, commit, capabilities } = status.supervisor;
	return { pid, startedAt, commit, capabilities: [...capabilities] };
}

/**
 * Advertise this host's supervisor cluster-wide on the synced `hosts.supervisor`
 * column (#754) so `rollout_status` on any host shows a peer's supervisor commit
 * and whether it is stale. Routed through the outbox and skipped when the stored
 * value already matches; a missing host row is a no-op (registration runs first).
 */
export function publishHostSupervisor(
	db: Database,
	siteId: string,
	ad: HostSupervisorAdvertisement | null,
): void {
	const row = findHostSupervisorById(db, siteId);
	if (!row) return;
	const next = ad ? serializeHostSupervisor(ad) : null;
	if (row.supervisor === next) return;
	updateRow(db, "hosts", siteId, { supervisor: next }, siteId);
}

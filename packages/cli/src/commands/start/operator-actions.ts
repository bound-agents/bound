/**
 * Operator actions served by the local web API (`/api/status/*`) and driven by
 * `boundctl`. Each action is a pure adapter over live node state so the route
 * layer stays transport-only and the role/availability decisions are testable
 * without a running daemon.
 */

import type { ForceSyncReconnect, SyncReconnectOutcome } from "@bound/web";

/** The slice of `WsSyncClient` the reconnect action drives. */
export interface ReconnectableSyncClient {
	forceReconnect(reason?: string): "cycling" | "dialing" | "in_progress" | "stopped";
}

export interface SyncReconnectActionDeps {
	/** This host's cluster role, read live (a SIGHUP can change `sync.hub`). */
	role: () => "hub" | "spoke" | undefined;
	/** The spoke's hub client; null until sync init or when sync is off. */
	client: () => ReconnectableSyncClient | null;
}

/**
 * Build the `sync-reconnect` operator action (#377). A hub has no hub socket of
 * its own (spokes dial it), so the action refuses there instead of reporting a
 * no-op success. On a spoke it calls `forceReconnect("operator")` and returns
 * the client's own outcome. It never starts a separate backfill: the reconnect's
 * `handleOpen` re-drains the changelog from `last_sent` and schedules the
 * reconnect backfill itself.
 */
export function createSyncReconnectAction(deps: SyncReconnectActionDeps): ForceSyncReconnect {
	return (): SyncReconnectOutcome => {
		if (deps.role() === "hub") {
			return {
				ok: false,
				reason: "hub_role",
				message:
					"This host is the hub; it has no hub connection to cycle. Run sync-reconnect on the wedged spoke.",
			};
		}
		const client = deps.client();
		if (!client) {
			return {
				ok: false,
				reason: "no_client",
				message: "No hub sync client is running on this host (sync not configured or not started).",
			};
		}
		const result = client.forceReconnect("operator");
		if (result === "stopped") {
			return {
				ok: false,
				reason: "stopped",
				message: "The hub sync client is shutting down; no reconnect was started.",
			};
		}
		return { ok: true, result };
	};
}

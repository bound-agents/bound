import type { Database } from "bun:sqlite";
import {
	clearClusterNetworkPolicy,
	getClusterNetworkPolicy,
	getHostMetaSiteId,
	setClusterNetworkPolicy,
} from "@bound/core";
import {
	clusterNetworkPolicySchema,
	mergeNetworkPolicies,
	type NetworkConfig,
	type NetworkPolicyLayer,
} from "@bound/shared";
import { Hono } from "hono";

/**
 * This host's `network` config section: `null` when unset, `"invalid"` when the
 * section failed validation (the guest fails closed), or the parsed value.
 */
export type HostNetworkConfigGetter = () => NetworkConfig | null | "invalid";

/**
 * Replicated network access control (#590) at `/api/network-policy`.
 *
 * `GET /` returns the cluster base policy stored in `cluster_config`, this
 * host's own `network` section, and the effective policy the bms_bash guest
 * boots with on this host. `PUT /` replaces the cluster policy (replicates to
 * every host); `DELETE /` clears it.
 */
export function createNetworkPolicyRoutes(db: Database, hostNetwork?: HostNetworkConfigGetter) {
	function snapshot() {
		const cluster = getClusterNetworkPolicy(db);
		const host = hostNetwork ? hostNetwork() : null;
		const clusterLayer: NetworkPolicyLayer =
			cluster.status === "unset" ? null : cluster.status === "ok" ? cluster.policy : "invalid";
		return {
			cluster: {
				status: cluster.status,
				policy: cluster.status === "ok" ? cluster.policy : null,
				modified_at: cluster.status === "unset" ? null : cluster.modified_at,
			},
			host:
				host === "invalid"
					? { status: "invalid" as const, policy: null }
					: host === null
						? { status: "unset" as const, policy: null }
						: { status: "ok" as const, policy: host },
			effective: mergeNetworkPolicies(clusterLayer, host),
		};
	}

	const app = new Hono()
		.get("/", (c) => {
			try {
				return c.json(snapshot());
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to read network policy", details: message }, 500);
			}
		})
		.put("/", async (c) => {
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Body must be JSON" }, 400);
			}
			const parsed = clusterNetworkPolicySchema.safeParse(body);
			if (!parsed.success) {
				return c.json(
					{
						error: "Invalid network policy",
						details: parsed.error.issues.map((issue) => issue.message).join("; "),
					},
					400,
				);
			}
			try {
				setClusterNetworkPolicy(db, parsed.data, getHostMetaSiteId(db));
				return c.json(snapshot());
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to save network policy", details: message }, 500);
			}
		})
		.delete("/", (c) => {
			try {
				clearClusterNetworkPolicy(db, getHostMetaSiteId(db));
				return c.json(snapshot());
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to clear network policy", details: message }, 500);
			}
		});

	return app;
}

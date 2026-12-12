/**
 * Network access gate for the native web tools (`web_fetch`, `web_search`).
 *
 * The tools follow the same replicated network policy as the `bms_bash`
 * guest (#590): the cluster base in `cluster_config['network.policy']`
 * narrowed by this host's own `network` config section. `jail: true` on either
 * layer (or an invalid layer, which fails closed) blocks both tools;
 * `allowed_hosts` limits every request hop to the listed host names.
 */
import type { Database } from "bun:sqlite";
import { getClusterNetworkPolicy } from "@bound/core";
import {
	allowedHostCovers,
	type EffectiveNetworkPolicy,
	mergeNetworkPolicies,
	type NetworkPolicyLayer,
} from "@bound/shared";

/** The cluster policy row as one merge layer, read fail-closed. */
function clusterLayer(db: Database): NetworkPolicyLayer {
	try {
		const state = getClusterNetworkPolicy(db);
		if (state.status === "unset") return null;
		return state.status === "ok" ? state.policy : "invalid";
	} catch {
		return "invalid";
	}
}

/** This host's effective web network policy right now. */
export function resolveWebNetworkPolicy(
	db: Database,
	hostLayer?: () => NetworkPolicyLayer,
): EffectiveNetworkPolicy {
	let host: NetworkPolicyLayer = null;
	try {
		host = hostLayer ? hostLayer() : null;
	} catch {
		host = "invalid";
	}
	return mergeNetworkPolicies(clusterLayer(db), host);
}

/** Normalize a URL hostname for allowlist comparison. */
function normalizeHostname(hostname: string): string {
	return hostname
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "")
		.toLowerCase();
}

/** Whether `policy` lets a request reach `hostname`. */
export function webHostAllowed(policy: EffectiveNetworkPolicy, hostname: string): boolean {
	if (policy === "deny") return false;
	if (policy === "allow") return true;
	const name = normalizeHostname(hostname);
	return policy.allowedHosts.some((entry) => allowedHostCovers(entry, name));
}

/** Operator-facing reason a web tool is blocked, or null when it may run. */
export function webPolicyBlockReason(policy: EffectiveNetworkPolicy): string | null {
	return policy === "deny"
		? "the network policy on this host is jailed (network.policy jail: true, or an invalid network policy)"
		: null;
}

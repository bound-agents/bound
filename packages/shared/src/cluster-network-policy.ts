/**
 * Replicated network access control for the bms_bash sandbox guest (#590).
 *
 * The cluster base policy lives in synced `cluster_config` under
 * {@link CLUSTER_NETWORK_POLICY_KEY} as a JSON value validated by
 * {@link clusterNetworkPolicySchema} (the same `jail` / `allowed_hosts`
 * contract as a host's `network` config section). Each host's effective policy
 * is {@link mergeNetworkPolicies} of the cluster base and its own `network`
 * section: a host can add restrictions on top of the cluster base and can never
 * loosen it.
 */
import { z } from "zod";
import { allowedHostSchema } from "./config-schemas.js";

/** `cluster_config` key holding the replicated network access policy. */
export const CLUSTER_NETWORK_POLICY_KEY = "network.policy";

/** The stored `cluster_config['network.policy']` value. */
export const clusterNetworkPolicySchema = z
	.strictObject({
		/** `true`: every host's guest boots with no network device. */
		jail: z.boolean().default(false),
		/** Host names every host's guest may reach; no host may widen it. */
		allowed_hosts: z.array(allowedHostSchema).min(1).optional(),
	})
	.superRefine((value, ctx) => {
		if (value.jail && value.allowed_hosts) {
			ctx.addIssue({
				code: "custom",
				path: ["allowed_hosts"],
				message:
					"allowed_hosts cannot be combined with jail: true. A jailed guest has no network device; remove one of the two.",
			});
		}
	})
	.transform(({ jail, allowed_hosts }) =>
		allowed_hosts ? { jail, allowed_hosts: [...new Set(allowed_hosts)] } : { jail },
	);

export type ClusterNetworkPolicy = z.infer<typeof clusterNetworkPolicySchema>;

/**
 * One layer of network policy: a parsed policy, `null` when the layer is not
 * configured, or `"invalid"` when it is present but failed validation (which
 * fails closed to deny).
 */
export type NetworkPolicyLayer =
	{ jail: boolean; allowed_hosts?: readonly string[] } | null | "invalid";

/**
 * The guest network a host boots: `"deny"` (no network device), `"allow"`
 * (host network), or `{ allowedHosts }` (TCP to those names only). Same shape as
 * the sandbox's `UnkernelNetworkPolicy`.
 */
export type EffectiveNetworkPolicy = "allow" | "deny" | { allowedHosts: string[] };

/** Parse a stored value; `"invalid"` when malformed (callers fail closed). */
export function parseClusterNetworkPolicy(value: string): ClusterNetworkPolicy | "invalid" {
	let raw: unknown;
	try {
		raw = JSON.parse(value);
	} catch {
		return "invalid";
	}
	const parsed = clusterNetworkPolicySchema.safeParse(raw);
	return parsed.success ? parsed.data : "invalid";
}

/**
 * Whether allowlist entry `outer` admits every name `inner` admits. Entries are
 * lower-cased host names, `*.` wildcards (every subdomain, not the apex), or
 * IPv4 literals.
 */
export function allowedHostCovers(outer: string, inner: string): boolean {
	if (outer === inner) return true;
	if (!outer.startsWith("*.")) return false;
	return inner.endsWith(outer.slice(1));
}

/**
 * Entries admitted by both lists: each entry of one list kept when an entry of
 * the other covers it. Names reachable under both lists stay reachable; no name
 * outside either list is added.
 */
export function intersectAllowedHosts(a: readonly string[], b: readonly string[]): string[] {
	const out = new Set<string>();
	for (const host of a) if (b.some((other) => allowedHostCovers(other, host))) out.add(host);
	for (const host of b) if (a.some((other) => allowedHostCovers(other, host))) out.add(host);
	return [...out].sort();
}

/**
 * Effective guest network policy from the replicated cluster base and this
 * host's own `network` section. The host layer only narrows:
 *
 * - either layer invalid, or either `jail: true` → `"deny"`;
 * - both allowlists → their intersection (`"deny"` when empty);
 * - one allowlist → that allowlist;
 * - neither → `"allow"`.
 */
export function mergeNetworkPolicies(
	cluster: NetworkPolicyLayer,
	host: NetworkPolicyLayer,
): EffectiveNetworkPolicy {
	if (cluster === "invalid" || host === "invalid") return "deny";
	if (cluster?.jail || host?.jail) return "deny";
	const clusterHosts = cluster?.allowed_hosts;
	const hostHosts = host?.allowed_hosts;
	if (clusterHosts && hostHosts) {
		const both = intersectAllowedHosts(clusterHosts, hostHosts);
		return both.length > 0 ? { allowedHosts: both } : "deny";
	}
	const only = clusterHosts ?? hostHosts;
	return only ? { allowedHosts: [...only] } : "allow";
}

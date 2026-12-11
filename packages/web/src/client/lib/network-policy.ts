/** Client-side shapes and formatting for `/api/network-policy` (#590). */

interface NetworkPolicyValue {
	jail: boolean;
	allowed_hosts?: string[];
}

export interface NetworkPolicyLayerView {
	status: "unset" | "ok" | "invalid";
	policy: NetworkPolicyValue | null;
}

export type EffectivePolicyView = "allow" | "deny" | { allowedHosts: string[] };

export interface NetworkPolicySnapshot {
	cluster: NetworkPolicyLayerView & { modified_at: string | null };
	host: NetworkPolicyLayerView;
	effective: EffectivePolicyView;
}

/** One-line summary of a policy layer. */
export function describeLayer(layer: NetworkPolicyLayerView): string {
	if (layer.status === "unset") return "Not set";
	if (layer.status === "invalid" || !layer.policy) return "Invalid (denies network)";
	if (layer.policy.jail) return "Jail (loopback only)";
	if (layer.policy.allowed_hosts) return `Allowed hosts: ${layer.policy.allowed_hosts.join(", ")}`;
	return "Host network";
}

/** One-line summary of the guest network this host boots. */
export function describeEffectivePolicy(policy: EffectivePolicyView): string {
	if (policy === "allow") return "Host network";
	if (policy === "deny") return "No network";
	return `Only ${policy.allowedHosts.join(", ")}`;
}

/** Allowlist entries from a textarea: split on newlines, commas, and spaces. */
export function parseAllowedHostsInput(text: string): string[] {
	return [
		...new Set(
			text
				.split(/[\s,]+/)
				.map((entry) => entry.trim())
				.filter((entry) => entry.length > 0),
		),
	];
}

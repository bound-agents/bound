import { describe, expect, it } from "bun:test";
import {
	allowedHostCovers,
	clusterNetworkPolicySchema,
	intersectAllowedHosts,
	mergeNetworkPolicies,
	parseClusterNetworkPolicy,
} from "../cluster-network-policy";
import { sandboxConfigSchema, unifiedConfigSchema } from "../config-schemas";

describe("clusterNetworkPolicySchema (#590)", () => {
	it("normalizes allowlist entries and rejects unknown keys, jail + allowlist, and bad hosts", () => {
		expect(clusterNetworkPolicySchema.parse({})).toEqual({ jail: false });
		expect(
			clusterNetworkPolicySchema.parse({ allowed_hosts: ["API.Example.com.", "api.example.com"] }),
		).toEqual({ jail: false, allowed_hosts: ["api.example.com"] });
		expect(clusterNetworkPolicySchema.safeParse({ jail: true, extra: 1 }).success).toBe(false);
		expect(
			clusterNetworkPolicySchema.safeParse({ jail: true, allowed_hosts: ["a.example"] }).success,
		).toBe(false);
		expect(clusterNetworkPolicySchema.safeParse({ allowed_hosts: ["https://x"] }).success).toBe(
			false,
		);
		expect(clusterNetworkPolicySchema.safeParse({ allowed_hosts: [] }).success).toBe(false);
	});

	it("parses stored values and reports malformed ones as invalid", () => {
		expect(parseClusterNetworkPolicy('{"jail":true}')).toEqual({ jail: true });
		expect(parseClusterNetworkPolicy("{")).toBe("invalid");
		expect(parseClusterNetworkPolicy('{"jail":"yes"}')).toBe("invalid");
	});
});

describe("allowlist intersection", () => {
	it("treats a wildcard as covering subdomains but not the apex", () => {
		expect(allowedHostCovers("*.example.com", "api.example.com")).toBe(true);
		expect(allowedHostCovers("*.example.com", "*.cdn.example.com")).toBe(true);
		expect(allowedHostCovers("*.example.com", "example.com")).toBe(false);
		expect(allowedHostCovers("api.example.com", "*.example.com")).toBe(false);
	});

	it("keeps only names both lists admit", () => {
		expect(intersectAllowedHosts(["*.example.com", "a.org"], ["api.example.com", "b.org"])).toEqual(
			["api.example.com"],
		);
		expect(intersectAllowedHosts(["a.org"], ["*.org"])).toEqual(["a.org"]);
		expect(intersectAllowedHosts(["a.org"], ["b.org"])).toEqual([]);
	});
});

describe("mergeNetworkPolicies (#590)", () => {
	it("allows the network only when neither layer restricts it", () => {
		expect(mergeNetworkPolicies(null, null)).toBe("allow");
		expect(mergeNetworkPolicies({ jail: false }, { jail: false })).toBe("allow");
	});

	it("never lets a host loosen a cluster jail or allowlist", () => {
		expect(mergeNetworkPolicies({ jail: true }, { jail: false })).toBe("deny");
		expect(mergeNetworkPolicies({ jail: true }, null)).toBe("deny");
		expect(
			mergeNetworkPolicies({ jail: false, allowed_hosts: ["a.example"] }, { jail: false }),
		).toEqual({ allowedHosts: ["a.example"] });
		expect(
			mergeNetworkPolicies(
				{ jail: false, allowed_hosts: ["a.example"] },
				{ jail: false, allowed_hosts: ["a.example", "b.example"] },
			),
		).toEqual({ allowedHosts: ["a.example"] });
	});

	it("lets a host add restrictions to an open or allowlisted cluster", () => {
		expect(mergeNetworkPolicies(null, { jail: true })).toBe("deny");
		expect(
			mergeNetworkPolicies({ jail: false }, { jail: false, allowed_hosts: ["h.example"] }),
		).toEqual({ allowedHosts: ["h.example"] });
		expect(
			mergeNetworkPolicies(
				{ jail: false, allowed_hosts: ["a.example"] },
				{ jail: false, allowed_hosts: ["b.example"] },
			),
		).toBe("deny");
	});

	it("fails closed when either layer is invalid", () => {
		expect(mergeNetworkPolicies("invalid", null)).toBe("deny");
		expect(mergeNetworkPolicies(null, "invalid")).toBe("deny");
	});
});

describe("sandboxConfigSchema (#599)", () => {
	it("defaults to debian with offline fallback (R-ET39)", () => {
		expect(sandboxConfigSchema.parse({})).toEqual({ distro: "debian", offline_fallback: true });
	});

	it("accepts named distros and a local image file", () => {
		expect(sandboxConfigSchema.parse({ distro: "alpine", offline_fallback: false })).toEqual({
			distro: "alpine",
			offline_fallback: false,
		});
		expect(sandboxConfigSchema.parse({ distro: "builtin" }).distro).toBe("builtin");
		expect(sandboxConfigSchema.parse({ distro: { file: "images/root.erofs" } }).distro).toEqual({
			file: "images/root.erofs",
		});
	});

	it("rejects unknown distros, empty file paths, and unknown keys", () => {
		expect(sandboxConfigSchema.safeParse({ distro: "arch" }).success).toBe(false);
		expect(sandboxConfigSchema.safeParse({ distro: { file: "" } }).success).toBe(false);
		expect(sandboxConfigSchema.safeParse({ distro: { file: "x", extra: 1 } }).success).toBe(false);
		expect(sandboxConfigSchema.safeParse({ rootfs: "alpine" }).success).toBe(false);
	});

	it("is a section of the unified config", () => {
		expect(unifiedConfigSchema.safeParse({ sandbox: { distro: "debian" } }).success).toBe(true);
	});
});

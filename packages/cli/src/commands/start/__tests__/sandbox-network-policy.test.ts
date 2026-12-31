/**
 * #465: the bms_bash guest's network jail is opt-in through `network.json`.
 */

import { describe, expect, it } from "bun:test";
import { networkSchema, sandboxConfigSchema } from "@bound/shared";
import {
	applySandboxNetworkPolicy,
	resolveSandboxDistro,
	resolveSandboxNetworkPolicy,
} from "../sandbox.js";

describe("resolveSandboxNetworkPolicy", () => {
	it("allows the network when network.json is absent", () => {
		expect(resolveSandboxNetworkPolicy(undefined)).toBe("allow");
	});

	it("allows the network when jail is unset or false", () => {
		const unset = networkSchema.parse({});
		expect(resolveSandboxNetworkPolicy({ ok: true, value: unset })).toBe("allow");
		const off = networkSchema.parse({ jail: false });
		expect(resolveSandboxNetworkPolicy({ ok: true, value: off })).toBe("allow");
	});

	it("denies the network when jail is true", () => {
		const on = networkSchema.parse({ jail: true });
		expect(resolveSandboxNetworkPolicy({ ok: true, value: on })).toBe("deny");
	});

	it("narrows the network to allowed_hosts when set (#551)", () => {
		const listed = networkSchema.parse({ allowed_hosts: ["api.github.com"] });
		expect(resolveSandboxNetworkPolicy({ ok: true, value: listed })).toEqual({
			allowedHosts: ["api.github.com"],
		});
	});

	it("fails closed when network.json is present but invalid", () => {
		const error = { ok: false, error: { message: "bad", filename: "network.json" } } as const;
		expect(
			resolveSandboxNetworkPolicy(
				error as unknown as Parameters<typeof resolveSandboxNetworkPolicy>[0],
			),
		).toBe("deny");
	});

	it("never lets the host section loosen the replicated cluster policy (#590)", () => {
		const off = { ok: true as const, value: networkSchema.parse({ jail: false }) };
		const jailed = { status: "ok" as const, policy: { jail: true }, modified_at: "t" };
		expect(resolveSandboxNetworkPolicy(off, jailed)).toBe("deny");
		expect(resolveSandboxNetworkPolicy(undefined, jailed)).toBe("deny");
		const listed = {
			status: "ok" as const,
			policy: { jail: false, allowed_hosts: ["a.example"] },
			modified_at: "t",
		};
		expect(resolveSandboxNetworkPolicy(off, listed)).toEqual({ allowedHosts: ["a.example"] });
		expect(resolveSandboxNetworkPolicy(off, { status: "invalid", modified_at: "t" })).toBe("deny");
		expect(resolveSandboxNetworkPolicy(off, { status: "unset" })).toBe("allow");
	});
});

describe("resolveSandboxDistro (#599)", () => {
	const section = (value: unknown) => ({
		ok: true as const,
		value: sandboxConfigSchema.parse(value),
	});

	it("defaults an unconfigured host to debian with offline fallback (R-ET39)", () => {
		// No sandbox section: offline, a cached alpine image boots before the base system.
		expect(resolveSandboxDistro(undefined)).toEqual({
			kind: "named",
			name: "debian",
			offlineFallback: true,
			offlineAlternate: "alpine",
		});
		// A present section, even empty, never switches distro by itself.
		expect(resolveSandboxDistro(section({}))).toEqual({
			kind: "named",
			name: "debian",
			offlineFallback: true,
		});
	});

	it("keeps an explicitly configured alpine host on alpine", () => {
		expect(resolveSandboxDistro(section({ distro: "alpine" }))).toEqual({
			kind: "named",
			name: "alpine",
			offlineFallback: true,
		});
	});

	it("maps named, builtin, and file distros", () => {
		expect(resolveSandboxDistro(section({ distro: "debian", offline_fallback: false }))).toEqual({
			kind: "named",
			name: "debian",
			offlineFallback: false,
		});
		expect(resolveSandboxDistro(section({ distro: "builtin" }))).toEqual({ kind: "builtin" });
		expect(resolveSandboxDistro(section({ distro: { file: "root.erofs" } }))).toEqual({
			kind: "file",
			path: "root.erofs",
		});
	});

	it("boots the embedded base system when the section is invalid", () => {
		const invalid = { ok: false, error: { message: "bad", filename: "sandbox.json" } };
		expect(
			resolveSandboxDistro(invalid as unknown as Parameters<typeof resolveSandboxDistro>[0]),
		).toEqual({ kind: "builtin" });
	});
});

describe("applySandboxNetworkPolicy", () => {
	it("no-ops when sandbox is null or policy is unchanged, and updates when changed", async () => {
		const calls: unknown[] = [];
		const logs: string[] = [];
		const appContext = {
			optionalConfig: {
				network: { ok: true as const, value: networkSchema.parse({ jail: true }) },
			},
			logger: { info: (msg: string) => logs.push(msg) },
		} as unknown as Parameters<typeof applySandboxNetworkPolicy>[0];

		await applySandboxNetworkPolicy(appContext, null);
		expect(calls).toEqual([]);

		const sandbox = {
			executor: {
				network: "allow",
				setNetwork: async (next: unknown) => {
					calls.push(next);
					sandbox.executor.network = next as string;
				},
			},
		} as unknown as NonNullable<Parameters<typeof applySandboxNetworkPolicy>[1]>;

		await applySandboxNetworkPolicy(appContext, sandbox);
		expect(calls).toEqual(["deny"]);
		expect(logs).toHaveLength(1);

		// Calling again with identical policy is a no-op
		await applySandboxNetworkPolicy(appContext, sandbox);
		expect(calls).toEqual(["deny"]);
	});
});

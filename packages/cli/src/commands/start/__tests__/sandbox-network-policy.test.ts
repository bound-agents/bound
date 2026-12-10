/**
 * #465: the bms_bash guest's network jail is opt-in through `network.json`.
 */

import { describe, expect, it } from "bun:test";
import { networkSchema } from "@bound/shared";
import { applySandboxNetworkPolicy, resolveSandboxNetworkPolicy } from "../sandbox.js";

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

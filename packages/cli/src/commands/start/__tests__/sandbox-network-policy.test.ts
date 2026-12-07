/**
 * #465: the bms_bash guest's network jail is opt-in through `network.json`.
 */

import { describe, expect, it } from "bun:test";
import { networkSchema } from "@bound/shared";
import { resolveSandboxNetworkPolicy } from "../sandbox.js";

describe("resolveSandboxNetworkPolicy", () => {
	it("allows the network when network.json is absent", () => {
		expect(resolveSandboxNetworkPolicy(undefined)).toBe("allow");
	});

	it("allows the network when jail is unset or false", () => {
		const unset = networkSchema.parse({ allowedUrlPrefixes: [], allowedMethods: [] });
		expect(resolveSandboxNetworkPolicy({ ok: true, value: unset })).toBe("allow");
		const off = networkSchema.parse({ jail: false });
		expect(resolveSandboxNetworkPolicy({ ok: true, value: off })).toBe("allow");
	});

	it("denies the network when jail is true", () => {
		const on = networkSchema.parse({ jail: true });
		expect(resolveSandboxNetworkPolicy({ ok: true, value: on })).toBe("deny");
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

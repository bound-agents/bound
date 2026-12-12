import { describe, expect, it } from "bun:test";
import { describeProviderRow, settingToChoice, type WebSearchProviderRow } from "../web-search";

const row = (over: Partial<WebSearchProviderRow>): WebSearchProviderRow => ({
	id: "exa",
	name: "Exa",
	keyless: true,
	key: "none",
	eligible: true,
	cooldown_until: null,
	env: "EXA_API_KEY",
	credential_id: "websearch:exa:api_key",
	...over,
});

describe("web search client helpers", () => {
	it("maps stored settings to form choices", () => {
		expect(settingToChoice(false)).toBe("off");
		expect(settingToChoice("random")).toBe("random");
		expect(settingToChoice("tavily")).toBe("tavily");
		expect(settingToChoice("unknown")).toBe("random");
	});

	it("describes key source, availability, and live cooldowns", () => {
		expect(describeProviderRow(row({}))).toBe("keyless");
		expect(describeProviderRow(row({ key: "env" }))).toBe("key: EXA_API_KEY");
		expect(describeProviderRow(row({ key: "credential" }))).toBe("key: credential");
		expect(describeProviderRow(row({ id: "tavily", keyless: false, eligible: false }))).toBe(
			"no key · unavailable",
		);
		const later = new Date(10_000).toISOString();
		expect(describeProviderRow(row({ cooldown_until: later }), 5_000)).toContain(
			"cooling down until",
		);
		expect(describeProviderRow(row({ cooldown_until: later }), 20_000)).toBe("keyless");
	});
});

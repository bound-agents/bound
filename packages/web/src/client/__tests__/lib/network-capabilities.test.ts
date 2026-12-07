import { describe, expect, it } from "bun:test";
import {
	CAPABILITY_EXPAND_LIMIT,
	groupByProvider,
	startsExpanded,
} from "../../lib/network-capabilities";

describe("groupByProvider", () => {
	it("groups provider-prefixed labels and strips the prefix", () => {
		expect(
			groupByProvider(["bedrock:opus", "copilot:gpt-4o", "bedrock:haiku", "copilot:auto"]),
		).toEqual([
			{ name: "bedrock", items: ["opus", "haiku"] },
			{ name: "copilot", items: ["gpt-4o", "auto"] },
		]);
	});

	it("puts unprefixed labels in a trailing unnamed group", () => {
		expect(groupByProvider(["haiku", "ollama:llama", "gpt-x"])).toEqual([
			{ name: "ollama", items: ["llama"] },
			{ name: "", items: ["haiku", "gpt-x"] },
		]);
	});

	it("keeps colons after the first one inside the item", () => {
		expect(groupByProvider(["bedrock:nova-lite-v1:0"])).toEqual([
			{ name: "bedrock", items: ["nova-lite-v1:0"] },
		]);
	});

	it("returns no groups for no labels", () => {
		expect(groupByProvider([])).toEqual([]);
	});
});

describe("startsExpanded", () => {
	it("expands short lists and collapses long ones", () => {
		expect(startsExpanded(0)).toBe(true);
		expect(startsExpanded(CAPABILITY_EXPAND_LIMIT)).toBe(true);
		expect(startsExpanded(CAPABILITY_EXPAND_LIMIT + 1)).toBe(false);
	});
});

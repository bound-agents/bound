import { describe, expect, it } from "bun:test";
import {
	composeModelSystemPromptSuffix,
	composePromptAdditionText,
	computeEffectiveModelGroups,
	deriveFamilyGroups,
	parseStoredModelGroups,
	parseStoredPromptAdditions,
	resolvePromptAdditionsForModel,
	slugifyGroupId,
} from "../model-prompt-additions";

describe("deriveFamilyGroups", () => {
	it("seeds a group per family plus a root group spanning sibling families", () => {
		const seeds = deriveFamilyGroups([
			{ logical_model: "claude-opus-5-5", family: "claude-opus" },
			{ logical_model: "claude-sonnet-5", family: "claude-sonnet" },
			{ logical_model: "claude-opus-5-5", family: "claude-opus" },
			{ logical_model: "gpt-6-sol", family: "gpt" },
			{ logical_model: "orphan" },
			{ family: "nobody" },
		]);
		expect([...seeds.keys()]).toEqual(["claude", "claude-opus", "claude-sonnet", "gpt"]);
		expect(seeds.get("claude")).toEqual(["claude-opus-5-5", "claude-sonnet-5"]);
		expect(seeds.get("claude-opus")).toEqual(["claude-opus-5-5"]);
		expect(seeds.get("gpt")).toEqual(["gpt-6-sol"]);
	});

	it("slugs free-form family names into valid ids", () => {
		expect(slugifyGroupId("Gemini Flash")).toBe("gemini-flash");
		expect(slugifyGroupId("--")).toBeNull();
	});
});

describe("computeEffectiveModelGroups", () => {
	it("applies added and excluded members to seeds and keeps custom groups", () => {
		const groups = computeEffectiveModelGroups(new Map([["claude", ["a", "b"]]]), {
			claude: { members: ["c"], excluded: ["b"] },
			mine: { label: "Mine", members: ["z", "a"], excluded: [] },
		});
		expect(groups).toEqual([
			{
				id: "claude",
				label: "claude",
				seeded: true,
				members: ["a", "c"],
				seed_members: ["a", "b"],
				added: ["c"],
				excluded: ["b"],
			},
			{
				id: "mine",
				label: "Mine",
				seeded: false,
				members: ["a", "z"],
				seed_members: [],
				added: ["z", "a"],
				excluded: [],
			},
		]);
	});
});

describe("resolvePromptAdditionsForModel", () => {
	const groups = computeEffectiveModelGroups(new Map([["claude", ["claude-opus-5-5"]]]), {});

	it("unions direct and group attachments in id order, deduplicating text", () => {
		const resolved = resolvePromptAdditionsForModel("claude-opus-5-5", groups, {
			b: { name: "B", text: "be brief", groups: ["claude"], models: ["claude-opus-5-5"] },
			a: { name: "A", text: "  cite sources  ", groups: [], models: ["claude-opus-5-5"] },
			c: { name: "C dup", text: "be brief", groups: ["claude"], models: [] },
			d: { name: "D other", text: "gpt only", groups: [], models: ["gpt-6-sol"] },
			e: { name: "E empty", text: "   ", groups: ["claude"], models: [] },
		});
		expect(resolved.map((r) => r.id)).toEqual(["a", "b"]);
		expect(resolved[1]?.via).toEqual(["model", "group:claude"]);
		expect(composePromptAdditionText(resolved)).toBe("cite sources\n\nbe brief");
	});

	it("returns nothing for an unattached model", () => {
		expect(composePromptAdditionText(resolvePromptAdditionsForModel("x", groups, {}))).toBe(
			undefined,
		);
	});
});

describe("parsing and composition", () => {
	it("drops malformed entries instead of failing the whole row", () => {
		expect(parseStoredModelGroups("not json")).toEqual({});
		expect(
			parseStoredModelGroups(
				JSON.stringify({ ok: { members: ["b", "a", "a"] }, "Bad Id": { members: [] }, x: 3 }),
			),
		).toEqual({ ok: { members: ["a", "b"], excluded: [] } });
		expect(
			parseStoredPromptAdditions(
				JSON.stringify({ p: { name: "P", text: "t" }, q: { name: "", text: "t" } }),
			),
		).toEqual({ p: { name: "P", text: "t", groups: [], models: [] } });
	});

	it("keeps the per-route suffix first", () => {
		expect(composeModelSystemPromptSuffix("route", "added")).toBe("route\n\nadded");
		expect(composeModelSystemPromptSuffix(undefined, "added")).toBe("added");
		expect(composeModelSystemPromptSuffix("route", undefined)).toBe("route");
		expect(composeModelSystemPromptSuffix(undefined, undefined)).toBeUndefined();
	});
});

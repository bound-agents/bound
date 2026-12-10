import { describe, expect, it } from "bun:test";
import type { ModelGroupInfo, PromptAdditionInfo } from "@bound/client";
import {
	additionsForModel,
	groupEditFor,
	isAttached,
	slugId,
	sortGroups,
	uniqueId,
} from "../prompt-additions";

const seeded: ModelGroupInfo = {
	id: "claude",
	label: "claude",
	seeded: true,
	members: ["a", "b"],
	seed_members: ["a", "b"],
	added: [],
	excluded: [],
};
const custom: ModelGroupInfo = {
	id: "mine",
	label: "Mine",
	seeded: false,
	members: ["c"],
	seed_members: [],
	added: ["c"],
	excluded: [],
};
const addition = (id: string, groups: string[], models: string[]): PromptAdditionInfo => ({
	id,
	name: id,
	text: id,
	groups,
	models,
});

describe("prompt-additions UI helpers", () => {
	it("derives unique slug ids", () => {
		expect(slugId("  My Style! ")).toBe("my-style");
		expect(slugId("!!")).toBeNull();
		expect(uniqueId("Style", ["style", "style-2"])).toBe("style-3");
	});

	it("reports direct and group attachments for a model", () => {
		const list = [
			addition("z", ["claude"], []),
			addition("a", [], ["a"]),
			addition("q", [], ["x"]),
		];
		expect(isAttached(list[1] as PromptAdditionInfo, { model: "a" })).toBe(true);
		expect(isAttached(list[0] as PromptAdditionInfo, { group: "mine" })).toBe(false);
		expect(
			additionsForModel("a", [seeded, custom], list).map((r) => [r.addition.id, r.via]),
		).toEqual([
			["a", ["model"]],
			["z", ["group:claude"]],
		]);
	});

	it("turns a member list into the stored edit", () => {
		expect(groupEditFor(seeded, ["a", "d"])).toEqual({ members: ["d"], excluded: ["b"] });
		expect(groupEditFor(custom, ["e", "c"])).toEqual({
			label: "Mine",
			members: ["c", "e"],
			excluded: [],
		});
	});

	it("lists family groups before custom ones", () => {
		expect(sortGroups([custom, seeded]).map((g) => g.id)).toEqual(["claude", "mine"]);
	});
});

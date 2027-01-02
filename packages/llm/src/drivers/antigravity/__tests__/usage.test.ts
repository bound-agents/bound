import { describe, expect, it } from "bun:test";
import { exhaustedAgyModels, parseAgyModels, parseAgyUsage } from "../usage";

const bucket = (id: string, window: string, fraction: number, reset: string) => ({
	id,
	name: `${window} limit`,
	window,
	remaining_fraction: fraction,
	reset_time: reset,
});

/** The shape `agy usage --json` printed in probe 37, trimmed. */
function usage(gemini: [number, number], thirdParty: [number, number]) {
	return JSON.stringify({
		conversation_id: "",
		status: "SUCCESS",
		response: "Gemini Models\tWeekly Limit Remaining\t99%\t...",
		command: {
			name: "usage",
			data: {
				description: "...",
				groups: [
					{
						name: "Gemini Models",
						description:
							"Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen, Orchestrator (Neon), Orchestrator (Carbon)",
						buckets: [
							bucket("gemini-weekly", "weekly", gemini[0], "2027-01-05T22:07:58Z"),
							bucket("gemini-5h", "5h", gemini[1], "2026-12-31T04:35:23Z"),
						],
					},
					{
						name: "Claude and GPT models",
						description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
						buckets: [
							bucket("3p-weekly", "weekly", thirdParty[0], "2027-01-05T23:00:58Z"),
							bucket("3p-5h", "5h", thirdParty[1], "2026-12-31T03:30:33Z"),
						],
					},
				],
			},
		},
	});
}

const MODELS = {
	models: {
		availableModels: [
			{ modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
			{ modelId: "gemini-4-hydrogen-low", name: "Gemini Hydrogen (Low)" },
			{ modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
			{ modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
			{ modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
		],
		currentModelId: "gemini-4-neon-high",
	},
};

describe("model discovery (R-ET27)", () => {
	it("reads the harness's model list with the thinking level split off", () => {
		const models = parseAgyModels(MODELS);
		expect(models.map((m) => m.modelId)).toEqual(
			MODELS.models.availableModels.map((m) => m.modelId),
		);
		expect(models[0]).toEqual({
			modelId: "gemini-4-neon-high",
			name: "Gemini Neon (High)",
			family: "Gemini Neon",
			level: "High",
		});
		// A parenthesis that is not a level stays in the family.
		expect(models[2]).toMatchObject({ family: "Orchestrator (Neon)", level: null });
	});
	it("drops malformed entries and duplicates, and tolerates a missing list", () => {
		expect(
			parseAgyModels({
				models: {
					availableModels: [
						{ modelId: "a", name: "A" },
						{ modelId: "a", name: "A" },
						{ modelId: 3 },
						null,
						{ modelId: "", name: "x" },
					],
				},
			}).map((m) => m.modelId),
		).toEqual(["a"]);
		expect(parseAgyModels({})).toEqual([]);
		expect(parseAgyModels(null)).toEqual([]);
	});
});

describe("agy usage --json (R-ET28)", () => {
	it("reads each group's models and limits with their reset times", () => {
		const u = parseAgyUsage(usage([0.98, 0.5], [0.96, 0.97]));
		expect(u.groups.map((g) => g.name)).toEqual(["Gemini Models", "Claude and GPT models"]);
		expect(u.groups[1]?.models).toEqual(["Claude Opus 5.5", "Claude Sonnet 5.5"]);
		expect(u.groups[0]?.models).toContain("Orchestrator (Neon)");
		expect(u.groups[0]?.limits[1]).toEqual({
			id: "gemini-5h",
			window: "5h",
			remainingFraction: 0.5,
			resetsAt: Date.parse("2026-12-31T04:35:23Z"),
		});
	});
	it("rejects output that is not a usage reading", () => {
		expect(() => parseAgyUsage("not json")).toThrow();
		expect(() => parseAgyUsage(JSON.stringify({ status: "ERROR", error: "x" }))).toThrow(/usage/);
		expect(() => parseAgyUsage(JSON.stringify({ command: { data: {} } }))).toThrow(/usage/);
	});
	it("skips limits with no usable fraction or reset time", () => {
		const raw = JSON.parse(usage([0, 1], [1, 1]));
		raw.command.data.groups[0].buckets[0].reset_time = "soon";
		raw.command.data.groups[0].buckets[1].remaining_fraction = "lots";
		expect(parseAgyUsage(JSON.stringify(raw)).groups[0]?.limits).toEqual([]);
	});
});

describe("zero quota is a rate limit until the reset (R-ET29)", () => {
	const models = parseAgyModels(MODELS);
	const now = Date.parse("2026-12-31T00:00:00Z");

	it("reports every model a spent limit covers, and only those", () => {
		const out = exhaustedAgyModels(parseAgyUsage(usage([0.9, 0], [0.9, 0.9])), models, now);
		expect([...out.keys()].sort()).toEqual([
			"gemini-4-hydrogen-low",
			"gemini-4-neon-high",
			"gemini-pro-orchestrator-neon",
		]);
		expect(out.get("gemini-4-neon-high")).toBe(Date.parse("2026-12-31T04:35:23Z"));
	});
	it("uses the latest reset when several limits of a group are spent", () => {
		const out = exhaustedAgyModels(parseAgyUsage(usage([0.9, 0.9], [0, 0])), models, now);
		expect(out.get("claude-opus-5-5-high")).toBe(Date.parse("2027-01-05T23:00:58Z"));
		expect(out.has("gemini-4-neon-high")).toBe(false);
	});
	it("a limit with quota left, or one already reset, is not reported", () => {
		expect(exhaustedAgyModels(parseAgyUsage(usage([0.01, 0.01], [1, 1])), models, now).size).toBe(
			0,
		);
		const later = Date.parse("2026-12-31T05:00:00Z");
		const out = exhaustedAgyModels(parseAgyUsage(usage([0.9, 0], [1, 1])), models, later);
		expect(out.size).toBe(0);
	});
	it("a model in no group is never reported", () => {
		const other = [{ modelId: "gpt-x", name: "GPT X (High)", family: "GPT X", level: "High" }];
		expect(exhaustedAgyModels(parseAgyUsage(usage([0, 0], [0, 0])), other, now).size).toBe(0);
	});
});

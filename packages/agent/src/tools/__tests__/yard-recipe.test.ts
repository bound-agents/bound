// @scans-sources
/**
 * #976: the scatter-gather recipe agents copy out of yard-recipes must account
 * for every package and never pass one whose review did not pass. The program is
 * read from SKILL.md and runs through the real Yard tool; only the listing, the
 * aux agents and the planner model are stubbed.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { applySchema } from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import type { RegisteredTool, ToolContext } from "../../types.js";
import { createYardTool } from "../yard.js";

const SKILL = readFileSync(
	new URL("../../bundled-skills/yard-recipes/SKILL.md", import.meta.url),
	"utf-8",
);
const PROGRAM =
	/^## Recipe: scatter-gather corpus change$[\s\S]*?^```js$([\s\S]*?)^```$/m.exec(SKILL)?.[1] ?? "";

const [A, B, C] = ["packages/a", "packages/b", "packages/c"];
const PKGS = [A, B, C];

interface Order {
	pkg: string;
	skip: boolean;
	order: string;
}
interface Verdict {
	pkg: string;
	pass: boolean;
	objections: string;
}
interface Result {
	partitions: number;
	unsurveyed: Array<{ pkg: string; reason: string }>;
	unplanned: string[];
	ignoredOrders: string[];
	skipped: string[];
	outcomes: Verdict[];
}
interface Stubs {
	/** What the planner returns, given one correct order per survey. */
	orders?: (orders: Order[]) => Order[];
	/** What the verdict step returns, given one correct verdict per review it was sent. */
	verdicts?: (verdicts: Verdict[]) => Verdict[];
	/** The review text of a package. It passes unless this says "reject"; a throw fails the review. */
	review?: (pkg: string) => string;
	/** Packages whose survey fails. */
	unsurveyed?: string[];
}

const order = (pkg: string, skip = false): Order => ({ pkg, skip, order: `fix ${pkg}` });
const pass = (pkg: string): Verdict => ({ pkg, pass: true, objections: "" });

const databases: Database[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

async function runRecipe(stubs: Stubs) {
	const db = new Database(":memory:");
	databases.push(db);
	applySchema(db);
	db.exec("INSERT INTO host_meta (key, value) VALUES ('site_id', 'test-site')");

	/** `identity package` for each aux errand, in dispatch order. */
	const errands: string[] = [];
	/** The packages sent to the verdict step, per call. */
	const judged: string[][] = [];

	const planner: LLMBackend = {
		async *chat(params: ChatParams): AsyncIterable<StreamChunk> {
			const prompt = String(params.messages[0]?.content);
			const input = JSON.parse(/^Input:\n(.*)$/m.exec(prompt)?.[1] ?? "null") as Array<{
				pkg: string;
				review?: string;
			}>;
			let reply: unknown;
			if (prompt.startsWith("For each review")) {
				judged.push(input.map((entry) => entry.pkg));
				const right = input.map(({ pkg, review }) =>
					review?.includes("reject")
						? { pkg, pass: false, objections: `gap in ${pkg}` }
						: pass(pkg),
				);
				reply = stubs.verdicts?.(right) ?? right;
			} else {
				const right = input.map((entry) => order(entry.pkg));
				reply = stubs.orders?.(right) ?? right;
			}
			yield { type: "text", content: JSON.stringify(reply) };
			yield {
				type: "done",
				usage: {
					input_tokens: 1,
					output_tokens: 1,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		},
		capabilities: () => ({
			streaming: true,
			tool_use: false,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			extended_thinking: false,
			max_context: 100_000,
		}),
	};

	const registry = new Map<string, RegisteredTool>();
	const stubTool = (name: string, execute: (args: Record<string, unknown>) => Promise<string>) =>
		registry.set(name, {
			kind: "builtin",
			toolDefinition: { type: "function", function: { name, description: "x", parameters: {} } },
			execute,
		});
	stubTool("boundless_shell", async () => PKGS.map((pkg) => `${pkg}/`).join("\n"));
	stubTool("aux", async ({ name, instructions }) => {
		const pkg = /packages\/\w+/.exec(String(instructions))?.[0] ?? "";
		errands.push(`${name} ${pkg}`);
		if (name === "scout" && stubs.unsurveyed?.includes(pkg)) throw new Error("scout died");
		return name === "reviewer" ? (stubs.review?.(pkg) ?? "good") : "report";
	});

	const ctx: ToolContext = {
		db,
		siteId: "test-site",
		eventBus: { emit: () => {} } as never,
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		modelRouter: new ModelRouter(new Map([["planner", planner]]), "planner"),
		getToolRegistry: () => registry,
	};
	const raw = await createYardTool(ctx).execute?.({
		program: PROGRAM,
		input: { goal: "tidy", planner_model: "planner" },
	});
	const content = typeof raw === "string" ? raw : (raw as { content: string }).content;
	if (content.startsWith("Error:")) throw new Error(content);
	const result = JSON.parse(content).result as Result;

	// Whatever the models return, each package is reported once and only once.
	const reported = [
		...result.unsurveyed.map((entry) => entry.pkg),
		...(result.unplanned ?? []),
		...result.skipped,
		...result.outcomes.map((entry) => entry.pkg),
	];
	return {
		result,
		errands,
		judged,
		reported: reported.sort(),
		passed: result.outcomes.filter((entry) => entry.pass).map((entry) => entry.pkg),
	};
}

describe("the scatter-gather recipe in yard-recipes (#976)", () => {
	it("passes every package when the planner and the reviews are complete", async () => {
		const run = await runRecipe({});
		expect(run.passed).toEqual(PKGS);
		expect(run.reported).toEqual(PKGS);
	});

	it("reports a package the planner returned no order for", async () => {
		const run = await runRecipe({ orders: (all) => all.filter((o) => o.pkg !== B) });
		expect(run.reported).toEqual(PKGS);
		expect(run.result.unplanned).toEqual([B]);
		expect(run.passed).toEqual([A, C]);
	});

	it("reports repeated and unknown orders and carries out neither", async () => {
		const run = await runRecipe({
			unsurveyed: [C],
			orders: () => [order(A, true), order(B), order(B), order(C), order("packages/zzz")],
		});
		expect(run.errands.filter((errand) => errand.startsWith("implementer"))).toEqual([]);
		expect(run.reported).toEqual(PKGS);
		expect(run.result.unplanned).toEqual([B]);
		expect(run.result.ignoredOrders).toEqual([B, B, C, "packages/zzz"]);
		expect(run.result.skipped).toEqual([A]);
	});

	it("keeps a failed review out of the verdict step and pairs the rest correctly", async () => {
		const run = await runRecipe({
			review: (pkg) => {
				if (pkg === A) throw new Error("reviewer died");
				return pkg === B ? "reject" : "good";
			},
		});
		// Only B is reworked, and it is rejected again.
		expect(run.judged).toEqual([[B, C], [B]]);
		expect(run.passed).toEqual([C]);
		expect(run.reported).toEqual(PKGS);
		expect(run.result.outcomes.find((o) => o.pkg === A)?.objections).toContain("reviewer died");
		expect(run.result.outcomes.find((o) => o.pkg === B)?.objections).toBe(`gap in ${B}`);
	});

	it("does not ask for verdicts when every review failed", async () => {
		const run = await runRecipe({
			review: () => {
				throw new Error("reviewer died");
			},
		});
		expect(run.judged).toEqual([]);
		expect(run.passed).toEqual([]);
		expect(run.reported).toEqual(PKGS);
	});

	it("does not pass a package whose verdict is missing", async () => {
		const run = await runRecipe({ verdicts: (all) => all.filter((v) => v.pkg !== B) });
		expect(run.passed).toEqual([A, C]);
		expect(run.reported).toEqual(PKGS);
		expect(run.result.outcomes.find((o) => o.pkg === B)?.objections).toMatch(/verdict/);
	});

	it("matches verdicts by package when they come back in another order", async () => {
		const run = await runRecipe({
			review: (pkg) => (pkg === A ? "reject" : "good"),
			verdicts: (all) => all.toReversed(),
		});
		// The rejected package is the one reworked, with its own objections.
		expect(run.errands.filter((errand) => errand.startsWith("implementer"))).toEqual([
			`implementer ${A}`,
			`implementer ${B}`,
			`implementer ${C}`,
			`implementer ${A}`,
		]);
		expect(run.passed).toEqual([B, C]);
		expect(run.reported).toEqual(PKGS);
	});

	it("does not pass on a repeated verdict, an unknown one, or one for a failed review", async () => {
		const run = await runRecipe({
			review: (pkg) => {
				if (pkg === A) throw new Error("reviewer died");
				return "good";
			},
			verdicts: () => [pass(A), pass(B), pass(B), pass("packages/zzz")],
		});
		expect(run.passed).toEqual([]);
		expect(run.reported).toEqual(PKGS);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { type DecisionParams, type LLMBackend, ModelRouter, type StreamChunk } from "@bound/llm";
import type { YardExecutionEvent } from "@bound/shared";
import type { RegisteredTool, ToolContext } from "../../types.js";
import { createYardTool } from "../yard.js";

/**
 * `decide()` wiring: the YardHost dispatchDecision path resolves a decision
 * route, runs it, records usage, emits a `decision` lifecycle node, and
 * honors the tree's deadline and leaf semaphore.
 */

function chatBackend(): LLMBackend {
	return {
		chat: async function* () {
			yield { type: "text", content: "hi" } as StreamChunk;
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
}

function decisionBackend(
	seen: DecisionParams[],
	behavior: { fail?: Error; delayMs?: number } = {},
): LLMBackend {
	return {
		chat: () => {
			throw new Error("decision backend has no chat()");
		},
		decide: async (params) => {
			seen.push(params);
			if (behavior.delayMs !== undefined) {
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(resolve, behavior.delayMs);
					params.signal?.addEventListener("abort", () => {
						clearTimeout(timer);
						reject(new Error("aborted"));
					});
				});
			}
			if (behavior.fail) throw behavior.fail;
			return {
				model: "jev-1",
				answers: { ok: { type: "noul", noul: 0.9 } },
				usage: {
					input_tokens: 120,
					output_tokens: 0,
					cache_read_tokens: null,
					cache_write_tokens: null,
				},
			};
		},
		capabilities: () => ({
			streaming: false,
			tool_use: false,
			system_prompt: false,
			prompt_caching: false,
			vision: false,
			extended_thinking: false,
			max_context: 128_000,
			modality: "decision",
		}),
	};
}

const QUESTION = `{ ok: { type: "noul", instructions: "The change is safe." } }`;

describe("yard decide()", () => {
	let db: Database;
	let ctx: ToolContext;
	let registry: Map<string, RegisteredTool>;
	let events: YardExecutionEvent[];
	let seen: DecisionParams[];

	function useRouter(decision: LLMBackend): void {
		ctx.modelRouter = new ModelRouter(
			new Map<string, LLMBackend>([
				["chat-model", chatBackend()],
				["jev", decision],
			]),
			"chat-model",
		);
	}

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		db.exec("INSERT INTO host_meta (key, value) VALUES ('site_id', 'test-site')");
		registry = new Map();
		events = [];
		seen = [];
		ctx = {
			db,
			siteId: "test-site",
			threadId: "thread-1",
			eventBus: {
				emit: (name: string, payload: unknown) => {
					if (name === "yard:execution") events.push(payload as YardExecutionEvent);
				},
			} as unknown as ToolContext["eventBus"],
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			getToolRegistry: () => registry,
		};
		useRouter(decisionBackend(seen));
	});

	afterEach(() => {
		db.close();
	});

	async function invoke(input: Record<string, unknown>): Promise<string> {
		const tool = createYardTool(ctx);
		registry.set("yard", tool);
		const out = await tool.execute?.(input);
		return typeof out === "string" ? out : (out as { content: string }).content;
	}

	it("resolves a decision model, returns its answers, and counts decision usage", async () => {
		const raw = await invoke({
			program: `function* main(input) {
				const answers = yield decide("jev", { state: input.diff, questions: ${QUESTION} });
				return answers.ok.noul >= 0.8 ? "merge" : "hold";
			}`,
			input: { diff: "+ fix" },
		});
		const out = JSON.parse(raw);
		expect(out.result).toBe("merge");
		expect(out.usage.decision_calls).toBe(1);
		expect(out.usage.decision_tokens).toBe(120);
		expect(out.usage.inference_calls).toBe(0);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.state).toBe("+ fix");
		expect(seen[0]?.questions.ok?.type).toBe("noul");
		expect(seen[0]?.threadId).toBe("thread-1");
	});

	it("records the decision turn as input-only", async () => {
		await invoke({
			program: `function* main() { return yield decide("jev", { state: "s", questions: ${QUESTION} }); }`,
		});
		const rows = db
			.query("SELECT model_id, tokens_in, tokens_out, status FROM turns WHERE thread_id = ?")
			.all("thread-1") as Array<{
			model_id: string;
			tokens_in: number;
			tokens_out: number;
			status: string;
		}>;
		expect(rows).toEqual([{ model_id: "jev", tokens_in: 120, tokens_out: 0, status: "ok" }]);
	});

	it("emits a decision lifecycle node carrying the answers preview", async () => {
		await invoke({
			program: `function* main() { return yield decide("jev", { state: "s", questions: ${QUESTION} }); }`,
		});
		const decisionEvents = events.filter((event) => event.node.kind === "decision");
		expect(decisionEvents.map((event) => event.phase)).toEqual(["started", "completed"]);
		expect(decisionEvents[0]?.node).toEqual({ kind: "decision", model: "jev" });
		expect(decisionEvents[1]?.result_preview).toContain('"noul":0.9');
	});

	it("persists the decision node on the root yard_execution snapshot", async () => {
		const tool = createYardTool(ctx);
		registry.set("yard", tool);
		const out = (await tool.execute?.({
			program: `function* main() { return yield decide("jev", { state: "s", questions: ${QUESTION} }); }`,
		})) as { metadata: { yard_execution: { nodes: Array<{ node: { kind: string } }> } } };
		const kinds = out.metadata.yard_execution.nodes.map((node) => node.node.kind);
		expect(kinds).toContain("decision");
	});

	it("throws a chat-only model into the guest as a catchable resolution error", async () => {
		const raw = await invoke({
			program: `function* main() {
				try {
					yield decide("chat-model", { state: "s", questions: ${QUESTION} });
					return "unreachable";
				} catch (e) {
					return "caught: " + e.message;
				}
			}`,
		});
		expect(JSON.parse(raw).result).toMatch(/caught: decision model "chat-model" failed to resolve/);
		expect(seen).toHaveLength(0);
	});

	it("rejects infer() on a remote decision model before waiting or dispatching", async () => {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, deleted, online_at, modified_at) VALUES (?, ?, ?, 0, ?, ?)",
			[
				"peer",
				"Peer",
				JSON.stringify([
					{ id: "remote-judge", capabilities: { max_context: 64_000, modality: "decision" } },
				]),
				now,
				now,
			],
		);
		const raw = await invoke({
			program: `function* main() {
				try { return yield infer("remote-judge", { prompt: "hi" }); }
				catch (e) { return e.message; }
			}`,
			budget: { timeout_seconds: 0.3, concurrency: 1 },
		});
		expect(JSON.parse(raw).result).toMatch(/failed to resolve: .*decision model/);
		expect(seen).toHaveLength(0);
	});

	it("throws a backend failure into the guest and records an error turn", async () => {
		useRouter(decisionBackend(seen, { fail: new Error("provider rejected the request") }));
		const raw = await invoke({
			program: `function* main() {
				try {
					yield decide("jev", { state: "s", questions: ${QUESTION} });
					return "unreachable";
				} catch (e) {
					return "caught: " + e.message;
				}
			}`,
		});
		expect(JSON.parse(raw).result).toBe("caught: provider rejected the request");
		const statuses = db.query("SELECT status FROM turns").all() as Array<{ status: string }>;
		expect(statuses.map((row) => row.status)).toEqual(["error"]);
	});

	it("cancels an in-flight decision at the root deadline", async () => {
		useRouter(decisionBackend(seen, { delayMs: 5_000 }));
		const raw = await invoke({
			program: `function* main() {
				try {
					yield decide("jev", { state: "s", questions: ${QUESTION} });
					return "unreachable";
				} catch (e) {
					return "caught: " + e.message;
				}
			}`,
			budget: { timeout_seconds: 0.2, concurrency: 1 },
		});
		expect(String(JSON.parse(raw).result)).toMatch(/caught: .*deadline/);
	});

	it("runs decisions in all() under the tree-wide leaf concurrency cap", async () => {
		let inFlight = 0;
		let peak = 0;
		const backend = decisionBackend(seen);
		const decide = backend.decide?.bind(backend);
		backend.decide = async (params) => {
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 20));
			try {
				return await (decide as NonNullable<LLMBackend["decide"]>)(params);
			} finally {
				inFlight -= 1;
			}
		};
		useRouter(backend);
		const raw = await invoke({
			program: `function* main() {
				const states = ["a", "b", "c", "d"];
				const answers = yield all(states.map((s) => decide("jev", { state: s, questions: ${QUESTION} })));
				return answers.length;
			}`,
			budget: { timeout_seconds: 30, concurrency: 2 },
		});
		const out = JSON.parse(raw);
		expect(out.result).toBe(4);
		expect(out.usage.decision_calls).toBe(4);
		expect(peak).toBeLessThanOrEqual(2);
	});

	it("is available inside an auxiliary agent's yard", async () => {
		ctx.agentId = "aux-agent";
		const raw = await invoke({
			program: `function* main() { const a = yield decide("jev", { state: "s", questions: ${QUESTION} }); return a.ok.noul; }`,
		});
		expect(JSON.parse(raw).result).toBe(0.9);
	});

	it("documents decide() in the tool description", () => {
		const description = createYardTool(ctx).toolDefinition.function.description ?? "";
		expect(description).toContain("decide(modelId, { state, questions })");
		expect(description).toMatch(/Prefer `decide\(\)` over `infer\(\.\.\., \{ schema \}\)`/);
	});
});

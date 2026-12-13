import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { type DecisionParams, type LLMBackend, ModelRouter, type StreamChunk } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { runDecision } from "../decision-inference";
import { resolveModel } from "../model-resolution";
import { decisionResultFromDoneChunk } from "../relay-backend";
import { findEligibleHostsByModel } from "../relay-router";

let db: Database;

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});

afterEach(() => {
	db.close();
});

function chatBackend(): LLMBackend {
	return {
		chat: async function* () {
			yield { type: "text", content: "hi" } as StreamChunk;
		},
		capabilities: () => ({
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			extended_thinking: false,
			max_context: 200_000,
		}),
		fallbackSupport: () => ({
			server_side_auto: false,
			publishes_allowed_targets: false,
			supports_fallback_credit: false,
		}),
	};
}

function decisionBackend(seen: DecisionParams[] = [], fail?: Error): LLMBackend {
	return {
		chat: () => {
			throw new Error("decision backend");
		},
		decide: async (params) => {
			seen.push(params);
			if (fail) throw fail;
			return {
				model: "jev-1.14",
				answers: { ok: { type: "noul", noul: 0.9 } },
				usage: {
					input_tokens: 1_000,
					output_tokens: 4,
					cache_read_tokens: 200,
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
		fallbackSupport: () => ({
			server_side_auto: false,
			publishes_allowed_targets: false,
			supports_fallback_credit: false,
		}),
	};
}

function router(decision: LLMBackend = decisionBackend()): ModelRouter {
	return new ModelRouter(
		new Map<string, LLMBackend>([
			["chat-model", chatBackend()],
			["jev", decision],
		]),
		"chat-model",
	);
}

describe("decision modality routing", () => {
	it("keeps decision routes out of chat listEligible and admits them for decision requests", () => {
		const r = router();
		expect(r.listEligible().map((b) => b.id)).toEqual(["chat-model"]);
		expect(r.listEligible({ modality: "decision" }).map((b) => b.id)).toEqual(["jev"]);
	});

	it("resolves a decision model only for a decision caller and fails fast otherwise", () => {
		const r = router();
		const asChat = resolveModel("jev", r, db, "site-a");
		expect(asChat.kind).toBe("error");
		if (asChat.kind === "error") {
			expect(asChat.reason).toBe("capability-mismatch");
			expect(asChat.error).toContain("decision model");
		}
		const asDecision = resolveModel("jev", r, db, "site-a", { modality: "decision" });
		expect(asDecision.kind).toBe("local");

		const chatAsDecision = resolveModel("chat-model", r, db, "site-a", { modality: "decision" });
		expect(chatAsDecision.kind).toBe("error");
		if (chatAsDecision.kind === "error") expect(chatAsDecision.error).toContain("chat model");
	});

	it("resolves an omitted decision hint through the `decision` role, never the chat default", () => {
		const r = router();
		expect(resolveModel(undefined, r, db, "site-a").kind).toBe("local");
		const unset = resolveModel(undefined, r, db, "site-a", { modality: "decision" });
		expect(unset.kind).toBe("error");
		const now = new Date().toISOString();
		db.run("INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, ?, 0)", [
			"routing.model_roles",
			JSON.stringify({ default: "chat-model", decision: "jev" }),
			now,
		]);
		const viaRole = resolveModel("default", r, db, "site-a", { modality: "decision" });
		expect(viaRole.kind).toBe("local");
		if (viaRole.kind === "local") expect(viaRole.modelId).toBe("jev");
	});

	it("filters remote hosts.models entries by advertised modality", () => {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, deleted, online_at, modified_at) VALUES (?, ?, ?, 0, ?, ?)",
			[
				"peer",
				"Peer",
				JSON.stringify([
					{
						id: "copilot-microsoft-decision-1",
						capabilities: { max_context: 64_000, modality: "decision" },
					},
				]),
				now,
				now,
			],
		);
		const asDecision = findEligibleHostsByModel(db, "copilot-microsoft-decision-1", "site-a", {
			modality: "decision",
		});
		expect(asDecision.ok).toBe(true);
		const asChat = findEligibleHostsByModel(db, "copilot-microsoft-decision-1", "site-a", {
			vision: false,
		});
		expect(asChat.ok).toBe(false);
	});

	function advertise(site: string, id: string, modality: "chat" | "decision", logical = id) {
		const now = new Date().toISOString();
		const route_id = `${site}:test:${id}`;
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, deleted, online_at, modified_at) VALUES (?, ?, ?, 0, ?, ?)",
			[
				site,
				site,
				JSON.stringify([
					{ id, route_id, logical_model: logical, capabilities: { max_context: 64_000, modality } },
				]),
				now,
				now,
			],
		);
		return route_id;
	}

	it("keeps a warming decision backend incompatible with chat, even as the default", () => {
		const r = new ModelRouter(new Map([["judge", decisionBackend()]]), "judge");
		r.markNotReady("judge");
		for (const hint of ["judge", undefined]) {
			expect(resolveModel(hint, r, db, "local")).toMatchObject({
				kind: "error",
				reason: "capability-mismatch",
			});
		}
		expect(resolveModel("judge", r, db, "local", { modality: "decision" })).toMatchObject({
			kind: "error",
			reason: "transient-unavailable",
			error: expect.stringContaining("warming up"),
		});
	});

	it("selects a compatible remote sibling instead of waiting on a warming literal", () => {
		const r = new ModelRouter(new Map([["judge", decisionBackend()]]), "judge");
		r.markNotReady("judge");
		const chat = advertise("peer", "remote-chat", "chat", "judge");
		const resolution = resolveModel("judge", r, db, "local");
		expect(resolution.kind === "remote" && resolution.hosts.map((host) => host.routeId)).toEqual([
			chat,
		]);
	});

	it("ranks only eligible routes for a mixed alias, including during failover", () => {
		const decision = advertise("a", "mixed", "decision");
		const chatB = advertise("b", "chat-b", "chat", "mixed");
		const chatC = advertise("c", "chat-c", "chat", "mixed");
		const r = new ModelRouter(new Map(), "");
		const chat = resolveModel("mixed", r, db, "local");
		expect(chat.kind === "remote" && chat.hosts.map((h) => h.routeId)).toEqual([chatB, chatC]);
		const failover = resolveModel("mixed", r, db, "local", undefined, {
			excludeRouteIds: new Set([chatB]),
			sameLogicalModelOnly: true,
		});
		expect(failover.kind === "remote" && failover.hosts.map((h) => h.routeId)).toEqual([chatC]);
		const judge = resolveModel("mixed", r, db, "local", { modality: "decision" });
		expect(judge.kind === "remote" && judge.hosts.map((h) => h.routeId)).toEqual([decision]);
	});

	it("uses a compatible local sibling when the first backend for an alias is decision-only", () => {
		const r = new ModelRouter(new Map(), "mixed");
		const judge = decisionBackend();
		const chat = chatBackend();
		r.addDynamicBackend("a-judge", judge, judge.capabilities!(), undefined, undefined, {
			id: "a-judge",
			provider: "test",
			logicalModel: "mixed",
		});
		r.addDynamicBackend("b-chat", chat, chat.capabilities!(), undefined, undefined, {
			id: "b-chat",
			provider: "test",
			logicalModel: "mixed",
		});
		expect(resolveModel(undefined, r, db, "local")).toMatchObject({
			kind: "local",
			modelId: "b-chat",
		});
		expect(resolveModel("mixed", r, db, "local", { modality: "decision" })).toMatchObject({
			kind: "local",
			modelId: "a-judge",
		});
	});

	it("skips decision advertisements when discovering a hub-only chat default", () => {
		advertise("a", "judge", "decision");
		advertise("b", "chat", "chat");
		expect(resolveModel(undefined, new ModelRouter(new Map(), ""), db, "local")).toMatchObject({
			kind: "remote",
			modelId: "chat",
		});
	});

	it("rejects a wrong-modality pin without substituting another route for the alias", () => {
		const judge = advertise("a", "mixed", "decision");
		const chat = advertise("b", "chat", "chat", "mixed");
		const r = new ModelRouter(new Map(), "");
		expect(
			resolveModel("mixed", r, db, "local", undefined, { pin: { routeId: judge } }),
		).toMatchObject({
			kind: "error",
			reason: "capability-mismatch",
		});
		expect(
			resolveModel("mixed", r, db, "local", { modality: "decision" }, { pin: { routeId: chat } }),
		).toMatchObject({
			kind: "error",
			reason: "capability-mismatch",
		});
	});

	it("classifies incompatible remote models as permanent even when stale", () => {
		advertise("peer", "judge", "decision");
		advertise("other", "chat", "chat");
		const r = new ModelRouter(new Map(), "");
		const verify = () => {
			expect(findEligibleHostsByModel(db, "judge", "local").ok).toBe(false);
			expect(resolveModel("judge", r, db, "local")).toMatchObject({
				kind: "error",
				reason: "capability-mismatch",
			});
			expect(resolveModel("chat", r, db, "local", { modality: "decision" })).toMatchObject({
				kind: "error",
				reason: "capability-mismatch",
			});
		};
		verify();
		db.run("UPDATE hosts SET modified_at = ?, online_at = ?", ["2020-01-01", "2020-01-01"]);
		verify();
	});
});

describe("relayed decision result", () => {
	it("rebuilds answers, usage, and authoritative cost from the done chunk", () => {
		const result = decisionResultFromDoneChunk(
			{
				type: "done",
				usage: {
					input_tokens: 10,
					output_tokens: 0,
					cache_read_tokens: null,
					cache_write_tokens: null,
					estimated: false,
				},
				cost_usd: 0.001,
				cost_breakdown: { input: 0.001, output: 0, cacheRead: 0, cacheWrite: 0 },
				pricing_source: "provider",
				decision: { model: "jev-1.14", answers: { ok: { type: "noul", noul: 0.2 } } },
			},
			"jev",
		);
		expect(result.answers.ok).toEqual({ type: "noul", noul: 0.2 });
		expect(result.cost_usd).toBe(0.001);
		expect(result.pricing_source).toBe("provider");
	});

	it("throws when a peer answered without a decision payload", () => {
		expect(() =>
			decisionResultFromDoneChunk(
				{
					type: "done",
					usage: {
						input_tokens: 1,
						output_tokens: 1,
						cache_read_tokens: null,
						cache_write_tokens: null,
						estimated: false,
					},
				},
				"jev",
			),
		).toThrow("returned no answers");
	});
});

describe("runDecision", () => {
	const deps = (r: ModelRouter) => ({
		db,
		modelRouter: r,
		siteId: "site-a",
		eventBus: new TypedEventEmitter(),
		logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
		backends: [
			{
				id: "jev",
				price_per_m_input: 0.042,
				price_per_m_cache_read: 0.01,
			},
		] as never,
	});

	it("records a turn with tokens_out 0 and an input-only cost", async () => {
		const seen: DecisionParams[] = [];
		const r = router(decisionBackend(seen));
		const outcome = await runDecision(deps(r), {
			model: "jev",
			threadId: "thread-1",
			state: "state",
			questions: { ok: { type: "noul", instructions: "ok?" } },
		});
		expect(outcome.kind).toBe("local");
		expect(outcome.answers.ok).toEqual({ type: "noul", noul: 0.9 });
		expect(seen[0]?.threadId).toBe("thread-1");
		const row = db
			.query(
				"SELECT model_id, tokens_in, tokens_out, tokens_cache_read, cost_usd, status FROM turns WHERE thread_id = ?",
			)
			.get("thread-1") as {
			model_id: string;
			tokens_in: number;
			tokens_out: number;
			tokens_cache_read: number;
			cost_usd: number;
			status: string;
		};
		expect(row.model_id).toBe("jev");
		expect(row.tokens_in).toBe(1_000);
		expect(row.tokens_out).toBe(0);
		expect(row.tokens_cache_read).toBe(200);
		expect(row.status).toBe("ok");
		expect(row.cost_usd).toBeGreaterThan(0);
	});

	it("records an error turn and rethrows when the decision call fails", async () => {
		const r = router(decisionBackend([], new Error("boom")));
		await expect(
			runDecision(deps(r), {
				model: "jev",
				threadId: "thread-2",
				state: "s",
				questions: { ok: { type: "noul", instructions: "ok?" } },
			}),
		).rejects.toThrow("boom");
		const row = db
			.query("SELECT status, tokens_out FROM turns WHERE thread_id = ?")
			.get("thread-2") as {
			status: string;
			tokens_out: number;
		};
		expect(row.status).toBe("error");
		expect(row.tokens_out).toBe(0);
	});

	it("refuses to dispatch a chat model through decide()", async () => {
		await expect(
			runDecision(deps(router()), {
				model: "chat-model",
				threadId: "thread-3",
				state: "s",
				questions: { ok: { type: "noul", instructions: "ok?" } },
			}),
		).rejects.toThrow("chat model");
	});
});

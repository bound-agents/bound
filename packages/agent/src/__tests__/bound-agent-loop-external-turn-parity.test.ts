/**
 * #1085 step 9 S5d parity: with no hook, and with a hook whose gate is closed, a run
 * makes exactly the model requests, turn rows, message rows and run result that
 * origin/main's loop makes. Re-recording the fixture after an unrelated change:
 *  1. `git diff origin/main -- <the S5d product files> > product.diff`, then
 *     `git apply -R product.diff` (tests stay in place).
 *  2. `P16K_RECORD=<out.json> bun test <this file>`; repeat and compare checksums.
 *  3. `git apply product.diff`, record again the same way, confirm the product files'
 *     checksums match the pre-revert ones, and check in the main-side recording.
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it, mock } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	listPendingRateLimitParkTasksForThread,
} from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter } from "@bound/llm";
import { ROUTING_DEFAULT_FALLBACK_MODELS_KEY } from "@bound/shared";
import * as realResolution from "../model-resolution";

// Every resolveModel call the loop makes, in order: hint, requirements, prefs
// (functions named, Sets sorted) and the result's kind/model/reason.
const resolutions: unknown[] = [];
const realResolveModel = realResolution.resolveModel;
function plain(value: unknown): unknown {
	if (typeof value === "function") return "<fn>";
	if (value instanceof Set) return [...value].map(String).sort();
	if (Array.isArray(value)) return value.map(plain);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((k) => [k, plain((value as Record<string, unknown>)[k])]),
		);
	}
	return value ?? null;
}
mock.module("../model-resolution", () => ({
	...realResolution,
	resolveModel: (...args: Parameters<typeof realResolveModel>) => {
		const result = realResolveModel(...args);
		const [hint, , , , requirements, prefs] = args;
		resolutions.push({
			hint: hint ?? null,
			requirements: plain(requirements),
			prefs: plain(prefs),
			result: {
				kind: result.kind,
				modelId: result.kind !== "error" ? result.modelId : null,
				reason: result.kind === "error" ? (result.reason ?? null) : null,
				turnMode: result.kind !== "error" ? (result.turnMode ?? null) : null,
			},
		});
		return result;
	},
}));
const { MainAgentLoop } = await import("../agent-loop");

const SITE = "site-local";
const LOGICAL = "m1";
const FIXTURE = join(import.meta.dir, "fixtures", "external-turn-parity.json");
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;
const DURATION = /\[duration: [\d.]+s\]/g;

function norm(value: unknown): unknown {
	return JSON.parse(
		JSON.stringify(value ?? null)
			.replace(UUID, "<id>")
			.replace(ISO, "<time>")
			.replace(DURATION, "[duration: <d>]"),
	);
}

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};

type Step = "text" | "tool" | "503" | "401" | "steer" | "refuse" | "rehint" | "toolong" | "limit";
const MiB = 1024 * 1024;

class ScriptBackend implements LLMBackend {
	constructor(
		private readonly name: string,
		private readonly script: Step[],
		private readonly log: unknown[],
		private readonly db?: Database,
		private readonly maxContext = CAPS.max_context,
	) {}
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		this.log.push(
			norm({
				route: this.name,
				messages: params.messages,
				tools: (params.tools ?? []).map((t) => t.name).sort(),
			}),
		);
		const step = this.script.shift() ?? "text";
		if (step === "503") throw new LLMError("Try again", "test", 503, undefined, 1);
		if (step === "401") throw new LLMError("Unauthorized", "test", 401);
		if (step === "toolong") {
			throw new LLMError("prompt is too long: 9000 tokens > 8000 maximum", "test", 400);
		}
		if (step === "limit") {
			// A usage limit on the only route, resetting in a minute: the turn parks.
			throw new LLMError(
				"Usage limit reached",
				"test",
				429,
				undefined,
				undefined,
				Date.now() + 60_000,
			);
		}
		if (step === "refuse") {
			yield { type: "text", content: "refused partial" };
			yield {
				type: "done",
				usage: {
					input_tokens: 10,
					output_tokens: 1,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
				finish_reason: "content-filter",
				declined: {
					kind: "model-declined",
					vendor: "anthropic",
					category: "cyber",
					raw_reason: "refusal",
					explanation: "declined",
					substitutable: true,
				},
			} as StreamChunk;
			return;
		}
		if (step === "steer") {
			// A user message lands while this turn streams its tool call.
			this.db?.run(
				`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
				 VALUES ('m-steer', 'thread-1', 'user', 'also check the logs', '2027-01-01T00:00:01.000Z', '2027-01-01T00:00:01.000Z', ?, 0)`,
				[SITE],
			);
		}
		if (step === "rehint") {
			// The thread's model hint changes while this turn runs; the next turn must pick it up.
			this.db?.run("UPDATE threads SET model_hint = 'm2' WHERE id = 'thread-1'");
		}
		if (step === "tool" || step === "steer" || step === "rehint") {
			yield { type: "tool_use_start", id: "call-1", name: "no_such_tool" };
			yield { type: "tool_use_args", id: "call-1", partial_json: "{}" };
			yield { type: "tool_use_end", id: "call-1" };
		} else {
			yield { type: "text", content: "Done." };
		}
		yield {
			type: "done",
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
	}
	capabilities() {
		return { ...CAPS, max_context: this.maxContext };
	}
}

type Spec = {
	a: Step[];
	b?: Step[];
	bModel?: string;
	bMaxContext?: number;
	fallback?: string[];
	noTools?: boolean;
	drainMs?: number;
	/** The sandbox reports the workspace over its memory threshold. */
	memory?: boolean;
	/** After the first run parks, a new router and loop on the same database run the resume. */
	restart?: Step[];
};
const SCENARIOS: Record<string, Spec> = {
	plain: { a: ["text"] },
	"tool calls": { a: ["tool", "text"] },
	retry: { a: ["503", "text"] },
	failover: { a: ["401"], b: ["text"] },
	noTools: { a: ["text"], noTools: true },
	"steering message mid-run": { a: ["steer", "text"] },
	"inline substitute": { a: ["refuse"], b: ["text"], bModel: "m2", fallback: ["m2"] },
	"wait for an unavailable route": { a: ["text"], drainMs: 1500 },
	"model hint changed at a turn boundary": { a: ["rehint"], b: ["text"], bModel: "m2" },
	"context overflow walks to a larger window": { a: ["toolong"], b: ["text"], bMaxContext: 16000 },
	"workspace over its memory threshold": { a: ["tool", "text"], memory: true },
	"parked run resumed after a restart": { a: ["limit"], restart: ["text"] },
};

async function record(scenario: string, withClosedHook: boolean) {
	const spec = SCENARIOS[scenario];
	if (!spec) throw new Error(scenario);
	resolutions.length = 0;
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const threadId = "thread-1";
	const now = "2027-01-01T00:00:00.000Z";
	db.run(
		`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, model_hint)
		 VALUES (?, 'u', 'web', ?, ?, ?, ?, 0, ?)`,
		[threadId, SITE, now, now, now, LOGICAL],
	);
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
		 VALUES ('m-user', ?, 'user', 'hello', ?, ?, ?, 0)`,
		[threadId, now, now, SITE],
	);
	if (spec.drainMs !== undefined) {
		// route-a is drained at the start and released mid-wait: the loop must wait, not fail.
		db.run(
			"INSERT INTO route_drains (route_id, drained_at, reason, deleted, modified_at) VALUES ('route-a', ?, 'test', 0, ?)",
			[now, now],
		);
		setTimeout(() => db.run("UPDATE route_drains SET deleted = 1"), spec.drainMs);
	}
	if (spec.fallback) {
		db.run("INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, ?, 0)", [
			ROUTING_DEFAULT_FALLBACK_MODELS_KEY,
			JSON.stringify(spec.fallback),
			now,
		]);
	}
	const requests: unknown[] = [];
	const backends = new Map<string, LLMBackend>([
		["route-a", new ScriptBackend("a", [...spec.a], requests, db)],
	]);
	const configs = new Map([
		["route-a", { id: "route-a", provider: "test", model: "m1", logicalModel: LOGICAL }],
	]);
	if (spec.b) {
		const bModel = spec.bModel ?? LOGICAL;
		backends.set("route-b", new ScriptBackend("b", [...spec.b], requests, db, spec.bMaxContext));
		configs.set("route-b", {
			id: "route-b",
			provider: "test",
			model: bModel,
			logicalModel: bModel,
		});
	}
	const t0 = Date.now();
	const router = new ModelRouter(backends, "route-a", undefined, configs, undefined, () => t0);
	let hookCalls = 0;
	const hook = {
		admits: () => {
			hookCalls++;
			return false;
		},
		pathSupported: () => true,
		run: async () => {
			throw new Error("must not run");
		},
	};
	const sandbox = {
		exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		...(spec.memory
			? {
					checkMemoryThreshold: () => ({
						overThreshold: true,
						usageBytes: 60 * MiB,
						thresholdBytes: 50 * MiB,
					}),
				}
			: {}),
	};
	const makeLoop = (r: ModelRouter, extra: Record<string, unknown> = {}) =>
		new MainAgentLoop(
			{
				db,
				logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
				eventBus: { on: () => {}, off: () => {}, emit: () => {} },
				hostName: "test-host",
				siteId: SITE,
			} as unknown as AppContext,
			sandbox,
			r,
			{
				threadId,
				userId: "u",
				modelId: LOGICAL,
				...(spec.noTools ? { noTools: true } : {}),
				...(withClosedHook ? { externalTurn: hook } : {}),
				...extra,
			} as ConstructorParameters<typeof MainAgentLoop>[3],
		);
	const loop = makeLoop(router);
	const result = await loop.run();
	let restart: Record<string, unknown> | undefined;
	if (spec.restart) {
		// A new process: a fresh router and loop on the same database run the parked resume.
		const [resume] = listPendingRateLimitParkTasksForThread(db, threadId);
		const router2 = new ModelRouter(
			new Map<string, LLMBackend>([
				["route-a", new ScriptBackend("a-restarted", [...spec.restart], requests, db)],
			]),
			"route-a",
			undefined,
			new Map([
				["route-a", { id: "route-a", provider: "test", model: "m1", logicalModel: LOGICAL }],
			]),
			undefined,
			() => t0,
		);
		const resumed = resume
			? await makeLoop(router2, { taskId: resume.id, taskType: "deferred" }).run()
			: null;
		restart = {
			parkedResumeFound: resume !== undefined,
			resumed,
			tasks: db
				.query("SELECT type, status, max_runs, thread_id FROM tasks ORDER BY created_at, rowid")
				.all(),
		};
	}
	const res = (loop as unknown as { lastModelResolution: Record<string, unknown> | null })
		.lastModelResolution;
	const out = norm({
		result,
		resolution: res ? { kind: res.kind, modelId: res.modelId, turnMode: res.turnMode } : null,
		resolutions: [...resolutions],
		requests,
		turns: db
			.query(
				"SELECT model_id, tokens_in, tokens_out, status, route_id FROM turns ORDER BY created_at, rowid",
			)
			.all(),
		messages: db
			.query(
				"SELECT role, content, model_id, tool_name FROM messages WHERE thread_id = ? ORDER BY created_at, rowid",
			)
			.all(threadId),
		...(restart ? { restart } : {}),
	});
	db.close();
	return { out, hookCalls };
}

type Recording = {
	result: { outcome?: string };
	requests: Array<{ route: string; messages: Array<{ role: string; content: unknown }> }>;
	turns: Array<{ model_id: string }>;
	messages: Array<{ role: string; content: string }>;
	restart?: { parkedResumeFound: boolean; resumed: { outcome?: string } | null };
};

/** The new scenarios must show that the path they name really ran, on either side. */
function prove(scenario: string, rec: Recording) {
	const routes = rec.requests.map((r) => r.route);
	if (scenario === "context overflow walks to a larger window") {
		// route-a (8000) rejected the prompt; the walk served it on route-b (16000).
		expect(routes[0]).toBe("a");
		expect(routes[1]).toBe("b");
		expect(rec.turns.map((t) => t.model_id)).toEqual(["route-b"]);
	}
	if (scenario === "workspace over its memory threshold") {
		const notice = (c: unknown) => typeof c === "string" && c.startsWith("[Workspace memory]");
		expect(rec.messages.filter((m) => m.role === "developer" && notice(m.content))).toHaveLength(1);
		// The notice reaches the next request of the same run.
		expect(rec.requests[1]?.messages.some((m) => notice(m.content))).toBe(true);
	}
	if (scenario === "parked run resumed after a restart") {
		expect(rec.result.outcome).toBe("parked");
		expect(rec.restart?.parkedResumeFound).toBe(true);
		expect(rec.restart?.resumed?.outcome).toBe("completed");
		expect(routes).toContain("a-restarted");
		expect(rec.messages.at(-1)).toMatchObject({ role: "assistant", content: "Done." });
	}
}

describe("S5d parity with origin/main's loop", () => {
	const recordTo = process.env.P16K_RECORD;
	const recorded: Record<string, unknown> = {};
	let expected: Record<string, unknown> = {};
	beforeEach(() => {
		if (!recordTo) expected = JSON.parse(readFileSync(FIXTURE, "utf8"));
	});
	for (const scenario of Object.keys(SCENARIOS)) {
		it(`${scenario}: no hook and a closed-gate hook match main`, async () => {
			const bare = await record(scenario, false);
			prove(scenario, bare.out as Recording);
			if (recordTo) {
				recorded[scenario] = bare.out;
				writeFileSync(recordTo, `${JSON.stringify(recorded, null, "\t")}\n`);
				return;
			}
			const closed = await record(scenario, true);
			expect(bare.out).toEqual(expected[scenario]);
			expect(closed.out).toEqual(expected[scenario]);
			// Step-boundary route failure (R-ET34) also consults the hook's gate before falling back to native.
			const expectedHookCalls =
				scenario === "noTools"
					? 0
					: scenario === "failover"
						? 2
						: scenario === "parked run resumed after a restart"
							? 3
							: SCENARIOS[scenario]?.restart
								? 2
								: 1;
			expect(closed.hookCalls).toBe(expectedHookCalls);
		});
	}
});

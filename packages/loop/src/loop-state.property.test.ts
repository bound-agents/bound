import { expect, it } from "bun:test";
import fc from "fast-check";
import {
	type LoopToolExecutionBatch,
	ModularAgentLoop,
	type ModularAgentLoopOptions,
	type PreparedLoopFrame,
} from "./modular-agent-loop";
import { resolveToolAnnotations, shouldRetryRelayCall } from "./retry-policy";
import { parseResponseChunks } from "./stream-parser";
import type { ToolExecutionResult } from "./types";

const noop = () => {};
const key = fc.constantFrom("0", "1", "-1", "", "__proto__", ":", "\0", "\x01");
const frame = (): PreparedLoopFrame => ({
	resolution: { kind: "local", modelId: "test", max_context: 10_000 },
	toolDefinitions: [],
	messages: [],
	assembled: {
		messages: [],
		systemPrompt: "",
		debug: {
			model: "test",
			contextWindow: 10_000,
			totalEstimated: 0,
			sections: [],
			budgetPressure: false,
			truncated: 0,
		},
	},
});

// Drive the extension hooks, not the counters. No inference, clock or persistence.
class ProbeLoop extends ModularAgentLoop {
	readonly waits: number[] = [];
	readonly alerts: string[] = [];
	readonly frame = frame();
	constructor(options: ModularAgentLoopOptions) {
		super(
			{ logger: { debug: noop, info: noop, warn: noop, error: noop } },
			{ threadId: "t", userId: "u" },
			options,
		);
	}
	protected resolveModel(): never {
		throw new Error("unexpected model resolution");
	}
	protected prepareFrame(): never {
		throw new Error("unexpected preparation");
	}
	protected async handleFinalResponse() {}
	protected executeToolRoundTrip(): never {
		throw new Error("unexpected tool execution");
	}
	protected async persistToolMessages() {}
	protected recordTurn() {
		return null;
	}
	protected persistAlert(alert: string) {
		this.alerts.push(alert);
	}
	protected classifyToolResultError(result: ToolExecutionResult) {
		return result.exitCode === 0
			? null
			: result.content.startsWith("route:")
				? "routing"
				: "generic";
	}
	protected async waitUnlessAborted(ms: number) {
		this.waits.push(ms);
		return true;
	}
	pre(batch: LoopToolExecutionBatch) {
		return this.runPreExecutionGuards({
			...parseResponseChunks([]),
			toolCalls: batch.results.map((r) => r.toolCall),
		});
	}
	record(batch: LoopToolExecutionBatch) {
		this.recordToolErrorSignatures(batch);
	}
	observe(batch: LoopToolExecutionBatch) {
		return this.runPostExecutionGuards(batch, this.frame);
	}
	fail(error: Error) {
		return this.handleModelError(error, this.frame, [], 1);
	}
}

const calls = fc.array(
	fc.record({
		name: key,
		value: key,
		status: fc.constantFrom("error", "route", "ok", "bad-args"),
		body: key,
	}),
	{ minLength: 1, maxLength: 2 },
);
const runLength = <T>(history: T[], current: T) => {
	if (current === null) return 0;
	const gap = history.findLastIndex((value) => value !== current);
	return history.length - 1 - gap;
};

it("matches suffix windows and one-shot developer nudges under eager and delayed observations", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.tuple(calls, calls, calls),
			fc.array(fc.record({ pick: fc.nat(2), varyArgs: fc.boolean(), observe: fc.boolean() }), {
				minLength: 3,
				maxLength: 12,
			}),
			fc.boolean(),
			async (pool, steps, eager) => {
				const loop = new ProbeLoop({
					loopGuards: {
						maxConsecutiveTruncatedTurns: 3,
						maxConsecutiveDuplicateToolCalls: 4,
						maxConsecutiveErrorToolCalls: 5,
						errorSignatureNudgeAt: 2,
						maxConsecutiveRoutingErrorToolCalls: 3,
					},
				});
				const callHistory: string[] = [];
				const badHistory: (string | null)[] = [];
				const errHistory: (string | null)[] = [];
				const routingHistory: (string | null)[] = [];
				const nudgedStarts = new Set<number>();
				const expectedAlerts: string[] = [];
				for (const [i, step] of steps.entries()) {
					const batch: LoopToolExecutionBatch = {
						deferred: [],
						results: pool[step.pick].map((call, j) => {
							const input = { value: call.value, variety: step.varyArgs ? i : 0 };
							const bad = call.status === "bad-args";
							return {
								toolCall: {
									id: `${i}-${j}`,
									name: call.name,
									input: bad ? {} : input,
									argsJson: bad ? JSON.stringify(input).slice(0, -1) : JSON.stringify(input),
									truncated: bad,
								},
								result: {
									exitCode: call.status === "ok" ? 0 : 1,
									content: `${call.status}:${call.body}`,
								},
							};
						}),
					};
					const callKey = JSON.stringify(
						batch.results.map(({ toolCall }) => ({ tool: toolCall.name, raw: toolCall.argsJson })),
					);
					const badKey = pool[step.pick].find((c) => c.status === "bad-args")?.name ?? null;
					callHistory.push(callKey);
					badHistory.push(badKey);
					const pre =
						runLength(badHistory, badKey) >= 3
							? "truncated"
							: runLength(callHistory, callKey) >= 4
								? "duplicate"
								: null;
					expect(await loop.pre(batch)).toMatchObject(
						pre ? { action: "stop", outcome: `guard:${pre}` } : { action: "continue" },
					);
					if (pre) break;
					const err = batch.results.every(({ result }) => result.exitCode !== 0)
						? JSON.stringify(
								batch.results.map(({ toolCall, result }) => ({
									tool: toolCall.name,
									error: result.content,
								})),
							)
						: null;
					const route = pool[step.pick].every((c) => c.status === "route") ? err : null;
					errHistory.push(err);
					routingHistory.push(route);
					loop.record(batch);
					if (!eager && !step.observe && i < steps.length - 1) continue;
					const streak = runLength(errHistory, err);
					const post =
						runLength(routingHistory, route) >= 3
							? "routing-error"
							: streak >= 5
								? "identical-error"
								: null;
					expect(await loop.observe(batch)).toMatchObject(
						post ? { action: "stop", outcome: `guard:${post}` } : { action: "continue" },
					);
					if (post) break;
					const start = i - streak + 1;
					if (streak >= 2 && !nudgedStarts.has(start)) {
						nudgedStarts.add(start);
						expectedAlerts.push(batch.results.at(-1)?.result.content.trim() ?? "");
					}
					expect(
						loop.frame.messages.map((m) => ({
							role: m.role,
							error: String(m.content).split(". Error: ").at(-1),
						})),
					).toEqual(expectedAlerts.map((error) => ({ role: "developer", error })));
				}
			},
		),
		{ numRuns: 160 },
	);
});

it("doubles transport delay by retry ordinal, skips timeout waits and respects a zero/bounded budget", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.nat(6),
			fc.nat(10),
			fc.array(fc.boolean(), { minLength: 3, maxLength: 12 }),
			async (budget, base, backsOff) => {
				const loop = new ProbeLoop({ maxTransientRetries: budget, transientBackoffBaseMs: base });
				let delay = base;
				const waits: number[] = [];
				for (const [i, shouldWait] of backsOff.entries()) {
					const err = shouldWait
						? Object.assign(new Error("dns failure"), { code: "ENOTFOUND" })
						: new Error("operation timed out");
					const action = (await loop.fail(err)).action;
					expect(action).toBe(i < budget ? "retry" : "continue");
					if (i < budget && shouldWait && delay > 0) waits.push(delay);
					delay *= 2;
					expect(loop.waits).toEqual(waits);
				}
			},
		),
		{ numRuns: 80 },
	);
});

it("resolves current named tool flags on each retry, including clearing the registry", () => {
	const flags = fc.constantFrom({}, { readOnly: false }, { idempotent: true }, { readOnly: true });
	const operation = fc.record({
		name: key,
		override: fc.option(fc.array(fc.tuple(key, flags), { maxLength: 3 }), { nil: undefined }),
		retriable: fc.boolean(),
		notExecuted: fc.boolean(),
		aborted: fc.boolean(),
	});
	fc.assert(
		fc.property(
			fc.array(operation, { minLength: 3, maxLength: 12 }),
			fc.nat(12),
			(operations, cap) => {
				const base = [...new Set(operations.map((op) => op.name))].map(
					(name) => [name, { readOnly: true }] as const,
				);
				for (const [attempt, op] of operations.entries()) {
					const entries = op.override ?? base;
					const [, selected] = entries.findLast(([name]) => name === op.name) ?? [];
					const annotations = resolveToolAnnotations(new Map(entries), op.name, {});
					expect(annotations).toEqual(selected ?? {});
					const expected =
						[op.notExecuted, ...(selected ? Object.values(selected) : [])].includes(true) &&
						op.retriable &&
						!op.aborted &&
						attempt < cap;
					expect(
						shouldRetryRelayCall({
							attempt,
							maxAttempts: cap,
							annotations,
							aborted: op.aborted,
							waitResult: {
								content: "retry",
								retriable: op.retriable,
								definitely_not_executed: op.notExecuted,
							},
						}),
					).toBe(expected);
				}
			},
		),
		{ numRuns: 100 },
	);
});

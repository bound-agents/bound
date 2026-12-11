import { expect, it } from "bun:test";
import type { StreamChunk } from "@bound/llm";
import fc from "fast-check";
import type { LoopModelResolution, LoopTurnMetrics } from "./extensions";
import {
	type LoopToolExecutionBatch,
	type LoopTurnDecision,
	ModularAgentLoop,
	type PreparedLoopFrame,
} from "./modular-agent-loop";
import {
	hasUnparseableArgs,
	type ParsedResponse,
	type ParsedToolCall,
	parseResponseChunks,
} from "./stream-parser";
import { ToolCallPrecommitter } from "./tool-precommit";

const noop = () => {};
const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface ToolSpec {
	/** `write` has side effects: the probe, like Bound, never precommits it. */
	name: "a" | "b" | "fail" | "throw" | "relay" | "client" | "slow" | "write";
	args: "empty" | "value" | "invalid" | "array";
	value: number;
	pieces: number;
	reuseId: boolean;
}

interface Scenario {
	calls: ToolSpec[];
	schedule: number[];
	text: boolean;
	finish: "stop" | "length" | "tool-calls" | undefined;
	repeat: number;
	maxDuplicate: number;
	maxTruncated: number;
	abortAt: number | null;
	errorAt: number | null;
	/** The disrupted turn's first attempt is refused and retried on a substitute. */
	refuse: boolean;
	disruptTurn: number;
}

type Persisted =
	| { kind: "tool_call"; blocks: unknown }
	| { kind: "tool_result"; id: string; content: string; exitCode: number }
	| { kind: "assistant"; text: string }
	| { kind: "alert"; content: string };

function argsText(spec: ToolSpec): string {
	switch (spec.args) {
		case "empty":
			return "";
		case "value":
			return JSON.stringify({ value: spec.value, name: spec.name });
		case "invalid":
			return `{"value": ${spec.value}`;
		case "array":
			return `[${spec.value}]`;
	}
}

/** One turn's tool calls, each split into pieces and interleaved by `schedule`. */
function buildTurnChunks(
	scenario: Scenario,
	finish: Scenario["finish"] | "content-filter" = scenario.finish,
): StreamChunk[] {
	const sequences = scenario.calls.map((spec, index) => {
		const id = spec.reuseId && index > 0 ? "call-0" : `call-${index}`;
		const args = argsText(spec);
		const size = Math.max(1, Math.ceil(args.length / spec.pieces));
		const parts: StreamChunk[] = [{ type: "tool_use_start", id, name: spec.name }];
		for (let at = 0; at < args.length; at += size) {
			parts.push({ type: "tool_use_args", id, partial_json: args.slice(at, at + size) });
		}
		parts.push({ type: "tool_use_end", id });
		return parts;
	});
	const merged: StreamChunk[] = [];
	if (scenario.text) merged.push({ type: "text", content: "working" });
	let pick = 0;
	while (sequences.some((sequence) => sequence.length > 0)) {
		const live = sequences.filter((sequence) => sequence.length > 0);
		const choice = live[(scenario.schedule[pick++ % scenario.schedule.length] ?? 0) % live.length];
		const next = choice?.shift();
		if (next) merged.push(next);
	}
	merged.push({
		type: "done",
		usage: {
			input_tokens: 10,
			output_tokens: 5,
			cache_read_tokens: null,
			cache_write_tokens: null,
			estimated: false,
		},
		...(finish ? { finish_reason: finish } : {}),
	});
	return merged;
}

const finalTurn: StreamChunk[] = [
	{ type: "text", content: "all done" },
	{
		type: "done",
		usage: {
			input_tokens: 10,
			output_tokens: 5,
			cache_read_tokens: null,
			cache_write_tokens: null,
			estimated: false,
		},
	},
];

function deterministicParse(chunks: StreamChunk[]): ParsedResponse {
	return parseResponseChunks(chunks, { duplicateIdFactory: (id) => `${id}-dup` });
}

interface RelayMarker {
	relay: string;
}

const isRelay = (value: unknown): value is RelayMarker =>
	typeof value === "object" && value !== null && "relay" in value;

/** A host that implements precommit the way Bound does: claim, then the post-stream round. */
class PrecommitProbe extends ModularAgentLoop {
	readonly persisted: Persisted[] = [];
	readonly executed: string[] = [];
	/** Ids of every executed side-effecting (`write`) call, in order. */
	readonly writes: string[] = [];
	readonly overlaps: string[] = [];
	/** `name:id` of every precommit start, and of every start a round claimed. */
	readonly precommitLog: string[] = [];
	readonly claimedLog: string[] = [];
	active = 0;
	precommitStarts = 0;
	private refused = false;
	private pendingRefusalRetry = false;
	private readonly controller: AbortController;

	constructor(
		private readonly scenario: Scenario,
		private readonly turnChunks: StreamChunk[],
		private readonly precommit: boolean,
		controller: AbortController,
	) {
		super(
			{ logger: { debug: noop, info: noop, warn: noop, error: noop } },
			{ threadId: "t", userId: "u", abortSignal: controller.signal },
			{
				maxTurns: scenario.repeat + 3,
				loopGuards: {
					maxConsecutiveDuplicateToolCalls: scenario.maxDuplicate,
					maxConsecutiveTruncatedTurns: scenario.maxTruncated,
				},
			},
		);
		this.controller = controller;
	}

	protected resolveModel(): LoopModelResolution {
		return { kind: "local", modelId: "m", max_context: 100_000 };
	}

	protected async prepareFrame(): Promise<Omit<PreparedLoopFrame, "resolution">> {
		return {
			messages: [],
			toolDefinitions: [],
			assembled: {
				messages: [],
				systemPrompt: "",
				debug: {
					model: "m",
					contextWindow: 100_000,
					totalEstimated: 0,
					sections: [],
					budgetPressure: false,
					truncated: 0,
				},
			},
		};
	}

	protected override async openModelStream(_frame: PreparedLoopFrame, turn: number) {
		const disrupt = turn === this.scenario.disruptTurn;
		const refuseNow =
			disrupt && turn <= this.scenario.repeat && this.scenario.refuse && !this.refused;
		if (refuseNow) this.refused = true;
		const chunks = refuseNow
			? buildTurnChunks(this.scenario, "content-filter")
			: turn <= this.scenario.repeat
				? this.turnChunks
				: finalTurn;
		const { controller, scenario } = this;
		async function* stream(): AsyncGenerator<StreamChunk> {
			for (const [index, chunk] of chunks.entries()) {
				if (index % 2 === 1) await macrotask();
				else await Promise.resolve();
				if (disrupt && scenario.abortAt === index) controller.abort();
				if (disrupt && scenario.errorAt === index) throw new Error("stream boom");
				yield chunk;
			}
		}
		return { chunks: stream(), useSilenceTimeout: false };
	}

	protected override parseResponseChunks(chunks: StreamChunk[]): ParsedResponse {
		return deterministicParse(chunks);
	}

	protected override afterParse(parsed: ParsedResponse): LoopTurnDecision {
		if (this.shouldAbort()) return { action: "stop", outcome: "aborted" };
		// Bound's refusal path: discard the attempt and retry on a substitute.
		if (parsed.finishReason === "content-filter") this.pendingRefusalRetry = true;
		return { action: "continue" };
	}

	protected override afterRecord(): LoopTurnDecision {
		if (!this.pendingRefusalRetry) return { action: "continue" };
		this.pendingRefusalRetry = false;
		return { action: "retry", rebuildFrame: true };
	}

	/** Precommitted starts no round claimed: they have no persisted tool_result. */
	unclaimed(): string[] {
		const remaining = [...this.claimedLog];
		return this.precommitLog.filter((entry) => {
			const index = remaining.indexOf(entry);
			if (index === -1) return true;
			remaining.splice(index, 1);
			return false;
		});
	}

	private async dispatch(call: ParsedToolCall): Promise<unknown> {
		if (this.active > 0) this.overlaps.push(call.id);
		this.active++;
		this.executed.push(call.id);
		if (call.name === "write") this.writes.push(call.id);
		try {
			if (call.name === "slow") await macrotask();
			else await Promise.resolve();
			if (call.name === "throw") throw new Error("tool boom");
			if (call.name === "relay") return { relay: call.id } satisfies RelayMarker;
			return {
				content: `ok:${call.name}:${call.argsJson}`,
				exitCode: call.name === "fail" ? 1 : 0,
			};
		} finally {
			this.active--;
		}
	}

	protected override isToolCallPrecommittable(call: ParsedToolCall): boolean {
		return this.precommit && call.name !== "client" && call.name !== "write";
	}

	protected override startPrecommittedToolCall(call: ParsedToolCall): Promise<unknown> {
		this.precommitStarts++;
		this.precommitLog.push(`${call.name}:${call.id}`);
		return this.dispatch(call);
	}

	protected override haltToolPrecommitAfter(value: unknown): boolean {
		return isRelay(value);
	}

	protected async executeToolRoundTrip(parsed: ParsedResponse): Promise<LoopToolExecutionBatch> {
		const results: LoopToolExecutionBatch["results"] = [];
		for (const toolCall of parsed.toolCalls) {
			const precommitted = this.takePrecommittedToolCall(toolCall);
			this.toolCallsMade++;
			if (hasUnparseableArgs(toolCall)) {
				results.push({ toolCall, result: { content: "bad args", exitCode: 1 } });
				continue;
			}
			try {
				const outcome = precommitted ? await precommitted : undefined;
				if (outcome && outcome.status !== "skipped") {
					this.claimedLog.push(`${toolCall.name}:${toolCall.id}`);
				}
				if (outcome?.status === "failed") throw outcome.error;
				let value = outcome?.status === "executed" ? outcome.value : await this.dispatch(toolCall);
				if (isRelay(value)) {
					await macrotask();
					value = { content: `relayed:${value.relay}`, exitCode: 0 };
				}
				const { content, exitCode } = value as { content: string; exitCode: number };
				results.push({ toolCall, result: { content, exitCode } });
			} catch (error) {
				results.push({
					toolCall,
					result: { content: `Error: ${(error as Error).message}`, exitCode: 1 },
				});
			}
		}
		return { results, deferred: [] };
	}

	protected async persistToolMessages(
		parsed: ParsedResponse,
		_frame: PreparedLoopFrame,
		batch: LoopToolExecutionBatch,
	): Promise<void> {
		this.persisted.push({
			kind: "tool_call",
			blocks: this.buildAssistantToolCallBlocks(
				parsed.textContent,
				{ thinking: null, signature: null, redactedData: null, encryptedContent: null },
				parsed.toolCalls,
			),
		});
		for (const { toolCall, result } of batch.results) {
			this.persisted.push({
				kind: "tool_result",
				id: toolCall.id,
				content: result.content,
				exitCode: result.exitCode,
			});
		}
	}

	protected async handleFinalResponse(parsed: ParsedResponse): Promise<void> {
		this.persisted.push({ kind: "assistant", text: parsed.textContent });
	}

	protected recordTurn(_metrics: LoopTurnMetrics): null {
		return null;
	}

	protected persistAlert(content: string): void {
		this.persisted.push({ kind: "alert", content });
	}
}

async function runProbe(scenario: Scenario, precommit: boolean) {
	const loop = new PrecommitProbe(
		scenario,
		buildTurnChunks(scenario),
		precommit,
		new AbortController(),
	);
	const result = await loop.run();
	const activeAtReturn = loop.active;
	const executedAtReturn = loop.executed.length;
	await macrotask();
	await macrotask();
	return { loop, result, activeAtReturn, executedAtReturn };
}

/**
 * Every tool_result answers a tool_use in the immediately preceding tool_call,
 * and every tool_use is answered exactly once (counted as a multiset: the
 * parser can emit two calls under one remapped id).
 */
function expectWellFormed(persisted: Persisted[]): void {
	let open: Map<string, number> | null = null;
	const isSettled = () => open === null || [...open.values()].every((count) => count === 0);
	for (const row of persisted) {
		if (row.kind === "tool_call") {
			expect(isSettled()).toBe(true);
			const blocks = row.blocks as Array<{ type: string; id?: string }>;
			open = new Map();
			for (const block of blocks) {
				if (block.type !== "tool_use") continue;
				const id = block.id as string;
				open.set(id, (open.get(id) ?? 0) + 1);
			}
			continue;
		}
		if (row.kind === "tool_result") {
			const remaining = open?.get(row.id) ?? 0;
			expect(remaining).toBeGreaterThan(0);
			open?.set(row.id, remaining - 1);
			continue;
		}
		expect(isSettled()).toBe(true);
		open = null;
	}
	expect(isSettled()).toBe(true);
}

const toolSpec = fc.record<ToolSpec>({
	name: fc.constantFrom("a", "b", "fail", "throw", "relay", "client", "slow", "write"),
	args: fc.constantFrom("empty", "value", "value", "value", "invalid", "array"),
	value: fc.integer({ min: 0, max: 3 }),
	pieces: fc.integer({ min: 1, max: 3 }),
	reuseId: fc.boolean(),
});

const scenarioArb = fc
	.record({
		calls: fc.array(toolSpec, { minLength: 1, maxLength: 5 }),
		schedule: fc.array(fc.nat(7), { minLength: 1, maxLength: 12 }),
		text: fc.boolean(),
		finish: fc.constantFrom<Scenario["finish"]>("stop", "length", "tool-calls", undefined),
		repeat: fc.integer({ min: 1, max: 3 }),
		maxDuplicate: fc.integer({ min: 2, max: 4 }),
		maxTruncated: fc.integer({ min: 1, max: 3 }),
		disruption: fc.constantFrom("none", "none", "abort", "error", "refuse"),
		disruptAt: fc.nat(30),
		disruptTurn: fc.integer({ min: 1, max: 3 }),
	})
	.map((raw): Scenario => ({
		calls: raw.calls.map((call, index) => ({ ...call, reuseId: call.reuseId && index === 2 })),
		schedule: raw.schedule,
		text: raw.text,
		finish: raw.finish,
		repeat: raw.repeat,
		maxDuplicate: raw.maxDuplicate,
		maxTruncated: raw.maxTruncated,
		abortAt: raw.disruption === "abort" ? raw.disruptAt : null,
		errorAt: raw.disruption === "error" ? raw.disruptAt : null,
		refuse: raw.disruption === "refuse",
		disruptTurn: raw.disruptTurn,
	}));

it("precommit persists the same transcript and executes tools in the same sequential order", async () => {
	await fc.assert(
		fc.asyncProperty(scenarioArb, async (scenario) => {
			const reference = await runProbe(scenario, false);
			const subject = await runProbe(scenario, true);

			// Persisted history is byte-identical, well-formed, and settled.
			expect(subject.loop.persisted).toEqual(reference.loop.persisted);
			expectWellFormed(subject.loop.persisted);
			expect(subject.result.outcome).toBe(reference.result.outcome);

			// Tools never overlap, and nothing runs after run() resolves.
			expect(subject.loop.overlaps).toEqual([]);
			expect(subject.activeAtReturn).toBe(0);
			expect(subject.loop.executed.length).toBe(subject.executedAtReturn);

			// Invariant #7 under precommit: a side-effecting call runs exactly as
			// often, in the same order, as without precommit, and every run of it
			// has a persisted tool_result. Only replay-safe calls may run without a
			// round (abort, stream error, refusal retry).
			expect(subject.loop.writes).toEqual(reference.loop.writes);
			const persistedWrites = subject.loop.persisted.filter(
				(row) => row.kind === "tool_result" && row.content.startsWith("ok:write:"),
			);
			expect(persistedWrites.length).toBe(subject.loop.writes.length);
			for (const entry of subject.loop.unclaimed()) {
				expect(entry.startsWith("write:")).toBe(false);
			}

			const disrupted =
				scenario.disruptTurn <= scenario.repeat &&
				(scenario.abortAt !== null || scenario.errorAt !== null || scenario.refuse);
			if (!disrupted) {
				// Same executions, same order, each exactly once per round.
				expect(subject.loop.executed).toEqual(reference.loop.executed);
				expect(subject.loop.unclaimed()).toEqual([]);
				return;
			}
			if (scenario.refuse) {
				// The refused attempt may have run a read-only prefix before its
				// `done`; the substitute's round then runs every call again.
				const extra = subject.loop.executed.length - reference.loop.executed.length;
				expect(extra).toBe(subject.loop.unclaimed().length);
				return;
			}
			// A disrupted turn may have started a prefix of its calls before the
			// stream died; the reference ran none of them. No other divergence.
			const extra = subject.loop.executed.length - reference.loop.executed.length;
			expect(extra).toBeGreaterThanOrEqual(0);
			const refLog = reference.loop.executed;
			const turnIds = deterministicParse(buildTurnChunks(scenario)).toolCalls.map((c) => c.id);
			const roundsBefore = refLog.length;
			expect(subject.loop.executed.slice(0, roundsBefore)).toEqual(refLog);
			const tail = subject.loop.executed.slice(roundsBefore);
			expect(tail).toEqual(turnIds.slice(0, tail.length));
			expect(subject.loop.unclaimed().length).toBe(tail.length);
		}),
		{ numRuns: 100 },
	);
}, 120_000);

it("precommit starts a call while the rest of the turn is still streaming", async () => {
	const scenario: Scenario = {
		calls: [
			{ name: "a", args: "value", value: 1, pieces: 1, reuseId: false },
			{ name: "b", args: "value", value: 2, pieces: 3, reuseId: false },
		],
		schedule: [0, 0, 0, 1],
		text: false,
		finish: "tool-calls",
		repeat: 1,
		maxDuplicate: 3,
		maxTruncated: 3,
		abortAt: null,
		errorAt: null,
		disruptTurn: 1,
	};
	const chunks = buildTurnChunks(scenario);
	const loop = new PrecommitProbe(scenario, chunks, true, new AbortController());
	const startedBeforeStreamEnd: number[] = [];
	let streamed = 0;
	const watched = loop as unknown as {
		startPrecommittedToolCall: (call: ParsedToolCall) => Promise<unknown>;
		afterModelStreamChunk: () => void;
	};
	const original = watched.startPrecommittedToolCall.bind(loop);
	watched.afterModelStreamChunk = () => {
		streamed++;
	};
	watched.startPrecommittedToolCall = (call) => {
		startedBeforeStreamEnd.push(streamed);
		return original(call);
	};
	await loop.run();
	expect(loop.precommitStarts).toBe(2);
	expect(startedBeforeStreamEnd[0]).toBeLessThan(chunks.length);
	expect(loop.executed).toEqual(["call-0", "call-1"]);
});

it("precommit is disabled for a turn whose duplicate guard could trip", async () => {
	const scenario: Scenario = {
		calls: [{ name: "a", args: "value", value: 1, pieces: 1, reuseId: false }],
		schedule: [0],
		text: false,
		finish: "tool-calls",
		repeat: 3,
		maxDuplicate: 2,
		maxTruncated: 3,
		abortAt: null,
		errorAt: null,
		disruptTurn: 1,
	};
	const { loop, result } = await runProbe(scenario, true);
	expect(result.outcome).toBe("guard:duplicate");
	// Turn 1 precommits; turn 2 could trip (1 + 1 >= 2) so it does not, and trips.
	expect(loop.precommitStarts).toBe(1);
	expect(loop.executed).toEqual(["call-0"]);
});

it("ToolCallPrecommitter only precommits a prefix and matches the exact streamed request", async () => {
	const started: string[] = [];
	const precommitter = new ToolCallPrecommitter({
		eligible: (call) => call.name !== "client",
		start: async (call) => {
			started.push(call.id);
			return call.id;
		},
		canStart: () => true,
	});
	const chunks: StreamChunk[] = [
		{ type: "tool_use_start", id: "x", name: "a" },
		{ type: "tool_use_args", id: "x", partial_json: '{"v":1}' },
		{ type: "tool_use_end", id: "x" },
		{ type: "tool_use_start", id: "y", name: "client" },
		{ type: "tool_use_args", id: "y", partial_json: '{"v":2}' },
		{ type: "tool_use_end", id: "y" },
		{ type: "tool_use_start", id: "z", name: "a" },
		{ type: "tool_use_args", id: "z", partial_json: '{"v":3}' },
		{ type: "tool_use_end", id: "z" },
	];
	for (const chunk of chunks) precommitter.observe(chunk);
	const parsed = parseResponseChunks(chunks).toolCalls;
	const [x, y, z] = parsed;
	if (!x || !y || !z) throw new Error("expected three calls");
	expect(precommitter.take({ ...x, argsJson: '{"v":9}' })).toBeUndefined();
	expect(await precommitter.take(x)).toEqual({ status: "executed", value: "x" });
	expect(precommitter.take(x)).toBeUndefined();
	expect(precommitter.take(y)).toBeUndefined();
	expect(precommitter.take(z)).toBeUndefined();
	expect(await precommitter.close()).toEqual([]);
	expect(started).toEqual(["x"]);
});

function precommitterWithGate() {
	const started: string[] = [];
	let release: () => void = noop;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const precommitter = new ToolCallPrecommitter({
		eligible: () => true,
		start: async (call) => {
			started.push(call.id);
			await gate;
			return call.id;
		},
		canStart: () => true,
	});
	const twoCalls: StreamChunk[] = [
		{ type: "tool_use_start", id: "x", name: "a" },
		{ type: "tool_use_args", id: "x", partial_json: '{"v":1}' },
		{ type: "tool_use_end", id: "x" },
		{ type: "tool_use_start", id: "y", name: "a" },
		{ type: "tool_use_args", id: "y", partial_json: '{"v":2}' },
		{ type: "tool_use_end", id: "y" },
	];
	return { precommitter, started, release: () => release(), twoCalls };
}

const doneUsage = {
	input_tokens: 1,
	output_tokens: 1,
	cache_read_tokens: null,
	cache_write_tokens: null,
	estimated: false,
};

it("a refused attempt's done halts precommit: queued calls never start", async () => {
	const { precommitter, started, release, twoCalls } = precommitterWithGate();
	for (const chunk of twoCalls) precommitter.observe(chunk);
	await macrotask();
	precommitter.observe({ type: "done", usage: doneUsage, finish_reason: "content-filter" });
	release();
	// x started before the refusal was known and is reported unclaimed; y never ran.
	expect((await precommitter.close()).map((call) => call.id)).toEqual(["x"]);
	expect(started).toEqual(["x"]);
});

it("a provider error chunk or halt() stops queued calls from starting", async () => {
	for (const stop of ["error", "halt"] as const) {
		const { precommitter, started, release, twoCalls } = precommitterWithGate();
		for (const chunk of twoCalls) precommitter.observe(chunk);
		await macrotask();
		if (stop === "error") precommitter.observe({ type: "error", error: "boom" });
		else precommitter.halt();
		release();
		expect((await precommitter.close()).map((call) => call.id)).toEqual(["x"]);
		expect(started).toEqual(["x"]);
	}
});

it("a normal done keeps queued calls running", async () => {
	const { precommitter, started, release, twoCalls } = precommitterWithGate();
	for (const chunk of twoCalls) precommitter.observe(chunk);
	await macrotask();
	precommitter.observe({ type: "done", usage: doneUsage, finish_reason: "tool-calls" });
	release();
	const [x, y] = parseResponseChunks(twoCalls).toolCalls;
	if (!x || !y) throw new Error("expected two calls");
	// The round claims both before the turn closes; y starts once x settles.
	expect(await precommitter.take(x)).toEqual({ status: "executed", value: "x" });
	expect(await precommitter.take(y)).toEqual({ status: "executed", value: "y" });
	expect(await precommitter.close()).toEqual([]);
	expect(started).toEqual(["x", "y"]);
});

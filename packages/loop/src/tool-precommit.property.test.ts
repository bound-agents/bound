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
	/** `id@writesCompletedBeforeStart` for every execution. */
	readonly epochs: string[] = [];
	/** Ids of every executed side-effecting (`write`) call, in order. */
	readonly writes: string[] = [];
	/** Executions that overlapped a side-effecting call. */
	readonly overlaps: string[] = [];
	/** `name:id` of every precommit start, and of every start a round claimed. */
	readonly precommitLog: string[] = [];
	readonly precommitEpochs: string[] = [];
	readonly claimedIndexes = new Set<number>();
	readonly completedChunks: string[] = [];
	active = 0;
	activeWrites = 0;
	writesDone = 0;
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
		return this.unclaimedIndexes().map((index) => this.precommitLog[index] as string);
	}

	unclaimedEpochs(): string[] {
		return this.unclaimedIndexes().map((index) => this.precommitEpochs[index] as string);
	}

	private unclaimedIndexes(): number[] {
		return this.precommitLog.flatMap((_, index) => (this.claimedIndexes.has(index) ? [] : [index]));
	}

	private async dispatch(call: ParsedToolCall): Promise<unknown> {
		const isWrite = call.name === "write";
		if (this.activeWrites > 0 || (isWrite && this.active > 0)) this.overlaps.push(call.id);
		this.active++;
		if (isWrite) this.activeWrites++;
		this.executed.push(call.id);
		this.epochs.push(`${call.id}@${this.writesDone}`);
		if (isWrite) this.writes.push(call.id);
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
			if (isWrite) {
				this.activeWrites--;
				this.writesDone++;
			}
		}
	}

	protected override isToolCallPrecommittable(call: ParsedToolCall): boolean {
		return this.precommit && call.name !== "client" && call.name !== "write";
	}

	/** `client` stands in for a read-only call the host refuses (e.g. backgrounded). */
	protected override isToolCallPrecommitReorderable(call: ParsedToolCall): boolean {
		return call.name === "client";
	}

	protected override startPrecommittedToolCall(call: ParsedToolCall): Promise<unknown> {
		this.precommitStarts++;
		this.precommitLog.push(`${call.name}:${call.id}`);
		this.precommitEpochs.push(`${call.id}@${this.writesDone}`);
		return this.dispatch(call);
	}

	protected override haltToolPrecommitAfter(value: unknown): boolean {
		return isRelay(value);
	}

	protected override describePrecommittedToolResult(value: unknown) {
		if (isRelay(value)) return { complete: false, isError: false };
		return { complete: true, isError: (value as { exitCode: number }).exitCode !== 0 };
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
					// The claimed start is this attempt's: the latest unclaimed one.
					const key = `${toolCall.name}:${toolCall.id}`;
					for (let index = this.precommitLog.length - 1; index >= 0; index--) {
						if (this.precommitLog[index] === key && !this.claimedIndexes.has(index)) {
							this.claimedIndexes.add(index);
							break;
						}
					}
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

it("precommit persists the same transcript and preserves every side effect's order", async () => {
	await fc.assert(
		fc.asyncProperty(scenarioArb, async (scenario) => {
			const reference = await runProbe(scenario, false);
			const subject = await runProbe(scenario, true);

			// Persisted history is byte-identical, well-formed, and settled.
			expect(subject.loop.persisted).toEqual(reference.loop.persisted);
			expectWellFormed(subject.loop.persisted);
			expect(subject.result.outcome).toBe(reference.result.outcome);

			// Read-only calls may run concurrently, but nothing ever overlaps a
			// side-effecting call, and nothing runs after run() resolves.
			expect(subject.loop.overlaps).toEqual([]);
			expect(subject.activeAtReturn).toBe(0);
			expect(subject.loop.executed.length).toBe(subject.executedAtReturn);

			// Invariant #7 under precommit: a side-effecting call runs exactly as
			// often, in the same order, as without precommit, and every run of it
			// has a persisted tool_result. Only replay-safe calls may run without a
			// round (abort, stream error, refusal retry, parser-dropped draft).
			expect(subject.loop.writes).toEqual(reference.loop.writes);
			const persistedWrites = subject.loop.persisted.filter(
				(row) => row.kind === "tool_result" && row.content.startsWith("ok:write:"),
			);
			expect(persistedWrites.length).toBe(subject.loop.writes.length);
			for (const entry of subject.loop.unclaimed()) {
				expect(entry.startsWith("write:")).toBe(false);
			}

			// Every execution sees the same number of completed writes as its
			// sequential counterpart: a read never overtakes, nor trails, a write
			// relative to the reference. Unclaimed precommits are the only extras.
			const sorted = (values: string[]) => [...values].sort();
			expect(sorted(subject.loop.epochs)).toEqual(
				sorted([...reference.loop.epochs, ...subject.loop.unclaimedEpochs()]),
			);
			const extra = subject.loop.executed.length - reference.loop.executed.length;
			expect(extra).toBe(subject.loop.unclaimed().length);

			const disrupted =
				scenario.disruptTurn <= scenario.repeat &&
				(scenario.abortAt !== null || scenario.errorAt !== null || scenario.refuse);
			if (!disrupted) {
				// Without a disruption the only unclaimed precommit is an empty
				// `{}` draft the parser dropped in favour of a later same-name call.
				const parsedIds = new Set(
					deterministicParse(buildTurnChunks(scenario)).toolCalls.map((c) => c.id),
				);
				for (const entry of subject.loop.unclaimed()) {
					const id = entry.slice(entry.indexOf(":") + 1);
					const spec = scenario.calls[Number(id.replace("call-", ""))];
					expect(parsedIds.has(id) && spec?.args !== "empty").toBe(false);
				}
			}
		}),
		{ numRuns: 150 },
	);
}, 180_000);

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

it("a refused attempt's done halts precommit: accepted calls never start", async () => {
	const { precommitter, started, release, twoCalls } = precommitterWithGate();
	for (const chunk of twoCalls) precommitter.observe(chunk);
	// The refusal lands in the same delivery: neither call has started yet.
	precommitter.observe({ type: "done", usage: doneUsage, finish_reason: "content-filter" });
	release();
	expect(await precommitter.close()).toEqual([]);
	expect(started).toEqual([]);
});

it("a refusal after concurrent starts reports every started call unclaimed", async () => {
	const { precommitter, started, release, twoCalls } = precommitterWithGate();
	for (const chunk of twoCalls) precommitter.observe(chunk);
	await macrotask();
	precommitter.observe({ type: "done", usage: doneUsage, finish_reason: "content-filter" });
	release();
	expect((await precommitter.close()).map((call) => call.id)).toEqual(["x", "y"]);
	expect(started).toEqual(["x", "y"]);
});

it("a provider error chunk or halt() stops accepted calls from starting", async () => {
	for (const stop of ["error", "halt"] as const) {
		const { precommitter, started, release, twoCalls } = precommitterWithGate();
		const [first, second, end, ...rest] = twoCalls;
		for (const chunk of [first, second, end]) if (chunk) precommitter.observe(chunk);
		await macrotask();
		for (const chunk of rest) precommitter.observe(chunk);
		if (stop === "error") precommitter.observe({ type: "error", error: "boom" });
		else precommitter.halt();
		release();
		// x started before the stop and is reported unclaimed; y never ran.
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
	// The round claims both before the turn closes; both ran concurrently.
	expect(await precommitter.take(x)).toEqual({ status: "executed", value: "x" });
	expect(await precommitter.take(y)).toEqual({ status: "executed", value: "y" });
	expect(await precommitter.close()).toEqual([]);
	expect(started).toEqual(["x", "y"]);
});

it("eligible calls run concurrently instead of serializing", async () => {
	const { precommitter, started, release, twoCalls } = precommitterWithGate();
	for (const chunk of twoCalls) precommitter.observe(chunk);
	await macrotask();
	// x is still blocked on the gate, yet y already started.
	expect(started).toEqual(["x", "y"]);
	release();
	const [x, y] = parseResponseChunks(twoCalls).toolCalls;
	if (!x || !y) throw new Error("expected two calls");
	expect(await precommitter.take(y)).toEqual({ status: "executed", value: "y" });
	expect(await precommitter.take(x)).toEqual({ status: "executed", value: "x" });
});

it("a commuting ineligible call does not stop later eligible calls", async () => {
	const started: string[] = [];
	const precommitter = new ToolCallPrecommitter({
		eligible: (call) => call.name === "read",
		commutes: (call) => call.name === "bg_read",
		start: async (call) => {
			started.push(call.id);
			return call.id;
		},
		canStart: () => true,
	});
	const chunks: StreamChunk[] = [
		{ type: "tool_use_start", id: "a", name: "read" },
		{ type: "tool_use_args", id: "a", partial_json: '{"p":1}' },
		{ type: "tool_use_end", id: "a" },
		{ type: "tool_use_start", id: "b", name: "bg_read" },
		{ type: "tool_use_args", id: "b", partial_json: '{"p":2}' },
		{ type: "tool_use_end", id: "b" },
		{ type: "tool_use_start", id: "bad", name: "read" },
		{ type: "tool_use_args", id: "bad", partial_json: '{"p":' },
		{ type: "tool_use_end", id: "bad" },
		{ type: "tool_use_start", id: "c", name: "read" },
		{ type: "tool_use_args", id: "c", partial_json: '{"p":3}' },
		{ type: "tool_use_end", id: "c" },
		{ type: "tool_use_start", id: "w", name: "write" },
		{ type: "tool_use_args", id: "w", partial_json: '{"p":4}' },
		{ type: "tool_use_end", id: "w" },
		{ type: "tool_use_start", id: "d", name: "read" },
		{ type: "tool_use_args", id: "d", partial_json: '{"p":5}' },
		{ type: "tool_use_end", id: "d" },
	];
	for (const chunk of chunks) precommitter.observe(chunk);
	await macrotask();
	// b commutes and the invalid-JSON draft is never dispatched, so c still
	// precommits; the write stops acceptance, so d never overtakes it.
	expect(started).toEqual(["a", "c"]);
	await precommitter.close();
});

it("zero-argument calls are eligible once tool_use_end confirms them", async () => {
	const started: string[] = [];
	const precommitter = new ToolCallPrecommitter({
		eligible: () => true,
		start: async (call) => {
			started.push(`${call.name}:${call.argsJson}`);
			return call.id;
		},
		canStart: () => true,
	});
	const chunks: StreamChunk[] = [
		{ type: "tool_use_start", id: "c1", name: "clusterinfo" },
		{ type: "tool_use_end", id: "c1" },
		{ type: "tool_use_start", id: "c2", name: "discord_list_channels" },
		{ type: "tool_use_args", id: "c2", partial_json: "{}" },
		// c3 never ends in this attempt: an incomplete draft is never started.
		{ type: "tool_use_start", id: "c3", name: "clusterinfo" },
	];
	for (const chunk of chunks) precommitter.observe(chunk);
	await macrotask();
	expect(started).toEqual(["clusterinfo:{}"]);
	precommitter.observe({ type: "tool_use_end", id: "c2" });
	await macrotask();
	expect(started).toEqual(["clusterinfo:{}", "discord_list_channels:{}"]);
	const parsed = parseResponseChunks([...chunks, { type: "tool_use_end", id: "c2" }]).toolCalls;
	const [c1] = parsed;
	if (!c1) throw new Error("expected a call");
	expect(await precommitter.take(c1)).toEqual({ status: "executed", value: "c1" });
	expect((await precommitter.close()).map((call) => call.id)).toEqual(["c2"]);
});

it("onSettled surfaces completion only while the attempt is live", async () => {
	const settled: string[] = [];
	let release: () => void = noop;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const precommitter = new ToolCallPrecommitter({
		eligible: () => true,
		start: async (call) => {
			if (call.id === "slow") await gate;
			if (call.id === "boom") throw new Error("boom");
			return call.id;
		},
		canStart: () => true,
		onSettled: (call, outcome) => settled.push(`${call.id}:${outcome.status}`),
	});
	const open = (id: string): StreamChunk[] => [
		{ type: "tool_use_start", id, name: "read" },
		{ type: "tool_use_args", id, partial_json: `{"id":"${id}"}` },
		{ type: "tool_use_end", id },
	];
	for (const chunk of [...open("fast"), ...open("boom"), ...open("slow")]) {
		precommitter.observe(chunk);
	}
	await macrotask();
	expect(settled).toEqual(["fast:executed", "boom:failed"]);
	// The stream errors before the slow call settles: no completion surfaces.
	precommitter.observe({ type: "error", error: "stream died" });
	release();
	await precommitter.close();
	expect(settled).toEqual(["fast:executed", "boom:failed"]);
});

it("precommit streams tool_use_complete for a finished call before the stream ends", async () => {
	const scenario: Scenario = {
		calls: [
			{ name: "a", args: "value", value: 1, pieces: 1, reuseId: false },
			{ name: "fail", args: "value", value: 2, pieces: 3, reuseId: false },
			{ name: "relay", args: "value", value: 3, pieces: 1, reuseId: false },
		],
		schedule: [0],
		text: false,
		finish: "tool-calls",
		repeat: 1,
		maxDuplicate: 3,
		maxTruncated: 3,
		abortAt: null,
		errorAt: null,
		refuse: false,
		disruptTurn: 1,
	};
	const chunks = buildTurnChunks(scenario);
	const emitted: Array<{ chunk: unknown; atStreamed: number }> = [];
	let streamed = 0;
	const controller = new AbortController();
	const loop = new PrecommitProbe(scenario, chunks, true, controller);
	const watched = loop as unknown as {
		loopConfig: { onStreamChunk?: (chunk: { type: string }) => void };
	};
	watched.loopConfig.onStreamChunk = (chunk) => {
		if (chunk.type === "tool_use_complete") emitted.push({ chunk, atStreamed: streamed });
		else streamed++;
	};
	await loop.run();
	expect(emitted.map((e) => e.chunk)).toEqual([
		{ type: "tool_use_complete", id: "call-0", is_error: false },
		{ type: "tool_use_complete", id: "call-1", is_error: true },
	]);
	// call-0 completed while call-1's arguments were still streaming; the relay
	// request is not a finished result and surfaces nothing.
	expect(emitted[0]?.atStreamed).toBeLessThan(chunks.length);
});

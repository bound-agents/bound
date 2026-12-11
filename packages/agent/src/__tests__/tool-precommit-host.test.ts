import { afterAll, describe, expect, it } from "bun:test";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { LLMBackend } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import type { ParsedToolCall, RegisteredTool, ToolPrecommitOutcome } from "@bound/loop";
import { MainAgentLoop } from "../agent-loop";

const db = createDatabase(":memory:");
applySchema(db);
applyMetricsSchema(db);

afterAll(() => {
	db.close();
});

const ctx = {
	db,
	logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
	eventBus: { on: () => {}, off: () => {}, emit: () => {} },
	hostName: "test-host",
	siteId: "test-site-id",
} as unknown as AppContext;

const router = new ModelRouter(new Map<string, LLMBackend>(), "m");

interface PrecommitHost {
	isToolCallPrecommittable(call: ParsedToolCall, frame: unknown): boolean;
	startPrecommittedToolCall(call: ParsedToolCall, frame: unknown): Promise<unknown>;
	haltToolPrecommitAfter(value: unknown): boolean;
	executeToolRoundTrip(
		parsed: { toolCalls: ParsedToolCall[] },
		frame: unknown,
		turn: number,
	): Promise<{
		results: Array<{ toolCall: ParsedToolCall; result: { content: string; exitCode: number } }>;
	}>;
	toolPrecommit: { take(call: ParsedToolCall): Promise<ToolPrecommitOutcome> | undefined } | null;
}

function definition(name: string) {
	return {
		type: "function" as const,
		function: { name, description: name, parameters: { type: "object", properties: {} } },
	};
}

function makeHost(registry: Map<string, RegisteredTool>): PrecommitHost {
	const loop = new MainAgentLoop(ctx, { exec: undefined } as never, router, {
		threadId: "thread-precommit",
		userId: "user",
		toolRegistry: registry,
	});
	return loop as unknown as PrecommitHost;
}

function call(name: string, input: Record<string, unknown> = { q: 1 }): ParsedToolCall {
	return { id: `id-${name}`, name, input, argsJson: JSON.stringify(input), truncated: false };
}

const frame = (thinkingTool: boolean) => ({ resolution: { thinkingTool } });

function tool(kind: RegisteredTool["kind"], extra: Partial<RegisteredTool> = {}): RegisteredTool {
	return {
		kind,
		toolDefinition: definition("t"),
		execute: async () => "ran",
		...extra,
	} as RegisteredTool;
}

describe("BoundAgentLoop tool precommit eligibility (#604)", () => {
	const registry = new Map<string, RegisteredTool>([
		["reader", tool("builtin", { readOnly: true })],
		["writer", tool("builtin", { readOnly: false })],
		["unannotated", tool("builtin")],
		[
			"per_action",
			tool("builtin", { resolveAnnotations: (args) => ({ readOnly: args.action === "list" }) }),
		],
		["client_reader", tool("client", { readOnly: true })],
	]);
	const host = makeHost(registry);

	it("precommits read-only registry tools only", () => {
		expect(host.isToolCallPrecommittable(call("reader"), frame(false))).toBe(true);
		expect(host.isToolCallPrecommittable(call("writer"), frame(false))).toBe(false);
		expect(host.isToolCallPrecommittable(call("unannotated"), frame(false))).toBe(false);
	});

	it("uses per-call annotations", () => {
		expect(
			host.isToolCallPrecommittable(call("per_action", { action: "list" }), frame(false)),
		).toBe(true);
		expect(
			host.isToolCallPrecommittable(call("per_action", { action: "store" }), frame(false)),
		).toBe(false);
	});

	it("never precommits client tools, background calls, or unknown tools", () => {
		expect(host.isToolCallPrecommittable(call("client_reader"), frame(false))).toBe(false);
		expect(
			host.isToolCallPrecommittable(call("reader", { q: 1, background: true }), frame(false)),
		).toBe(false);
		expect(host.isToolCallPrecommittable(call("nope"), frame(false))).toBe(false);
	});

	it("precommits think only when the thinking tool is active", async () => {
		expect(host.isToolCallPrecommittable(call("think"), frame(true))).toBe(true);
		expect(host.isToolCallPrecommittable(call("think"), frame(false))).toBe(false);
		const marker = await host.startPrecommittedToolCall(call("think"), frame(true));
		expect(host.haltToolPrecommitAfter(marker)).toBe(false);
	});

	it("starts a precommitted registry call through the normal dispatch", async () => {
		const value = await host.startPrecommittedToolCall(call("reader"), frame(false));
		expect(value).toMatchObject({ content: "ran", exitCode: 0 });
		expect(host.haltToolPrecommitAfter(value)).toBe(false);
	});

	it("halts after a relay request, a client request, or a deferred placeholder", () => {
		expect(
			host.haltToolPrecommitAfter({
				outboxEntryId: "entry",
				targetSiteId: "site",
				targetHostName: "host",
				toolName: "reader",
				eligibleHosts: [],
				currentHostIndex: 0,
			}),
		).toBe(true);
		expect(
			host.haltToolPrecommitAfter({
				clientToolCall: true,
				toolName: "client_reader",
				callId: "c",
				arguments: {},
			}),
		).toBe(true);
		expect(host.haltToolPrecommitAfter({ deferred: true, description: "later" })).toBe(true);
		expect(host.haltToolPrecommitAfter({ content: "ok", exitCode: 0 })).toBe(false);
	});
});

describe("BoundAgentLoop claims precommitted outcomes in the tool round (#604)", () => {
	function hostWithClaims(outcomes: Map<string, ToolPrecommitOutcome>) {
		let executions = 0;
		const registry = new Map<string, RegisteredTool>([
			[
				"reader",
				tool("builtin", {
					readOnly: true,
					execute: async () => {
						executions++;
						return "fresh";
					},
				}),
			],
		]);
		const host = makeHost(registry);
		const taken: string[] = [];
		host.toolPrecommit = {
			take: (parsedCall) => {
				const outcome = outcomes.get(parsedCall.id);
				if (!outcome) return undefined;
				taken.push(parsedCall.id);
				return Promise.resolve(outcome);
			},
		};
		return { host, taken, executions: () => executions };
	}

	it("uses an executed outcome without dispatching again", async () => {
		const reader = call("reader");
		const { host, taken, executions } = hostWithClaims(
			new Map([
				[reader.id, { status: "executed", value: { content: "precommitted", exitCode: 0 } }],
			]),
		);
		const batch = await host.executeToolRoundTrip({ toolCalls: [reader] }, frame(false), 1);
		expect(taken).toEqual([reader.id]);
		expect(executions()).toBe(0);
		expect(batch.results[0]?.result).toMatchObject({ content: "precommitted", exitCode: 0 });
	});

	it("re-throws a failed precommit into the round's error result", async () => {
		const reader = call("reader");
		const { host, executions } = hostWithClaims(
			new Map([[reader.id, { status: "failed", error: new Error("precommit boom") }]]),
		);
		const batch = await host.executeToolRoundTrip({ toolCalls: [reader] }, frame(false), 1);
		expect(executions()).toBe(0);
		expect(batch.results[0]?.result.exitCode).toBe(1);
		expect(batch.results[0]?.result.content).toContain("precommit boom");
	});

	it("dispatches a skipped precommit normally", async () => {
		const reader = call("reader");
		const { host, executions } = hostWithClaims(new Map([[reader.id, { status: "skipped" }]]));
		const batch = await host.executeToolRoundTrip({ toolCalls: [reader] }, frame(false), 1);
		expect(executions()).toBe(1);
		expect(batch.results[0]?.result).toMatchObject({ content: "fresh", exitCode: 0 });
	});

	it("claims a precommitted think marker and answers it inline", async () => {
		const think = call("think", { thought: "x" });
		const marker = await makeHost(new Map()).startPrecommittedToolCall(think, frame(true));
		const { host, taken, executions } = hostWithClaims(
			new Map([[think.id, { status: "executed", value: marker }]]),
		);
		const batch = await host.executeToolRoundTrip({ toolCalls: [think] }, frame(true), 1);
		expect(taken).toEqual([think.id]);
		expect(executions()).toBe(0);
		expect(batch.results[0]?.result.exitCode).toBe(0);
	});
});

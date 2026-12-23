#!/usr/bin/env bun
/**
 * Paired live probe for #819: does `thinking.block_binding: drop_block` drive
 * per-turn output growth on Claude over Bedrock Converse?
 *
 * Two tool-loop chains run interleaved against the same model through the real
 * `BedrockDriver`: arm `on` sends the binding control (production default since
 * #650), arm `off` has the control marked rejected for the route, so the driver
 * sends no binding and falls back to its strip-and-retry recovery if the
 * provider rejects a replayed signature. Every inference ends with a freshly
 * rendered `<volatile-context half="varying">` developer tail, which the
 * bridge projects as the trailing user message exactly as context assembly's
 * varying tail is projected, so each prior thinking block was minted against a
 * prefix the next request no longer carries. Output is uncapped (64k).
 *
 * Each inference appends one JSON line to `--out`: output/input tokens,
 * thinking and signature sizes, and per-HTTP-request facts (status, whether
 * `block_binding` was on the wire, how many replayed `reasoningContent` blocks
 * were sent). A retry shows up as two requests on one inference.
 *
 * Usage:
 *   bun run packages/agent/scripts/thinking-binding-probe.ts \
 *     --profile <aws-profile> --region us-east-1 \
 *     --model global.anthropic.claude-opus-5-5 --turns 18 --out probe.jsonl
 *
 * Spends real money: 2 x --turns inferences (plus any recovery retries).
 */
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { BedrockDriver, type ContentBlock, type LLMMessage, type ToolDefinition } from "@bound/llm";
import { wrapVolatileContext } from "../src/summary-extraction";

const { values } = parseArgs({
	options: {
		profile: { type: "string" },
		region: { type: "string", default: "us-east-1" },
		model: { type: "string", default: "global.anthropic.claude-opus-5-5" },
		turns: { type: "string", default: "18" },
		effort: { type: "string", default: "medium" },
		out: { type: "string", default: "thinking-binding-probe.jsonl" },
		arms: { type: "string", default: "on,off" },
	},
});

const MODEL = values.model as string;
const TURNS = Number.parseInt(values.turns as string, 10);
const OUT = values.out as string;
const MODULE_COUNT = 30;

// ---- deterministic workload -------------------------------------------------

function lcg(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 2 ** 32;
	};
}

function moduleName(i: number): string {
	return `src/mod${String(i).padStart(2, "0")}.ts`;
}

function moduleSource(i: number): string {
	const rand = lcg(i * 7919);
	const weight = 1 + Math.floor(rand() * 40);
	const dep = i === 1 ? "none" : moduleName(1 + Math.floor(rand() * (i - 1)));
	const enabled = rand() > 0.3;
	const lines = [
		`// ${moduleName(i)}`,
		`// depends-on: ${dep}`,
		`export const WEIGHT = ${weight};`,
		`export const ENABLED = ${enabled};`,
		"",
	];
	for (let f = 0; f < 6; f++) {
		const n = Math.floor(rand() * 1000);
		lines.push(
			`export function step${f}(input: number[]): number {`,
			`\tlet acc = ${n};`,
			"\tfor (const v of input) {",
			`\t\tacc = (acc * ${3 + f} + v) % ${997 + n};`,
			"\t}",
			"\treturn acc;",
			"}",
			"",
		);
	}
	return lines.join("\n");
}

const TASK = [
	`Audit the modules ${moduleName(1)} through ${moduleName(MODULE_COUNT)}, in order, using read_file.`,
	"For every module record its WEIGHT, ENABLED flag, and depends-on target.",
	"A module is LIVE when ENABLED is true and its dependency is LIVE (or it has none).",
	"When every module is read, reply with the sum of WEIGHT over LIVE modules and the list of LIVE modules.",
	"Call exactly one tool per response. Keep reply text to a sentence or two.",
].join("\n");

const SYSTEM = [
	"You are a careful code auditor working inside a long-running agent.",
	"Use the provided tools; never guess file contents.",
	"Internal state may arrive in a <volatile-context> block at the end of a turn; it is refreshed each turn.",
].join("\n");

const TOOLS: ToolDefinition[] = [
	{
		type: "function",
		function: {
			name: "read_file",
			description: "Read a file from the repository.",
			parameters: {
				type: "object",
				properties: { path: { type: "string" } },
				required: ["path"],
			},
		},
	},
];

function runTool(input: Record<string, unknown>): string {
	const path = String(input.path ?? "");
	for (let i = 1; i <= MODULE_COUNT; i++) {
		if (path.endsWith(moduleName(i))) return moduleSource(i);
	}
	return `ENOENT: ${path}`;
}

function varyingTail(inference: number, at: Date): string {
	return wrapVolatileContext(
		"varying",
		[
			'<identity user-id="probe-user" thread-id="probe-thread"/>',
			`Current Model: ${MODEL}`,
			`<live-state inference="${inference}" now="${at.toISOString()}">`,
			`<task id="probe" runs="${inference}" last-run="${at.toISOString()}" status="running"/>`,
			"</live-state>",
		].join("\n"),
	);
}

// ---- arms -------------------------------------------------------------------

interface RequestFact {
	status: number;
	binding: boolean;
	replayedReasoningBlocks: number;
	bodyChars: number;
}

interface Arm {
	name: "on" | "off";
	driver: BedrockDriver;
	requests: RequestFact[];
	history: LLMMessage[];
	done: boolean;
}

function makeArm(name: "on" | "off"): Arm {
	const requests: RequestFact[] = [];
	const capture = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const body = typeof init?.body === "string" ? init.body : "";
		const res = await fetch(input, init);
		requests.push({
			status: res.status,
			binding: body.includes("block_binding"),
			replayedReasoningBlocks: body.split('"reasoningContent"').length - 1,
			bodyChars: body.length,
		});
		return res;
	}) as typeof fetch;
	const driver = new BedrockDriver({
		region: values.region as string,
		model: MODEL,
		contextWindow: 1_000_000,
		...(values.profile && { profile: values.profile }),
		fetch: capture,
	});
	if (name === "off") {
		(
			driver as unknown as { thinkingBinding: { markControlsRejected(id: string): void } }
		).thinkingBinding.markControlsRejected(MODEL);
	}
	return { name, driver, requests, history: [{ role: "user", content: TASK }], done: false };
}

async function step(arm: Arm, inference: number): Promise<Record<string, unknown>> {
	const messages: LLMMessage[] = [
		...arm.history,
		{ role: "cache", content: "" },
		{ role: "developer", content: varyingTail(inference, new Date()) },
	];
	const firstRequest = arm.requests.length;
	const started = Date.now();
	let thinking = "";
	let signature = "";
	let text = "";
	const args = new Map<string, string>();
	const names = new Map<string, string>();
	const order: string[] = [];
	let usage: Record<string, unknown> = {};
	let finish: string | undefined;
	for await (const chunk of arm.driver.chat({
		model: MODEL,
		system: SYSTEM,
		messages,
		tools: TOOLS,
		max_tokens: 64_000,
		thinking: { type: "adaptive", display: "summarized" },
		effort: values.effort as string,
	})) {
		if (chunk.type === "thinking") {
			thinking += chunk.content;
			if (chunk.signature) signature = chunk.signature;
		} else if (chunk.type === "text") {
			text += chunk.content;
		} else if (chunk.type === "tool_use_start") {
			names.set(chunk.id, chunk.name);
			args.set(chunk.id, "");
			order.push(chunk.id);
		} else if (chunk.type === "tool_use_args") {
			args.set(chunk.id, (args.get(chunk.id) ?? "") + chunk.partial_json);
		} else if (chunk.type === "done") {
			usage = chunk.usage as unknown as Record<string, unknown>;
			finish = chunk.finish_reason;
		}
	}

	const blocks: ContentBlock[] = [];
	if (thinking || signature) blocks.push({ type: "thinking", thinking, signature });
	if (text) blocks.push({ type: "text", text });
	const toolPaths: string[] = [];
	for (const id of order) {
		const input = JSON.parse(args.get(id) || "{}") as Record<string, unknown>;
		toolPaths.push(String(input.path ?? ""));
		blocks.push({ type: "tool_use", id, name: names.get(id) ?? "read_file", input });
	}
	if (order.length > 0) {
		arm.history.push({ role: "tool_call", content: blocks });
		for (let k = 0; k < order.length; k++) {
			const id = order[k] as string;
			const input = JSON.parse(args.get(id) || "{}") as Record<string, unknown>;
			arm.history.push({ role: "tool_result", tool_use_id: id, content: runTool(input) });
		}
	} else {
		arm.history.push({ role: "assistant", content: blocks });
		arm.done = true;
	}

	return {
		arm: arm.name,
		inference,
		historyMessages: messages.length - 2,
		outputTokens: usage.output_tokens,
		inputTokens: usage.input_tokens,
		cacheRead: usage.cache_read_tokens,
		cacheWrite: usage.cache_write_tokens,
		thinkingChars: thinking.length,
		signatureChars: signature.length,
		textChars: text.length,
		toolPaths,
		finish,
		elapsedMs: Date.now() - started,
		requests: arm.requests.slice(firstRequest),
		finalText: order.length === 0 ? text : undefined,
	};
}

const arms = (values.arms as string)
	.split(",")
	.map((a) => a.trim())
	.filter((a): a is "on" | "off" => a === "on" || a === "off")
	.map(makeArm);

for (let inference = 1; inference <= TURNS; inference++) {
	for (const arm of arms) {
		if (arm.done) continue;
		let row: Record<string, unknown>;
		try {
			row = await step(arm, inference);
		} catch (err) {
			arm.done = true;
			row = {
				arm: arm.name,
				inference,
				error: err instanceof Error ? err.message : String(err),
				requests: arm.requests.slice(-2),
			};
		}
		appendFileSync(OUT, `${JSON.stringify(row)}\n`);
		process.stdout.write(
			`${row.arm} #${row.inference} out=${row.outputTokens ?? "-"} think=${row.thinkingChars ?? "-"} sig=${row.signatureChars ?? "-"}${row.error ? ` ERROR ${row.error}` : ""}\n`,
		);
	}
}

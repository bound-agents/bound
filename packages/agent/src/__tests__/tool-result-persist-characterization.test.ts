/**
 * #1089 step 3 characterization: pins the bytes one round stores and sends on
 * for each kind of tool result (offload pointer, duration suffix, mcp_app and
 * mcp_calls metadata, image file_ref, deferred placeholder, early background
 * result #955), so moving offload and row persistence keeps them identical.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	resolveDeferredToolResult,
} from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import type { RegisteredTool } from "../types";

type Call = { id: string; name: string; input: Record<string, unknown> };

const THREAD = "thread-1089-step3";
const SITE = "test-site-id";
const USAGE = {
	input_tokens: 1,
	output_tokens: 1,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};

class RoundBackend implements LLMBackend {
	readonly seen: ChatParams["messages"][] = [];
	constructor(private readonly calls: Call[]) {}
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		const n = this.seen.length;
		this.seen.push(structuredClone(params.messages));
		if (n === 0) {
			for (const c of this.calls) {
				yield { type: "tool_use_start", id: c.id, name: c.name };
				yield { type: "tool_use_args", id: c.id, partial_json: JSON.stringify(c.input) };
				yield { type: "tool_use_end", id: c.id };
			}
		} else {
			yield { type: "text", content: "done" };
		}
		yield { type: "done", usage: USAGE };
	}
	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: true,
			max_context: 200_000,
		};
	}
}

const PARAMS = { type: "object", properties: {}, required: [] };
function def(name: string) {
	return { type: "function" as const, function: { name, description: name, parameters: PARAMS } };
}
function platform(name: string, execute: (input: Record<string, unknown>) => Promise<unknown>) {
	return [name, { kind: "platform", toolDefinition: def(name), execute }] as [
		string,
		RegisteredTool,
	];
}

/** Durations and generated ids vary per run; everything else must not. */
function normalize(value: unknown): unknown {
	return JSON.parse(
		JSON.stringify(value)
			.replace(/\[duration: \d+\.\d{3}s\]/g, "[duration: X]")
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>"),
	);
}

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("tool result persistence characterization (#1089 step 3)", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	let events: Array<{ name: string; payload: Record<string, unknown> }>;

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		eventBus = new TypedEventEmitter();
		events = [];
		const emit = eventBus.emit.bind(eventBus);
		(eventBus as any).emit = (name: string, payload: Record<string, unknown>) => {
			events.push({ name, payload });
			return (emit as any)(name, payload);
		};
	});

	afterEach(() => db.close());

	function ctx(): AppContext {
		return {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus,
			hostName: "test-host",
			siteId: SITE,
			optionalConfig: {},
		} as unknown as AppContext;
	}

	async function run(calls: Call[], registry: Map<string, RegisteredTool>, sandbox: object) {
		const backend = new RoundBackend(calls);
		const router = new ModelRouter(new Map([["m", backend]]), "m");
		const loop = new MainAgentLoop(ctx(), sandbox as never, router, {
			threadId: THREAD,
			userId: "u",
			toolRegistry: registry,
		});
		const result = await loop.run();
		return { result, backend };
	}

	function rows() {
		return db
			.query(
				"SELECT role, tool_name, exit_code, content, metadata, model_id FROM messages WHERE thread_id = ? AND role IN ('tool_call','tool_result') ORDER BY rowid",
			)
			.all(THREAD) as Array<Record<string, unknown>>;
	}

	function toolMessages(messages: ChatParams["messages"]) {
		return messages.filter((m) => m.role === "tool_call" || m.role === "tool_result");
	}

	function eventTrail() {
		return events
			.filter((e) => e.name === "message:broadcast" || e.name === "background:count")
			.map((e) =>
				e.name === "background:count"
					? { name: e.name, payload: e.payload }
					: {
							name: e.name,
							role: (e.payload.message as { role: string }).role,
							tool_name: (e.payload.message as { tool_name: string | null }).tool_name,
						},
			);
	}

	it("stores and sends each kind of result with the same bytes, metadata and order", async () => {
		const written: Array<{ path: string; length: number }> = [];
		const sandbox = {
			exec: async () => ({
				stdout: "app out",
				stderr: "",
				exitCode: 0,
				mcpApp: { server: "srv", tool: "show", uiResourceUri: "ui://srv/show" },
				mcpCalls: [{ server: "srv", tool: "show" }],
			}),
			writeFile: async (path: string, content: string) => {
				written.push({ path, length: content.length });
			},
		};
		const registry = new Map<string, RegisteredTool>([
			platform("text", async () => "plain"),
			platform("big", async () => "y".repeat(60_000)),
			["bms_bash", { kind: "sandbox", toolDefinition: def("bms_bash") } as RegisteredTool],
			platform("shot", async () => [
				{ type: "text", text: "screenshot" },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
			]),
			platform("early", async () => {
				// The work finishes before the placeholder is stored (#955).
				resolveDeferredToolResult(
					db,
					THREAD,
					"e1",
					"early result",
					false,
					SITE,
					undefined,
					undefined,
					{
						owner: { auxThread: "aux-early", since: new Date(0).toISOString() },
					},
				);
				return { deferred: true, metadata: { aux_thread: "aux-early" } };
			}),
			platform("later", async () => ({
				deferred: true,
				description: "[Background: later running]",
				metadata: { aux_thread: "aux-later" },
			})),
		]);
		const { result, backend } = await run(
			[
				{ id: "t1", name: "text", input: {} },
				{ id: "o1", name: "big", input: {} },
				{ id: "s1", name: "bms_bash", input: { command: "show" } },
				{ id: "i1", name: "shot", input: {} },
				{ id: "e1", name: "early", input: {} },
				{ id: "l1", name: "later", input: {} },
			],
			registry,
			sandbox,
		);
		expect(result.error).toBeUndefined();
		expect(written.map((w) => w.length)).toEqual([60_000]);
		const stored = rows();
		// Offload pointer first, duration appended after it.
		expect(stored[2].content).toMatch(/\.txt[\s\S]*\n\n\[duration: \d+\.\d{3}s\]$/);
		expect(normalize(stored)).toMatchSnapshot("rows");
		expect(normalize(toolMessages(backend.seen[1]))).toMatchSnapshot("second request");
		expect(normalize(eventTrail())).toMatchSnapshot("events");
	});

	it("keeps an oversized result inline with its duration when the offload write fails", async () => {
		const sandbox = {
			writeFile: async () => {
				throw new Error("disk full");
			},
		};
		const { backend } = await run(
			[{ id: "f1", name: "big", input: {} }],
			new Map([platform("big", async () => "z".repeat(60_000))]),
			sandbox,
		);
		const stored = rows();
		expect((stored[1].content as string).startsWith("z".repeat(60_000))).toBe(true);
		expect(stored[1].content).toMatch(/^z+\n\n\[duration: \d+\.\d{3}s\]$/);
		expect(normalize(toolMessages(backend.seen[1]))).toEqual(
			normalize([
				toolMessages(backend.seen[1])[0],
				{ role: "tool_result", content: stored[1].content, tool_use_id: "f1" },
			]) as never,
		);
	});
});

/**
 * #1089 characterization: pins what one tool round stores and emits today,
 * through the public loop, before the dispatch moves out of BoundAgentLoop.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { MAX_TOOL_RESULT_BYTES, TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import type { RegisteredTool } from "../types";

type Call = { id: string; name: string; input: Record<string, unknown> };

const USAGE = {
	input_tokens: 1,
	output_tokens: 1,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};

class RoundBackend implements LLMBackend {
	private idx = 0;
	constructor(private readonly calls: Call[]) {}
	async *chat(): AsyncGenerator<StreamChunk> {
		const n = this.idx++;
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
			vision: false,
			max_context: 8000,
		};
	}
}

const PARAMS = { type: "object", properties: {}, required: [] };
function def(name: string) {
	return { type: "function" as const, function: { name, description: name, parameters: PARAMS } };
}
function platform(name: string, execute: (input: Record<string, unknown>) => Promise<string>) {
	return [name, { kind: "platform", toolDefinition: def(name), execute }] as [
		string,
		RegisteredTool,
	];
}

describe("tool call characterization (#1089)", () => {
	let db: Database;
	let threadId: string;
	let eventBus: TypedEventEmitter;
	let events: Array<{ name: string; payload: Record<string, unknown> }>;

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
		eventBus = new TypedEventEmitter();
		events = [];
		const emit = eventBus.emit.bind(eventBus);
		// biome-ignore lint/suspicious/noExplicitAny: test spy over a typed emitter
		(eventBus as any).emit = (name: string, payload: Record<string, unknown>) => {
			events.push({ name, payload });
			// biome-ignore lint/suspicious/noExplicitAny: forwarding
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
			siteId: "test-site-id",
			optionalConfig: {},
		} as unknown as AppContext;
	}

	async function run(
		calls: Call[],
		opts: {
			sandbox?: Record<string, unknown>;
			registry?: Map<string, RegisteredTool>;
			abortSignal?: AbortSignal;
			connectionId?: string;
		} = {},
	) {
		const router = new ModelRouter(new Map([["m", new RoundBackend(calls)]]), "m");
		const loop = new MainAgentLoop(ctx(), (opts.sandbox ?? {}) as never, router, {
			threadId,
			userId: "u",
			toolRegistry: opts.registry ?? new Map(),
			abortSignal: opts.abortSignal,
			connectionId: opts.connectionId,
		});
		return loop.run();
	}

	it("stores a client call's routing error after the round's daemon-side rows, without tool:started", async () => {
		const registry = new Map<string, RegisteredTool>([
			platform("alpha", async () => "A"),
			[
				"boundless_read",
				{ kind: "client", toolDefinition: def("boundless_read") } as RegisteredTool,
			],
		]);
		const result = await run(
			[
				{ id: "cl1", name: "boundless_read", input: { file_path: "x" } },
				{ id: "p1", name: "alpha", input: {} },
			],
			{ registry, connectionId: "conn-1" },
		);
		expect(result.toolCallsMade).toBe(2);
		// The daemon-side result lands first even though the client call came first;
		// the client call's row is written after the round's rows, in afterToolPersistence.
		const r = rows();
		expect(r.map((x) => [x.role, x.tool_name, x.exit_code])).toEqual([
			["tool_call", null, null],
			["tool_result", "p1", 0],
			["tool_result", "cl1", 1],
		]);
		expect(r[2].content).toBe(
			'Error: boundless_read: missing required "target" (a satellite ref, name@host)',
		);
		// A routing error never reaches the client queue.
		expect(events.some((e) => e.name === "client_tool_call:created")).toBe(false);
		// Client tools get no daemon-side running card.
		expect(events.filter((e) => e.name === "tool:started").map((e) => e.payload.call_id)).toEqual([
			"p1",
		]);
	});

	function rows() {
		return db
			.query(
				"SELECT role, tool_name, exit_code, content, metadata FROM messages WHERE thread_id = ? AND role IN ('tool_call','tool_result') ORDER BY rowid",
			)
			.all(threadId) as Array<{
			role: string;
			tool_name: string | null;
			exit_code: number | null;
			content: string;
			metadata: string | null;
		}>;
	}

	const stripDuration = (s: string) => s.replace(/\n\n\[duration: \d+\.\d{3}s\]$/, "");

	it("stores one tool_call row then results in call order for two calls in one round", async () => {
		const registry = new Map([
			platform("alpha", async () => "A"),
			platform("beta", async () => "Error: beta failed"),
		]);
		await run(
			[
				{ id: "c1", name: "alpha", input: { x: 1 } },
				{ id: "c2", name: "beta", input: {} },
			],
			{ registry },
		);
		const r = rows();
		expect(r.map((x) => [x.role, x.tool_name, x.exit_code])).toEqual([
			["tool_call", null, null],
			["tool_result", "c1", 0],
			["tool_result", "c2", 1],
		]);
		const blocks = JSON.parse(r[0].content) as Array<{ type: string; id?: string; name?: string }>;
		expect(blocks.filter((b) => b.type === "tool_use").map((b) => [b.id, b.name])).toEqual([
			["c1", "alpha"],
			["c2", "beta"],
		]);
		expect(stripDuration(r[1].content)).toBe("A");
		expect(r[1].content).toMatch(/\[duration: \d+\.\d{3}s\]$/);
		expect(stripDuration(r[2].content).startsWith("Error: beta failed")).toBe(true);
		const callMsg = (
			db
				.query("SELECT id FROM messages WHERE thread_id = ? AND role = 'tool_call'")
				.get(threadId) as {
				id: string;
			}
		).id;
		expect(JSON.parse(r[1].metadata ?? "{}").call_message).toBe(callMsg);
		// Events: each daemon-side call announces itself before its result row lands.
		const started = events.filter((e) => e.name === "tool:started").map((e) => e.payload.call_id);
		expect(started).toEqual(["c1", "c2"]);
		const broadcast = events
			.filter((e) => e.name === "message:broadcast")
			.map((e) => (e.payload.message as { role: string }).role);
		expect(broadcast.slice(0, 3)).toEqual(["tool_call", "tool_result", "tool_result"]);
	});

	it("runs a sandbox call through exec with the default 300s timeout and the call's own cwd", async () => {
		const seen: Array<{ cmd: string; opts: Record<string, unknown> }> = [];
		const registry = new Map<string, RegisteredTool>([
			["bms_bash", { kind: "sandbox", toolDefinition: def("bms_bash") } as RegisteredTool],
		]);
		const sandbox = {
			exec: async (cmd: string, opts: Record<string, unknown>) => {
				seen.push({ cmd, opts });
				return { stdout: "out", stderr: "", exitCode: cmd === "fail" ? 2 : 0 };
			},
		};
		await run(
			[
				{ id: "s1", name: "bms_bash", input: { command: "ls", cwd: "/tmp" } },
				{ id: "s2", name: "bms_bash", input: { command: "fail", timeout: 5000 } },
			],
			{ registry, sandbox },
		);
		expect(seen.map((s) => [s.cmd, s.opts.timeout, s.opts.cwd])).toEqual([
			["ls", 300_000, "/tmp"],
			["fail", 5000, undefined],
		]);
		const r = rows();
		expect(r.map((x) => [x.tool_name, x.exit_code])).toEqual([
			[null, null],
			["s1", 0],
			["s2", 2],
		]);
		expect(r[1].content).toContain("out");
	});

	it("releases an aborted sandbox call with the loop's abort result, exit 1, one row", async () => {
		const abort = new AbortController();
		const registry = new Map<string, RegisteredTool>([
			["bms_bash", { kind: "sandbox", toolDefinition: def("bms_bash") } as RegisteredTool],
		]);
		const signals: (AbortSignal | undefined)[] = [];
		const sandbox = {
			exec: (_cmd: string, opts: { signal?: AbortSignal }) =>
				new Promise((_resolve, reject) => {
					signals.push(opts.signal);
					opts.signal?.addEventListener("abort", () => reject(new Error("killed")));
					setTimeout(() => abort.abort(), 10);
				}),
		};
		await run([{ id: "k1", name: "bms_bash", input: { command: "sleep 99" } }], {
			registry,
			sandbox,
			abortSignal: abort.signal,
		});
		// The loop's signal reaches exec; raceToolAgainstAbort answers first, so the
		// stored result is the abort text, not exec's own exit-130 "Command cancelled".
		expect(signals).toHaveLength(1);
		expect(signals[0]).toBe(abort.signal);
		const results = rows().filter((x) => x.role === "tool_result");
		expect(results.map((x) => [x.tool_name, x.exit_code])).toEqual([["k1", 1]]);
		expect(stripDuration(results[0].content)).toBe(
			'Error: tool "bms_bash" was aborted before it returned: The operation was aborted.',
		);
	});

	it("answers an unknown tool and a retired shell name with exit 1 and no tool:started", async () => {
		await run(
			[
				{ id: "u1", name: "no_such_tool", input: {} },
				{ id: "u2", name: "boundless_bash", input: { command: "ls" } },
			],
			{ registry: new Map([platform("alpha", async () => "A")]) },
		);
		const r = rows();
		expect(r.map((x) => [x.tool_name, x.exit_code])).toEqual([
			[null, null],
			["u1", 1],
			["u2", 1],
		]);
		expect(stripDuration(r[1].content)).toBe('Error: unknown tool "no_such_tool"');
		expect(r[2].content).toContain("boundless_bash was renamed boundless_shell");
		expect(events.some((e) => e.name === "tool:started")).toBe(false);
	});

	it("caps an oversized result at the universal byte limit when there is no offload target", async () => {
		const big = "x".repeat(MAX_TOOL_RESULT_BYTES + 10_000);
		await run([{ id: "b1", name: "big", input: {} }], {
			registry: new Map([platform("big", async () => big)]),
		});
		const row = rows()[1];
		const body = stripDuration(row.content);
		expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
		expect(body).toContain("truncated");
		expect(row.exit_code).toBe(0);
	});

	it("offloads a result over 50 000 characters to the sandbox and stores a pointer", async () => {
		const written: Array<{ path: string; length: number }> = [];
		const sandbox = {
			writeFile: async (path: string, content: string) => {
				written.push({ path, length: content.length });
			},
		};
		await run([{ id: "o1", name: "big", input: {} }], {
			registry: new Map([platform("big", async () => "y".repeat(60_000))]),
			sandbox,
		});
		expect(written).toHaveLength(1);
		expect(written[0].length).toBe(60_000);
		const row = rows()[1];
		expect(row.content).toContain(written[0].path);
		expect(row.content.length).toBeLessThan(60_000);
		expect(row.content).toMatch(/\[duration: \d+\.\d{3}s\]$/);
	});

	it("turns a throwing platform tool into an Error: result with exit 1", async () => {
		await run([{ id: "t1", name: "boom", input: {} }], {
			registry: new Map([
				platform("boom", async () => {
					throw new Error("kaboom");
				}),
			]),
		});
		const row = rows()[1];
		expect(row.exit_code).toBe(1);
		expect(stripDuration(row.content)).toBe("Error: kaboom");
	});
});

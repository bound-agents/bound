/**
 * #1089 step 2 characterization: pins what a relayed (remote MCP) sandbox call
 * stores and emits through the public loop today (relay wait, its single
 * retry, abort during the wait, out-of-order completion, the RELAY_WAIT phase
 * overlay) and a deferred platform placeholder, before the wait moves out of
 * BoundAgentLoop.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import type { RegisteredTool } from "../types";

type Call = { id: string; name: string; input: Record<string, unknown> };

const SITE = "test-site-id";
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
const sandboxRegistry = () =>
	new Map<string, RegisteredTool>([
		["bms_bash", { kind: "sandbox", toolDefinition: def("bms_bash") } as RegisteredTool],
	]);

const RETRY_THROW_EXIT = 1;
const RETRY_THROW_TEXT = "Error: retry blew up";
const ABORT_EXECS = 2;
const ABORT_EXIT = 1;
const ABORT_TEXT =
	'Error: tool "bms_bash" was aborted before it returned: The operation was aborted.';

describe("relayed tool call characterization (#1089 step 2)", () => {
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
			siteId: SITE,
			optionalConfig: {},
		} as unknown as AppContext;
	}

	/** The remote host's reply to a relay request lands as a durable response row. */
	function respond(refId: string, kind: "result" | "error", payload: unknown): void {
		db.prepare(
			`INSERT INTO durable_work
			(id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, ref_id, source_site)
			VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, 'remote')`,
		).run(
			randomUUID(),
			SITE,
			kind,
			JSON.stringify(payload),
			`response:${refId}`,
			new Date().toISOString(),
			refId,
		);
		eventBus.emit("relay:inbox", { ref_id: refId } as never);
	}

	function relayRequest(
		outboxEntryId: string,
		extra: { annotations?: Record<string, boolean>; mcpCalls?: unknown[] } = {},
	) {
		return {
			outboxEntryId,
			targetSiteId: "remote",
			targetHostName: "MSI",
			toolName: "bms_bash",
			eligibleHosts: [{ site_id: "remote", host_name: "MSI", models: [], mcp_tools: [] }],
			currentHostIndex: 0,
			stdout: "",
			stderr: "",
			exitCode: 0,
			...extra,
		};
	}

	function rows() {
		return db
			.query(
				"SELECT tool_name, exit_code, content, metadata FROM messages WHERE thread_id = ? AND role = 'tool_result' ORDER BY rowid",
			)
			.all(threadId) as Array<{
			tool_name: string | null;
			exit_code: number | null;
			content: string;
			metadata: string | null;
		}>;
	}

	const stripDuration = (s: string) => s.replace(/\n\n\[duration: \d+\.\d{3}s\]$/, "");

	function makeLoop(
		calls: Call[],
		exec: (cmd: string, opts: Record<string, unknown>) => Promise<unknown>,
		opts: {
			abortSignal?: AbortSignal;
			onActivity?: () => void;
			registry?: Map<string, RegisteredTool>;
		} = {},
	) {
		const router = new ModelRouter(new Map([["m", new RoundBackend(calls)]]), "m");
		return new MainAgentLoop(ctx(), { exec } as never, router, {
			threadId,
			userId: "u",
			toolRegistry: opts.registry ?? sandboxRegistry(),
			abortSignal: opts.abortSignal,
			onActivity: opts.onActivity,
		});
	}

	it("stores a relayed result's output with exit 0 and sits in RELAY_WAIT during the wait", async () => {
		const phases: string[] = [];
		const holder: { loop?: MainAgentLoop } = {};
		holder.loop = makeLoop(
			[{ id: "r1", name: "bms_bash", input: { command: "remote" } }],
			async () => {
				setTimeout(() => {
					phases.push(String((holder.loop as unknown as { phase: string }).phase));
					respond("req-1", "result", {
						stdout: "remote out",
						stderr: "",
						exit_code: 0,
						execution_ms: 5,
					});
				}, 20);
				return relayRequest("req-1", { mcpCalls: [{ server: "s", tool: "t" }] });
			},
		);
		const result = await holder.loop.run();
		expect(result.error).toBeUndefined();
		expect(phases).toEqual(["RELAY_WAIT"]);
		const r = rows();
		expect(r.map((x) => [x.tool_name, x.exit_code])).toEqual([["r1", 0]]);
		expect(stripDuration(r[0].content)).toBe("remote out");
		expect(JSON.parse(r[0].metadata ?? "{}").mcp_calls).toEqual([{ server: "s", tool: "t" }]);
		expect(events.filter((e) => e.name === "tool:started").map((e) => e.payload.call_id)).toEqual([
			"r1",
		]);
	});

	it("stores a non-retriable remote error as content with exit 0 and does not retry", async () => {
		let execs = 0;
		const loop = makeLoop(
			[{ id: "r1", name: "bms_bash", input: { command: "remote" } }],
			async () => {
				execs++;
				respond("req-e", "error", { error: "remote broke", retriable: false });
				return relayRequest("req-e", { annotations: { readOnly: true } });
			},
		);
		await loop.run();
		expect(execs).toBe(1);
		const r = rows();
		expect(r.map((x) => [x.tool_name, x.exit_code])).toEqual([["r1", 0]]);
		expect(stripDuration(r[0].content)).toBe("Remote error: remote broke");
	});

	it("re-dispatches a retriable read-only relay error once after 2 s and keeps the latest attempt", async () => {
		const ids: string[] = [];
		let activity = 0;
		const activityAtExec: number[] = [];
		const loop = makeLoop(
			[{ id: "r1", name: "bms_bash", input: { command: "remote" } }],
			async () => {
				activityAtExec.push(activity);
				const id = `req-${ids.length + 1}`;
				ids.push(id);
				if (ids.length === 1) respond(id, "error", { error: "flaky", retriable: true });
				else respond(id, "result", { stdout: "second", stderr: "", exit_code: 0, execution_ms: 1 });
				return relayRequest(id, {
					annotations: { readOnly: true },
					mcpCalls: [{ attempt: ids.length }],
				});
			},
			{ onActivity: () => activity++ },
		);
		const started = performance.now();
		await loop.run();
		expect(performance.now() - started).toBeGreaterThanOrEqual(1900);
		expect(ids).toEqual(["req-1", "req-2"]);
		const r = rows();
		expect(r.map((x) => [x.tool_name, x.exit_code])).toEqual([["r1", 0]]);
		expect(stripDuration(r[0].content)).toBe("second");
		// One shell command counts its MCP calls once: the latest attempt's record wins (#682).
		expect(JSON.parse(r[0].metadata ?? "{}").mcp_calls).toEqual([{ attempt: 2 }]);
		// The retry reports activity before it re-dispatches, so the watchdog sees the 2 s sleep.
		expect(activityAtExec[1] - activityAtExec[0]).toBe(1);
	}, 10_000);

	it("stores a throwing retry dispatch as its error and drops the first attempt's mcpCalls", async () => {
		let execs = 0;
		const loop = makeLoop(
			[{ id: "r1", name: "bms_bash", input: { command: "remote" } }],
			async () => {
				execs++;
				if (execs === 2) throw new Error("retry blew up");
				respond("req-1", "error", { error: "flaky", retriable: true });
				return relayRequest("req-1", {
					annotations: { readOnly: true },
					mcpCalls: [{ attempt: 1 }],
				});
			},
		);
		await loop.run();
		expect(execs).toBe(2);
		const r = rows();
		expect(r.map((x) => [x.tool_name, x.exit_code])).toEqual([["r1", RETRY_THROW_EXIT]]);
		expect(stripDuration(r[0].content)).toBe(RETRY_THROW_TEXT);
		// The sandbox dispatch turns the throw into an exit-1 result, which replaces
		// the relay attempt's record (same on 6f68b9db).
		expect(JSON.parse(r[0].metadata ?? "{}").mcp_calls).toBeUndefined();
	}, 10_000);

	it("answers an abort between the retry sleep and the retry dispatch", async () => {
		const abort = new AbortController();
		let execs = 0;
		const loop = makeLoop(
			[{ id: "r1", name: "bms_bash", input: { command: "remote" } }],
			async () => {
				execs++;
				if (execs === 1) {
					respond("req-1", "error", { error: "flaky", retriable: true });
					setTimeout(() => abort.abort(), 300);
					return relayRequest("req-1", { annotations: { readOnly: true } });
				}
				return { stdout: "second", stderr: "", exitCode: 0 };
			},
			{ abortSignal: abort.signal },
		);
		await loop.run();
		expect(execs).toBe(ABORT_EXECS);
		const r = rows();
		expect(r.map((x) => [x.tool_name, x.exit_code])).toEqual([["r1", ABORT_EXIT]]);
		expect(stripDuration(r[0].content)).toBe(ABORT_TEXT);
	}, 10_000);

	it("does not retry a retriable error the target gives no idempotency annotation for", async () => {
		let execs = 0;
		const loop = makeLoop(
			[{ id: "r1", name: "bms_bash", input: { command: "remote" } }],
			async () => {
				execs++;
				respond(`req-${execs}`, "error", { error: "flaky", retriable: true });
				return relayRequest(`req-${execs}`);
			},
		);
		await loop.run();
		expect(execs).toBe(1);
		expect(stripDuration(rows()[0].content)).toBe("Remote error: flaky");
	});

	it("answers an abort during the relay wait with the cancelled text, exit 0, and a cancel request", async () => {
		const abort = new AbortController();
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable) VALUES ('remote', 'MSI', ?, ?, 0, 1)",
			[now, now],
		);
		const loop = makeLoop(
			[{ id: "r1", name: "bms_bash", input: { command: "remote" } }],
			async () => {
				setTimeout(() => abort.abort(), 20);
				return relayRequest("req-a");
			},
			{ abortSignal: abort.signal },
		);
		await loop.run();
		const r = rows();
		expect(r.map((x) => [x.tool_name, x.exit_code])).toEqual([["r1", 0]]);
		expect(stripDuration(r[0].content)).toBe("Cancelled: relay request was cancelled by user");
		const cancels = db
			.query("SELECT ref_id FROM durable_work WHERE kind = 'cancel'")
			.all() as Array<{ ref_id: string }>;
		expect(cancels.map((c) => c.ref_id)).toEqual(["req-a"]);
	});

	it("stores two relayed calls in call order when the second answers first", async () => {
		const loop = makeLoop(
			[
				{ id: "a1", name: "bms_bash", input: { command: "first" } },
				{ id: "a2", name: "bms_bash", input: { command: "second" } },
			],
			async (cmd) => {
				if (cmd === "first") {
					respond("req-second", "result", {
						stdout: "B",
						stderr: "",
						exit_code: 0,
						execution_ms: 1,
					});
					setTimeout(
						() =>
							respond("req-first", "result", {
								stdout: "A",
								stderr: "",
								exit_code: 0,
								execution_ms: 1,
							}),
						30,
					);
					return relayRequest("req-first");
				}
				return relayRequest("req-second");
			},
		);
		await loop.run();
		expect(rows().map((x) => [x.tool_name, stripDuration(x.content)])).toEqual([
			["a1", "A"],
			["a2", "B"],
		]);
	});

	it("stores a deferred platform result's description as a placeholder with its metadata", async () => {
		const registry = new Map<string, RegisteredTool>([
			[
				"later",
				{
					kind: "platform",
					toolDefinition: def("later"),
					execute: async () => ({
						deferred: true,
						description: "[running elsewhere]",
						metadata: { aux_thread: "t-aux" },
					}),
				} as unknown as RegisteredTool,
			],
			[
				"later2",
				{
					kind: "platform",
					toolDefinition: def("later2"),
					execute: async () => ({ deferred: true }),
				} as unknown as RegisteredTool,
			],
		]);
		const loop = makeLoop(
			[
				{ id: "d1", name: "later", input: {} },
				{ id: "d2", name: "later2", input: {} },
			],
			async () => ({ stdout: "", stderr: "", exitCode: 0 }),
			{ registry },
		);
		await loop.run();
		const r = rows();
		expect(r.map((x) => [x.tool_name, x.exit_code])).toEqual([
			["d1", 0],
			["d2", 0],
		]);
		expect(stripDuration(r[0].content)).toBe("[running elsewhere]");
		expect(JSON.parse(r[0].metadata ?? "{}").aux_thread).toBe("t-aux");
		expect(stripDuration(r[1].content)).toBe(
			'[Background: tool "later2" deferred \u2014 result will arrive when complete.]',
		);
	});
});

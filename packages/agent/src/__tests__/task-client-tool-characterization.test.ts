/**
 * #1089 step 4 characterization: what a task loop (taskId set) does with a client
 * tool call on a local connection. It keeps its loop, waits inline under the
 * model's call ID, pairs a row the client session wrote, and expires the entry
 * with `client_tool_call:cancel` when it gives up.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import {
	acknowledgeClientToolCall,
	applyMetricsSchema,
	applySchema,
	createDatabase,
	expireClientToolCallIfInFlight,
	getClientToolCallStatus,
} from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import { insertThreadMessage } from "../agent-loop-utils";

const USAGE = {
	input_tokens: 1,
	output_tokens: 1,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};

class Backend implements LLMBackend {
	private idx = 0;
	seen: string[] = [];
	constructor(private readonly input: Record<string, unknown>) {}
	async *chat(params?: { messages?: unknown }): AsyncGenerator<StreamChunk> {
		this.seen.push(JSON.stringify(params?.messages ?? null));
		if (this.idx++ === 0) {
			yield { type: "tool_use_start", id: "c1", name: "client_read_file" };
			yield { type: "tool_use_args", id: "c1", partial_json: JSON.stringify(this.input) };
			yield { type: "tool_use_end", id: "c1" };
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

const clientDef = {
	type: "function" as const,
	function: {
		name: "client_read_file",
		description: "Read a file on the client",
		parameters: { type: "object" as const, properties: { path: { type: "string" } } },
	},
};

describe("task loop client tool call (#1089 characterization)", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	let threadId: string;
	let created: Array<{ callId: string; entryId: string }>;
	let cancels: Array<{ entryId: string; callId: string; reason: string }>;

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		bus = new TypedEventEmitter();
		threadId = randomUUID();
		created = [];
		cancels = [];
		bus.on("client_tool_call:created", (e: { callId: string; entryId: string }) =>
			created.push({ callId: e.callId, entryId: e.entryId }),
		);
		bus.on("client_tool_call:cancel", (e: { entryId: string; callId: string; reason: string }) =>
			cancels.push({ entryId: e.entryId, callId: e.callId, reason: e.reason }),
		);
	});

	afterEach(() => db.close());

	function ctx(): AppContext {
		return {
			db,
			eventBus: bus,
			siteId: "local-site",
			hostName: "local-host",
			logger: { debug() {}, info() {}, warn() {}, error() {} },
			optionalConfig: {},
		} as unknown as AppContext;
	}

	/** Runs the task loop; `client` plays the client session for the enqueued entry. */
	async function run(
		client: (entryId: string) => void,
		opts: { input?: Record<string, unknown>; abortSignal?: AbortSignal } = {},
	) {
		bus.on("client_tool_call:created", (e: { entryId: string }) =>
			setTimeout(() => client(e.entryId), 10),
		);
		const backend = new Backend(opts.input ?? { path: "/x" });
		const loop = new MainAgentLoop(
			ctx(),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			new ModelRouter(new Map([["m", backend]]), "m"),
			{
				threadId,
				userId: "u",
				modelId: "m",
				taskId: "task-1",
				connectionId: "conn-1",
				clientTools: new Map([["client_read_file", clientDef]]),
				abortSignal: opts.abortSignal,
			},
		);
		const result = await loop.run();
		return { backend, result };
	}

	function writeClientResult(entryId: string, content: string): void {
		insertThreadMessage(
			db,
			{
				threadId,
				role: "tool_result",
				content,
				hostOrigin: "client-site",
				toolName: "c1",
				exitCode: 0,
				metadata: { call_row: entryId },
			},
			"client-site",
		);
		acknowledgeClientToolCall(db, entryId);
	}

	function resultRows() {
		return db
			.query(
				"SELECT content, tool_name, exit_code, host_origin FROM messages WHERE thread_id = ? AND role = 'tool_result' ORDER BY rowid",
			)
			.all(threadId) as Array<{
			content: string;
			tool_name: string;
			exit_code: number;
			host_origin: string;
		}>;
	}

	function entry(entryId: string) {
		return db
			.query(
				"SELECT json_extract(payload, '$.inline_owned') AS inline_owned, json_extract(payload, '$.call_message') AS call_message, json_extract(payload, '$.connection_id') AS conn, json_extract(json_extract(payload, '$.event_payload'), '$.call_id') AS call_id FROM durable_work WHERE id = ?",
			)
			.get(entryId) as {
			inline_owned: number;
			call_message: string;
			conn: string;
			call_id: string;
		};
	}

	it("waits inline under the model's call id and pairs the row the client session wrote", async () => {
		const { backend, result } = await run((entryId) => writeClientResult(entryId, "FILE-BYTES"));
		expect(result.error).toBeUndefined();
		expect(created.map((c) => c.callId)).toEqual(["c1"]);
		const entryId = created[0]?.entryId as string;
		const callRow = db
			.query("SELECT id FROM messages WHERE thread_id = ? AND role = 'tool_call'")
			.get(threadId) as { id: string };
		expect(entry(entryId)).toEqual({
			inline_owned: 1,
			call_message: callRow.id,
			conn: "conn-1",
			call_id: "c1",
		});
		// Only the client session's row: the loop does not write a second one.
		expect(resultRows()).toEqual([
			{ content: "FILE-BYTES", tool_name: "c1", exit_code: 0, host_origin: "client-site" },
		]);
		// The next request carries the result in the same turn.
		expect(backend.seen).toHaveLength(2);
		expect(backend.seen[1]).toContain("FILE-BYTES");
		expect(cancels).toEqual([]);
		expect(getClientToolCallStatus(db, entryId)).toBe("acknowledged");
	});

	it("expires the entry and emits a timeout cancel once a dispatched call outlives its wait", async () => {
		const realNow = performance.now.bind(performance);
		let offset = 0;
		const spy = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
		try {
			const { backend } = await run((entryId) => {
				db.run("UPDATE durable_work SET claim_state = 'processing' WHERE id = ?", [entryId]);
				setTimeout(() => {
					offset = 1e9;
				}, 200);
			});
			const entryId = created[0]?.entryId as string;
			expect(cancels).toEqual([{ entryId, callId: "c1", reason: "timeout" }]);
			expect(getClientToolCallStatus(db, entryId)).toBe("expired");
			const text =
				'Error: client tool "client_read_file" timed out; check whether it ran before repeating it';
			expect(resultRows()).toEqual([
				{ content: text, tool_name: "c1", exit_code: 1, host_origin: "local-site" },
			]);
			expect(backend.seen[1]).toContain("timed out; check whether it ran");
		} finally {
			spy.mockRestore();
		}
	});

	it("starts the wait budget when the call is dispatched and gives it the full 300 s", async () => {
		const realNow = performance.now.bind(performance);
		let offset = 0;
		const spy = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
		try {
			await run((entryId) => {
				// Queued for a long time: no deadline while pending.
				offset = 1e9;
				setTimeout(() => {
					db.run("UPDATE durable_work SET claim_state = 'processing' WHERE id = ?", [entryId]);
					// Dispatched, then 299 s pass: still inside the 300 s budget.
					setTimeout(() => {
						offset += 299_000;
						setTimeout(() => writeClientResult(entryId, "LATE-OK"), 200);
					}, 200);
				}, 200);
			});
			expect(cancels).toEqual([]);
			expect(resultRows().map((r) => r.content)).toEqual(["LATE-OK"]);
		} finally {
			spy.mockRestore();
		}
	});

	it("expires the entry and emits an aborted cancel when the loop aborts while waiting", async () => {
		const abort = new AbortController();
		await run(() => abort.abort(), { abortSignal: abort.signal });
		const entryId = created[0]?.entryId as string;
		expect(cancels).toEqual([{ entryId, callId: "c1", reason: "aborted" }]);
		expect(getClientToolCallStatus(db, entryId)).toBe("expired");
		expect(resultRows()).toEqual([
			{
				content: 'Error: client tool "client_read_file" was cancelled before returning a result',
				tool_name: "c1",
				exit_code: 1,
				host_origin: "local-site",
			},
		]);
	});

	it("reports a lost session without a cancel when someone else expired the entry", async () => {
		await run((entryId) => expireClientToolCallIfInFlight(db, entryId));
		expect(cancels).toEqual([]);
		expect(resultRows()).toEqual([
			{
				content: 'Error: client tool "client_read_file" lost its session before returning a result',
				tool_name: "c1",
				exit_code: 1,
				host_origin: "local-site",
			},
		]);
	});
});

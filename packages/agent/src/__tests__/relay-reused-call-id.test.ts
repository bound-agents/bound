import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { trace } from "@opentelemetry/api";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { type Observable, of, throwError } from "rxjs";
import { MainAgentLoop } from "../agent-loop";
import { HandleMessageTracker } from "../handle-message-tracker";

// Two relayed calls of one run share a call ID: spans and arriving rows go by the call (#1021).

const CALL = "call_1";
const THREAD = "t";
const TOOL = {
	type: "function" as const,
	function: { name: "client_read", description: "read", parameters: { type: "object" } },
};
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES ('remote', 'MSI', '[]', 1, ?, ?, 0)",
		[now, now],
	);
	db.run(
		"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, modified_at, deleted) VALUES ('s', 'c', ?, 'remote', ?, ?, 0)",
		[THREAD, now, now],
	);
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('q', ?, 'user', 'question', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 'h', 0)",
		[THREAD],
	);
});
afterEach(() => db.close());

class Backend implements LLMBackend {
	seen: string[] = [];
	/** The first `reused` rounds share a call ID; later ones have their own. */
	constructor(
		private readonly rounds: number,
		private readonly reused = rounds,
	) {}
	async *chat(params?: { messages?: unknown }): AsyncGenerator<StreamChunk> {
		this.seen.push(JSON.stringify(params?.messages ?? []));
		if (this.seen.length <= this.rounds) {
			const round = this.seen.length;
			const id = round <= this.reused ? CALL : `other_${round}`;
			yield { type: "tool_use_start", id, name: "client_read" };
			yield { type: "tool_use_args", id, partial_json: `{"round":${round}}` };
			yield { type: "tool_use_end", id };
		} else yield { type: "text", content: "done" };
		yield {
			type: "done",
			usage: {
				input_tokens: 1,
				output_tokens: 1,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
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

/** Each relayed call returns `RESULT-<n>`; `onRelay` runs first, as if rows synced meanwhile. */
function makeLoop(
	rounds: number,
	onRelay: (n: number) => void,
	tracker?: HandleMessageTracker,
	reused = rounds,
) {
	const backend = new Backend(rounds, reused);
	const loop = new MainAgentLoop(
		{
			db,
			siteId: "local",
			hostName: "local",
			eventBus: new TypedEventEmitter(),
			logger: { debug() {}, info() {}, warn() {}, error() {} },
		} as unknown as AppContext,
		{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
		new ModelRouter(new Map([["m", backend]]), "m"),
		{
			threadId: THREAD,
			userId: "u",
			clientTools: new Map([["client_read", TOOL]]),
			handleMessageTracker: tracker,
		},
	);
	let relayed = 0;
	Object.assign(loop, {
		createClientResultWait$: () => {
			onRelay(++relayed);
			return of({ content: `RESULT-${relayed}`, isError: relayed === 2, sessionPersisted: true });
		},
	});
	return { backend, loop };
}

const calls = () =>
	db
		.query("SELECT id, created_at FROM messages WHERE role = 'tool_call' ORDER BY rowid")
		.all() as Array<{ id: string; created_at: string }>;

/** The session host's row for the nth call arrives. An older host does not name the call. */
function arrive(n: number, content: string, named = true): void {
	const call = calls()[n - 1];
	const at = new Date(Date.parse(call.created_at) + 1).toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted, metadata) VALUES (?, ?, 'tool_result', ?, ?, ?, ?, 'MSI', 0, ?)",
		[
			`r${n}`,
			THREAD,
			content,
			CALL,
			at,
			at,
			JSON.stringify(named ? { call_message: call.id } : { target_host: "x" }),
		],
	);
}

/** The text of each tool result in a request, in order. */
const slots = (request: string): string[] =>
	(JSON.parse(request) as Array<{ role: string; content: unknown }>)
		.filter((message) => message.role === "tool_result")
		.map(
			(message) => /RESULT-\d|\[redacted\]/.exec(JSON.stringify(message.content))?.[0] ?? "stub",
		);

type Row = { call: number; named: boolean; redacted: boolean };

/** Every order in which the rows of `count` calls can arrive, named or not, redacted or not. */
function arrivals(count: number, redactions: boolean[]): Row[][] {
	let orders: Row[][] = [[]];
	for (let call = 1; call <= count; call++) {
		orders = orders.flatMap((rows) =>
			[true, false].flatMap((named) =>
				redactions.flatMap((redacted) =>
					Array.from({ length: rows.length + 1 }, (_, at) =>
						rows.toSpliced(at, 0, { call, named, redacted }),
					),
				),
			),
		);
	}
	return orders;
}

describe("relayed calls that share a call ID (#1021)", () => {
	it("keeps the first result while only the row of the second has arrived", async () => {
		const { backend, loop } = makeLoop(2, (n) => {
			if (n === 2) arrive(2, "[redacted]");
		});
		expect((await loop.run()).error).toBeUndefined();
		expect(backend.seen[2]).toContain("RESULT-1");
		expect(backend.seen[2]).toContain("[redacted]");
		expect(backend.seen[2]).not.toContain("RESULT-2");
	});

	it("notices the unnamed row of an older host after a named one", async () => {
		const { backend, loop } = makeLoop(2, (n) => {
			if (n !== 2) return;
			arrive(1, "RESULT-1");
			arrive(2, "[redacted]", false);
		});
		expect((await loop.run()).error).toBeUndefined();
		expect(backend.seen[2]).toContain("RESULT-1");
		expect(backend.seen[2]).not.toContain("RESULT-2");
	});

	it("does not wait on for the unnamed row of an older host", async () => {
		const { backend, loop } = makeLoop(1, () => arrive(1, "RESULT-1", false));
		expect((await loop.run()).error).toBeUndefined();
		expect(backend.seen[1]).toContain("RESULT-1");
		const { remotelyPersistedResults } = loop as unknown as { remotelyPersistedResults: unknown[] };
		expect(remotelyPersistedResults).toEqual([]);
	});

	it("gives an unnamed row back when the first result's own row arrives later", async () => {
		const { backend, loop } = makeLoop(
			3,
			(n) => {
				if (n === 2) arrive(2, "[redacted]", false);
				if (n === 3) arrive(1, "RESULT-1");
			},
			undefined,
			2,
		);
		expect((await loop.run()).error).toBeUndefined();
		expect(slots(backend.seen[3])).toEqual(["RESULT-1", "[redacted]", "RESULT-3"]);
	});

	it("does not count a row twice for a call relayed after it arrived", async () => {
		const { backend, loop } = makeLoop(
			4,
			(n) => {
				if (n === 2) arrive(2, "[redacted]", false);
				if (n === 3) arrive(1, "RESULT-1");
				if (n === 4) arrive(3, "[redacted]", false);
			},
			undefined,
			3,
		);
		expect((await loop.run()).error).toBeUndefined();
		expect(slots(backend.seen[3])).toEqual(["RESULT-1", "[redacted]", "RESULT-3"]);
		expect(slots(backend.seen[4])).toEqual(["RESULT-1", "[redacted]", "[redacted]", "RESULT-4"]);
	});

	it("keeps the relayed results while no row arrives", async () => {
		const { backend, loop } = makeLoop(3, () => {});
		expect((await loop.run()).error).toBeUndefined();
		expect(slots(backend.seen[3])).toEqual(["RESULT-1", "RESULT-2", "RESULT-3"]);
	});

	// One row arrives before each later request, after all calls that share the ID were relayed.
	it.each([
		[2, [true, false]],
		[3, [true]],
	])(
		"ends with each of %d calls at its own row, in every order of arrival",
		async (count, redactions) => {
			const wrong: unknown[] = [];
			for (const rows of arrivals(count, redactions)) {
				db.run("DELETE FROM messages WHERE id <> 'q'");
				const text = (row: Row) => (row.redacted ? "[redacted]" : `RESULT-${row.call}`);
				const { backend, loop } = makeLoop(
					count * 2,
					(n) => {
						const row = rows[n - count - 1];
						if (row) arrive(row.call, text(row), row.named);
					},
					undefined,
					count,
				);
				expect((await loop.run()).error).toBeUndefined();
				const own = rows.toSorted((a, b) => a.call - b.call).map(text);
				const shown = slots(backend.seen[count * 2]).slice(0, count);
				// A named row counts for its call at once, whatever else is missing.
				const early = rows.filter(
					(row, i) => row.named && slots(backend.seen[count + 1 + i])[row.call - 1] !== text(row),
				);
				const tracked = (loop as unknown as { remotelyPersistedResults: unknown[] })
					.remotelyPersistedResults;
				if (!Bun.deepEquals(shown, own) || early.length > 0 || tracked.length > count)
					wrong.push({ rows, shown, early, tracked: tracked.length });
			}
			expect(wrong).toEqual([]);
		},
	);

	it("gives each call its own tool.dispatch span and ends it with its result", async () => {
		const exporter = new InMemorySpanExporter();
		const provider = new TracerProvider({
			spanProcessors: [new SimpleSpanProcessor({ exporter })],
		});
		trace.setGlobalTracerProvider(provider);
		try {
			const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
			const open: string[][] = [];
			const { loop } = makeLoop(2, () => open.push(tracker.listOpenDispatches()), tracker);
			expect((await loop.run()).error).toBeUndefined();
			const ids = calls().map((call) => [`client-tool:${THREAD}:${call.id}:${CALL}`]);
			expect(open).toEqual(ids);
			expect(tracker.listOpenDispatches()).toEqual([]);
			const spans = exporter.getFinishedSpans().filter((span) => span.name === "tool.dispatch");
			expect(spans.map((span) => span.attributes["error.reason"])).toEqual([
				undefined,
				"tool_error",
			]);
		} finally {
			await provider.shutdown();
			trace.disable();
		}
	});

	it.each<[string, string, (loop: MainAgentLoop) => Observable<unknown>]>([
		["timeout", "no answer", () => of(null)],
		[
			"aborted",
			"a cancel",
			(loop) => {
				loop.cancel();
				return of(null);
			},
		],
		["relay_failed", "a wait that throws", () => throwError(() => new Error("wait failed"))],
		["relay_failed", "a failed request", () => of(null)],
	])("ends the span of a relayed call with %s after %s", async (reason, cause, wait) => {
		const closed: unknown[][] = [];
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		const close = tracker.closeDispatch.bind(tracker);
		tracker.closeDispatch = (...args) => {
			closed.push(args.slice(1));
			close(...args);
		};
		const { loop } = makeLoop(1, () => {}, tracker);
		Object.assign(loop, { createClientResultWait$: () => wait(loop) });
		if (cause === "a failed request")
			db.run(
				"CREATE TRIGGER no_relay BEFORE INSERT ON durable_work BEGIN SELECT RAISE(ABORT, 'full'); END",
			);
		await loop.run();
		expect(closed).toEqual([["error", reason]]);
		expect(tracker.listOpenDispatches()).toEqual([]);
	});

	it.each(["before", "after"])(
		"ends the span once as relay_failed when it throws %s the request is written (#1028)",
		async (when) => {
			const closed: unknown[][] = [];
			const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
			const close = tracker.closeDispatch.bind(tracker);
			tracker.closeDispatch = (...args) => {
				closed.push(args);
				close(...args);
			};
			const { loop } = makeLoop(1, () => {}, tracker);
			const fail = () => {
				expect(tracker.listOpenDispatches()).toHaveLength(1);
				throw new Error("broken");
			};
			const inner = loop as unknown as {
				ctx: AppContext;
				relayDeferredClientTool(call: object, host: object): Promise<unknown>;
			};
			if (when === "after") inner.ctx.logger.info = fail;
			const call = {
				id: CALL,
				name: "client_read",
				get input() {
					return when === "before" ? fail() : {};
				},
			};
			const thrown = await inner
				.relayDeferredClientTool(call, { site_id: "remote", host_name: "MSI" })
				.then(
					() => null,
					(error: Error) => error.message,
				);
			expect(thrown).toBe("broken");
			expect(closed).toEqual([[`client-tool:${THREAD}:${CALL}`, "error", "relay_failed"]]);
			expect(tracker.listOpenDispatches()).toEqual([]);
		},
	);
});

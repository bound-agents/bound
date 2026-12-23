import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { MainAgentLoop, RelayProcessor } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, insertDurableWork } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

// #673: a boundless thread whose satellite lives on ANOTHER host. The producer
// runs a real MainAgentLoop; the session host runs the real RelayProcessor and
// WS handler with a simulated satellite socket. A pump stands in for the spool
// transport between the two databases. Each call must end with exactly one
// tool_result row cluster-wide, and the model must see the satellite's result.

const PRODUCER = "producer-site";
const SESSION = "session-site";
const THREAD = "thread-673";
const CALL = "call-673";
const OTHER_THREAD = "thread-673-other";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function makeDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function seedHost(db: Database, siteId: string, hostName: string): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, '[]', 1, ?, ?, 0)",
		[siteId, hostName, now, now],
	);
}

class MockWebSocket {
	readyState = 1;
	messages: Array<Record<string, unknown>> = [];
	send(message: string) {
		this.messages.push(JSON.parse(message));
	}
}

interface RelayCase {
	tool: string;
	args: Record<string, unknown>;
	/** `satellite.shell` the Windows satellite declares in session:configure. */
	satelliteShell?: string;
	/** Tool name the Windows satellite registers, when it differs from `tool`. */
	satelliteTool?: string;
	/** The host answers without a `tool:call` frame (legacy `boundless_shell_info`). */
	synthesized?: boolean;
	/** Text the model must see in the result; defaults to `result`. */
	expectSeen?: string[];
	result: string;
}

const READ_CASE: RelayCase = {
	tool: "boundless_read",
	args: { target: "bound@MSI", file_path: "package.json" },
	result: "SATELLITE-BYTES",
};

class ScriptedBackend implements LLMBackend {
	seen: string[] = [];
	private turn = 0;
	constructor(private readonly relayCase: RelayCase = READ_CASE) {}
	async *chat(params?: { messages?: unknown }): AsyncGenerator<StreamChunk> {
		this.seen.push(JSON.stringify(params?.messages ?? null));
		const usage = {
			input_tokens: 1,
			output_tokens: 1,
			cache_write_tokens: null,
			cache_read_tokens: null,
			estimated: false,
		};
		if (this.turn++ === 0) {
			yield { type: "tool_use_start", id: CALL, name: this.relayCase.tool };
			yield {
				type: "tool_use_args",
				id: CALL,
				partial_json: JSON.stringify(this.relayCase.args),
			};
			yield { type: "tool_use_end", id: CALL };
		} else {
			yield { type: "text", content: "read it" };
		}
		yield { type: "done", usage };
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

/** Move durable rows addressed to the other host between the two databases. */
function pump(from: Database, to: Database, target: string): void {
	const rows = from
		.query("SELECT * FROM durable_work WHERE target_site_id = ? AND claim_state = 'pending'")
		.all(target) as Array<Record<string, string | null>>;
	for (const row of rows) {
		insertDurableWork(to, {
			id: String(row.id),
			target_site_id: target,
			kind: String(row.kind),
			payload: String(row.payload),
			idempotency_key: String(row.idempotency_key),
			expires_at: row.expires_at,
			ref_id: row.ref_id,
			source_site: row.source_site,
			received_at: new Date().toISOString(),
			stream_id: row.stream_id,
			trace_context: row.trace_context,
		});
		from.run("DELETE FROM durable_work WHERE id = ?", [row.id]);
	}
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

describe("remote satellite client-tool relay through MainAgentLoop (#673)", () => {
	it("returns the satellite's result to the model with exactly one tool_result row per call", async () => {
		await runRelay(THREAD);
	}, 20_000);

	// #673: thread T (producer host) targets a satellite on another host whose
	// session is bound to a different thread U. The call must still run there.
	it("reaches a remote satellite bound only to another thread, with no wake on that thread", async () => {
		await runRelay(OTHER_THREAD);
	}, 20_000);

	// #805: a web thread with no satellite session anywhere is offered the
	// user's satellites and reaches one by `target`.
	it("lets a thread with no satellite of its own call a remote satellite by target", async () => {
		await runRelay(OTHER_THREAD, READ_CASE, { producerHasNoSession: true });
	}, 20_000);

	// #806: a thread attached to a POSIX satellite runs boundless_shell on a
	// Windows satellite bound to another thread. One tool name serves both
	// shells; the Windows satellite runs it with PowerShell.
	it("runs boundless_shell on a Windows satellite from a POSIX-attached thread", async () => {
		const { sessionDb, ws } = await runRelay(OTHER_THREAD, {
			tool: "boundless_shell",
			args: { target: "bound@MSI", command: "Get-ChildItem" },
			satelliteShell: "powershell",
			result: "Exit code: 0\nstdout:\nWINDOWS-DIR-LISTING\nstderr:\n",
		});
		const callFrame = ws.messages.find((frame) => frame.type === "tool:call");
		expect(callFrame?.tool_name).toBe("boundless_shell");
		expect(callFrame?.arguments).toMatchObject({ command: "Get-ChildItem" });
		expect(satelliteShellOf(sessionDb)).toBe("powershell");
	}, 20_000);

	// A pre-#806 Windows client still sends its retired tool name as
	// `satellite.shell`; the roster records the shell kind.
	it("records a legacy satellite.shell tool name as its shell kind", async () => {
		const { sessionDb } = await runRelay(OTHER_THREAD, {
			...READ_CASE,
			satelliteShell: "boundless_pwsh",
		});
		expect(satelliteShellOf(sessionDb)).toBe("powershell");
	}, 20_000);

	// #806 follow-up: a Windows client that predates #806 still registers
	// boundless_pwsh. A targeted boundless_shell reaches it under that name,
	// with the same arguments, and its output returns as one tool_result.
	it("runs boundless_shell on a pre-#806 satellite that registers only boundless_pwsh", async () => {
		const { ws } = await runRelay(OTHER_THREAD, {
			tool: "boundless_shell",
			satelliteTool: "boundless_pwsh",
			args: { target: "bound@MSI", command: "Get-ChildItem" },
			satelliteShell: "powershell",
			result: "Exit code: 0\nstdout:\nWINDOWS-DIR-LISTING\nstderr:\n",
		});
		const callFrames = ws.messages.filter((frame) => frame.type === "tool:call");
		expect(callFrames).toHaveLength(1);
		expect(callFrames[0]?.tool_name).toBe("boundless_pwsh");
		expect(callFrames[0]?.arguments).toEqual({ target: "bound@MSI", command: "Get-ChildItem" });
	}, 20_000);

	// boundless_shell_info against a pre-#806 satellite: the session host
	// answers from satellite_meta and sends the client nothing.
	it("answers boundless_shell_info for a pre-#806 satellite from its satellite_meta", async () => {
		const { sessionDb, ws } = await runRelay(OTHER_THREAD, {
			tool: "boundless_shell_info",
			satelliteTool: "boundless_pwsh",
			args: { target: "bound@MSI" },
			synthesized: true,
			expectSeen: ["powershell", "win32", "/src/bound", "predates #806"],
			result: "",
		});
		expect(ws.messages.filter((frame) => frame.type === "tool:call")).toHaveLength(0);
		const row = sessionDb
			.query(
				"SELECT content FROM messages WHERE role = 'tool_result' AND tool_name = ? AND deleted = 0",
			)
			.get(CALL) as { content: string };
		const text = (JSON.parse(row.content) as Array<{ text: string }>).map((b) => b.text).join("");
		const info = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
		expect(info).toMatchObject({
			kind: "powershell",
			os: "win32",
			cwd: "/src/bound",
			path: "unknown",
			version: "unknown",
			sandbox: { mode: "unknown" },
		});
		expect(info.note).toContain("predates #806");
		expect(text).not.toContain("may have disconnected");
	}, 20_000);

	function satelliteShellOf(db: Database): unknown {
		const row = db
			.query(
				"SELECT satellite_meta FROM client_sessions WHERE satellite_ref = 'bound@MSI' AND deleted = 0",
			)
			.get() as { satellite_meta: string | null } | null;
		return JSON.parse(row?.satellite_meta ?? "{}").shell;
	}

	async function runRelay(
		sessionThread: string,
		relayCase: RelayCase = READ_CASE,
		opts: { producerHasNoSession?: boolean } = {},
	): Promise<{ sessionDb: Database; ws: MockWebSocket }> {
		const producerDb = makeDb();
		const sessionDb = makeDb();
		cleanups.push(
			() => producerDb.close(),
			() => sessionDb.close(),
		);
		for (const db of [producerDb, sessionDb]) {
			seedHost(db, PRODUCER, "laptop");
			seedHost(db, SESSION, "MSI");
		}
		const now = new Date().toISOString();
		producerDb.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u', 'U', NULL, ?, ?, 0)",
			[now, now],
		);
		// The synced client_sessions row the producer routes by.
		const syncedTools = JSON.stringify([
			{
				type: "function",
				function: {
					name: relayCase.tool,
					description: "satellite tool",
					parameters: { type: "object", properties: { target: { type: "string" } } },
				},
			},
		]);
		producerDb.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, client_tools, satellite_ref, created_at, modified_at, deleted) VALUES ('s', 'conn-msi', ?, ?, ?, 'bound@MSI', ?, ?, 0)",
			[sessionThread, SESSION, syncedTools, now, now],
		);
		for (const id of new Set([THREAD, sessionThread])) {
			producerDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, 'u', 'web', ?, 0, ?, ?, ?, 0)",
				[id, PRODUCER, now, now, now],
			);
		}

		// Session host: real WS handler + relay processor, simulated satellite.
		const sessionBus = new TypedEventEmitter();
		const handler = createWebSocketHandler({
			eventBus: sessionBus,
			db: sessionDb,
			siteId: SESSION,
			defaultUserId: "u",
		});
		cleanups.push(() => handler.cleanup());
		const ws = new MockWebSocket();
		const sws = ws as unknown as ServerWebSocket<unknown>;
		handler.open(sws);
		handler.message(sws, JSON.stringify({ type: "thread:subscribe", thread_id: sessionThread }));
		handler.message(
			sws,
			JSON.stringify({
				type: "session:configure",
				tools: [
					{
						type: "function",
						function: {
							name: relayCase.satelliteTool ?? relayCase.tool,
							description: "satellite tool",
							parameters: { type: "object", properties: { target: { type: "string" } } },
						},
					},
				],
				satellite: {
					name: "bound",
					cwd: "/src/bound",
					os: "win32",
					...(relayCase.satelliteShell ? { shell: relayCase.satelliteShell } : {}),
				},
			}),
		);
		const processor = new RelayProcessor(
			sessionDb,
			SESSION,
			new Map(),
			new ModelRouter(new Map([["m", new ScriptedBackend()]]), "m"),
			logger as never,
			sessionBus,
		);
		processor.setWsRegistry(handler.registry);
		const handle = processor.start(10);
		cleanups.push(() => handle.stop());

		// The satellite answers each tool:call it receives.
		const answered = new Set<string>();
		const pumpTimer = setInterval(() => {
			pump(producerDb, sessionDb, SESSION);
			pump(sessionDb, producerDb, PRODUCER);
			for (const frame of ws.messages) {
				const callId = String(frame.call_id);
				if (frame.type !== "tool:call" || answered.has(callId)) continue;
				answered.add(callId);
				handler.message(
					sws,
					JSON.stringify({
						type: "tool:result",
						call_id: callId,
						thread_id: THREAD,
						content: relayCase.result,
					}),
				);
			}
		}, 10);
		cleanups.push(() => clearInterval(pumpTimer));

		// Producer: the real loop, with no local connection holding the satellite.
		const backend = new ScriptedBackend(relayCase);
		const ctx = {
			db: producerDb,
			eventBus: new TypedEventEmitter(),
			siteId: PRODUCER,
			hostName: "laptop",
			logger,
		} as unknown as AppContext;
		// #805: a thread with no satellite of its own takes its tools from the
		// producer's registry, which offers the user's live satellites.
		let clientTools: NonNullable<ConstructorParameters<typeof MainAgentLoop>[3]["clientTools"]>;
		if (opts.producerHasNoSession) {
			const producerHandler = createWebSocketHandler({
				eventBus: new TypedEventEmitter(),
				db: producerDb,
				siteId: PRODUCER,
				defaultUserId: "u",
			});
			cleanups.push(() => producerHandler.cleanup());
			clientTools = producerHandler.registry.getClientToolsForThread(THREAD);
			expect([...clientTools.keys()]).toEqual([relayCase.tool]);
		} else {
			// The producer's own satellite is POSIX; it registers the same
			// boundless_shell the Windows satellite does.
			clientTools = new Map([
				[
					relayCase.tool,
					{
						type: "function" as const,
						function: { name: relayCase.tool, description: "satellite tool", parameters: {} },
					},
				],
			]);
		}
		const loop = new MainAgentLoop(
			ctx,
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			new ModelRouter(new Map([["test-model", backend]]), "test-model"),
			{
				threadId: THREAD,
				userId: "u",
				modelId: "test-model",
				...(opts.producerHasNoSession ? {} : { connectionId: "conn-local" }),
				clientTools,
			},
		);
		const result = await loop.run();

		expect(result.error).toBeUndefined();
		expect(answered).toEqual(relayCase.synthesized ? new Set() : new Set([CALL]));
		for (const seen of relayCase.expectSeen ?? [
			relayCase.result.includes("WINDOWS") ? "WINDOWS-DIR-LISTING" : relayCase.result,
		]) {
			expect(backend.seen[1]).toContain(seen);
		}
		expect(backend.seen[1]).not.toContain("did not complete");

		const rowsIn = (db: Database) =>
			db
				.query(
					"SELECT id, metadata FROM messages WHERE thread_id = ? AND role = 'tool_result' AND tool_name = ? AND deleted = 0",
				)
				.all(THREAD, CALL) as Array<{ id: string; metadata: string | null }>;
		// Both databases replicate to each other; their union is the cluster view.
		const ids = new Set([...rowsIn(producerDb), ...rowsIn(sessionDb)].map((r) => r.id));
		expect(ids.size).toBe(1);
		expect(rowsIn(producerDb)).toHaveLength(0);
		expect(JSON.parse(rowsIn(sessionDb)[0]?.metadata ?? "{}")).toMatchObject({
			target_host: "bound@MSI",
		});
		// The relay consumer owns continuation: no detached wake on either host.
		for (const db of [producerDb, sessionDb]) {
			const wakes = db
				.query(
					"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.event_type') = 'tool_result' AND claim_state = 'pending'",
				)
				.get() as { n: number };
			expect(wakes.n).toBe(0);
			const otherWakes = db
				.query(
					"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'tool_result'",
				)
				.get(OTHER_THREAD) as { n: number };
			expect(otherWakes.n).toBe(0);
			const otherRows = db
				.query("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND deleted = 0")
				.get(OTHER_THREAD) as { n: number };
			expect(otherRows.n).toBe(0);
		}
		// The satellite received the call for T, not for its own thread.
		const callFrame = ws.messages.find((frame) => frame.type === "tool:call");
		if (!relayCase.synthesized) expect(callFrame?.thread_id).toBe(THREAD);
		return { sessionDb, ws };
	}
});

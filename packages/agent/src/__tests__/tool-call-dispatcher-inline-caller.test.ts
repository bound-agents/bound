/**
 * #1089 step 5: a caller that is not a loop runs calls end to end through
 * ToolCallDispatcher.runInline with its own thread, tool list and signal.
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
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { NEVER } from "rxjs";
import { insertThreadMessage } from "../agent-loop-utils";
import { BackgroundToolManager } from "../background-tools";
import type { BashLike } from "../bash-like";
import { generateMCPCommands } from "../mcp-bridge";
import { reconcileRelayedClientResults } from "../relay-client-reconcile";
import { ToolCallDispatcher, type ToolCallDispatcherConfig } from "../tool-call-dispatcher";
import type { RegisteredTool } from "../types";

const SITE = "local-site";
const PARAMS = { type: "object", properties: {}, required: [] };
const def = (name: string) => ({
	type: "function" as const,
	function: { name, description: name, parameters: PARAMS },
});

describe("ToolCallDispatcher.runInline for a caller that is not a loop (#1089)", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	let threadId: string;
	let events: Array<{ name: string; payload: Record<string, unknown> }>;
	let manager: BackgroundToolManager;

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		bus = new TypedEventEmitter();
		threadId = randomUUID();
		events = [];
		const emit = bus.emit.bind(bus);
		// biome-ignore lint/suspicious/noExplicitAny: test spy over a typed emitter
		(bus as any).emit = (name: string, payload: Record<string, unknown>) => {
			events.push({ name, payload });
			// biome-ignore lint/suspicious/noExplicitAny: forwarding
			return (emit as any)(name, payload);
		};
		manager = new BackgroundToolManager({
			db,
			siteId: SITE,
			eventBus: bus,
			placeholderPollMs: 5,
			placeholderWaitMs: 2_000,
		});
	});

	afterEach(() => {
		manager.shutdown();
		db.close();
	});

	function make(
		sandbox: BashLike,
		config: Partial<ToolCallDispatcherConfig> = {},
		options: { cancelSettleMs?: number } = {},
	) {
		const ctx = {
			db,
			eventBus: bus,
			siteId: SITE,
			hostName: "local-host",
			logger: { debug() {}, info() {}, warn() {}, error() {} },
			optionalConfig: {},
		} as unknown as AppContext;
		const full: ToolCallDispatcherConfig = { threadId, backgroundTools: manager, ...config };
		return new ToolCallDispatcher(
			{
				ctx: () => ctx,
				sandbox: () => sandbox,
				config: () => full,
				currentTurnId: () => null,
			},
			options,
		);
	}

	const registry = (entries: Array<[string, Partial<RegisteredTool>]>) =>
		new Map<string, RegisteredTool>(
			entries.map(([name, t]) => [name, { toolDefinition: def(name), ...t } as RegisteredTool]),
		);

	function rows(role: string) {
		return db
			.query(
				"SELECT id, tool_name, exit_code, content, metadata FROM messages WHERE thread_id = ? AND role = ? AND deleted = 0 ORDER BY rowid",
			)
			.all(threadId, role) as Array<{
			id: string;
			tool_name: string | null;
			exit_code: number | null;
			content: string;
			metadata: string | null;
		}>;
	}

	const strip = (s: string) => s.replace(/\n\n\[duration: \d+\.\d{3}s\]$/, "");

	it("runs a platform call: one tool_call row, one result row, broadcasts in order", async () => {
		const d = make(
			{},
			{ toolRegistry: registry([["probe", { kind: "platform", execute: async () => "out" }]]) },
		);
		const r = await d.runInline(
			{ id: "p1", name: "probe", input: { a: 1 } },
			{ modelId: "m", scope: "t" },
		);
		expect(r).toMatchObject({ exitCode: 0, stored: true });
		const calls = rows("tool_call");
		expect(calls).toHaveLength(1);
		expect(JSON.parse(calls[0]?.content as string)).toEqual([
			{ type: "tool_use", id: "p1", name: "probe", input: { a: 1 } },
		]);
		const results = rows("tool_result");
		expect(results.map((x) => [x.tool_name, x.exit_code, strip(x.content)])).toEqual([
			["p1", 0, "out"],
		]);
		expect(JSON.parse(results[0]?.metadata as string).call_message).toBe(calls[0]?.id);
		expect(
			events
				.filter((e) => e.name === "message:broadcast")
				.map((e) => (e.payload.message as { id: string }).id),
		).toEqual([calls[0]?.id, results[0]?.id]);
		expect(events.map((e) => e.name)).toContain("tool:started");
	});

	it("runs a built-in tool from the sandbox's own tool list", async () => {
		const d = make({
			builtInTools: new Map([
				["read", { toolDefinition: def("read"), execute: async () => "file text" }],
			]),
		});
		const r = await d.runInline(
			{ id: "b1", name: "read", input: { path: "x" } },
			{ modelId: "m", scope: "t" },
		);
		expect(r.exitCode).toBe(0);
		expect(strip(rows("tool_result")[0]?.content as string)).toBe("file text");
	});

	it("runs a sandbox command with this caller's signal", async () => {
		const seen: Array<Record<string, unknown> | undefined> = [];
		const d = make(
			{
				exec: async (_c, o) => {
					seen.push(o);
					return { stdout: "hi", stderr: "", exitCode: 0 };
				},
			},
			{ toolRegistry: registry([["bms_bash", { kind: "sandbox" }]]) },
		);
		const signal = new AbortController().signal;
		const r = await d.runInline(
			{ id: "s1", name: "bms_bash", input: { command: "echo hi" } },
			{ modelId: "m", scope: "t", signal },
		);
		expect(r.exitCode).toBe(0);
		expect(seen[0]?.signal).toBe(signal);
		expect(strip(rows("tool_result")[0]?.content as string)).toContain("hi");
	});

	it("refuses an approval-gated MCP command as now, through the real bridge command", async () => {
		const calls: string[] = [];
		const client = {
			isConnected: () => true,
			getConfig: () => ({ name: "srv", transport: "stdio", command: "x", confirm: ["danger"] }),
			listTools: async () => [
				{ name: "danger", inputSchema: { type: "object" } },
				{ name: "safe", inputSchema: { type: "object" } },
			],
			getServerDescription: () => "srv",
			getServerInstructions: () => undefined,
			callTool: async (name: string) => {
				calls.push(name);
				return { content: `ran ${name}`, isError: false };
			},
		};
		const { commands } = await generateMCPCommands(new Map([["srv", client as never]]));
		const srv = commands.find((c) => c.name === "srv");
		if (!srv) throw new Error("no srv command");
		const d = make(
			{
				// The sandbox runs `srv <subcommand>` through the bridge's own handler.
				exec: async (cmd) =>
					srv.handler({ subcommand: cmd.split(" ")[1] as string }, {
						db,
						siteId: SITE,
						eventBus: bus,
						logger: { debug() {}, info() {}, warn() {}, error() {} },
						taskId: "inline-caller",
					} as never),
			},
			{ toolRegistry: registry([["bms_bash", { kind: "sandbox" }]]) },
		);
		const r = await d.runInline(
			{ id: "a1", name: "bms_bash", input: { command: "srv danger" } },
			{ modelId: "m", scope: "t" },
		);
		expect(r.exitCode).toBe(1);
		expect(rows("tool_result")[0]?.content).toContain(
			'listed in "confirm", but approval is not available',
		);
		const ok = await d.runInline(
			{ id: "a2", name: "bms_bash", input: { command: "srv safe" } },
			{ modelId: "m", scope: "t" },
		);
		expect(ok.exitCode).toBe(0);
		expect(calls).toEqual(["safe"]);
	});

	it("waits on a relayed command and stores the remote host's output", async () => {
		const d = make(
			{
				exec: async () => {
					setTimeout(() => {
						db.prepare(
							`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, ref_id, source_site)
							 VALUES (?, ?, 'result', ?, 'response:req-1', 'pending', 0, ?, 'req-1', 'remote')`,
						).run(
							randomUUID(),
							SITE,
							JSON.stringify({ stdout: "remote out", stderr: "", exit_code: 0, execution_ms: 1 }),
							new Date().toISOString(),
						);
						bus.emit("relay:inbox", { ref_id: "req-1" } as never);
					}, 20);
					return {
						outboxEntryId: "req-1",
						targetSiteId: "remote",
						targetHostName: "MSI",
						toolName: "bms_bash",
						eligibleHosts: [{ site_id: "remote", host_name: "MSI", models: [], mcp_tools: [] }],
						currentHostIndex: 0,
						stdout: "",
						stderr: "",
						exitCode: 0,
					} as never;
				},
			},
			{ toolRegistry: registry([["bms_bash", { kind: "sandbox" }]]) },
		);
		const r = await d.runInline(
			{ id: "r1", name: "bms_bash", input: { command: "remote" } },
			{ modelId: "m", scope: "t" },
		);
		expect(r.exitCode).toBe(0);
		expect(rows("tool_result")[0]?.content).toContain("remote out");
	});

	it("stores a background placeholder, pushes background:count, and resolves it later", async () => {
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const d = make(
			{
				exec: async () => {
					await gate;
					return { stdout: "built", stderr: "", exitCode: 0 };
				},
			},
			{ toolRegistry: registry([["bms_bash", { kind: "sandbox" }]]) },
		);
		const r = await d.runInline(
			{ id: "bg1", name: "bms_bash", input: { command: "build", background: true } },
			{ modelId: "m", scope: "t" },
		);
		expect(r.content).toContain("background execution bg-");
		expect(events.find((e) => e.name === "background:count")?.payload.count).toBe(1);
		release?.();
		await manager.whenIdle();
		expect(rows("tool_result")[0]?.content).toContain("built");
	});

	it("runs a client call under the model's call id with the tool_call row written first", async () => {
		let entryId = "";
		bus.on("client_tool_call:created", (e: { entryId: string }) => {
			entryId = e.entryId;
			setTimeout(() => {
				insertThreadMessage(
					db,
					{
						threadId,
						role: "tool_result",
						content: "CLIENT",
						hostOrigin: "client-site",
						toolName: "c1",
						exitCode: 0,
						metadata: { call_row: e.entryId },
					},
					"client-site",
				);
				acknowledgeClientToolCall(db, e.entryId);
			}, 10);
		});
		const d = make(
			{},
			{
				toolRegistry: registry([["client_read_file", { kind: "client" }]]),
				connectionId: "conn-1",
			},
		);
		const r = await d.runInline(
			{ id: "c1", name: "client_read_file", input: { path: "/x" } },
			{ modelId: "m", scope: "t" },
		);
		expect(r).toEqual({ content: "CLIENT", exitCode: 0, stored: true });
		const callRow = rows("tool_call")[0]?.id;
		const entry = db
			.query("SELECT json_extract(payload, '$.call_message') AS msg FROM durable_work WHERE id = ?")
			.get(entryId) as { msg: string } | null;
		expect(entry?.msg).toBe(callRow as string);
		expect(rows("tool_result")).toHaveLength(1);
	});

	it("returns before queueing a client call when the signal aborted on entry", async () => {
		const d = make(
			{},
			{
				toolRegistry: registry([["client_read_file", { kind: "client" }]]),
				connectionId: "conn-1",
			},
		);
		const abort = new AbortController();
		abort.abort();
		const r = await d.runInline(
			{ id: "c2", name: "client_read_file", input: {} },
			{ modelId: "m", scope: "t", signal: abort.signal },
		);
		expect(r).toMatchObject({ exitCode: 1, stored: false, cancellation: "confirmed" });
		expect(events.some((e) => e.name === "client_tool_call:created")).toBe(false);
		expect(rows("tool_call")).toHaveLength(0);
	});

	it("returns the same result for a repeated id and refuses the id with other contents", async () => {
		let runs = 0;
		const d = make(
			{},
			{
				toolRegistry: registry([
					["probe", { kind: "platform", execute: async () => `run ${++runs}` }],
				]),
			},
		);
		const call = { id: "dup", name: "probe", input: { a: 1 } };
		const [one, two] = await Promise.all([
			d.runInline(call, { modelId: "m", scope: "s1" }),
			d.runInline(call, { modelId: "m", scope: "s1" }),
		]);
		expect(two).toBe(one);
		expect(runs).toBe(1);
		const other = await d.runInline({ ...call, input: { a: 2 } }, { modelId: "m", scope: "s1" });
		expect(other).toMatchObject({ exitCode: 1, stored: false });
		expect(other.content).toContain("already used for a different call");
		// Another dispatcher in the same scope finds the stored row.
		const again = await make(
			{},
			{ toolRegistry: registry([["probe", { kind: "platform", execute: async () => "x" }]]) },
		).runInline(call, { modelId: "m", scope: "s1" });
		expect(again).toEqual({ content: one.content, exitCode: 0, stored: true });
		expect(rows("tool_result")).toHaveLength(1);
	});

	// --- review fixes (#1089 step 5) ---

	function seedRemoteSession(): void {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES ('remote-site', 'MSI', '[]', 1, ?, ?, 0)",
			[now, now],
		);
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, modified_at, deleted) VALUES ('rs', 'conn-remote', ?, 'remote-site', ?, ?, 0)",
			[threadId, now, now],
		);
	}

	async function relayRequest(): Promise<{ id: string; payload: Record<string, unknown> }> {
		for (let i = 0; i < 200; i++) {
			const row = db
				.query("SELECT id, payload FROM durable_work WHERE kind = 'client_tool' LIMIT 1")
				.get() as { id: string; payload: string } | null;
			if (row) return { id: row.id, payload: JSON.parse(row.payload) };
			await Bun.sleep(5);
		}
		throw new Error("no client_tool relay request");
	}

	const clientReg = () => registry([["client_read_file", { kind: "client" }]]);
	const remoteCall = { id: "rc1", name: "client_read_file", input: { path: "/x" } };

	it("relays a client call to the session on another host; its row is not stored twice", async () => {
		seedRemoteSession();
		const d = make({}, { toolRegistry: clientReg() });
		const pending = d.runInline(remoteCall, { modelId: "m", scope: "t" });
		const req = await relayRequest();
		const callRow = rows("tool_call")[0]?.id as string;
		expect(req.payload).toMatchObject({
			thread_id: threadId,
			call_id: "rc1",
			call_message: callRow,
			timeout_ms: 300_000,
		});
		// The session host's WS handler stores the row, then relays client_result.
		insertThreadMessage(
			db,
			{
				threadId,
				role: "tool_result",
				content: "REMOTE",
				hostOrigin: "remote-site",
				toolName: "rc1",
				exitCode: 0,
				metadata: { call_message: callRow },
			},
			"remote-site",
		);
		db.run(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, ref_id, source_site)
			 VALUES (?, ?, 'client_result', ?, ?, 'pending', 0, ?, ?, 'remote-site')`,
			[
				randomUUID(),
				SITE,
				JSON.stringify({ call_id: "rc1", content: "REMOTE", is_error: false }),
				`response:${req.id}`,
				new Date().toISOString(),
				req.id,
			],
		);
		bus.emit("relay:inbox", { ref_id: req.id } as never);
		expect(await pending).toEqual({ content: "REMOTE", exitCode: 0, stored: true });
		expect(rows("tool_result").map((r) => r.content)).toEqual(["REMOTE"]);
	});

	function reply(reqId: string, kind: "client_result" | "error", payload: object): void {
		db.run(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, ref_id, source_site)
			 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, 'remote-site')`,
			[
				randomUUID(),
				SITE,
				kind,
				JSON.stringify(payload),
				`response:${reqId}`,
				new Date().toISOString(),
				reqId,
			],
		);
		bus.emit("relay:inbox", { ref_id: reqId } as never);
	}

	async function cancelSent(reqId: string): Promise<void> {
		for (let i = 0; i < 200; i++) {
			const row = db
				.query(
					"SELECT id FROM durable_work WHERE kind = 'cancel' AND ref_id = ? AND target_site_id = 'remote-site'",
				)
				.get(reqId);
			if (row) return;
			await Bun.sleep(5);
		}
		throw new Error("no relay cancel sent");
	}

	it("on abort sends a relay cancel; a cancelled answer for a call never dispatched is confirmed (#1089 M1)", async () => {
		seedRemoteSession();
		const d = make({}, { toolRegistry: clientReg() }, { cancelSettleMs: 2_000 });
		const abort = new AbortController();
		const pending = d.runInline(remoteCall, { modelId: "m", scope: "t", signal: abort.signal });
		const req = await relayRequest();
		abort.abort();
		await cancelSent(req.id);
		reply(req.id, "error", {
			error: "cancelled",
			retriable: false,
			cancelled: true,
			definitely_not_executed: true,
		});
		const r = await pending;
		expect(r).toMatchObject({ exitCode: 1, stored: true, cancellation: "confirmed" });
		const stored = rows("tool_result");
		expect(stored).toHaveLength(1);
		expect(JSON.parse(stored[0]?.metadata as string).relay_client_pending).toBeUndefined();
	});

	it("a cancelled answer for a call the client had taken is unconfirmed (#1089 M1)", async () => {
		seedRemoteSession();
		const d = make({}, { toolRegistry: clientReg() }, { cancelSettleMs: 2_000 });
		const abort = new AbortController();
		const pending = d.runInline(remoteCall, { modelId: "m", scope: "t", signal: abort.signal });
		const req = await relayRequest();
		abort.abort();
		await cancelSent(req.id);
		reply(req.id, "error", {
			error: "cancelled",
			retriable: false,
			cancelled: true,
			definitely_not_executed: false,
		});
		const r = await pending;
		expect(r).toMatchObject({ exitCode: 1, stored: true, cancellation: "unconfirmed" });
		expect(rows("tool_result")).toHaveLength(1);
	});

	it("returns the session host's stored result when it crosses the cancel (#1089 M1)", async () => {
		seedRemoteSession();
		const d = make({}, { toolRegistry: clientReg() }, { cancelSettleMs: 2_000 });
		const abort = new AbortController();
		const pending = d.runInline(remoteCall, { modelId: "m", scope: "t", signal: abort.signal });
		const req = await relayRequest();
		const callRow = rows("tool_call")[0]?.id as string;
		abort.abort();
		await cancelSent(req.id);
		insertThreadMessage(
			db,
			{
				threadId,
				role: "tool_result",
				content: "REMOTE",
				hostOrigin: "remote-site",
				toolName: "rc1",
				exitCode: 0,
				metadata: { call_message: callRow },
			},
			"remote-site",
		);
		reply(req.id, "client_result", { call_id: "rc1", content: "REMOTE", is_error: false });
		expect(await pending).toEqual({ content: "REMOTE", exitCode: 0, stored: true });
		expect(rows("tool_result").map((x) => x.content)).toEqual(["REMOTE"]);
	});

	it("with no answer to the cancel (old or unreachable host) stores outcome unknown once, never rewritten (#1089 M1)", async () => {
		seedRemoteSession();
		const d = make({}, { toolRegistry: clientReg() }, { cancelSettleMs: 50 });
		const abort = new AbortController();
		const pending = d.runInline(remoteCall, { modelId: "m", scope: "t", signal: abort.signal });
		const req = await relayRequest();
		abort.abort();
		const r = await pending;
		await cancelSent(req.id);
		expect(r).toMatchObject({ exitCode: 1, stored: true, cancellation: "unconfirmed" });
		expect(r.content).toContain("outcome unknown");
		const stored = rows("tool_result");
		expect(stored).toHaveLength(1);
		expect(JSON.parse(stored[0]?.metadata as string).relay_client_pending).toBeUndefined();
		// A late verdict from a host that ignored the cancel does not rewrite the row.
		reply(req.id, "client_result", { call_id: "rc1", content: "LATE", is_error: false });
		expect(reconcileRelayedClientResults(db, SITE, threadId)).toBe(0);
		expect(rows("tool_result").map((x) => x.content)).toEqual([stored[0]?.content]);
	});

	it("answers outcome unknown once when an aborted remote wait does not settle in 10 s", async () => {
		seedRemoteSession();
		const d = make({}, { toolRegistry: clientReg() }, { cancelSettleMs: 30 });
		// A wait that ignores the abort stands in for a session host that never answers.
		spyOn(d, "clientResultWait$").mockImplementation(() => NEVER);
		const abort = new AbortController();
		const pending = d.runInline(remoteCall, { modelId: "m", scope: "t", signal: abort.signal });
		await relayRequest();
		abort.abort();
		const r = await pending;
		expect(r).toMatchObject({ exitCode: 1, stored: true, cancellation: "unconfirmed" });
		expect(r.content).toContain("outcome unknown");
		expect(rows("tool_result")).toHaveLength(1);
	});

	it("stores the pending result with its relay id when the remote wait times out", async () => {
		seedRemoteSession();
		const d = make({}, { toolRegistry: clientReg() });
		const r = await d.relayClientTool(
			remoteCall,
			{ site_id: "remote-site", host_name: "MSI" } as never,
			{
				defaultTimeoutMs: 40,
				aborted$: NEVER,
				isAborted: () => false,
				duringWait: (wait) => wait(),
				onActivity: () => {},
			},
		);
		const req = await relayRequest();
		expect(r).toMatchObject({
			exitCode: 1,
			metadata: { relay_client_pending: { await_id: req.id } },
		});
		expect(r.sessionPersisted).toBeUndefined();
	});

	it("returns the loop's exact error when no host holds a session for the thread", async () => {
		const d = make({}, { toolRegistry: clientReg() });
		const r = await d.runInline(remoteCall, { modelId: "m", scope: "t" });
		expect(r).toMatchObject({ exitCode: 1, stored: true });
		expect(r.content).toBe(
			'Error: no live boundless/client session for this thread on any host; cannot run client tool "client_read_file"',
		);
		expect(db.query("SELECT COUNT(*) AS n FROM durable_work").get()).toEqual({ n: 0 });
	});

	it("returns the loop's error when the session host lost its session (relay cannot be written)", async () => {
		seedRemoteSession();
		db.run("UPDATE hosts SET work_spool_capable = 0 WHERE site_id = 'remote-site'");
		const d = make({}, { toolRegistry: clientReg() });
		const r = await d.runInline(remoteCall, { modelId: "m", scope: "t" });
		expect(r).toMatchObject({ exitCode: 1, stored: true });
		expect(r.content).toContain('failed to relay client tool "client_read_file" to session host');
		expect(rows("tool_result")).toHaveLength(1);
	});

	it("never matches a call id from an earlier session (MCP ids restart per session)", async () => {
		let runs = 0;
		const reg = () =>
			registry([["probe", { kind: "platform", execute: async () => `run ${++runs}` }]]);
		const call = { id: "1", name: "probe", input: {} };
		await make({}, { toolRegistry: reg() }).runInline(call, { modelId: "m", scope: "session-a" });
		const second = await make({}, { toolRegistry: reg() }).runInline(call, {
			modelId: "m",
			scope: "session-b",
		});
		expect(runs).toBe(2);
		expect(strip(second.content)).toBe("run 2");
		// A loop's result with the same id in the thread never matches either.
		insertThreadMessage(
			db,
			{
				threadId,
				role: "tool_result",
				content: "LOOP",
				hostOrigin: SITE,
				toolName: "7",
				exitCode: 0,
			},
			SITE,
		);
		const third = await make({}, { toolRegistry: reg() }).runInline(
			{ ...call, id: "7" },
			{ modelId: "m", scope: "session-c" },
		);
		expect(strip(third.content)).toBe("run 3");
	});

	it("refuses a stored call in scope whose contents differ", async () => {
		const reg = registry([["probe", { kind: "platform", execute: async () => "ok" }]]);
		await make({}, { toolRegistry: reg }).runInline(
			{ id: "r", name: "probe", input: { a: 1 } },
			{ modelId: "m", scope: "s" },
		);
		const other = await make({}, { toolRegistry: reg }).runInline(
			{ id: "r", name: "probe", input: { a: 2 } },
			{ modelId: "m", scope: "s" },
		);
		expect(other).toMatchObject({ exitCode: 1, stored: false });
		expect(other.content).toContain("already used for a different call");
	});

	it("stores an error under the call row when the run throws, and drops the map entry", async () => {
		const d = make({}, { toolRegistry: registry([["probe", { kind: "platform" }]]) });
		// biome-ignore lint/suspicious/noExplicitAny: inject a throw after the tool_call row
		(d as any).resolve = async () => {
			throw new Error("boom");
		};
		const call = { id: "t1", name: "probe", input: {} };
		const r = await d.runInline(call, { modelId: "m", scope: "s" });
		expect(r).toMatchObject({ exitCode: 1, stored: true });
		expect(r.content).toContain("boom");
		const results = rows("tool_result");
		expect(results).toHaveLength(1);
		expect(JSON.parse(results[0]?.metadata as string).call_message).toBe(rows("tool_call")[0]?.id);
		// biome-ignore lint/suspicious/noExplicitAny: private map
		expect((d as any).inline.size).toBe(0);
	});

	/** Unhandled rejections seen while `run` executes, plus a few ticks after it. */
	async function collectRejections(run: () => Promise<void>): Promise<unknown[]> {
		const seen: unknown[] = [];
		const onRejection = (reason: unknown) => seen.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			await run();
			await Bun.sleep(10);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
		return seen;
	}

	it("answers an error and never rejects when the call row insert throws; a retry runs it once", async () => {
		let runs = 0;
		const d = make(
			{},
			{
				toolRegistry: registry([
					["probe", { kind: "platform", execute: async () => `run ${++runs}` }],
				]),
			},
		);
		// biome-ignore lint/suspicious/noExplicitAny: inject a failing tool_call insert
		const real = (d as any).persistCallRow.bind(d);
		let fail = true;
		// biome-ignore lint/suspicious/noExplicitAny: private method
		(d as any).persistCallRow = (...args: unknown[]) => {
			if (fail) {
				fail = false;
				throw new Error("database is locked");
			}
			return real(...args);
		};
		const call = { id: "w1", name: "probe", input: {} };
		let first: Awaited<ReturnType<typeof d.runInline>> | undefined;
		const rejections = await collectRejections(async () => {
			first = await d.runInline(call, { modelId: "m", scope: "s" });
		});
		expect(rejections).toEqual([]);
		expect(first).toMatchObject({ exitCode: 1, stored: false });
		expect(first?.content).toContain("database is locked");
		expect(runs).toBe(0);
		expect(rows("tool_call")).toHaveLength(0);
		// biome-ignore lint/suspicious/noExplicitAny: private map
		expect((d as any).inline.size).toBe(0);
		const again = await d.runInline(call, { modelId: "m", scope: "s" });
		expect(runs).toBe(1);
		expect(again).toMatchObject({ exitCode: 0, stored: true });
		expect(rows("tool_result")).toHaveLength(1);
	});

	it("answers an error and never rejects when storing the error result throws; a retry is outcome unknown", async () => {
		const d = make({}, { toolRegistry: registry([["probe", { kind: "platform" }]]) });
		let resolves = 0;
		// biome-ignore lint/suspicious/noExplicitAny: inject a throw after the tool_call row
		(d as any).resolve = async () => {
			resolves++;
			throw new Error("boom");
		};
		const realPair = d.persistPair.bind(d);
		let fail = true;
		// biome-ignore lint/suspicious/noExplicitAny: replace a method on the instance
		(d as any).persistPair = (...args: Parameters<typeof realPair>) => {
			if (fail) {
				fail = false;
				throw new Error("database is locked");
			}
			return realPair(...args);
		};
		const call = { id: "w2", name: "probe", input: {} };
		let first: Awaited<ReturnType<typeof d.runInline>> | undefined;
		const rejections = await collectRejections(async () => {
			first = await d.runInline(call, { modelId: "m", scope: "s" });
		});
		expect(rejections).toEqual([]);
		expect(first).toMatchObject({ exitCode: 1, stored: false });
		expect(first?.content).toContain("database is locked");
		expect(rows("tool_call")).toHaveLength(1);
		expect(rows("tool_result")).toHaveLength(0);
		// biome-ignore lint/suspicious/noExplicitAny: private map
		expect((d as any).inline.size).toBe(0);
		const again = await d.runInline(call, { modelId: "m", scope: "s" });
		expect(resolves).toBe(1);
		expect(again).toMatchObject({ exitCode: 1, stored: true, cancellation: "unconfirmed" });
		expect(again.content).toContain("outcome unknown");
		expect(rows("tool_result")).toHaveLength(1);
	});

	it("answers a call row without a result (restart) with outcome unknown and never reruns it", async () => {
		let runs = 0;
		const reg = registry([["probe", { kind: "platform", execute: async () => `run ${++runs}` }]]);
		insertThreadMessage(
			db,
			{
				threadId,
				role: "tool_call",
				content: JSON.stringify([{ type: "tool_use", id: "z", name: "probe", input: {} }]),
				hostOrigin: SITE,
				metadata: { inline_scope: "s" },
			},
			SITE,
		);
		const r = await make({}, { toolRegistry: reg }).runInline(
			{ id: "z", name: "probe", input: {} },
			{ modelId: "m", scope: "s" },
		);
		expect(runs).toBe(0);
		expect(r).toMatchObject({ exitCode: 1, stored: true, cancellation: "unconfirmed" });
		expect(r.content).toContain("outcome unknown");
		expect(rows("tool_result")).toHaveLength(1);
	});

	it("stores a platform tool's normal completion after abort with no marker", async () => {
		const abort = new AbortController();
		const d = make(
			{},
			{
				toolRegistry: registry([
					[
						"probe",
						{
							kind: "platform",
							execute: async () => {
								abort.abort();
								await Bun.sleep(10);
								return "done anyway";
							},
						},
					],
				]),
			},
			{ cancelSettleMs: 500 },
		);
		const r = await d.runInline(
			{ id: "n1", name: "probe", input: {} },
			{ modelId: "m", scope: "t", signal: abort.signal },
		);
		expect(strip(r.content)).toBe("done anyway");
		expect(r.cancellation).toBeUndefined();
	});

	it("stores outcome unknown once when the call does not settle within the limit, never the late result", async () => {
		const abort = new AbortController();
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const d = make(
			{},
			{
				toolRegistry: registry([
					[
						"probe",
						{
							kind: "platform",
							execute: async () => {
								abort.abort();
								await gate;
								return "late";
							},
						},
					],
				]),
			},
			{ cancelSettleMs: 30 },
		);
		const r = await d.runInline(
			{ id: "u1", name: "probe", input: {} },
			{ modelId: "m", scope: "t", signal: abort.signal },
		);
		expect(r).toMatchObject({ exitCode: 1, stored: true, cancellation: "unconfirmed" });
		expect(r.content).toContain("outcome unknown");
		release?.();
		await Bun.sleep(20);
		expect(rows("tool_result").map((x) => x.content)).toEqual([r.content]);
	});

	it("confirms a sandbox cancellation only when exec returned its own cancelled result", async () => {
		const abort = new AbortController();
		const d = make(
			{
				exec: async () => {
					abort.abort();
					return { stdout: "", stderr: "Command cancelled", exitCode: 130 };
				},
			},
			{ toolRegistry: registry([["bms_bash", { kind: "sandbox" }]]) },
		);
		const r = await d.runInline(
			{ id: "x1", name: "bms_bash", input: { command: "sleep 9" } },
			{ modelId: "m", scope: "t", signal: abort.signal },
		);
		expect(r.cancellation).toBe("confirmed");
		const abort2 = new AbortController();
		const d2 = make(
			{
				exec: async () => {
					abort2.abort();
					return { stdout: "finished", stderr: "", exitCode: 0 };
				},
			},
			{ toolRegistry: registry([["bms_bash", { kind: "sandbox" }]]) },
		);
		const r2 = await d2.runInline(
			{ id: "x2", name: "bms_bash", input: { command: "true" } },
			{ modelId: "m", scope: "t", signal: abort2.signal },
		);
		expect(r2.cancellation).toBeUndefined();
	});

	function clientDispatcher() {
		return make(
			{},
			{
				toolRegistry: registry([["client_read_file", { kind: "client" }]]),
				connectionId: "conn-1",
			},
		);
	}

	it("confirms a client cancellation only when the entry was still pending", async () => {
		const abort = new AbortController();
		bus.on("client_tool_call:created", () => {
			setTimeout(() => abort.abort(), 10);
		});
		const r = await clientDispatcher().runInline(
			{ id: "cp", name: "client_read_file", input: {} },
			{ modelId: "m", scope: "t", signal: abort.signal },
		);
		expect(r.cancellation).toBe("confirmed");
	});

	it("leaves a client cancellation unconfirmed when the entry was processing", async () => {
		const abort = new AbortController();
		bus.on("client_tool_call:created", (e: { entryId: string }) => {
			db.run("UPDATE durable_work SET claim_state = 'processing' WHERE id = ?", [e.entryId]);
			setTimeout(() => abort.abort(), 10);
		});
		const r = await clientDispatcher().runInline(
			{ id: "cq", name: "client_read_file", input: {} },
			{ modelId: "m", scope: "t", signal: abort.signal },
		);
		expect(r.cancellation).toBe("unconfirmed");
	});

	// --- review round 2 fixes (#1089 step 5) ---

	it("refuses a call without a scope rather than pick one per dispatcher (M2)", async () => {
		let runs = 0;
		const reg = () =>
			registry([["probe", { kind: "platform", execute: async () => `run ${++runs}` }]]);
		const call = { id: "nos", name: "probe", input: {} };
		// biome-ignore lint/suspicious/noExplicitAny: a caller that omits the required scope
		const opts = { modelId: "m" } as any;
		const first = await make({}, { toolRegistry: reg() }).runInline(call, opts);
		const second = await make({}, { toolRegistry: reg() }).runInline(call, opts);
		expect(runs).toBe(0);
		expect(first).toMatchObject({ exitCode: 1, stored: false });
		expect(second).toMatchObject({ exitCode: 1, stored: false });
		expect(rows("tool_call")).toHaveLength(0);
	});

	it("a new dispatcher after a restart finds the call by its scope and never reruns it (M2)", async () => {
		let runs = 0;
		const reg = () =>
			registry([["probe", { kind: "platform", execute: async () => `run ${++runs}` }]]);
		const call = { id: "rs1", name: "probe", input: { a: 1 } };
		const before = await make({}, { toolRegistry: reg() }).runInline(call, {
			modelId: "m",
			scope: "turn-9",
		});
		const after = await make({}, { toolRegistry: reg() }).runInline(call, {
			modelId: "m",
			scope: "turn-9",
		});
		expect(runs).toBe(1);
		expect(after).toEqual({ content: before.content, exitCode: 0, stored: true });
		expect(rows("tool_result")).toHaveLength(1);
	});

	it("marks an aborted satellite copy unconfirmed (M3)", async () => {
		const abort = new AbortController();
		const d = make({}, { toolRegistry: registry([["boundless_copy", { kind: "client" }]]) });
		spyOn(d, "routeClientInline").mockImplementation(() => {
			abort.abort();
			return { kind: "copy", source: "bound@laptop" };
		});
		const r = await d.runInline(
			{ id: "cp1", name: "boundless_copy", input: { source: "a@x", target: "b@y" } },
			{ modelId: "m", scope: "t", signal: abort.signal },
		);
		expect(r).toMatchObject({ exitCode: 1, stored: true, cancellation: "unconfirmed" });
		expect(rows("tool_result")).toHaveLength(1);
	});

	it("stores one result when a broadcast listener throws after the result row is written", async () => {
		const d = make(
			{},
			{ toolRegistry: registry([["probe", { kind: "platform", execute: async () => "ok" }]]) },
		);
		bus.on("message:broadcast", (e: { message: { role: string } }) => {
			if (e.message.role === "tool_result") throw new Error("listener broke");
		});
		await d.runInline({ id: "b9", name: "probe", input: {} }, { modelId: "m", scope: "t" });
		const results = rows("tool_result");
		expect(results).toHaveLength(1);
		expect(strip(results[0]?.content as string)).toBe("ok");
	});

	it("treats the same call with its input keys in another order as the same call", async () => {
		let runs = 0;
		const reg = () =>
			registry([["probe", { kind: "platform", execute: async () => `run ${++runs}` }]]);
		const first = await make({}, { toolRegistry: reg() }).runInline(
			{ id: "k1", name: "probe", input: { a: 1, b: { c: 2, d: 3 } } },
			{ modelId: "m", scope: "t" },
		);
		const again = await make({}, { toolRegistry: reg() }).runInline(
			{ id: "k1", name: "probe", input: { b: { d: 3, c: 2 }, a: 1 } },
			{ modelId: "m", scope: "t" },
		);
		expect(runs).toBe(1);
		expect(again).toEqual({ content: first.content, exitCode: 0, stored: true });
	});

	it("runs a call once when two dispatchers in one process run it in the same scope at once", async () => {
		let runs = 0;
		const reg = () =>
			registry([
				[
					"probe",
					{
						kind: "platform",
						execute: async () => {
							await Bun.sleep(10);
							return `run ${++runs}`;
						},
					},
				],
			]);
		const call = { id: "cc1", name: "probe", input: {} };
		const [one, two] = await Promise.all([
			make({}, { toolRegistry: reg() }).runInline(call, { modelId: "m", scope: "t" }),
			make({}, { toolRegistry: reg() }).runInline(call, { modelId: "m", scope: "t" }),
		]);
		expect(runs).toBe(1);
		expect(two).toEqual(one);
		expect(rows("tool_result")).toHaveLength(1);
	});
});

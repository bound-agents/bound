/**
 * #1089 step 4: a caller that is not a loop runs a client tool call through
 * ToolCallDispatcher.routeClientInline + awaitClientInline.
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
	getClientToolCallStatus,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { insertThreadMessage } from "../agent-loop-utils";
import { ToolCallDispatcher } from "../tool-call-dispatcher";
import type { AgentLoopConfig } from "../types";

describe("ToolCallDispatcher client calls outside a loop (#1089)", () => {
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

	function dispatcher(forThread = threadId): ToolCallDispatcher {
		const ctx = {
			db,
			eventBus: bus,
			siteId: "local-site",
			hostName: "local-host",
			logger: { debug() {}, info() {}, warn() {}, error() {} },
			optionalConfig: {},
		} as unknown as AppContext;
		const config = { threadId: forThread, userId: "u" } as AgentLoopConfig;
		return new ToolCallDispatcher({
			ctx: () => ctx,
			sandbox: () => ({}) as never,
			config: () => config,
			currentTurnId: () => null,
		});
	}

	const call = { id: "model-call-1", name: "client_read_file", input: { path: "/x" } };

	function onCreated(act: (entryId: string) => void): void {
		bus.on("client_tool_call:created", (e: { entryId: string }) =>
			setTimeout(() => act(e.entryId), 10),
		);
	}

	function writeClientResult(entryId: string, content: string): void {
		insertThreadMessage(
			db,
			{
				threadId,
				role: "tool_result",
				content,
				hostOrigin: "client-site",
				toolName: call.id,
				exitCode: 0,
				metadata: { call_row: entryId },
			},
			"client-site",
		);
		acknowledgeClientToolCall(db, entryId);
	}

	function seedSatellite(thread: string, connectionId: string): void {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, modified_at, deleted) VALUES (?, ?, ?, 'local-site', 'bound@local-host', ?, ?, 0)",
			[`${connectionId}::${thread}`, connectionId, thread, now, now],
		);
	}

	it("returns the client session's result under the model's call id", async () => {
		onCreated((entryId) => writeClientResult(entryId, "BYTES"));
		const result = await dispatcher().awaitClientInline(call, {
			connectionId: "conn-1",
			callMessage: "msg-1",
		});
		expect(result).toEqual({
			content: "BYTES",
			exitCode: 0,
			durationMs: 0,
			sessionPersisted: true,
		});
		expect(created.map((c) => c.callId)).toEqual(["model-call-1"]);
		const entry = db
			.query(
				"SELECT json_extract(payload, '$.inline_owned') AS owned, json_extract(payload, '$.call_message') AS msg FROM durable_work WHERE id = ?",
			)
			.get(created[0]?.entryId as string);
		expect(entry).toEqual({ owned: 1, msg: "msg-1" });
		expect(cancels).toEqual([]);
	});

	it("times out a dispatched call, expires it and emits a timeout cancel", async () => {
		const realNow = performance.now.bind(performance);
		let offset = 0;
		const spy = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
		try {
			onCreated((entryId) => {
				db.run("UPDATE durable_work SET claim_state = 'processing' WHERE id = ?", [entryId]);
				setTimeout(() => {
					offset = 1e9;
				}, 200);
			});
			const result = await dispatcher().awaitClientInline(call, { connectionId: "conn-1" });
			expect(result.exitCode).toBe(1);
			expect(result.content).toBe(
				'Error: client tool "client_read_file" timed out; check whether it ran before repeating it',
			);
			const entryId = created[0]?.entryId as string;
			expect(cancels).toEqual([{ entryId, callId: call.id, reason: "timeout" }]);
			expect(getClientToolCallStatus(db, entryId)).toBe("expired");
		} finally {
			spy.mockRestore();
		}
	});

	it("returns the stored row when the client stores it between the final read and the expiry", async () => {
		const realNow = performance.now.bind(performance);
		let offset = 0;
		const nowSpy = spyOn(performance, "now").mockImplementation(() => realNow() + offset);
		const realRun = db.run.bind(db);
		let raced = false;
		const runSpy = spyOn(db, "run").mockImplementation(((sql: string, params?: unknown) => {
			if (!raced && typeof sql === "string" && sql.includes("last_error = ?")) {
				raced = true;
				writeClientResult(created[0]?.entryId as string, "LATE BYTES");
			}
			// biome-ignore lint/suspicious/noExplicitAny: forwarding to the real run
			return (realRun as any)(sql, params);
		}) as never);
		try {
			onCreated((entryId) => {
				db.run("UPDATE durable_work SET claim_state = 'processing' WHERE id = ?", [entryId]);
				setTimeout(() => {
					offset = 1e9;
				}, 400);
			});
			const result = await dispatcher().awaitClientInline(call, { connectionId: "conn-1" });
			expect(raced).toBe(true);
			expect(result).toMatchObject({ content: "LATE BYTES", exitCode: 0, sessionPersisted: true });
			expect(cancels).toEqual([]);
		} finally {
			runSpy.mockRestore();
			nowSpy.mockRestore();
		}
	});

	it("gives up at once when the signal aborted before dispatch", async () => {
		const abort = new AbortController();
		abort.abort();
		const result = await dispatcher().awaitClientInline(call, {
			connectionId: "conn-1",
			signal: abort.signal,
		});
		expect(result.content).toBe(
			'Error: client tool "client_read_file" was cancelled before returning a result',
		);
		const entryId = created[0]?.entryId as string;
		expect(cancels).toEqual([{ entryId, callId: call.id, reason: "aborted" }]);
		expect(getClientToolCallStatus(db, entryId)).toBe("expired");
	});

	it("expires the entry when the signal aborts while waiting", async () => {
		const abort = new AbortController();
		onCreated(() => abort.abort());
		const result = await dispatcher().awaitClientInline(call, {
			connectionId: "conn-1",
			signal: abort.signal,
		});
		expect(result.exitCode).toBe(1);
		expect(result.content).toContain("was cancelled before returning a result");
		expect(cancels.map((c) => c.reason)).toEqual(["aborted"]);
		// The caller decides where to store the error; nothing was written.
		expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'tool_result'").get()).toEqual(
			{ n: 0 },
		);
	});

	it("routes to none when no session is connected anywhere", () => {
		expect(dispatcher().routeClientInline(call)).toEqual({ kind: "none" });
		const shell = {
			id: "s1",
			name: "boundless_shell",
			input: { target: "bound@local-host", command: "ls" },
		};
		const route = dispatcher().routeClientInline(shell);
		expect(route.kind).toBe("error");
	});

	it("routes to the connection of a session that reconnected, not the stale one", () => {
		seedSatellite(threadId, "conn-new");
		const shell = {
			id: "s1",
			name: "boundless_shell",
			input: { target: "bound@local-host", command: "ls" },
		};
		expect(dispatcher().routeClientInline(shell, { connectionId: "conn-old" })).toEqual({
			kind: "local",
			connectionId: "conn-new",
		});
		expect(dispatcher().routeClientInline(shell)).toEqual({
			kind: "local",
			connectionId: "conn-new",
		});
	});

	it("routes an aux thread's call to its parent's session through sessionThreadIds", () => {
		const parent = randomUUID();
		seedSatellite(parent, "conn-parent");
		const shell = {
			id: "s1",
			name: "boundless_shell",
			input: { target: "bound@local-host", command: "ls" },
		};
		expect(dispatcher().routeClientInline(shell).kind).toBe("error");
		expect(dispatcher().routeClientInline(shell, { sessionThreadIds: [threadId, parent] })).toEqual(
			{ kind: "local", connectionId: "conn-parent" },
		);
	});
});

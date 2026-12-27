import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	advertiseWorkspaceSession,
	applyMetricsSchema,
	applySchema,
	enqueueToolResult,
	insertDurableWork,
	insertRow,
	setThreadWorkspaceBinding,
} from "@bound/core";
import type { ChatParams, LLMBackend } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import {
	type ClientResultPayload,
	type ClientToolPayload,
	type Logger,
	type Message,
	TypedEventEmitter,
} from "@bound/shared";
import { resolveClientSessionHost } from "../delegation";
import type { MCPClient } from "../mcp-client";
import { type ClientToolResolver, RelayProcessor } from "../relay-processor";
import { nameClientResults, sleep, waitFor } from "./helpers";

// ---------------------------------------------------------------------------
// Cross-host client-tool relay (R-UD5 / R-UD8 / R-UD12), AC.7a / AC.7b / AC.7c.
//
// The consumer side (`RelayProcessor.handleClientTool`) is exercised directly
// here with a SIMULATED WS session: a fake `ClientToolResolver` stands in for
// the web-layer `ConnectionRegistry`, and the client's `tool:result` is
// simulated by persisting the `tool_result` message + `enqueueToolResult`
// exactly the way `web/src/server/websocket.ts#handleToolResult` does. We
// prefer this over a full `createWsTestCluster` because the cluster harness
// cannot model a live boundless WS client tool without a real socket peer; the
// dispatch/relay-level seam is the meaningful contract for the relay handler
// and is fully deterministic. The producer→consumer wire is covered by the
// resolver tests + the consumer's response-correlation assertions.
//
// Post-N+1: the relay processor is durable-only. A client_tool request rides a
// self-loopback durable_work row (source_site = the originating producer,
// target_site_id = the processor's own site "session-host" so
// claimLocalDurableWork picks it up). The session host relays client_result /
// error responses back to the producer via routeRelayResponse, which lands a
// durable_work response row keyed by ref_id = the request id.
// ---------------------------------------------------------------------------

const createMockLogger = (): Logger => ({
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
});

class MockLLMBackend implements LLMBackend {
	// biome-ignore lint/correctness/useYield: mock generator for test
	async *chat(_params: ChatParams) {
		return;
	}
	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 4096,
		};
	}
}

function createMockModelRouter(): ModelRouter {
	const backends = new Map<string, LLMBackend>();
	backends.set("mock-model", new MockLLMBackend());
	return new ModelRouter(backends, "mock-model");
}

/**
 * Fake `ConnectionRegistry`: reports a live local connection for any
 * (thread, tool) pair present in `live`. `getConnectionForTool` returning a
 * truthy id is the "session is live on this host" signal the handler checks.
 */
function makeWsRegistry(live: Set<string>): ClientToolResolver {
	return {
		getClientToolsForThread: () => undefined,
		getConnectionForTool: (threadId, toolName) =>
			live.has(`${threadId}::${toolName}`) ? "conn-1" : undefined,
		getSystemPromptAdditionForThread: () => undefined,
	};
}

function makeProcessor(db: Database, registry?: ClientToolResolver): RelayProcessor {
	const processor = new RelayProcessor(
		db,
		"session-host",
		new Map<string, MCPClient>(),
		createMockModelRouter(),
		createMockLogger(),
		new TypedEventEmitter(),
	);
	if (registry) processor.setWsRegistry(registry);
	return processor;
}

/** Minimal shape returned by the durable-work response readers below. */
type DurableRow = {
	id: string;
	kind: string;
	payload: string;
	ref_id: string | null;
	claim_state: string;
};

/**
 * Seed a self-loopback durable_work `client_tool` request the processor's relay
 * lane claims and dispatches. `target_site_id = "session-host"` (the processor's
 * own site) so `claimLocalDurableWork` picks it up; `source_site` is the producer
 * that originated the call, used to address the response back. The session host
 * relays client_result/error back to the producer via routeRelayResponse, which
 * routes durable only when the producer advertises work_spool_capable (no legacy
 * fallback after release N+1) — seed the producer host as capable.
 */
function insertClientToolInbox(
	db: Database,
	id: string,
	sourceSiteId: string,
	payload: ClientToolPayload,
): { id: string; source_site_id: string } {
	const now = new Date();
	db.prepare(
		"INSERT OR IGNORE INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, 0, 1)",
	).run(sourceSiteId, `host-${sourceSiteId}`, now.toISOString(), now.toISOString());
	db.run(
		`INSERT INTO durable_work (id, target_site_id, source_site, kind, ref_id, idempotency_key, payload, expires_at, received_at, claim_state, attempt_count, created_at)
		 VALUES (?, 'session-host', ?, 'client_tool', ?, ?, ?, ?, ?, 'pending', 0, ?)`,
		[
			id,
			sourceSiteId,
			null,
			id,
			JSON.stringify(payload),
			new Date(now.getTime() + 60_000).toISOString(),
			now.toISOString(),
			now.toISOString(),
		],
	);
	return { id, source_site_id: sourceSiteId };
}

function clientToolResultMessage(
	threadId: string,
	callId: string,
	content: string,
	isError: boolean,
): Message {
	const now = new Date().toISOString();
	return {
		id: crypto.randomUUID(),
		thread_id: threadId,
		role: "tool_result",
		content: JSON.stringify([{ type: "text", text: content }]),
		model_id: null,
		tool_name: callId,
		created_at: now,
		modified_at: now,
		host_origin: "session-host",
		deleted: 0,
		exit_code: isError ? 1 : 0,
		metadata: null,
	};
}

/** Simulate websocket.ts#handleToolResult: persist the result before announcing it. */
function simulateClientToolResult(
	db: Database,
	threadId: string,
	callId: string,
	content: string,
	isError: boolean,
): Message {
	const message = clientToolResultMessage(threadId, callId, content, isError);
	insertRow(db, "messages", { ...message }, "session-host");
	enqueueToolResult(db, threadId, callId);
	return message;
}

function readClientResults(db: Database, refId: string): DurableRow[] {
	return db
		.query("SELECT * FROM durable_work WHERE kind = ? AND ref_id = ?")
		.all("client_result", refId) as DurableRow[];
}

function readErrors(db: Database, refId: string): DurableRow[] {
	return db
		.query("SELECT * FROM durable_work WHERE kind = ? AND ref_id = ?")
		.all("error", refId) as DurableRow[];
}

let db: Database;

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	nameClientResults(db);
});

afterEach(() => {
	try {
		db.close();
	} catch {
		// already closed
	}
});

describe("resolveClientSessionHost (producer-side session resolution)", () => {
	const LOCAL = "local-site";
	const REMOTE = "remote-site";

	function insertHost(siteId: string, modifiedAt: string): void {
		insertRow(
			db,
			"hosts",
			{
				site_id: siteId,
				host_name: `host-${siteId}`,
				sync_url: `https://${siteId}.example`,
				online_at: modifiedAt,
				modified_at: modifiedAt,
				deleted: 0,
			},
			LOCAL,
		);
	}

	function insertSession(threadId: string, siteId: string): void {
		const now = new Date().toISOString();
		insertRow(
			db,
			"client_sessions",
			{
				id: crypto.randomUUID(),
				connection_id: `conn-${siteId}`,
				thread_id: threadId,
				site_id: siteId,
				created_at: now,
				modified_at: now,
				deleted: 0,
			},
			LOCAL,
		);
	}

	it("returns null when the session is local (no relay needed)", () => {
		insertHost(LOCAL, new Date().toISOString());
		insertSession("t1", LOCAL);
		expect(resolveClientSessionHost(db, "t1", LOCAL)).toBeNull();
	});

	it("returns null when there is no session for the thread", () => {
		insertHost(REMOTE, new Date().toISOString());
		expect(resolveClientSessionHost(db, "t1", LOCAL)).toBeNull();
	});

	it("returns null when the only remote session host is stale", () => {
		const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		insertHost(REMOTE, stale);
		insertSession("t1", REMOTE);
		expect(resolveClientSessionHost(db, "t1", LOCAL)).toBeNull();
	});

	it("returns the live remote host holding the session", () => {
		insertHost(REMOTE, new Date().toISOString());
		insertSession("t1", REMOTE);
		const host = resolveClientSessionHost(db, "t1", LOCAL);
		expect(host).not.toBeNull();
		expect(host?.site_id).toBe(REMOTE);
		expect(host?.host_name).toBe("host-remote-site");
	});

	it("picks the freshest live remote host when several hold a session", () => {
		const older = new Date(Date.now() - 60 * 1000).toISOString();
		const newer = new Date().toISOString();
		insertHost("remote-a", older);
		insertHost("remote-b", newer);
		insertSession("t1", "remote-a");
		insertSession("t1", "remote-b");
		const host = resolveClientSessionHost(db, "t1", LOCAL);
		expect(host?.site_id).toBe("remote-b");
	});

	describe("workspace fallback (#421)", () => {
		const WORKSPACE_HOST = "workspace-site";

		function advertiseRemoteWorkspace(): void {
			insertHost(WORKSPACE_HOST, new Date().toISOString());
			advertiseWorkspaceSession(db, {
				siteId: WORKSPACE_HOST,
				connectionId: "ws-conn",
				name: "bound",
				hostName: `host-${WORKSPACE_HOST}`,
				clientTools: JSON.stringify([
					{
						type: "function",
						function: { name: "boundless_read", description: "", parameters: {} },
					},
				]),
			});
			setThreadWorkspaceBinding(db, "t1", "bound", LOCAL);
		}

		it("falls back to a live remote workspace when every session row is stale", () => {
			const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
			insertHost(REMOTE, stale);
			insertSession("t1", REMOTE);
			expect(resolveClientSessionHost(db, "t1", LOCAL)).toBeNull();

			advertiseRemoteWorkspace();
			expect(resolveClientSessionHost(db, "t1", LOCAL)?.site_id).toBe(WORKSPACE_HOST);
		});

		it("prefers a live remote session over the workspace advertisement", () => {
			insertHost(REMOTE, new Date(Date.now() - 1000).toISOString());
			insertSession("t1", REMOTE);
			advertiseRemoteWorkspace();
			expect(resolveClientSessionHost(db, "t1", LOCAL)?.site_id).toBe(REMOTE);
		});

		it("keeps a local session ahead of the workspace advertisement", () => {
			insertHost(LOCAL, new Date().toISOString());
			insertSession("t1", LOCAL);
			advertiseRemoteWorkspace();
			expect(resolveClientSessionHost(db, "t1", LOCAL)).toBeNull();
		});
	});
});

describe("RelayProcessor.handleClientTool (consumer / session host)", () => {
	const PRODUCER = "producer-site";

	it("AC.7a: relays the call to the live local session and returns the result", async () => {
		const threadId = "thread-7a";
		const callId = "call-7a";
		const registry = makeWsRegistry(new Set([`${threadId}::boundless_read`]));
		const processor = makeProcessor(db, registry);

		// The handler emits client_tool_call:created — simulate the WS client
		// answering by persisting the tool_result once the dispatch row appears.
		const entry = insertClientToolInbox(db, "inbox-7a", PRODUCER, {
			thread_id: threadId,
			call_id: callId,
			tool_name: "boundless_read",
			args: { path: "/etc/hosts" },
			timeout_ms: 5000,
		});

		const handle = processor.start(10);
		// Wait until the call has been enqueued into the local WS dispatch, then
		// simulate the client returning a result.
		await waitFor(
			() =>
				(
					db
						.query(
							"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'client_tool_call'",
						)
						.get(threadId) as { n: number }
				).n > 0,
			{ message: "client tool call not enqueued" },
		);
		simulateClientToolResult(db, threadId, callId, "file contents here", false);

		await waitFor(() => readClientResults(db, entry.id).length > 0, {
			message: "client_result not relayed back",
		});
		handle.stop();

		const results = readClientResults(db, entry.id);
		expect(results.length).toBe(1);
		const payload = JSON.parse(results[0].payload) as ClientResultPayload;
		expect(payload.call_id).toBe(callId);
		expect(payload.is_error).toBe(false);
		expect(payload.content).toContain("file contents here");
		// No error response was produced.
		expect(readErrors(db, entry.id).length).toBe(0);
	});

	it("#747: treats message:created as a wakeup, not proof of a persisted client result", async () => {
		const threadId = "thread-result-prerequisite";
		const callId = "call-result-prerequisite";
		const bus = new TypedEventEmitter();
		const processor = new RelayProcessor(
			db,
			"session-host",
			new Map<string, MCPClient>(),
			createMockModelRouter(),
			createMockLogger(),
			bus,
		);
		processor.setWsRegistry(makeWsRegistry(new Set([`${threadId}::boundless_read`])));
		bus.on("client_tool_call:created", (event) => {
			// Hold the call in the queue so the negative check needs no timeout.
			bus.emit("client_tool_call:queued", { ...event, connectionId: "conn-1" });
		});
		const entry = insertClientToolInbox(db, "inbox-result-prerequisite", PRODUCER, {
			thread_id: threadId,
			call_id: callId,
			tool_name: "boundless_read",
			args: {},
			timeout_ms: 5000,
		});

		await (
			processor as unknown as { processPendingDurableWork: () => Promise<void> }
		).processPendingDurableWork();
		bus.emit("message:created", {
			thread_id: threadId,
			message: clientToolResultMessage(threadId, callId, "unpersisted output", false),
		});
		// Let the async relay awaiter resume if the event settled it by mistake.
		await Promise.resolve();
		const responsesBeforePersist = readClientResults(db, entry.id);
		const errorsBeforePersist = readErrors(db, entry.id);

		const message = simulateClientToolResult(db, threadId, callId, "persisted tool failure", true);
		bus.emit("message:created", { thread_id: threadId, message });
		await waitFor(() => readClientResults(db, entry.id).length > 0, {
			message: "persisted client result not relayed back",
		});
		expect(responsesBeforePersist).toHaveLength(0);
		expect(errorsBeforePersist).toHaveLength(0);
		const responses = readClientResults(db, entry.id);
		expect(responses).toHaveLength(1);
		expect(JSON.parse(responses[0].payload)).toEqual({
			call_id: callId,
			content: message.content,
			is_error: true,
		});
		expect(readErrors(db, entry.id)).toHaveLength(0);
	});

	it("AC.7b: relays a retriable error when no live local session holds the tool", async () => {
		const threadId = "thread-nosession";
		// Empty registry → getConnectionForTool returns undefined.
		const processor = makeProcessor(db, makeWsRegistry(new Set()));
		const entry = insertClientToolInbox(db, "inbox-nos", PRODUCER, {
			thread_id: threadId,
			call_id: "call-nos",
			tool_name: "boundless_read",
			args: {},
			timeout_ms: 5000,
		});

		const handle = processor.start(10);
		await waitFor(() => readErrors(db, entry.id).length > 0, {
			message: "error not relayed back",
		});
		handle.stop();

		const errors = readErrors(db, entry.id);
		expect(errors.length).toBe(1);
		const payload = JSON.parse(errors[0].payload) as {
			retriable: boolean;
			definitely_not_executed?: boolean;
		};
		expect(payload.retriable).toBe(true);
		// The session host attests the tool never ran here, so a non-idempotent
		// retry elsewhere is safe.
		expect(payload.definitely_not_executed).toBe(true);
		// No client_result was produced.
		expect(readClientResults(db, entry.id).length).toBe(0);
	});

	it("AC.7b: relays a retriable timeout error when the client never answers", async () => {
		const threadId = "thread-timeout";
		const callId = "call-timeout";
		const registry = makeWsRegistry(new Set([`${threadId}::boundless_read`]));
		const processor = makeProcessor(db, registry);
		// Tiny timeout so the test resolves quickly. The client never returns a
		// tool_result, so awaitClientResult must relay a retriable error.
		const entry = insertClientToolInbox(db, "inbox-to", PRODUCER, {
			thread_id: threadId,
			call_id: callId,
			tool_name: "boundless_read",
			args: {},
			timeout_ms: 150,
		});

		const handle = processor.start(10);
		await waitFor(() => readErrors(db, entry.id).length > 0, {
			timeoutMs: 5000,
			message: "timeout error not relayed back",
		});
		handle.stop();

		const errors = readErrors(db, entry.id);
		expect(errors.length).toBeGreaterThan(0);
		const payload = JSON.parse(errors[0].payload) as { retriable: boolean };
		expect(payload.retriable).toBe(true);
		expect(readClientResults(db, entry.id).length).toBe(0);
	});

	it("#315: a call queued behind the session's cap does not burn its timeout until dispatched", async () => {
		const threadId = "thread-queued";
		const callId = "call-queued";
		const bus = new TypedEventEmitter();
		const processor = new RelayProcessor(
			db,
			"session-host",
			new Map<string, MCPClient>(),
			createMockModelRouter(),
			createMockLogger(),
			bus,
		);
		processor.setWsRegistry(makeWsRegistry(new Set([`${threadId}::boundless_read`])));
		// Stand-in for websocket.ts at its cap: hold the call, announce it queued.
		let entryId = "";
		bus.on("client_tool_call:created", (e) => {
			entryId = e.entryId;
			bus.emit("client_tool_call:queued", {
				threadId: e.threadId,
				callId: e.callId,
				entryId: e.entryId,
				connectionId: "conn-1",
			});
		});
		const entry = insertClientToolInbox(db, "inbox-queued", PRODUCER, {
			thread_id: threadId,
			call_id: callId,
			tool_name: "boundless_read",
			args: {},
			timeout_ms: 150,
		});

		const handle = processor.start(10);
		await waitFor(() => entryId !== "", { message: "client tool call not created" });
		// Queued for well over the 150ms budget: no timeout error yet.
		await sleep(450);
		expect(readErrors(db, entry.id)).toHaveLength(0);

		// Admitted, then answered inside the budget.
		db.prepare(
			"UPDATE durable_work SET claim_state = 'processing', claimed_at = ? WHERE id = ?",
		).run(new Date().toISOString(), entryId);
		bus.emit("client_tool_call:dispatched", {
			threadId,
			callId,
			entryId,
			connectionId: "conn-1",
		});
		await sleep(40);
		const resultMessage = simulateClientToolResult(db, threadId, callId, "queued output", false);
		// websocket.ts announces the persisted result; without this the processor
		// only sees it on its 200ms poll, which can lose the race to the 150ms timer.
		bus.emit("message:created", { message: resultMessage, thread_id: threadId });
		await waitFor(() => readClientResults(db, entry.id).length > 0, {
			message: "client_result not relayed back",
		});
		handle.stop();

		expect(readErrors(db, entry.id)).toHaveLength(0);
		const payload = JSON.parse(readClientResults(db, entry.id)[0].payload) as ClientResultPayload;
		expect(payload.content).toContain("queued output");
	});

	it("AC.7c: a re-driven client_tool with an already-landed result does not double-execute", async () => {
		const threadId = "thread-7c";
		const callId = "call-7c";
		const registry = makeWsRegistry(new Set([`${threadId}::boundless_read`]));

		// First delivery: drive to completion.
		const processor1 = makeProcessor(db, registry);
		const entry1 = insertClientToolInbox(db, "inbox-7c-1", PRODUCER, {
			thread_id: threadId,
			call_id: callId,
			tool_name: "boundless_read",
			args: {},
			timeout_ms: 5000,
		});
		const h1 = processor1.start(10);
		await waitFor(
			() =>
				(
					db
						.query(
							"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'client_tool_call'",
						)
						.get(threadId) as { n: number }
				).n > 0,
			{ message: "client tool call not enqueued (first delivery)" },
		);
		simulateClientToolResult(db, threadId, callId, "result-once", false);
		await waitFor(() => readClientResults(db, entry1.id).length > 0, {
			message: "first client_result not relayed",
		});
		h1.stop();

		// Snapshot duplicate-sensitive state before the re-drive.
		const toolResultRowsBefore = (
			db
				.query(
					"SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'tool_result' AND tool_name = ?",
				)
				.get(threadId, callId) as { n: number }
		).n;
		const toolResultDispatchBefore = (
			db
				.query(
					"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'tool_result'",
				)
				.get(threadId) as { n: number }
		).n;

		// Re-drive: the SAME request is pending again, as after a restart. The
		// result already landed, so the fast path relays a fresh client_result
		// WITHOUT re-enqueuing the client tool or duplicating the tool_result row.
		const processor2 = makeProcessor(db, registry);
		db.run("DELETE FROM durable_work WHERE kind = 'client_result'");
		db.run(
			"UPDATE durable_work SET claim_state = 'pending', consumed_at = NULL, claim_token = NULL, claimed_at = NULL WHERE id = ?",
			[entry1.id],
		);
		const entry2 = entry1;
		const h2 = processor2.start(10);
		await waitFor(() => readClientResults(db, entry2.id).length > 0, {
			message: "re-driven client_result not relayed",
		});
		// Give any erroneous extra side-effects a chance to appear.
		await sleep(100);
		h2.stop();

		const toolResultRowsAfter = (
			db
				.query(
					"SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'tool_result' AND tool_name = ?",
				)
				.get(threadId, callId) as { n: number }
		).n;
		const toolResultDispatchAfter = (
			db
				.query(
					"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'tool_result'",
				)
				.get(threadId) as { n: number }
		).n;

		// No duplicate tool-result message row, no duplicate tool_result dispatch
		// (enqueueToolResult is idempotent on (thread_id, call_id)).
		expect(toolResultRowsAfter).toBe(toolResultRowsBefore);
		expect(toolResultDispatchAfter).toBe(toolResultDispatchBefore);
		// The re-drive still produced a correlated client_result for entry2.
		const payload = JSON.parse(readClientResults(db, entry2.id)[0].payload) as ClientResultPayload;
		expect(payload.call_id).toBe(callId);
		expect(payload.content).toContain("result-once");
		// Both client_tool requests were consumed — none left pending.
		expect(
			(
				db
					.query(
						"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'client_tool' AND claim_state = 'pending'",
					)
					.get() as { n: number }
			).n,
		).toBe(0);
	});

	it("drops duplicate client_tool relay delivery before the session handler executes", async () => {
		const threadId = "thread-client-tool-dedup";
		const callId = "call-client-tool-dedup";
		const processor = makeProcessor(db, makeWsRegistry(new Set([`${threadId}::boundless_read`])));
		const now = new Date();
		const payload: ClientToolPayload = {
			thread_id: threadId,
			call_id: callId,
			tool_name: "boundless_read",
			args: { path: "/etc/hosts" },
			timeout_ms: 5000,
		};
		// Seed the producer host capable so the client_result routes durable back.
		db.prepare(
			"INSERT OR IGNORE INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, 0, 1)",
		).run(PRODUCER, `host-${PRODUCER}`, now.toISOString(), now.toISOString());
		const makeEntry = (id: string) => ({
			id,
			target_site_id: "session-host",
			source_site: PRODUCER,
			kind: "client_tool",
			ref_id: null,
			idempotency_key: `client-tool:${threadId}:${callId}`,
			stream_id: null,
			payload: JSON.stringify(payload),
			expires_at: new Date(now.getTime() + 60_000).toISOString(),
			received_at: now.toISOString(),
		});

		const first = makeEntry("inbox-client-tool-dedup-1");
		// Both deliveries share (kind, idempotency_key); the durable-work unique
		// fence admits the first and rejects the redelivered second.
		expect(insertDurableWork(db, first)).toBe(true);
		expect(insertDurableWork(db, makeEntry("inbox-client-tool-dedup-2"))).toBe(false);

		const handle = processor.start(10);
		await waitFor(
			() =>
				(
					db
						.query(
							"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'client_tool_call'",
						)
						.get(threadId) as { n: number }
				).n === 1,
			{ message: "client tool handler did not execute exactly once" },
		);
		simulateClientToolResult(db, threadId, callId, "deduplicated", false);
		await waitFor(() => readClientResults(db, first.id).length === 1, {
			message: "client result not relayed",
		});
		handle.stop();

		expect(
			(
				db
					.query(
						"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'client_tool_call'",
					)
					.get(threadId) as { n: number }
			).n,
		).toBe(1);
	});
});

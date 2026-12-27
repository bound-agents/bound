import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	enqueueClientToolCall,
	getClientToolCallStatus,
	getPendingClientToolCalls,
	insertRow,
	resetProcessingClientToolCalls,
	updateClaimedBy,
} from "@bound/core";
import { ModelRouter } from "@bound/llm";
import { type Logger, TypedEventEmitter } from "@bound/shared";
import type { MCPClient } from "../mcp-client";
import {
	RELAY_CLIENT_INDETERMINATE_ERROR,
	recoverRelayOwnedClientToolCalls,
} from "../relay-client-reconcile";
import { type ClientToolResolver, RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

// #786: the session host restarts after delivering a relayed call to its
// satellite and before the result. The relay awaiter died with the process,
// so boot recovery must answer the producer without redelivering the call.

const SESSION = "session-site";
const PRODUCER = "producer-site";
const THREAD = "t-786";
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?, 'laptop', '[]', 1, ?, ?, 0)",
		[PRODUCER, now, now],
	);
});
afterEach(() => db.close());

function relayedCall(callId: string, requestId: string, sent: boolean): string {
	const entryId = enqueueClientToolCall(
		db,
		THREAD,
		{ call_id: callId, tool_name: "boundless_bash", arguments: {} },
		"conn-old",
		{ relayOwned: true, relayRequestId: requestId, relaySourceSite: PRODUCER },
	);
	if (sent) updateClaimedBy(db, entryId, "conn-old");
	return entryId;
}

function responses(requestId: string) {
	return db
		.query("SELECT kind, payload FROM durable_work WHERE ref_id = ? AND target_site_id = ?")
		.all(requestId, PRODUCER) as Array<{ kind: string; payload: string }>;
}

function toolResultWakes(): number {
	return (
		db
			.query(
				"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.event_type') = 'tool_result'",
			)
			.get() as { n: number }
	).n;
}

describe("recoverRelayOwnedClientToolCalls (#786)", () => {
	it("answers a delivered call as indeterminate and never redelivers it", () => {
		const entryId = relayedCall("call-sent", "req-sent", true);
		expect(recoverRelayOwnedClientToolCalls(db, SESSION)).toBe(1);

		const [response] = responses("req-sent");
		expect(response.kind).toBe("error");
		expect(JSON.parse(response.payload)).toEqual({
			error: RELAY_CLIENT_INDETERMINATE_ERROR,
			retriable: false,
		});
		// Retired: the ordinary boot reset has nothing to hand a reconnecting client.
		expect(getClientToolCallStatus(db, entryId)).toBe("expired");
		expect(resetProcessingClientToolCalls(db)).toBe(0);
		expect(getPendingClientToolCalls(db, THREAD)).toEqual([]);
		expect(toolResultWakes()).toBe(0);
		// Idempotent across a second boot.
		expect(recoverRelayOwnedClientToolCalls(db, SESSION)).toBe(0);
		expect(responses("req-sent")).toHaveLength(1);
	});

	it("relays a result the satellite returned before the restart", () => {
		const entryId = relayedCall("call-done", "req-done", true);
		const now = new Date().toISOString();
		insertRow(
			db,
			"messages",
			{
				id: "m-done",
				thread_id: THREAD,
				role: "tool_result",
				content: "DONE-BYTES",
				model_id: null,
				tool_name: "call-done",
				created_at: now,
				modified_at: now,
				host_origin: "MSI",
				deleted: 0,
				exit_code: 0,
				metadata: JSON.stringify({ call_row: entryId }),
			},
			SESSION,
		);
		expect(recoverRelayOwnedClientToolCalls(db, SESSION)).toBe(1);
		const [response] = responses("req-done");
		expect(response.kind).toBe("client_result");
		expect(JSON.parse(response.payload)).toEqual({
			call_id: "call-done",
			content: "DONE-BYTES",
			is_error: false,
		});
		expect(toolResultWakes()).toBe(0);
	});

	it("attests a call that never left the admission queue did not run", () => {
		relayedCall("call-queued", "req-queued", false);
		expect(recoverRelayOwnedClientToolCalls(db, SESSION)).toBe(1);
		const [response] = responses("req-queued");
		expect(response.kind).toBe("error");
		expect(JSON.parse(response.payload)).toMatchObject({
			retriable: true,
			definitely_not_executed: true,
		});
	});

	it("leaves session-local calls to the ordinary reset", () => {
		const entryId = enqueueClientToolCall(
			db,
			THREAD,
			{ call_id: "call-local", tool_name: "boundless_bash", arguments: {} },
			"conn-old",
		);
		updateClaimedBy(db, entryId, "conn-old");
		expect(recoverRelayOwnedClientToolCalls(db, SESSION)).toBe(0);
		expect(resetProcessingClientToolCalls(db)).toBe(1);
	});
});

describe("a redelivered client_tool request never runs the call again (#786)", () => {
	const logger: Logger = { info() {}, warn() {}, error() {}, debug() {} };
	const registry: ClientToolResolver = {
		getClientToolsForThread: () => undefined,
		getConnectionForTool: () => "conn-new",
		getSystemPromptAdditionForThread: () => undefined,
	};

	it("answers from the recovered call instead of enqueueing a second one", async () => {
		const entryId = relayedCall("call-r", "req-r", true);
		recoverRelayOwnedClientToolCalls(db, SESSION);
		db.run("DELETE FROM durable_work WHERE ref_id = 'req-r'");
		// The inbound request reappears (boot reset put it back to pending).
		const now = new Date();
		db.run(
			`INSERT INTO durable_work (id, target_site_id, source_site, kind, ref_id, idempotency_key, payload, expires_at, received_at, claim_state, attempt_count, created_at)
			 VALUES ('req-r', ?, ?, 'client_tool', NULL, 'req-r', ?, ?, ?, 'pending', 0, ?)`,
			[
				SESSION,
				PRODUCER,
				JSON.stringify({
					thread_id: THREAD,
					call_id: "call-r",
					tool_name: "boundless_bash",
					args: {},
					timeout_ms: 5000,
				}),
				new Date(now.getTime() + 60_000).toISOString(),
				now.toISOString(),
				now.toISOString(),
			],
		);
		const bus = new TypedEventEmitter();
		const created: string[] = [];
		bus.on("client_tool_call:created", (e) => created.push(e.callId));
		const processor = new RelayProcessor(
			db,
			SESSION,
			new Map<string, MCPClient>(),
			new ModelRouter(new Map(), "none"),
			logger,
			bus,
		);
		processor.setWsRegistry(registry);
		const handle = processor.start(10);
		try {
			await waitFor(() => responses("req-r").length > 0, { message: "no response relayed" });
		} finally {
			handle.stop();
		}
		const [response] = responses("req-r");
		expect(response.kind).toBe("error");
		expect(JSON.parse(response.payload).retriable).toBe(false);
		expect(created).toEqual([]);
		const calls = db
			.query(
				"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.event_type') = 'client_tool_call'",
			)
			.get() as { n: number };
		expect(calls.n).toBe(1);
		expect(getClientToolCallStatus(db, entryId)).toBe("expired");
		expect(toolResultWakes()).toBe(0);
	});
});

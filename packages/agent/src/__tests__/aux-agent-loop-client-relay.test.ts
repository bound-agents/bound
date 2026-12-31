import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { applySchema, findToolResultByThreadAndCallId, hasPending } from "@bound/core";
import type {
	LoopToolExecutionBatch,
	ParsedResponse,
	ParsedToolCall,
	ToolExecutionResult,
} from "@bound/loop";
import { AuxAgentLoop } from "../aux-agent-loop";
import type { BoundPreparedFrame } from "../bound-agent-loop";
import type { EligibleHost } from "../delegation";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Records the relay hop instead of writing a real relay request. */
class RelayProbeLoop extends AuxAgentLoop {
	relayed: Array<{ callId: string; host: string }> = [];
	sessionWaits: Array<number | undefined> = [];
	protected override async relayDeferredClientTool(
		toolCall: ParsedToolCall,
		sessionHost: EligibleHost,
		sessionWaitMs?: number,
	): Promise<ToolExecutionResult> {
		this.relayed.push({ callId: toolCall.id, host: sessionHost.site_id });
		this.sessionWaits.push(sessionWaitMs);
		return { content: "relayed output", exitCode: 0, durationMs: 0 };
	}
	turn(call: { id: string; name: string; input: Record<string, unknown> }) {
		const frame = { messages: [] } as unknown as BoundPreparedFrame;
		const batch = {
			results: [],
			deferred: [{ toolCall: call }],
		} as unknown as LoopToolExecutionBatch;
		return this.afterToolPersistence({} as ParsedResponse, frame, batch).then((decision) => ({
			decision,
			frame,
		}));
	}
	run1(call: { id: string; name: string; input: Record<string, unknown> }) {
		const frame = { messages: [] } as unknown as BoundPreparedFrame;
		const batch = {
			results: [],
			deferred: [{ toolCall: call }],
		} as unknown as LoopToolExecutionBatch;
		return this.afterToolPersistence({} as ParsedResponse, frame, batch).then(() => frame);
	}
}

describe("aux client tools relay to the parent's session host (#295)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, agent_id, parent_thread_id) VALUES ('aux', 'u', 'aux', 'local', ?, ?, ?, 0, 'agent', 'parent')",
			[now, now, now],
		);
		db.run(
			"INSERT INTO hosts (site_id, host_name, modified_at, online_at, deleted, work_spool_capable) VALUES ('msi', 'MSI', ?, ?, 0, 1)",
			[now, now],
		);
	});

	afterEach(() => db.close());

	function makeLoop(): RelayProbeLoop {
		return new RelayProbeLoop(
			{ db, siteId: "local", hostName: "local", logger, eventBus: new EventEmitter() } as never,
			{} as never,
			{} as never,
			{ threadId: "aux", userId: "u" },
		);
	}

	/** The parent's satellite on `siteId`; #547 calls name it in `target`. */
	function addParentSession(siteId: string): void {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, deleted, modified_at) VALUES (?, 'conn', 'parent', ?, 'bound@MSI', ?, 0, ?)",
			[`s-${siteId}`, siteId, now, now],
		);
	}

	it("relays a client tool to the parent's remote session host when no local connection exists", async () => {
		addParentSession("msi");
		const loop = makeLoop();

		const frame = await loop.run1({
			id: "c1",
			name: "boundless_read",
			input: { target: "bound@MSI", path: "x" },
		});

		expect(loop.relayed).toEqual([{ callId: "c1", host: "msi" }]);
		expect(findToolResultByThreadAndCallId(db, "aux", "c1")?.content).toBe("relayed output");
		expect(frame.messages).toHaveLength(1);
	});

	it("sizes the relayed call's session-host wait from the call's own timeout (#278)", async () => {
		addParentSession("msi");
		const loop = makeLoop();

		await loop.run1({
			id: "c1",
			name: "boundless_bash",
			input: { target: "bound@MSI", command: "x", timeout: 600_000 },
		});
		await loop.run1({
			id: "c2",
			name: "boundless_read",
			input: { target: "bound@MSI", path: "x" },
		});

		expect(loop.sessionWaits).toEqual([600_000 + 30_000, 300_000]);
	});

	it("fails the call naming the live satellites when the target satellite is unknown (#547)", async () => {
		addParentSession("msi");
		const loop = makeLoop();

		await loop.run1({ id: "c1", name: "boundless_read", input: { target: "other@MSI" } });

		expect(loop.relayed).toEqual([]);
		const content = findToolResultByThreadAndCallId(db, "aux", "c1")?.content ?? "";
		expect(content).toContain("unknown satellite other@MSI");
		expect(content).toContain("bound@MSI");
	});

	it("still fails the call with a clear error when the parent has no session anywhere", async () => {
		const loop = makeLoop();

		await loop.run1({ id: "c1", name: "boundless_read", input: { target: "bound@MSI" } });

		expect(loop.relayed).toEqual([]);
		expect(findToolResultByThreadAndCallId(db, "aux", "c1")?.content).toContain(
			"live satellites: none",
		);
	});

	// #1006: the relayed path queues its result wake without the call's row, so a reused call ID
	// queues none. The aux loop resolves the call inline and never waits for that wake.
	it("keeps running after a relayed call that reuses an earlier call ID", async () => {
		addParentSession("msi");
		const loop = makeLoop();
		const call = { id: "c1", name: "boundless_read", input: { target: "bound@MSI", path: "x" } };

		const first = await loop.turn(call);
		const second = await loop.turn(call);

		for (const { decision, frame } of [first, second]) {
			expect(decision.action).toBe("retry");
			expect(frame.messages).toEqual([
				expect.objectContaining({ role: "tool_result", tool_use_id: "c1" }),
			]);
		}
		const rows = db
			.query("SELECT content FROM messages WHERE thread_id = 'aux' AND tool_name = 'c1'")
			.all();
		expect(rows).toEqual([{ content: "relayed output" }, { content: "relayed output" }]);
		// One wake row for both calls: the second enqueue was the no-op, and nothing waited on it.
		const wakes = db
			.query("SELECT claim_state FROM durable_work WHERE idempotency_key = 'tool-result:aux:c1'")
			.all();
		expect(wakes).toEqual([{ claim_state: "consumed" }]);
		expect(hasPending(db, "aux")).toBe(false);
	});
});

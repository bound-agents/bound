import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import {
	acknowledgeClientToolCall,
	applySchema,
	getClientToolCallStatus,
	insertRow,
	updateClaimedBy,
} from "@bound/core";
import type { LoopToolExecutionBatch, ParsedResponse } from "@bound/loop";
import { AuxAgentLoop, describeClientToolGiveUp } from "../aux-agent-loop";
import type { BoundPreparedFrame } from "../bound-agent-loop";
import { CLIENT_TOOL_TIMEOUT_MS, clientToolWaitMs } from "../client-tool-wait";
import { nameClientResults } from "./helpers";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

class WaitProbeLoop extends AuxAgentLoop {
	waitBudgetMs: number | null = null;
	abortNow(): void {
		this.aborted = true;
	}
	protected override resolveClientToolWaitMs(input: Record<string, unknown>): number {
		return this.waitBudgetMs ?? super.resolveClientToolWaitMs(input);
	}
	async runDeferred(call: { id: string; name: string; input: Record<string, unknown> }) {
		const frame = { messages: [] } as unknown as BoundPreparedFrame;
		const batch = {
			results: [],
			deferred: [{ toolCall: call }],
		} as unknown as LoopToolExecutionBatch;
		return this.afterToolPersistence({} as ParsedResponse, frame, batch);
	}
}

describe("aux client-tool wait budget (#278)", () => {
	it("derives the wait from the call's own timeout plus grace, or the default when it names none", () => {
		expect(clientToolWaitMs({})).toBe(CLIENT_TOOL_TIMEOUT_MS);
		// #413: a short timeout no longer inherits the 300s floor.
		expect(clientToolWaitMs({ timeout: 10_000 })).toBe(40_000);
		expect(clientToolWaitMs({ timeout: 60_000 })).toBe(90_000);
		expect(clientToolWaitMs({ timeout: 600_000 })).toBe(630_000);
		expect(clientToolWaitMs({ timeout: "600000" })).toBe(CLIENT_TOOL_TIMEOUT_MS);
	});

	it("names the real reason a call was given up on", () => {
		expect(
			describeClientToolGiveUp("boundless_bash", "timeout", 630_000, { timeout: 600_000 }),
		).toContain("exceeded its 600s timeout plus 30s grace with the session still connected");
		expect(describeClientToolGiveUp("boundless_bash", "dropped", 300_000, {})).toContain(
			"lost its client session",
		);
		expect(describeClientToolGiveUp("boundless_bash", "aborted", 300_000, {})).toContain(
			"aux loop was aborted",
		);
	});
});

describe("aux client-tool give-up arbitration (#278)", () => {
	let db: Database;
	let bus: EventEmitter;
	let cancels: Array<{ entryId: string; reason: string }>;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		nameClientResults(db);
		bus = new EventEmitter();
		cancels = [];
		bus.on("client_tool_call:cancel", (e: { entryId: string; reason: string }) => cancels.push(e));
		// The aux's satellite on this host (#547); calls target it by ref.
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, deleted, modified_at) VALUES ('sat', 'conn-1', 'aux-thread', 'site', 'bound@host', ?, 0, ?)",
			[now, now],
		);
	});

	afterEach(() => db.close());

	function makeLoop(): WaitProbeLoop {
		return new WaitProbeLoop(
			{ db, siteId: "site", hostName: "host", logger, eventBus: bus } as never,
			{} as never,
			{} as never,
			{ threadId: "aux-thread", userId: "user", connectionId: "conn-1" },
		);
	}

	function results(callId: string): Array<{ content: string; exit_code: number | null }> {
		return db
			.query(
				"SELECT content, exit_code FROM messages WHERE thread_id = 'aux-thread' AND role = 'tool_result' AND tool_name = ?",
			)
			.all(callId) as Array<{ content: string; exit_code: number | null }>;
	}

	function persistClientResult(callId: string, content: string): void {
		const now = new Date().toISOString();
		insertRow(
			db,
			"messages",
			{
				id: `res-${callId}`,
				thread_id: "aux-thread",
				role: "tool_result",
				content,
				model_id: null,
				tool_name: callId,
				created_at: now,
				modified_at: now,
				host_origin: "site",
				deleted: 0,
				exit_code: 0,
				metadata: null,
			},
			"site",
		);
	}

	it("expires the entry, writes exactly one reasoned result, and cancels the client on give-up", async () => {
		const loop = makeLoop();
		let entryId = "";
		bus.on("client_tool_call:created", (e: { entryId: string }) => {
			entryId = e.entryId;
			loop.abortNow();
		});

		await loop.runDeferred({
			id: "call-A",
			name: "boundless_bash",
			input: { target: "bound@host", timeout: 600_000 },
		});

		expect(getClientToolCallStatus(db, entryId)).toBe("expired");
		const rows = results("call-A");
		expect(rows).toHaveLength(1);
		expect(rows[0].content).toContain("aux loop was aborted");
		expect(cancels).toEqual([expect.objectContaining({ entryId, reason: "aborted" })]);
	});

	it("keeps the real result when the client returns before the give-up claims the entry", async () => {
		const loop = makeLoop();
		bus.on("client_tool_call:created", (e: { entryId: string }) => {
			// The WS handler persists and acks in one step; the abort lands in the
			// same tick, before the aux sees the result.
			persistClientResult("call-A", "real output");
			db.prepare(
				"UPDATE durable_work SET claim_state = 'consumed', consumed_at = ? WHERE id = ?",
			).run(new Date().toISOString(), e.entryId);
			loop.abortNow();
		});

		await loop.runDeferred({
			id: "call-A",
			name: "boundless_bash",
			input: { target: "bound@host" },
		});

		expect(results("call-A").map((r) => r.content)).toEqual(["real output"]);
		expect(cancels).toEqual([]);
	});

	it("reports a dropped session, not a timeout, when a reaper expires the entry without a result", async () => {
		const loop = makeLoop();
		bus.on("client_tool_call:created", (e: { entryId: string }) => {
			db.prepare(
				"UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, last_error = 'client_tool_call expired' WHERE id = ?",
			).run(new Date().toISOString(), e.entryId);
		});

		await loop.runDeferred({
			id: "call-A",
			name: "boundless_bash",
			input: { target: "bound@host" },
		});

		const rows = results("call-A");
		expect(rows).toHaveLength(1);
		expect(rows[0].content).toContain("lost its client session");
		expect(cancels).toEqual([]);
	});

	it("does not time out a call while it waits in the session's admission queue (#315)", async () => {
		const loop = makeLoop();
		loop.waitBudgetMs = 100;
		let entryId = "";
		bus.on(
			"client_tool_call:created",
			(e: { entryId: string; callId: string; threadId: string }) => {
				entryId = e.entryId;
				// The session host is at its cap: the call is held, not sent.
				bus.emit("client_tool_call:queued", { ...e, connectionId: "conn-1" });
			},
		);

		const run = loop.runDeferred({
			id: "call-Q",
			name: "boundless_bash",
			input: { target: "bound@host" },
		});
		// Queued three times longer than the whole wait budget.
		await new Promise((r) => setTimeout(r, 300));
		expect(getClientToolCallStatus(db, entryId)).toBe("pending");
		expect(results("call-Q")).toEqual([]);

		// Admitted: the budget starts now, and the result lands inside it.
		updateClaimedBy(db, entryId, "conn-1");
		bus.emit("client_tool_call:dispatched", {
			threadId: "aux-thread",
			callId: "call-Q",
			entryId,
			connectionId: "conn-1",
		});
		await new Promise((r) => setTimeout(r, 40));
		persistClientResult("call-Q", "real output");
		acknowledgeClientToolCall(db, entryId);
		bus.emit("message:created", { thread_id: "aux-thread" });
		await run;

		expect(results("call-Q").map((r) => r.content)).toEqual(["real output"]);
		expect(cancels).toEqual([]);
	});

	it("starts the timeout at dispatch for a call that was queued (#315)", async () => {
		const loop = makeLoop();
		loop.waitBudgetMs = 100;
		let entryId = "";
		bus.on(
			"client_tool_call:created",
			(e: { entryId: string; callId: string; threadId: string }) => {
				entryId = e.entryId;
				bus.emit("client_tool_call:queued", { ...e, connectionId: "conn-1" });
			},
		);

		const run = loop.runDeferred({
			id: "call-T",
			name: "boundless_bash",
			input: { target: "bound@host" },
		});
		await new Promise((r) => setTimeout(r, 250));
		const dispatchedAt = Date.now();
		updateClaimedBy(db, entryId, "conn-1");
		bus.emit("client_tool_call:dispatched", {
			threadId: "aux-thread",
			callId: "call-T",
			entryId,
			connectionId: "conn-1",
		});
		await run;

		expect(Date.now() - dispatchedAt).toBeGreaterThanOrEqual(90);
		expect(getClientToolCallStatus(db, entryId)).toBe("expired");
		const rows = results("call-T");
		expect(rows).toHaveLength(1);
		expect(rows[0].content).toContain("exceeded");
		expect(cancels).toEqual([expect.objectContaining({ entryId, reason: "timeout" })]);
	});
});

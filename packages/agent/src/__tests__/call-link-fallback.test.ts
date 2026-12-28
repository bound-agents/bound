import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, enqueueClientToolCall, findClientCallResult } from "@bound/core";
import type { Message } from "@bound/shared";
import { deltaRequiresColdReassembly } from "../agent-loop-utils";
import { annotateMessages } from "../annotation/annotate";

const CALL = "call_1";
const AT = "2026-12-27T00:00:00.000Z";

describe("a result that names no call (#1021)", () => {
	let db: Database;
	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted, exit_code) VALUES ('r', 't', 'tool_result', 'unnamed', ?, ?, ?, 'h', 0, 0)",
			[CALL, AT, AT],
		);
	});
	afterEach(() => db.close());
	const enqueue = () =>
		enqueueClientToolCall(db, "t", { call_id: CALL, tool_name: "read", arguments: {} }, "conn");

	it("answers a call that an older version queued", () => {
		const entry = enqueue();
		// An older version does not write this field.
		db.run(
			"UPDATE durable_work SET payload = json_remove(payload, '$.names_result') WHERE id = ?",
			[entry],
		);
		expect(findClientCallResult(db, "t", CALL, entry)?.content).toBe("unnamed");
	});

	it("does not answer a call that this version queued", () => {
		expect(findClientCallResult(db, "t", CALL, enqueue())).toBeNull();
	});
});

describe("a late result that names its call (#1021)", () => {
	const row = (id: string, role: Message["role"], answers?: string): Message => ({
		id,
		thread_id: "t",
		role,
		content:
			role === "tool_call"
				? JSON.stringify([{ type: "tool_use", id: CALL, name: "read", input: {} }])
				: id,
		model_id: null,
		tool_name: role === "tool_result" ? CALL : null,
		created_at: AT,
		modified_at: AT,
		host_origin: "h",
		deleted: 0,
		exit_code: null,
		metadata: answers ? JSON.stringify({ call_message: answers }) : null,
	});
	const cached = () =>
		annotateMessages({
			messages: [row("A", "tool_call"), row("synthetic-A-0", "tool_result")],
			nowMs: Date.parse(AT),
		});

	it("forces a cold rebuild when a newer call has reused the ID", () => {
		const delta = [row("B", "tool_call"), row("rA", "tool_result", "A")];
		expect(deltaRequiresColdReassembly(delta, cached())).toBe(true);
	});

	it("keeps the warm path when it answers the newer call", () => {
		const delta = [row("B", "tool_call"), row("rB", "tool_result", "B")];
		expect(deltaRequiresColdReassembly(delta, cached())).toBe(false);
	});
});

import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, type DispatchEntry } from "@bound/core";
import { type EventMap, TypedEventEmitter } from "@bound/shared";
import { injectNotificationMessage } from "../notification-injection";

function entry(payload: Record<string, unknown>): DispatchEntry {
	const now = new Date().toISOString();
	return {
		message_id: crypto.randomUUID(),
		thread_id: "thread-1",
		status: "processing",
		claimed_by: "host",
		event_type: "notification",
		event_payload: JSON.stringify(payload),
		created_at: now,
		modified_at: now,
	};
}

describe("injectNotificationMessage broadcast (#528)", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	let broadcasts: Array<EventMap["message:broadcast"]>;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		eventBus = new TypedEventEmitter();
		broadcasts = [];
		eventBus.on("message:broadcast", (event) => broadcasts.push(event));
	});

	afterEach(() => {
		db.close();
	});

	it("broadcasts the persisted notification row to live clients", () => {
		const id = injectNotificationMessage(
			db,
			"site",
			"host",
			"thread-1",
			entry({ type: "task_complete", task_name: "sync", result: "done" }),
			eventBus,
		);
		expect(id).not.toBeNull();
		expect(broadcasts).toHaveLength(1);
		expect(broadcasts[0]?.thread_id).toBe("thread-1");
		expect(broadcasts[0]?.message.id).toBe(id as string);
		expect(broadcasts[0]?.message.role).toBe("developer");
		expect(broadcasts[0]?.message.content).toBe(
			'[notification] Task "sync" completed. Result: done',
		);
	});

	it("broadcasts an MCP OAuth wake as readable text, not JSON", () => {
		injectNotificationMessage(
			db,
			"site",
			"host",
			"thread-1",
			entry({
				notification_id: "challenge-wake:c1:thread-1",
				role: "developer",
				event_type: "mcp_auth_resolution",
				text: 'Authorization for MCP server "gh" resolved (challenge c1).\nYou may re-issue it.',
				idempotency_key: "challenge-wake:c1:thread-1",
			}),
			eventBus,
		);
		expect(broadcasts[0]?.message.content).toBe(
			'[notification] Authorization for MCP server "gh" resolved (challenge c1).\nYou may re-issue it.',
		);
	});

	it("does not broadcast cache-warm pokes", () => {
		const id = injectNotificationMessage(
			db,
			"site",
			"host",
			"thread-1",
			entry({ type: "cache_warm_poke" }),
			eventBus,
		);
		expect(id).not.toBeNull();
		expect(broadcasts).toHaveLength(0);
	});

	it("persists without broadcasting when no event bus is given", () => {
		const id = injectNotificationMessage(
			db,
			"site",
			"host",
			"thread-1",
			entry({ type: "proactive", content: "hi" }),
		);
		expect(id).not.toBeNull();
		expect(broadcasts).toHaveLength(0);
	});
});

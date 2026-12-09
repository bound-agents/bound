import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow, softDelete } from "@bound/core";
import { BOUND_NAMESPACE, deterministicUUID } from "@bound/shared";
import type { ToolContext } from "../../types";
import { createNotifyTool } from "../notify";

describe("notify tool (background: true)", () => {
	let db: Database.Database;
	let ctx: ToolContext;
	let emittedEvents: Array<{ event: string; payload: unknown }>;

	function insertThread(id: string, userId: string): void {
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: userId,
				interface: "web",
				host_origin: "test-host",
				title: "Test Thread",
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			},
			ctx.siteId,
		);
	}

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		emittedEvents = [];

		ctx = {
			db,
			siteId: "test-site",
			eventBus: {
				on: () => {},
				off: () => {},
				emit: (event: string, payload: unknown) => {
					emittedEvents.push({ event, payload });
				},
				once: () => {},
			} as any,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
			},
			threadId: "current-thread",
		};
	});

	afterEach(() => {
		db.close();
	});

	it("enqueues notification for valid thread_id", async () => {
		const tool = createNotifyTool(ctx);
		const now = new Date().toISOString();

		insertRow(
			db,
			"threads",
			{
				id: "target-thread",
				user_id: deterministicUUID(BOUND_NAMESPACE, "test-user"),
				interface: "web",
				host_origin: "test-host",
				title: "Test Thread",
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			},
			ctx.siteId,
		);

		const result = await tool.execute({
			thread_id: "target-thread",
			message: "Hello",
			background: true,
		});

		expect(result).not.toContain("Error");
		expect(result).toContain("enqueued");

		expect(emittedEvents.length).toBe(1);
		expect(emittedEvents[0].event).toBe("notify:enqueued");
		expect(emittedEvents[0].payload).toEqual({ thread_id: "target-thread" });

		const queueEntry = db
			.prepare(
				"SELECT id FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? LIMIT 1",
			)
			.get("target-thread") as { message_id: string } | null;
		expect(queueEntry).not.toBeNull();
	});

	it("allows notifications between threads owned by the same user", async () => {
		const userId = deterministicUUID(BOUND_NAMESPACE, "same-user");
		insertThread("current-thread", userId);
		insertThread("same-user-target", userId);

		const result = await createNotifyTool(ctx).execute({
			thread_id: "same-user-target",
			message: "Hello",
			background: true,
		});

		expect(result).toContain("enqueued");
		expect(emittedEvents).toHaveLength(1);
	});

	it("blocks notifications to a thread owned by another user", async () => {
		insertThread("current-thread", deterministicUUID(BOUND_NAMESPACE, "caller-user"));
		insertThread("other-user-target", deterministicUUID(BOUND_NAMESPACE, "other-user"));

		const result = await createNotifyTool(ctx).execute({
			thread_id: "other-user-target",
			message: "Hello",
			background: true,
		});

		expect(result).toContain("Error");
		expect(result).toContain("different user");
		expect(emittedEvents).toHaveLength(0);
		expect(
			db
				.query(
					"SELECT id FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
				)
				.get("other-user-target"),
		).toBeNull();
	});

	it("allows notifications when either thread has no ownership", async () => {
		insertThread("current-thread", "");
		insertThread("unowned-target", deterministicUUID(BOUND_NAMESPACE, "target-user"));

		const result = await createNotifyTool(ctx).execute({
			thread_id: "unowned-target",
			message: "Hello",
			background: true,
		});

		expect(result).toContain("enqueued");
		expect(emittedEvents).toHaveLength(1);
	});

	it("returns error when thread_id is missing", async () => {
		const tool = createNotifyTool(ctx);

		const result = await tool.execute({
			message: "Hello",
			background: true,
		} as any);

		expect(result).toContain("Error");
		expect(emittedEvents.length).toBe(0);
	});

	it("returns error for non-existent thread", async () => {
		const tool = createNotifyTool(ctx);

		const result = await tool.execute({
			thread_id: "nonexistent",
			message: "Hello",
			background: true,
		});

		expect(result).toContain("Error");
		expect(emittedEvents.length).toBe(0);
	});

	it("returns error for soft-deleted thread", async () => {
		const tool = createNotifyTool(ctx);
		const now = new Date().toISOString();

		insertRow(
			db,
			"threads",
			{
				id: "deleted-thread",
				user_id: deterministicUUID(BOUND_NAMESPACE, "test-user"),
				interface: "web",
				host_origin: "test-host",
				title: "Deleted Thread",
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			},
			ctx.siteId,
		);

		softDelete(db, "threads", "deleted-thread", ctx.siteId);

		const result = await tool.execute({
			thread_id: "deleted-thread",
			message: "Hello",
			background: true,
		});

		expect(result).toContain("Error");
		expect(emittedEvents.length).toBe(0);
	});

	it("returns error for self-notify (thread_id matches current thread)", async () => {
		const tool = createNotifyTool(ctx);
		const now = new Date().toISOString();

		insertRow(
			db,
			"threads",
			{
				id: "current-thread",
				user_id: deterministicUUID(BOUND_NAMESPACE, "test-user"),
				interface: "web",
				host_origin: "test-host",
				title: "Current Thread",
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			},
			ctx.siteId,
		);

		const result = await tool.execute({
			thread_id: "current-thread",
			message: "Hello",
			background: true,
		});

		expect(result).toContain("Error");
		expect(result.toLowerCase()).toContain("current thread");
		expect(emittedEvents.length).toBe(0);
	});

	it("returns error for empty or whitespace-only message", async () => {
		const tool = createNotifyTool(ctx);
		const now = new Date().toISOString();

		insertRow(
			db,
			"threads",
			{
				id: "target-thread",
				user_id: deterministicUUID(BOUND_NAMESPACE, "test-user"),
				interface: "web",
				host_origin: "test-host",
				title: "Test Thread",
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			},
			ctx.siteId,
		);

		const result = await tool.execute({
			thread_id: "target-thread",
			message: "   ",
		});

		expect(result).toContain("Error");
		expect(result).toContain("message");
		expect(emittedEvents.length).toBe(0);
	});

	it("exposes background and timeout parameters on one notify tool", () => {
		const def = createNotifyTool(ctx).toolDefinition.function;
		expect(def.name).toBe("notify");
		const props = (def.parameters as { properties: Record<string, unknown> }).properties;
		expect(Object.keys(props).sort()).toEqual(["background", "message", "thread_id", "timeout"]);
	});

	it("background: true enqueues an uncorrelated proactive wakeup and returns without polling", async () => {
		insertThread("bg-target", deterministicUUID(BOUND_NAMESPACE, "test-user"));
		const started = Date.now();
		const result = await createNotifyTool(ctx).execute({
			thread_id: "bg-target",
			message: "  ping  ",
			background: true,
			timeout: 60_000,
		});
		expect(Date.now() - started).toBeLessThan(1000);
		expect(result).toBe("Notification enqueued for thread bg-target.");
		const row = db
			.query(
				"SELECT payload FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
			)
			.get("bg-target") as { payload: string };
		const eventPayload = JSON.parse(JSON.parse(row.payload).event_payload);
		expect(eventPayload.type).toBe("proactive");
		expect(eventPayload.content).toBe("ping");
		expect(eventPayload.correlation_id).toBeUndefined();
	});

	it("defaults to synchronous mode: correlated wakeup, waits for the reply", async () => {
		insertThread("sync-target", deterministicUUID(BOUND_NAMESPACE, "test-user"));
		const result = await createNotifyTool(ctx).execute({
			thread_id: "sync-target",
			message: "status?",
			timeout: 30,
		});
		expect(result).toContain("timed out after 30ms");
		const row = db
			.query(
				"SELECT payload FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
			)
			.get("sync-target") as { payload: string };
		const eventPayload = JSON.parse(JSON.parse(row.payload).event_payload);
		expect(eventPayload.type).toBe("introspect");
		expect(typeof eventPayload.correlation_id).toBe("string");
	});

	describe("client-session warning (#96)", () => {
		function insertThread(id: string, threadInterface: string): void {
			const now = new Date().toISOString();
			insertRow(
				db,
				"threads",
				{
					id,
					user_id: deterministicUUID(BOUND_NAMESPACE, "test-user"),
					interface: threadInterface,
					host_origin: "test-host",
					created_at: now,
					last_message_at: now,
					modified_at: now,
					deleted: 0,
				},
				ctx.siteId,
			);
		}

		it("warns when notifying a boundless thread with no live session", async () => {
			insertThread("bl-thread", "boundless");
			const tool = createNotifyTool(ctx);
			const result = await tool.execute({
				thread_id: "bl-thread",
				message: "hi",
				background: true,
			});
			expect(result).toContain("enqueued");
			expect(result).toContain("no live boundless session");
		});

		it("does not warn when notifying a non-client (web) thread", async () => {
			insertThread("web-thread", "web");
			const tool = createNotifyTool(ctx);
			const result = await tool.execute({
				thread_id: "web-thread",
				message: "hi",
				background: true,
			});
			expect(result).toContain("enqueued");
			expect(result).not.toContain("no live boundless session");
		});

		it("does not warn when the boundless thread has a live local session", async () => {
			insertThread("bl-live", "boundless");
			const now = new Date().toISOString();
			insertRow(
				db,
				"hosts",
				{
					site_id: ctx.siteId,
					host_name: ctx.siteId,
					sync_url: null,
					online_at: now,
					modified_at: now,
					deleted: 0,
				},
				ctx.siteId,
			);
			insertRow(
				db,
				"client_sessions",
				{
					id: "conn::bl-live",
					connection_id: "conn",
					thread_id: "bl-live",
					site_id: ctx.siteId,
					created_at: now,
					deleted: 0,
					modified_at: now,
				},
				ctx.siteId,
			);
			const tool = createNotifyTool(ctx);
			const result = await tool.execute({ thread_id: "bl-live", message: "hi", background: true });
			expect(result).toContain("enqueued");
			expect(result).not.toContain("no live boundless session");
		});
	});
});

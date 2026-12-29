import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import type { ToolContext } from "../../types";
import { createArchiveTool } from "../archive";

describe("archive tool", () => {
	let db: Database.Database;
	let ctx: ToolContext;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);

		ctx = {
			db,
			siteId: "test-site",
			// The calling thread is system-owned, as for a heartbeat (seeded below),
			// on a host whose operator is user-1, the owner of the seeded threads.
			threadId: "system-caller",
			operatorUserId: "user-1",
			eventBus: {
				on: () => {},
				off: () => {},
				emit: () => {},
				once: () => {},
			} as any,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
			},
		};
		const seededAt = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: "system-caller",
				user_id: "system",
				interface: "scheduler",
				host_origin: "test-host",
				created_at: seededAt,
				last_message_at: seededAt,
				modified_at: seededAt,
				deleted: 0,
			},
			"test-site",
		);
	});

	afterEach(() => {
		db.close();
	});

	it("archives a specific thread", async () => {
		const tool = createArchiveTool(ctx);
		const now = new Date().toISOString();

		// Create a thread
		insertRow(
			db,
			"threads",
			{
				id: "thread-1",
				user_id: "user-1",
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
			thread_id: "thread-1",
		});

		expect(result).not.toContain("Error");
		expect(result).toContain("archived");

		// Verify thread is soft-deleted
		const row = db.prepare("SELECT deleted FROM threads WHERE id = ?").get("thread-1") as any;
		expect(row.deleted).toBe(1);
	});

	it("returns error when thread not found", async () => {
		const tool = createArchiveTool(ctx);

		const result = await tool.execute({
			thread_id: "nonexistent",
		});

		expect(result).toContain("Error");
		expect(result).toContain("not found");
	});

	it("archives threads older than time offset", async () => {
		const tool = createArchiveTool(ctx);

		// Create old thread (30 days ago)
		const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
		insertRow(
			db,
			"threads",
			{
				id: "old-thread",
				user_id: "user-1",
				interface: "web",
				host_origin: "test-host",
				title: "Old Thread",
				created_at: thirtyDaysAgo,
				last_message_at: thirtyDaysAgo,
				modified_at: thirtyDaysAgo,
				deleted: 0,
			},
			ctx.siteId,
		);

		// Create recent thread
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: "new-thread",
				user_id: "user-1",
				interface: "web",
				host_origin: "test-host",
				title: "New Thread",
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			},
			ctx.siteId,
		);

		const result = await tool.execute({
			older_than: "7d",
		});

		expect(result).not.toContain("Error");
		expect(result.toLowerCase()).toContain("archived");
		expect(result).toContain("1");

		// Verify only old thread is archived
		const oldRow = db.prepare("SELECT deleted FROM threads WHERE id = ?").get("old-thread") as any;
		expect(oldRow.deleted).toBe(1);

		const newRow = db.prepare("SELECT deleted FROM threads WHERE id = ?").get("new-thread") as any;
		expect(newRow.deleted).toBe(0);
	});

	it("handles week offset", async () => {
		const tool = createArchiveTool(ctx);

		// Create old thread (3 weeks ago)
		const threeWeeksAgo = new Date(Date.now() - 3 * 7 * 24 * 60 * 60 * 1000).toISOString();
		insertRow(
			db,
			"threads",
			{
				id: "old-thread",
				user_id: "user-1",
				interface: "web",
				host_origin: "test-host",
				title: "Old Thread",
				created_at: threeWeeksAgo,
				last_message_at: threeWeeksAgo,
				modified_at: threeWeeksAgo,
				deleted: 0,
			},
			ctx.siteId,
		);

		const result = await tool.execute({
			older_than: "2w",
		});

		expect(result).not.toContain("Error");
		expect(result).toContain("1");
	});

	it("handles month offset", async () => {
		const tool = createArchiveTool(ctx);

		// Create old thread (3 months ago)
		const threeMonthsAgo = new Date(Date.now() - 3 * 30 * 24 * 60 * 60 * 1000).toISOString();
		insertRow(
			db,
			"threads",
			{
				id: "old-thread",
				user_id: "user-1",
				interface: "web",
				host_origin: "test-host",
				title: "Old Thread",
				created_at: threeMonthsAgo,
				last_message_at: threeMonthsAgo,
				modified_at: threeMonthsAgo,
				deleted: 0,
			},
			ctx.siteId,
		);

		const result = await tool.execute({
			older_than: "2m",
		});

		expect(result).not.toContain("Error");
		expect(result).toContain("1");
	});

	it("errors when neither param provided", async () => {
		const tool = createArchiveTool(ctx);

		const result = await tool.execute({});

		expect(result).toContain("Error");
		expect(result.toLowerCase()).toContain("must specify");
	});

	it("returns no matches message when no threads match", async () => {
		const tool = createArchiveTool(ctx);

		// Create recent thread
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: "new-thread",
				user_id: "user-1",
				interface: "web",
				host_origin: "test-host",
				title: "New Thread",
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			},
			ctx.siteId,
		);

		const result = await tool.execute({
			older_than: "1d",
		});

		expect(result).not.toContain("Error");
		expect(result).toContain("No threads matched");
	});

	describe("live binding and active task guards", () => {
		const thirtyDaysAgo = () => new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

		function seedThread(id: string, lastMessageAt: string, iface = "web") {
			insertRow(
				db,
				"threads",
				{
					id,
					user_id: "user-1",
					interface: iface,
					host_origin: "test-host",
					title: id,
					created_at: lastMessageAt,
					last_message_at: lastMessageAt,
					modified_at: lastMessageAt,
					deleted: 0,
				},
				ctx.siteId,
			);
		}

		function seedTask(
			id: string,
			threadId: string,
			opts: { type?: string; status?: string; trigger_spec?: string } = {},
		) {
			const ts = thirtyDaysAgo();
			insertRow(
				db,
				"tasks",
				{
					id,
					type: opts.type ?? "event",
					status: opts.status ?? "pending",
					trigger_spec: opts.trigger_spec ?? `trigger:${id}`,
					payload: null,
					created_at: ts,
					created_by: ctx.siteId,
					thread_id: threadId,
					origin_thread_id: null,
					claimed_by: null,
					claimed_at: null,
					lease_id: null,
					next_run_at: null,
					last_run_at: null,
					run_count: 0,
					max_runs: null,
					requires: null,
					model_hint: null,
					no_history: 0,
					inject_mode: "results",
					depends_on: null,
					require_success: 0,
					alert_threshold: 3,
					consecutive_failures: 0,
					event_depth: 0,
					no_quiescence: 0,
					allow_fallback: 0,
					heartbeat_at: null,
					result: null,
					error: null,
					system_prompt_addition: null,
					modified_at: ts,
					deleted: 0,
				},
				ctx.siteId,
			);
		}

		it("refuses explicit archive of a connector-bound thread", async () => {
			const tool = createArchiveTool(ctx);
			const old = thirtyDaysAgo();
			seedThread("t-discord", old, "platform");
			seedTask("task-discord", "t-discord", { status: "pending" });
			insertRow(
				db,
				"connector_handles",
				{
					id: "h-discord",
					server_name: "discord",
					event_name: "message.received",
					event_args: '{"channel_id":"123"}',
					delivery_mode: "push",
					cursor: null,
					task_id: "task-discord",
					created_at: old,
					modified_at: old,
					deleted: 0,
				},
				ctx.siteId,
			);

			const result = await tool.execute({ thread_id: "t-discord" });
			expect(result).toContain("Error: Cannot archive thread t-discord");
			expect(result).toContain("connector 'discord:message.received'");
			const row = db.prepare("SELECT deleted FROM threads WHERE id = ?").get("t-discord") as {
				deleted: number;
			};
			expect(row.deleted).toBe(0);
		});

		it("refuses explicit archive of a webhook-bound thread", async () => {
			const tool = createArchiveTool(ctx);
			const old = thirtyDaysAgo();
			seedThread("t-wh", old, "webhook");
			insertRow(
				db,
				"webhooks",
				{
					id: "wh-1",
					name: "bound",
					secret: "s",
					signature_format: "github",
					description: null,
					task_id: "task-wh",
					thread_id: "t-wh",
					created_at: old,
					modified_at: old,
					deleted: 0,
				},
				ctx.siteId,
			);

			const result = await tool.execute({ thread_id: "t-wh" });
			expect(result).toContain("Error: Cannot archive thread t-wh");
			expect(result).toContain("webhook 'bound'");
		});

		it("refuses explicit archive of an RSS-bound thread", async () => {
			const tool = createArchiveTool(ctx);
			const old = thirtyDaysAgo();
			seedThread("t-rss", old, "rss");
			insertRow(
				db,
				"rss_feeds",
				{
					id: "rss-1",
					name: "vket-bsky",
					url: "https://example.com/rss",
					description: null,
					poll_interval_seconds: 86400,
					seen_guids: null,
					task_id: "task-rss",
					thread_id: "t-rss",
					created_at: old,
					modified_at: old,
					deleted: 0,
				},
				ctx.siteId,
			);

			const result = await tool.execute({ thread_id: "t-rss" });
			expect(result).toContain("Error: Cannot archive thread t-rss");
			expect(result).toContain("RSS feed 'vket-bsky'");
		});

		it("refuses explicit archive of a thread with an active task, but allows completed tasks", async () => {
			const tool = createArchiveTool(ctx);
			const old = thirtyDaysAgo();
			seedThread("t-active", old, "scheduler");
			seedTask("task-active", "t-active", { type: "cron", status: "pending" });

			const blocked = await tool.execute({ thread_id: "t-active" });
			expect(blocked).toContain("Error: Cannot archive thread t-active");
			expect(blocked).toContain("active task 'cron:task-active'");

			seedThread("t-done", old, "scheduler");
			seedTask("task-done", "t-done", { type: "deferred", status: "completed" });
			const allowed = await tool.execute({ thread_id: "t-done" });
			expect(allowed).toBe("Thread archived: t-done");
		});

		it("skips bound and active-task threads during older_than sweeps", async () => {
			const tool = createArchiveTool(ctx);
			const old = thirtyDaysAgo();

			seedThread("t-plain-old", old, "web");
			seedThread("t-discord-old", old, "platform");
			seedTask("task-discord-old", "t-discord-old", { status: "pending" });
			insertRow(
				db,
				"connector_handles",
				{
					id: "h-discord-old",
					server_name: "discord",
					event_name: "message.received",
					event_args: '{"channel_id":"456"}',
					delivery_mode: "push",
					cursor: null,
					task_id: "task-discord-old",
					created_at: old,
					modified_at: old,
					deleted: 0,
				},
				ctx.siteId,
			);

			seedThread("t-wh-old", old, "webhook");
			insertRow(
				db,
				"webhooks",
				{
					id: "wh-old",
					name: "bound",
					secret: "s",
					signature_format: "github",
					description: null,
					task_id: "task-wh-old",
					thread_id: "t-wh-old",
					created_at: old,
					modified_at: old,
					deleted: 0,
				},
				ctx.siteId,
			);

			const result = await tool.execute({ older_than: "7d" });
			expect(result).toBe(
				"Archived 1 thread(s) (2 skipped — bound to a live connector, webhook, RSS feed, or active task)",
			);

			const plain = db.prepare("SELECT deleted FROM threads WHERE id = ?").get("t-plain-old") as {
				deleted: number;
			};
			const discord = db
				.prepare("SELECT deleted FROM threads WHERE id = ?")
				.get("t-discord-old") as { deleted: number };
			const webhook = db.prepare("SELECT deleted FROM threads WHERE id = ?").get("t-wh-old") as {
				deleted: number;
			};
			expect(plain.deleted).toBe(1);
			expect(discord.deleted).toBe(0);
			expect(webhook.deleted).toBe(0);
		});

		it("reports when all older_than matches are skipped", async () => {
			const tool = createArchiveTool(ctx);
			const old = thirtyDaysAgo();
			seedThread("t-only-rss", old, "rss");
			insertRow(
				db,
				"rss_feeds",
				{
					id: "rss-only",
					name: "feed",
					url: "https://example.com/rss",
					description: null,
					poll_interval_seconds: 3600,
					seen_guids: null,
					task_id: "task-rss-only",
					thread_id: "t-only-rss",
					created_at: old,
					modified_at: old,
					deleted: 0,
				},
				ctx.siteId,
			);

			const result = await tool.execute({ older_than: "7d" });
			expect(result).toBe(
				"No archivable threads matched the criteria (1 skipped — bound to a live connector, webhook, RSS feed, or active task)",
			);
		});
	});

	describe("ownership (#891)", () => {
		const old = () => new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
		function thread(id: string, userId: string, at = old()) {
			insertRow(
				db,
				"threads",
				{
					id,
					user_id: userId,
					interface: "web",
					host_origin: "test-host",
					title: id,
					created_at: at,
					last_message_at: at,
					modified_at: at,
					deleted: 0,
				},
				ctx.siteId,
			);
		}
		const deleted = (id: string) =>
			(db.prepare("SELECT deleted FROM threads WHERE id = ?").get(id) as { deleted: number })
				.deleted;
		const as = (threadId: string) =>
			createArchiveTool({ ...ctx, threadId, operatorUserId: "user-op" });

		beforeEach(() => {
			const now = new Date().toISOString();
			thread("alice-caller", "user-alice", now);
			thread("bob-caller", "user-bob", now);
			thread("op-caller", "user-op", now);
			thread("alice-old", "user-alice");
			thread("bob-old", "user-bob");
			thread("system-old", "system");
		});

		it("answers another user's thread exactly like a missing one and keeps it", async () => {
			const foreign = await as("bob-caller").execute({ thread_id: "alice-old" });
			const missing = await as("bob-caller").execute({ thread_id: "nope" });
			expect(foreign).toBe("Error: Thread not found: alice-old");
			expect(missing).toBe("Error: Thread not found: nope");
			expect(deleted("alice-old")).toBe(0);
		});

		it("never names another user's blocking task", async () => {
			const ts = old();
			insertRow(
				db,
				"tasks",
				{
					id: "task-alice",
					type: "cron",
					status: "pending",
					trigger_spec: "{}",
					created_at: ts,
					thread_id: "alice-old",
					owner_user_id: "user-alice",
					run_count: 0,
					no_history: 0,
					require_success: 0,
					alert_threshold: 3,
					consecutive_failures: 0,
					event_depth: 0,
					no_quiescence: 0,
					allow_fallback: 0,
					modified_at: ts,
					deleted: 0,
				},
				ctx.siteId,
			);
			const out = await as("bob-caller").execute({ thread_id: "alice-old" });
			expect(out).toBe("Error: Thread not found: alice-old");
			expect(out).not.toContain("task-alice");
		});

		it("lets a user archive their own thread and sweeps only their own", async () => {
			const out = await as("alice-caller").execute({ older_than: "7d" });
			expect(out).toBe("Archived 1 thread(s)");
			expect(deleted("alice-old")).toBe(1);
			expect(deleted("bob-old")).toBe(0);
			expect(deleted("system-old")).toBe(0);
		});

		it("lets the operator archive system and own threads but not another user's", async () => {
			const out = await as("op-caller").execute({ older_than: "7d" });
			expect(out).toBe("Archived 1 thread(s)");
			expect(deleted("system-old")).toBe(1);
			expect(deleted("alice-old")).toBe(0);
			expect(deleted("bob-old")).toBe(0);
		});
	});
});

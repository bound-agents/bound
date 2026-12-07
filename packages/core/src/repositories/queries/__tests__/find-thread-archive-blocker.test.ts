import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ConnectorHandleRow, RssFeed, Task, Webhook } from "@bound/shared";
import { createCoreTestDb } from "../../../__tests__/test-database";
import { insertRow, softDelete } from "../../../index";
import { findThreadArchiveBlocker } from "../find-thread-archive-blocker";

const SITE_ID = "site-test";
const TS = "2026-01-01T00:00:00.000Z";

function seedWebhook(
	db: Database,
	overrides: Partial<Webhook> & { id: string; name: string; thread_id: string },
): void {
	const base: Webhook = {
		id: overrides.id,
		name: overrides.name,
		secret: "shhh",
		signature_format: "github",
		description: null,
		task_id: overrides.task_id ?? "task-wh",
		thread_id: overrides.thread_id,
		created_at: TS,
		deleted: 0,
		modified_at: TS,
		...overrides,
	};
	insertRow(db, "webhooks", base, SITE_ID);
}

function seedRssFeed(
	db: Database,
	overrides: Partial<RssFeed> & { id: string; name: string; thread_id: string },
): void {
	const base: RssFeed = {
		id: overrides.id,
		name: overrides.name,
		url: "https://example.com/feed.xml",
		description: null,
		poll_interval_seconds: 3600,
		seen_guids: null,
		task_id: overrides.task_id ?? "task-rss",
		thread_id: overrides.thread_id,
		created_at: TS,
		deleted: 0,
		modified_at: TS,
		...overrides,
	};
	insertRow(db, "rss_feeds", base, SITE_ID);
}

function seedHandle(db: Database, overrides: Partial<ConnectorHandleRow> & { id: string }): void {
	const row: ConnectorHandleRow = {
		id: overrides.id,
		server_name: overrides.server_name ?? "discord",
		event_name: overrides.event_name ?? "message.received",
		event_args: overrides.event_args ?? "{}",
		delivery_mode: overrides.delivery_mode ?? "push",
		cursor: overrides.cursor ?? null,
		task_id: overrides.task_id ?? null,
		created_at: TS,
		deleted: overrides.deleted ?? 0,
		modified_at: TS,
	};
	insertRow(db, "connector_handles", row, SITE_ID);
}

function seedTask(
	db: Database,
	overrides: Partial<Task> & { id: string; thread_id: string | null },
): void {
	const base: Task = {
		id: overrides.id,
		type: overrides.type ?? "event",
		status: overrides.status ?? "pending",
		trigger_spec: overrides.trigger_spec ?? "test:trigger",
		payload: null,
		created_at: TS,
		created_by: SITE_ID,
		thread_id: overrides.thread_id,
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
		modified_at: TS,
		deleted: 0,
		...overrides,
	};
	insertRow(db, "tasks", base, SITE_ID);
}

describe("findThreadArchiveBlocker", () => {
	let db: Database;

	beforeEach(() => {
		db = createCoreTestDb({ metrics: true });
	});

	afterEach(() => {
		db.close();
	});

	it("returns null when no binding or active task references the thread", () => {
		expect(findThreadArchiveBlocker(db, "thread-free")).toBeNull();
	});

	it("blocks on a live webhook", () => {
		seedWebhook(db, { id: "wh-1", name: "bound", thread_id: "t-wh" });
		expect(findThreadArchiveBlocker(db, "t-wh")).toEqual({
			kind: "webhook",
			label: "bound",
		});
	});

	it("blocks on a live RSS feed", () => {
		seedRssFeed(db, { id: "rss-1", name: "vket-bsky", thread_id: "t-rss" });
		expect(findThreadArchiveBlocker(db, "t-rss")).toEqual({
			kind: "rss",
			label: "vket-bsky",
		});
	});

	it("blocks on a live connector handle even when its backing task is failed", () => {
		seedTask(db, { id: "task-conn", thread_id: "t-conn", status: "failed" });
		seedHandle(db, {
			id: "h-1",
			server_name: "discord",
			event_name: "message.received",
			task_id: "task-conn",
		});
		expect(findThreadArchiveBlocker(db, "t-conn")).toEqual({
			kind: "connector",
			label: "discord:message.received",
		});
	});

	it("prefers binding blockers over the generic active-task blocker", () => {
		seedTask(db, { id: "task-conn2", thread_id: "t-conn2", status: "pending" });
		seedHandle(db, {
			id: "h-2",
			server_name: "discord",
			event_name: "interaction.received",
			task_id: "task-conn2",
		});
		expect(findThreadArchiveBlocker(db, "t-conn2")).toEqual({
			kind: "connector",
			label: "discord:interaction.received",
		});
	});

	it("blocks on a live pending, claimed, or running task", () => {
		for (const status of ["pending", "claimed", "running"] as const) {
			const threadId = `t-${status}`;
			seedTask(db, { id: `task-${status}`, type: "cron", thread_id: threadId, status });
			expect(findThreadArchiveBlocker(db, threadId)).toEqual({
				kind: "task",
				label: `cron:task-${status}`,
			});
		}
	});

	it("allows archiving when only terminal tasks reference the thread", () => {
		for (const status of ["completed", "failed", "cancelled"] as const) {
			const threadId = `t-${status}`;
			seedTask(db, { id: `task-${status}`, type: "deferred", thread_id: threadId, status });
			expect(findThreadArchiveBlocker(db, threadId)).toBeNull();
		}
	});

	it("ignores soft-deleted webhooks, RSS feeds, connector handles, and tasks", () => {
		seedWebhook(db, { id: "wh-dead", name: "gone", thread_id: "t-dead-wh" });
		softDelete(db, "webhooks", "wh-dead", SITE_ID);
		expect(findThreadArchiveBlocker(db, "t-dead-wh")).toBeNull();

		seedRssFeed(db, { id: "rss-dead", name: "gone-rss", thread_id: "t-dead-rss" });
		softDelete(db, "rss_feeds", "rss-dead", SITE_ID);
		expect(findThreadArchiveBlocker(db, "t-dead-rss")).toBeNull();

		seedTask(db, { id: "task-dead-conn", thread_id: "t-dead-conn", status: "cancelled" });
		seedHandle(db, { id: "h-dead", task_id: "task-dead-conn" });
		softDelete(db, "connector_handles", "h-dead", SITE_ID);
		expect(findThreadArchiveBlocker(db, "t-dead-conn")).toBeNull();

		seedTask(db, { id: "task-deleted", thread_id: "t-deleted-task", status: "pending" });
		softDelete(db, "tasks", "task-deleted", SITE_ID);
		expect(findThreadArchiveBlocker(db, "t-deleted-task")).toBeNull();
	});
});

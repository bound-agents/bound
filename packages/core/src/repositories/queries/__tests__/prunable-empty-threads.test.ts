import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Check, ClientSession, Message, RssFeed, Task, Thread, Webhook } from "@bound/shared";
import { createCoreTestDb } from "../../../__tests__/test-database";
import { insertRow, softDelete } from "../../../index";
import { listPrunableEmptyThreadIds } from "../prunable-empty-threads";

const SITE_ID = "site-test";
const OLD = "2026-01-01T00:00:00.000Z";
const CUTOFF = "2026-01-02T00:00:00.000Z";
const RECENT = "2026-01-03T00:00:00.000Z";

function seedThread(db: Database, id: string, overrides: Partial<Thread> = {}): void {
	const row = {
		id,
		user_id: "user",
		interface: "web",
		host_origin: "host",
		color: 0,
		title: null,
		summary: null,
		summary_through: null,
		summary_model_id: null,
		extracted_through: null,
		created_at: OLD,
		last_message_at: OLD,
		modified_at: OLD,
		deleted: 0,
		...overrides,
	} as Thread;
	insertRow(db, "threads", row, SITE_ID);
}

function seedMessage(db: Database, threadId: string): void {
	const row: Message = {
		id: `msg-${threadId}`,
		thread_id: threadId,
		role: "user",
		content: "hi",
		model_id: null,
		tool_name: null,
		created_at: OLD,
		modified_at: OLD,
		host_origin: "host",
		deleted: 0,
	} as Message;
	insertRow(db, "messages", row, SITE_ID);
}

function seedTask(db: Database, id: string, threadId: string): void {
	const row = {
		id,
		type: "cron",
		status: "completed",
		trigger_spec: "{}",
		payload: null,
		created_at: OLD,
		created_by: null,
		thread_id: threadId,
		modified_at: OLD,
		deleted: 0,
	} as unknown as Task;
	insertRow(db, "tasks", row, SITE_ID);
}

function seedWebhook(db: Database, id: string, threadId: string): void {
	const row: Webhook = {
		id,
		name: id,
		secret: "s",
		signature_format: "github",
		description: null,
		task_id: "task-x",
		thread_id: threadId,
		created_at: OLD,
		deleted: 0,
		modified_at: OLD,
	};
	insertRow(db, "webhooks", row, SITE_ID);
}

function seedRssFeed(db: Database, id: string, threadId: string): void {
	const row: RssFeed = {
		id,
		name: id,
		url: "https://example.com/feed.xml",
		description: null,
		poll_interval_seconds: 3600,
		seen_guids: null,
		task_id: "task-x",
		thread_id: threadId,
		created_at: OLD,
		deleted: 0,
		modified_at: OLD,
	};
	insertRow(db, "rss_feeds", row, SITE_ID);
}

function seedCheck(db: Database, id: string, threadId: string): void {
	const row = {
		id,
		name: id,
		description: null,
		command: "true",
		interval_seconds: 300,
		timeout_seconds: 60,
		trigger_mode: "on_nonzero",
		last_output_hash: null,
		last_run_at: null,
		last_exit_code: null,
		last_error: null,
		last_fired_at: null,
		task_id: "task-x",
		thread_id: threadId,
		created_at: OLD,
		deleted: 0,
		modified_at: OLD,
		paused: 0,
	} as unknown as Check;
	insertRow(db, "checks", row, SITE_ID);
}

function seedSession(db: Database, id: string, threadId: string): void {
	const row = {
		id,
		connection_id: `${id}-conn`,
		thread_id: threadId,
		site_id: SITE_ID,
		created_at: OLD,
		deleted: 0,
		modified_at: OLD,
	} as ClientSession;
	insertRow(db, "client_sessions", row, SITE_ID);
}

function ids(db: Database, limit = 100): string[] {
	return listPrunableEmptyThreadIds(db, CUTOFF, limit, "host").map((r) => r.id);
}

describe("listPrunableEmptyThreadIds", () => {
	let db: Database;

	beforeEach(() => {
		db = createCoreTestDb();
	});

	afterEach(() => {
		db.close();
	});

	it("returns old live empty threads", () => {
		seedThread(db, "empty");
		expect(ids(db)).toEqual(["empty"]);
	});

	it("only returns threads originated on the given host (#550)", () => {
		// A peer-originated thread can look empty here only because its messages
		// have not replicated yet; it is never this host's to prune.
		seedThread(db, "local-empty");
		seedThread(db, "remote-empty", { host_origin: "peer" });
		expect(ids(db)).toEqual(["local-empty"]);
		expect(listPrunableEmptyThreadIds(db, CUTOFF, 100, "peer").map((r) => r.id)).toEqual([
			"remote-empty",
		]);
	});

	it("skips threads that have any message, including soft-deleted ones", () => {
		seedThread(db, "with-msg");
		seedMessage(db, "with-msg");
		seedThread(db, "with-deleted-msg");
		seedMessage(db, "with-deleted-msg");
		softDelete(db, "messages", "msg-with-deleted-msg", SITE_ID);
		expect(ids(db)).toEqual([]);
	});

	it("skips already-deleted threads", () => {
		seedThread(db, "gone", { deleted: 1 });
		expect(ids(db)).toEqual([]);
	});

	it("requires both created_at and modified_at to precede the cutoff", () => {
		seedThread(db, "recent-created", { created_at: RECENT, modified_at: OLD });
		seedThread(db, "recent-modified", { created_at: OLD, modified_at: RECENT });
		seedThread(db, "at-cutoff", { created_at: CUTOFF, modified_at: CUTOFF });
		seedThread(db, "old");
		expect(ids(db)).toEqual(["old"]);
	});

	it.each([
		["task", seedTask, "tasks"],
		["webhook", seedWebhook, "webhooks"],
		["rss feed", seedRssFeed, "rss_feeds"],
		["check", seedCheck, "checks"],
		["client session", seedSession, "client_sessions"],
	] as const)(
		"skips threads referenced by a live %s, prunes once it is deleted",
		(_label, seed, table) => {
			seedThread(db, "bound");
			seed(db, "binding", "bound");
			expect(ids(db)).toEqual([]);
			softDelete(db, table, "binding", SITE_ID);
			expect(ids(db)).toEqual(["bound"]);
		},
	);

	it("skips parents of live child threads, prunes once the child is deleted", () => {
		seedThread(db, "parent");
		seedThread(db, "child", {
			parent_thread_id: "parent",
			created_at: RECENT,
			modified_at: RECENT,
		});
		expect(ids(db)).toEqual([]);
		softDelete(db, "threads", "child", SITE_ID);
		expect(ids(db)).toEqual(["parent"]);
	});

	it("orders oldest first and honors the limit", () => {
		seedThread(db, "b", { created_at: "2026-01-01T00:00:02.000Z" });
		seedThread(db, "a", { created_at: "2026-01-01T00:00:01.000Z" });
		seedThread(db, "c", { created_at: "2026-01-01T00:00:03.000Z" });
		expect(ids(db, 2)).toEqual(["a", "b"]);
	});
});

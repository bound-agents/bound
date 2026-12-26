/**
 * Regression test for "thread notifications ignored when delegation fires"
 * bug. When a notification is claimed from the dispatch spool and the thread
 * delegates to a remote host, the ProcessPayload.message_id must point to a
 * real row in `messages`. Previously, handleThread() used the dispatch
 * entry ID (claimedIds[0]) which for notifications is a synthetic UUID with
 * no matching messages row. The remote host's executeProcess() then hit
 * `Message not found` and silently wrote an error response.
 *
 * Repro in the field: a thread had three
 * heartbeat notifications inserted (three timestamps roughly two hours
 * apart) that were visible in the messages table but never triggered any turn — the
 * delegating host wrote the dispatch entry ID into ProcessPayload.message_id
 * and the receiving host's lookup returned null.
 *
 * The fix: inject the notification messages FIRST, capture the inserted
 * message IDs, and pass the last inserted ID (or the user message id when
 * the claimed entry was a user message) to delegation.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatNotification, runIntrospectResponseStamp } from "@bound/agent";
import {
	acknowledgeBatch,
	applySchema,
	claimPending,
	createDatabase,
	enqueueMessage,
	enqueueNotification,
	insertMessage,
	readMessageMetadata,
	resetProcessingDurableDispatchForThread,
} from "@bound/core";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { injectTurnNotifications, resolveDelegationMessageId } from "../commands/start/server";

describe("Notification delegation message_id invariant", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;
	const hostName = "test-host";

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `notif-deleg-${randomBytes(4).toString("hex")}-`));
		const dbPath = join(tmpDir, "test.db");
		db = createDatabase(dbPath);
		applySchema(db);
	});

	beforeEach(() => {
		siteId = randomUUID();
		db.run("DELETE FROM durable_work");
		db.run("DELETE FROM messages");
		db.run("DELETE FROM threads");
		db.run("DELETE FROM users");
		db.run("DELETE FROM change_log");
	});

	afterAll(async () => {
		db.close();
		// cleanupTmpDir retries on Windows EBUSY where SQLite WAL/SHM handles
		// occasionally outlive db.close(); bare rmSync fails immediately.
		await cleanupTmpDir(tmpDir);
	});

	function createThread(): string {
		const userId = randomUUID();
		const threadId = randomUUID();
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, NULL, ?, ?, 0)",
			[userId, "TestUser", now, now],
		);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'discord', ?, 0, 'test', NULL, ?, ?, ?, 0)",
			[threadId, userId, hostName, now, now, now],
		);
		return threadId;
	}

	it("resolveDelegationMessageId returns a real messages.id when claimed entry is a notification", () => {
		const threadId = createThread();

		// Simulate the heartbeat task calling notify on this thread.
		enqueueNotification(db, threadId, {
			type: "proactive",
			source_thread: "heartbeat",
			content: "Heartbeat complete (09:03 UTC). Clean cycle.",
		});

		const claimed = claimPending(db, threadId, siteId);
		expect(claimed).toHaveLength(1);

		// Simulate the handleThread flow: inject the notification(s) as
		// messages and resolve the ID that should be forwarded to the remote
		// host via ProcessPayload.message_id.
		const { delegationMessageId, insertedMessageIds } = resolveDelegationMessageId({
			db,
			siteId,
			hostName,
			threadId,
			claimed,
		});

		expect(insertedMessageIds).toHaveLength(1);
		expect(delegationMessageId).toBe(insertedMessageIds[0]);

		// The invariant under test: the ID used for delegation MUST exist
		// in the messages table. Before the fix, the code passed the
		// dispatch entry ID (claimed[0].message_id) which has no
		// matching messages row, causing executeProcess to bail with
		// "Message not found".
		const row = db
			.query("SELECT id, role, content FROM messages WHERE id = ?")
			.get(delegationMessageId) as { id: string; role: string; content: string } | null;
		expect(row).not.toBeNull();
		// Invariant #19: notifications are persisted with role='developer',
		// not 'system' — 'system' is reserved for the LLM driver layer and
		// rejected by insertRow for the messages table.
		expect(row?.role).toBe("developer");
		expect(row?.content).toContain("Heartbeat complete");
	});

	it("resolveDelegationMessageId returns the user message id when claimed entry is a user message", () => {
		const threadId = createThread();
		const realMsgId = randomUUID();
		const now = new Date().toISOString();
		// The user message already lives in messages; enqueueMessage uses that id.
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'user', 'hi', NULL, NULL, ?, ?, ?, 0)",
			[realMsgId, threadId, now, now, hostName],
		);
		enqueueMessage(db, realMsgId, threadId);

		const claimed = claimPending(db, threadId, siteId);
		expect(claimed).toHaveLength(1);
		expect(claimed[0].event_type).not.toBe("notification");

		const { delegationMessageId, insertedMessageIds } = resolveDelegationMessageId({
			db,
			siteId,
			hostName,
			threadId,
			claimed,
		});

		// No messages injected for a user-message dispatch entry.
		expect(insertedMessageIds).toHaveLength(0);
		// And the ID forwarded to delegation is the real user-message ID.
		expect(delegationMessageId).toBe(realMsgId);
	});

	it("resolveDelegationMessageId handles mixed batch (notification + user message)", () => {
		const threadId = createThread();

		// Enqueue notification first, then user message — both get claimed together.
		enqueueNotification(db, threadId, {
			type: "proactive",
			source_thread: null,
			content: "notif content",
		});
		const userMsgId = randomUUID();
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'user', 'hello', NULL, NULL, ?, ?, ?, 0)",
			[userMsgId, threadId, now, now, hostName],
		);
		enqueueMessage(db, userMsgId, threadId);

		const claimed = claimPending(db, threadId, siteId);
		expect(claimed).toHaveLength(2);

		const { delegationMessageId, insertedMessageIds } = resolveDelegationMessageId({
			db,
			siteId,
			hostName,
			threadId,
			claimed,
		});

		expect(insertedMessageIds).toHaveLength(1);
		// Delegation should forward the user message ID — the actual turn trigger
		// — rather than the injected notification.
		expect(delegationMessageId).toBe(userMsgId);
	});

	it("#610: a synchronous notify injected at turn start gets its reply stamped", async () => {
		const threadId = createThread();
		const correlationId = randomUUID();
		enqueueNotification(db, threadId, {
			type: "introspect",
			correlation_id: correlationId,
			source_thread: "caller",
			content: "are you there?",
		});
		const claimed = claimPending(db, threadId, siteId);

		const { turnStartAt, insertedMessageIds } = injectTurnNotifications({
			db,
			siteId,
			hostName,
			threadId,
			claimed,
		});
		expect(insertedMessageIds).toHaveLength(1);
		const injected = db
			.query("SELECT created_at FROM messages WHERE id = ?")
			.get(insertedMessageIds[0] ?? "") as { created_at: string };
		expect(injected.created_at >= turnStartAt).toBe(true);

		// The turn's assistant reply.
		const replyId = randomUUID();
		const replyAt = new Date(Date.now() + 1).toISOString();
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'assistant', 'yes', NULL, NULL, ?, ?, ?, 0)",
			[replyId, threadId, replyAt, replyAt, hostName],
		);

		await runIntrospectResponseStamp({ db, siteId, threadId, turnStartAt });

		const reply = db.query("SELECT metadata FROM messages WHERE id = ?").get(replyId) as {
			metadata: string | null;
		};
		expect(JSON.parse(reply.metadata ?? "{}").introspect_response_id).toBe(correlationId);
	});

	function developerRows(threadId: string): string[] {
		return (
			db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND deleted = 0 ORDER BY created_at, rowid",
				)
				.all(threadId) as Array<{ content: string }>
		).map((row) => row.content);
	}

	function proactive(content: string): string {
		return formatNotification({ type: "proactive", content });
	}

	/** One yielded run: claim, inject, then the executor re-batches the claim. */
	function yieldedRun(threadId: string): string[] {
		const claimed = claimPending(db, threadId, siteId);
		const { insertedMessageIds } = injectTurnNotifications({
			db,
			siteId,
			hostName,
			threadId,
			claimed,
		});
		resetProcessingDurableDispatchForThread(db, threadId);
		return insertedMessageIds;
	}

	it("#737: a re-batched turn retried twice keeps one row per notification", () => {
		const threadId = createThread();
		enqueueNotification(db, threadId, { type: "proactive", content: "A" });

		const first = yieldedRun(threadId);
		const second = yieldedRun(threadId);
		const third = yieldedRun(threadId);

		expect(developerRows(threadId)).toEqual([proactive("A")]);
		// Every retry hands the turn the same persisted row.
		expect(second).toEqual(first);
		expect(third).toEqual(first);
	});

	it("#737: notifications arriving between retries each land once, in order", () => {
		const threadId = createThread();
		enqueueNotification(db, threadId, { type: "proactive", content: "A" });
		yieldedRun(threadId);
		enqueueNotification(db, threadId, { type: "proactive", content: "B" });
		yieldedRun(threadId);
		enqueueNotification(db, threadId, { type: "proactive", content: "C" });
		const last = yieldedRun(threadId);

		expect(developerRows(threadId)).toEqual([proactive("A"), proactive("B"), proactive("C")]);
		expect(last).toHaveLength(3);
	});

	it("#739: two reclaims reuse the random-ID introspect row written before the upgrade", () => {
		const threadId = createThread();
		const correlationId = randomUUID();
		const payload = {
			type: "introspect",
			correlation_id: correlationId,
			source_thread: "caller",
			content: "are you there?",
		};
		enqueueNotification(db, threadId, payload);
		const legacyClaim = claimPending(db, threadId, siteId);
		expect(legacyClaim).toHaveLength(1);
		expect(legacyClaim[0]?.durable_work_id).toBeDefined();

		// v0.0.308 injected a fresh message UUID and stamped introspect_id. The
		// dispatch payload retained the matching correlation_id, not the UUID.
		const legacyId = randomUUID();
		const now = new Date().toISOString();
		const content = formatNotification(payload);
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, metadata) VALUES (?, ?, 'developer', ?, ?, ?, ?, ?)",
			[
				legacyId,
				threadId,
				content,
				now,
				now,
				hostName,
				JSON.stringify({ introspect_id: correlationId }),
			],
		);
		expect(resetProcessingDurableDispatchForThread(db, threadId)).toBe(1);

		const first = yieldedRun(threadId);
		const second = yieldedRun(threadId);

		expect(developerRows(threadId)).toEqual([content]);
		expect(first).toEqual([legacyId]);
		expect(second).toEqual(first);
	});

	it("#739: distinct dispatches with identical payloads stay distinct across reclaims", () => {
		const threadId = createThread();
		const payload = { type: "proactive", content: "same text" };
		enqueueNotification(db, threadId, payload);
		enqueueNotification(db, threadId, payload);

		const first = yieldedRun(threadId);
		const second = yieldedRun(threadId);

		expect(new Set(first).size).toBe(2);
		expect(second).toEqual(first);
		expect(developerRows(threadId)).toEqual([proactive("same text"), proactive("same text")]);
	});

	it("#917: a turn on a future-dated thread leaves earlier turns' requests alone", async () => {
		const threadId = createThread();
		const ahead = "2099-01-01T00:00:00.000Z";
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin) VALUES (?, ?, 'user', 'hi', ?, ?, 'peer')",
			[randomUUID(), threadId, ahead, ahead],
		);
		let clock = Date.now();
		/** One whole turn, a second after the last; returns the ids stamped on its reply. */
		const turn = async (correlationId?: string, yieldFirst = false): Promise<unknown> => {
			clock += 1000;
			setSystemTime(clock);
			if (correlationId)
				enqueueNotification(db, threadId, {
					type: "introspect",
					correlation_id: correlationId,
					source_thread: "caller",
					content: "?",
				});
			if (yieldFirst) {
				yieldedRun(threadId);
				clock += 1000;
				setSystemTime(clock);
			}
			const claimed = claimPending(db, threadId, siteId);
			const { turnStartAt } = injectTurnNotifications({ db, siteId, hostName, threadId, claimed });
			const reply = insertMessage(
				db,
				{ threadId, role: "assistant", content: "yes", hostOrigin: hostName },
				siteId,
			);
			await runIntrospectResponseStamp({ db, siteId, threadId, turnStartAt });
			acknowledgeBatch(db, claimed);
			return readMessageMetadata(db, reply)?.introspect_response_id;
		};
		try {
			expect(await turn("first")).toBe("first");
			expect(await turn("second")).toBe("second");
			expect(await turn("re-claimed", true)).toBe("re-claimed");
			expect(await turn()).toBeUndefined();
		} finally {
			setSystemTime();
		}
	});

	it("#737: a re-batched introspect request is still stamped by the completing run", async () => {
		const threadId = createThread();
		const correlationId = randomUUID();
		enqueueNotification(db, threadId, {
			type: "introspect",
			correlation_id: correlationId,
			source_thread: "caller",
			content: "are you there?",
		});
		yieldedRun(threadId);
		await new Promise((resolve) => setTimeout(resolve, 5));

		const claimed = claimPending(db, threadId, siteId);
		const { turnStartAt } = injectTurnNotifications({ db, siteId, hostName, threadId, claimed });
		const replyId = randomUUID();
		const replyAt = new Date(Date.now() + 1).toISOString();
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'assistant', 'yes', NULL, NULL, ?, ?, ?, 0)",
			[replyId, threadId, replyAt, replyAt, hostName],
		);

		await runIntrospectResponseStamp({ db, siteId, threadId, turnStartAt });

		const reply = db.query("SELECT metadata FROM messages WHERE id = ?").get(replyId) as {
			metadata: string | null;
		};
		expect(JSON.parse(reply.metadata ?? "{}").introspect_response_id).toBe(correlationId);
	});
});

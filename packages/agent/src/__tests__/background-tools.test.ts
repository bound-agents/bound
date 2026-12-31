import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applySchema,
	countBackgroundToolCallsByThread,
	enqueueMessage,
	findBackgroundPlaceholderDeliveryState,
	insertRow,
	threadCancelNoticeMetadata,
} from "@bound/core";
import { isDeferredToolResult } from "@bound/loop";
import { MAX_TOOL_RESULT_BYTES, TypedEventEmitter } from "@bound/shared";
import { BackgroundToolManager } from "../background-tools";

const SITE = "site-local";
const THREAD = "thread-bg";

let db: Database;
let eventBus: TypedEventEmitter;
let manager: BackgroundToolManager;

/** Persist the placeholder the loop's TOOL_PERSIST stage would write. */
function persistPlaceholder(callId: string, metadata: Record<string, unknown>, host = SITE): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"messages",
		{
			id: randomUUID(),
			thread_id: THREAD,
			role: "tool_result",
			content: "[placeholder]",
			model_id: null,
			tool_name: callId,
			created_at: now,
			modified_at: now,
			host_origin: host,
			deleted: 0,
			exit_code: 0,
			metadata: JSON.stringify({ ...metadata, background: true }),
		},
		SITE,
	);
}

function readResult(callId: string): {
	content: string;
	exit_code: number | null;
	metadata: string;
} {
	return db
		.query(
			"SELECT content, exit_code, metadata FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result'",
		)
		.get(THREAD, callId) as { content: string; exit_code: number | null; metadata: string };
}

function pendingWakes(): number {
	return (
		db
			.query(
				"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'dispatch_message' AND claim_state = 'pending'",
			)
			.get() as { n: number }
	).n;
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	eventBus = new TypedEventEmitter();
	manager = new BackgroundToolManager({
		db,
		siteId: SITE,
		eventBus,
		placeholderPollMs: 5,
		placeholderWaitMs: 2_000,
	});
});

afterEach(() => {
	manager.shutdown();
	db.close();
});

describe("BackgroundToolManager", () => {
	it("returns a deferred placeholder immediately and wakes the thread on completion", async () => {
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const notified: string[] = [];
		eventBus.on("notify:enqueued", (e) => notified.push(e.thread_id));

		const deferred = manager.start({
			threadId: THREAD,
			callId: "call-1",
			toolName: "bms_bash",
			run: async () => {
				await gate;
				return { content: "hello\n", exitCode: 0 };
			},
		});

		expect(isDeferredToolResult(deferred)).toBe(true);
		const meta = deferred.metadata?.background_tool as { execution_id: string };
		expect(meta.execution_id).toStartWith("bg-");
		expect(deferred.description).toContain(meta.execution_id);
		expect(deferred.description).toContain("background_id");
		expect(manager.list(THREAD)).toHaveLength(1);

		persistPlaceholder("call-1", deferred.metadata ?? {});
		expect(countBackgroundToolCallsByThread(db, THREAD)).toBe(1);

		release?.();
		await manager.whenIdle();

		const row = readResult("call-1");
		expect(row.content).toBe("hello\n");
		expect(row.exit_code).toBe(0);
		expect(findBackgroundPlaceholderDeliveryState(db, THREAD, "call-1")?.delivered).toBe(true);
		expect(countBackgroundToolCallsByThread(db, THREAD)).toBe(0);
		expect(pendingWakes()).toBe(1);
		expect(notified).toEqual([THREAD]);
		expect(manager.list()).toHaveLength(0);
	});

	it("waits for a late placeholder before delivering a fast result", async () => {
		const deferred = manager.start({
			threadId: THREAD,
			callId: "call-fast",
			toolName: "bms_bash",
			run: async () => ({ content: "done", exitCode: 0 }),
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		persistPlaceholder("call-fast", deferred.metadata ?? {});
		await manager.whenIdle();
		expect(readResult("call-fast").content).toBe("done");
		expect(countBackgroundToolCallsByThread(db, THREAD)).toBe(0);
	});

	it("caps oversized output at 256 KiB after finalize", async () => {
		const deferred = manager.start({
			threadId: THREAD,
			callId: "call-big",
			toolName: "boundless_bash",
			run: async () => ({ content: "x".repeat(MAX_TOOL_RESULT_BYTES * 2), exitCode: 0 }),
			finalize: (content, durationMs) => `${content}\n[took ${durationMs}ms]`,
		});
		persistPlaceholder("call-big", deferred.metadata ?? {});
		await manager.whenIdle();
		const row = readResult("call-big");
		expect(Buffer.byteLength(row.content, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
		expect(row.content).toContain("truncated");
		expect(row.content).toContain("ms]");
	});

	it("delivers failures as error results and wakes the thread", async () => {
		const deferred = manager.start({
			threadId: THREAD,
			callId: "call-err",
			toolName: "bms_bash",
			run: async () => {
				throw new Error("boom");
			},
		});
		persistPlaceholder("call-err", deferred.metadata ?? {});
		await manager.whenIdle();
		const row = readResult("call-err");
		expect(row.content).toBe("Error: boom");
		expect(row.exit_code).toBe(1);
		expect(pendingWakes()).toBe(1);
	});

	it("non-zero exit codes are delivered as errors", async () => {
		const deferred = manager.start({
			threadId: THREAD,
			callId: "call-exit",
			toolName: "bms_bash",
			run: async () => ({ content: "Exit code: 2", exitCode: 2 }),
		});
		persistPlaceholder("call-exit", deferred.metadata ?? {});
		await manager.whenIdle();
		expect(readResult("call-exit").exit_code).toBe(1);
	});

	it("cancel aborts the in-flight run and delivers a cancellation error once", async () => {
		let sawAbort = false;
		const deferred = manager.start({
			threadId: THREAD,
			callId: "call-cancel",
			toolName: "bms_bash",
			run: (signal) =>
				new Promise((resolve) => {
					signal.addEventListener("abort", () => {
						sawAbort = true;
						resolve({ content: "late output", exitCode: 0 });
					});
				}),
		});
		persistPlaceholder("call-cancel", deferred.metadata ?? {});
		const id = (deferred.metadata?.background_tool as { execution_id: string }).execution_id;
		// Let the run start before cancelling it.
		await new Promise((resolve) => setTimeout(resolve, 5));

		expect(manager.cancel(id, "cancelled by test")).toBe(true);
		expect(manager.cancel(id)).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(sawAbort).toBe(true);
		const row = readResult("call-cancel");
		expect(row.content).toContain(id);
		expect(row.content).toContain("cancelled by test");
		expect(row.exit_code).toBe(1);
		expect(countBackgroundToolCallsByThread(db, THREAD)).toBe(0);
		expect(manager.list()).toHaveLength(0);
	});

	it("thread cancellation (agent:cancel) stops that thread's executions only", async () => {
		manager.attachThreadCancellation();
		const never = (signal: AbortSignal) =>
			new Promise<{ content: string; exitCode: number }>((resolve) => {
				signal.addEventListener("abort", () => resolve({ content: "", exitCode: 130 }));
			});
		const a = manager.start({ threadId: THREAD, callId: "a", toolName: "bms_bash", run: never });
		manager.start({ threadId: "other-thread", callId: "b", toolName: "bms_bash", run: never });
		persistPlaceholder("a", a.metadata ?? {});

		eventBus.emit("agent:cancel", { thread_id: THREAD });

		expect(manager.list(THREAD)).toHaveLength(0);
		expect(manager.list("other-thread")).toHaveLength(1);
		expect(readResult("a").content).toContain("thread cancelled");
		// The user stopped the thread: the stored result must not restart it (#947).
		expect(pendingWakes()).toBe(0);
	});

	it("a stop with started_before spares an execution started at or after it (#1077)", async () => {
		manager.attachThreadCancellation();
		const never = (signal: AbortSignal) =>
			new Promise<{ content: string; exitCode: number }>((resolve) => {
				signal.addEventListener("abort", () => resolve({ content: "", exitCode: 130 }));
			});
		const old = manager.start({ threadId: THREAD, callId: "a", toolName: "bms_bash", run: never });
		persistPlaceholder("a", old.metadata ?? {});
		await new Promise((resolve) => setTimeout(resolve, 5));
		const cutoff = Date.now();
		await new Promise((resolve) => setTimeout(resolve, 5));
		manager.start({ threadId: THREAD, callId: "b", toolName: "bms_bash", run: never });

		eventBus.emit("agent:cancel", { thread_id: THREAD, started_before: cutoff });

		expect(manager.list(THREAD).map((execution) => execution.callId)).toEqual(["b"]);
		expect(readResult("a").content).toContain("thread cancelled");
	});

	it("reapOrphans resolves this host's placeholders with no live execution", () => {
		persistPlaceholder("orphan", {
			background_tool: { execution_id: "bg-dead", tool: "bms_bash" },
		});
		persistPlaceholder(
			"remote",
			{ background_tool: { execution_id: "bg-remote", tool: "bms_bash" } },
			"other-site",
		);
		// An aux placeholder (no background_tool) is not ours to reap.
		persistPlaceholder("aux-call", { aux_thread: "t" });

		expect(manager.reapOrphans()).toBe(1);
		const row = readResult("orphan");
		expect(row.content).toContain("interrupted");
		expect(row.exit_code).toBe(1);
		expect(countBackgroundToolCallsByThread(db, THREAD)).toBe(2);
	});
});

describe("a background result that cannot be stored (#1047)", () => {
	/** Updates of a message whose new content matches `pattern` fail while it is set. */
	function failWrites(pattern: string | null): void {
		db.run("CREATE TABLE IF NOT EXISTS fail_ctl (pattern TEXT)");
		db.run(
			`CREATE TRIGGER IF NOT EXISTS fail_result BEFORE UPDATE ON messages
			 WHEN EXISTS (SELECT 1 FROM fail_ctl WHERE NEW.content LIKE pattern)
			 BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
		);
		db.run("DELETE FROM fail_ctl");
		if (pattern !== null) db.run("INSERT INTO fail_ctl (pattern) VALUES (?)", [pattern]);
	}

	function retryingManager(): BackgroundToolManager {
		manager.shutdown();
		manager = new BackgroundToolManager({
			db,
			siteId: SITE,
			eventBus,
			placeholderPollMs: 5,
			placeholderWaitMs: 2_000,
			deliveryAttempts: 4,
			deliveryRetryMs: 20,
		});
		return manager;
	}

	it("retries the write and wakes the thread once it succeeds", async () => {
		const tools = retryingManager();
		const notified: string[] = [];
		eventBus.on("notify:enqueued", (e) => notified.push(e.thread_id));
		failWrites("%hello%");
		const deferred = tools.start({
			threadId: THREAD,
			callId: "call-retry",
			toolName: "bms_bash",
			run: async () => ({ content: "hello", exitCode: 0 }),
		});
		persistPlaceholder("call-retry", deferred.metadata ?? {});
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(readResult("call-retry").content).toBe("[placeholder]");
		// Still listed, so an aux that started it does not report yet (#1046).
		expect(tools.list(THREAD)).toHaveLength(1);
		failWrites(null);
		await tools.whenIdle();
		expect(readResult("call-retry").content).toBe("hello");
		expect(tools.list()).toHaveLength(0);
		expect(pendingWakes()).toBe(1);
		expect(notified).toEqual([THREAD]);
	});

	it("stores an error after the last attempt, so the thread is not left waiting", async () => {
		const tools = retryingManager();
		failWrites("%hello%");
		const deferred = tools.start({
			threadId: THREAD,
			callId: "call-fail",
			toolName: "bms_bash",
			run: async () => ({ content: "hello", exitCode: 0 }),
		});
		persistPlaceholder("call-fail", deferred.metadata ?? {});
		await tools.whenIdle();
		const row = readResult("call-fail");
		expect(row.content).toContain("could not be stored after 4 attempts");
		expect(row.content).toContain("disk I/O error");
		expect(row.exit_code).toBe(1);
		expect(findBackgroundPlaceholderDeliveryState(db, THREAD, "call-fail")?.delivered).toBe(true);
		expect(countBackgroundToolCallsByThread(db, THREAD)).toBe(0);
		expect(pendingWakes()).toBe(1);
		expect(tools.list()).toHaveLength(0);
	});

	function startHello(tools: BackgroundToolManager, callId: string): string {
		const deferred = tools.start({
			threadId: THREAD,
			callId,
			toolName: "bms_bash",
			run: async () => ({ content: "hello", exitCode: 0 }),
		});
		persistPlaceholder(callId, deferred.metadata ?? {});
		return (deferred.metadata?.background_tool as { execution_id: string }).execution_id;
	}

	it("a thread cancel during the retry stores the cancellation and leaves the thread asleep (#1052)", async () => {
		const tools = retryingManager();
		tools.attachThreadCancellation();
		const notified: string[] = [];
		eventBus.on("notify:enqueued", (e) => notified.push(e.thread_id));
		failWrites("%hello%");
		startHello(tools, "call-tc");
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(readResult("call-tc").content).toBe("[placeholder]");
		eventBus.emit("agent:cancel", { thread_id: THREAD });
		await tools.whenIdle();
		const row = readResult("call-tc");
		expect(row.content).toContain("thread cancelled");
		expect(row.exit_code).toBe(1);
		expect(findBackgroundPlaceholderDeliveryState(db, THREAD, "call-tc")?.delivered).toBe(true);
		expect(pendingWakes()).toBe(0);
		expect(notified).toEqual([]);
		expect(tools.list()).toHaveLength(0);
	});

	it("keeps retrying the cancellation when its own write fails, still without a wake (#1052)", async () => {
		const tools = retryingManager();
		failWrites("%");
		startHello(tools, "call-tc2");
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(tools.cancelThread(THREAD)).toBe(1);
		expect(readResult("call-tc2").content).toBe("[placeholder]");
		failWrites(null);
		await tools.whenIdle();
		expect(readResult("call-tc2").content).toContain("thread cancelled");
		expect(pendingWakes()).toBe(0);
		expect(tools.list()).toHaveLength(0);
	});

	it("a cancel of the call during the retry replaces the result and says the run had finished (#1052)", async () => {
		const tools = retryingManager();
		failWrites("%hello%");
		const id = startHello(tools, "call-cc");
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(tools.resultPending(id)).toBe(true);
		expect(tools.cancel(id, "cancelled via the cancel tool")).toBe(true);
		expect(tools.resultPending(id)).toBe(false);
		expect(tools.cancel(id)).toBe(false);
		await tools.whenIdle();
		const row = readResult("call-cc");
		expect(row.content).toContain("cancelled via the cancel tool after it finished");
		expect(row.exit_code).toBe(1);
		// Like a cancel of a running call, the cancellation is the result that wakes the thread.
		expect(pendingWakes()).toBe(1);
		expect(tools.list()).toHaveLength(0);
	});

	it("a thread cancel drops the wake of a call cancellation still waiting to be stored (#1052)", async () => {
		const tools = retryingManager();
		failWrites("%");
		const id = startHello(tools, "call-cc-tc");
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(tools.resultPending(id)).toBe(true);
		expect(tools.cancel(id, "cancelled via the cancel tool")).toBe(true);
		expect(tools.cancelThread(THREAD)).toBe(1);
		failWrites(null);
		await tools.whenIdle();
		expect(readResult("call-cc-tc").content).toContain("cancelled via the cancel tool");
		expect(pendingWakes()).toBe(0);
		expect(tools.list()).toHaveLength(0);
	});

	it("a cancel that lands as the retry succeeds stops nothing and says so (#1052)", async () => {
		const tools = retryingManager();
		failWrites("%hello%");
		const id = startHello(tools, "call-race");
		await new Promise((resolve) => setTimeout(resolve, 30));
		const outcomes: Array<boolean | number> = [];
		eventBus.on("notify:enqueued", () => {
			outcomes.push(tools.resultPending(id), tools.cancel(id), tools.cancelThread(THREAD));
		});
		failWrites(null);
		await tools.whenIdle();
		expect(outcomes).toEqual([false, false, 0]);
		expect(readResult("call-race").content).toBe("hello");
		expect(pendingWakes()).toBe(1);
		expect(tools.list()).toHaveLength(0);
	});

	it("shutdown does not wait out a pending retry delay (#1052)", async () => {
		manager.shutdown();
		const tools = new BackgroundToolManager({
			db,
			siteId: SITE,
			eventBus,
			placeholderPollMs: 5,
			deliveryRetryMs: 30_000,
		});
		manager = tools;
		failWrites("%hello%");
		startHello(tools, "call-stop");
		await new Promise((resolve) => setTimeout(resolve, 30));
		const started = Date.now();
		tools.shutdown();
		await tools.whenIdle();
		expect(Date.now() - started).toBeLessThan(1_000);
		// Left to the boot reap, as before.
		expect(readResult("call-stop").content).toBe("[placeholder]");
		expect(pendingWakes()).toBe(0);
	});

	/** The notice the cancel route stores on the thread after it stops the thread's work. */
	function storeCancelNotice(
		createdAt = new Date().toISOString(),
		opts: { site?: string | null; hostName?: string } = {},
	): void {
		const site = opts.site === undefined ? SITE : opts.site;
		insertRow(
			db,
			"messages",
			{
				id: randomUUID(),
				thread_id: THREAD,
				role: "developer",
				content: `Agent cancelled by user on host ${opts.hostName ?? "test-host"}`,
				model_id: null,
				tool_name: null,
				created_at: createdAt,
				modified_at: createdAt,
				host_origin: opts.hostName ?? "test-host",
				deleted: 0,
				exit_code: null,
				metadata: site === null ? null : threadCancelNoticeMetadata(site),
			},
			site ?? SITE,
		);
	}

	/** Shut down while the cancellation waits to be stored, then boot a new manager (#1057). */
	async function restartAfterUnsavedCancel(callId: string): Promise<BackgroundToolManager> {
		const tools = retryingManager();
		failWrites("%");
		startHello(tools, callId);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(tools.cancelThread(THREAD)).toBe(1);
		storeCancelNotice();
		tools.shutdown();
		await tools.whenIdle();
		expect(readResult(callId).content).toBe("[placeholder]");
		failWrites(null);
		manager = new BackgroundToolManager({ db, siteId: SITE, eventBus });
		return manager;
	}

	it("a thread cancelled before a restart stays asleep when its cancellation was not stored (#1057)", async () => {
		const restarted = await restartAfterUnsavedCancel("call-unsaved");
		const notified: string[] = [];
		eventBus.on("notify:enqueued", (e) => notified.push(e.thread_id));
		expect(restarted.reapOrphans()).toBe(1);
		const row = readResult("call-unsaved");
		expect(row.content).toContain("thread was cancelled");
		expect(row.exit_code).toBe(1);
		expect(findBackgroundPlaceholderDeliveryState(db, THREAD, "call-unsaved")?.delivered).toBe(
			true,
		);
		expect(countBackgroundToolCallsByThread(db, THREAD)).toBe(0);
		expect(pendingWakes()).toBe(0);
		expect(notified).toEqual([]);
	});

	it("a user message sent after the unsaved cancel still runs the thread (#1057)", async () => {
		const restarted = await restartAfterUnsavedCancel("call-unsaved-msg");
		enqueueMessage(db, "user-msg-after-cancel", THREAD);
		expect(restarted.reapOrphans()).toBe(1);
		expect(readResult("call-unsaved-msg").content).toContain("thread was cancelled");
		const queued = db
			.query(
				"SELECT json_extract(payload, '$.event_type') AS type FROM durable_work WHERE kind = 'dispatch_message' AND claim_state = 'pending'",
			)
			.all() as Array<{ type: string }>;
		expect(queued.map((q) => q.type)).toEqual(["user_message"]);
	});

	it("a cancel notice older than the command does not keep its interruption from waking the thread (#1057)", () => {
		storeCancelNotice(new Date(Date.now() - 60_000).toISOString());
		persistPlaceholder("call-after-old-cancel", {
			background_tool: { execution_id: "bg-dead-2", tool: "bms_bash" },
		});
		const notified: string[] = [];
		eventBus.on("notify:enqueued", (e) => notified.push(e.thread_id));
		expect(manager.reapOrphans()).toBe(1);
		expect(readResult("call-after-old-cancel").content).toContain("interrupted");
		expect(pendingWakes()).toBe(1);
		expect(notified).toEqual([THREAD]);
	});

	it("a newer cancel notice from another host does not keep the interruption from waking the thread (#1057)", () => {
		persistPlaceholder("call-peer-cancel", {
			background_tool: { execution_id: "bg-dead-3", tool: "bms_bash" },
		});
		// The peer's clock runs ahead, or its cancel never reached this host's command.
		storeCancelNotice(new Date(Date.now() + 60_000).toISOString(), {
			site: "other-site",
			hostName: "other-host",
		});
		const notified: string[] = [];
		eventBus.on("notify:enqueued", (e) => notified.push(e.thread_id));
		expect(manager.reapOrphans()).toBe(1);
		expect(readResult("call-peer-cancel").content).toContain("interrupted");
		expect(pendingWakes()).toBe(1);
		expect(notified).toEqual([THREAD]);
	});

	it("a newer cancel notice without a recorded site wakes the thread as before (#1057)", () => {
		persistPlaceholder("call-legacy-cancel", {
			background_tool: { execution_id: "bg-dead-4", tool: "bms_bash" },
		});
		storeCancelNotice(new Date(Date.now() + 60_000).toISOString(), { site: null });
		expect(manager.reapOrphans()).toBe(1);
		expect(readResult("call-legacy-cancel").content).toContain("interrupted");
		expect(pendingWakes()).toBe(1);
	});

	it("this host's cancel notice still counts after the host name changes (#1057)", () => {
		persistPlaceholder("call-renamed", {
			background_tool: { execution_id: "bg-dead-5", tool: "bms_bash" },
		});
		// Stored under the container name the host had before its upgrade.
		storeCancelNotice(new Date(Date.now() + 1_000).toISOString(), {
			hostName: "old-container-name",
		});
		expect(manager.reapOrphans()).toBe(1);
		expect(readResult("call-renamed").content).toContain("thread was cancelled");
		expect(pendingWakes()).toBe(0);
	});
});

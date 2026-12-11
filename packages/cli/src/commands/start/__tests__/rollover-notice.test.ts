import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { daemonRolloverOutcomePath } from "../../service/daemon-control";
import type { RolloverHandoff, RolloverNotice } from "../../service/rollover-notice";
import {
	daemonRolloverHandoffPath,
	readHandoffFile,
	writeHandoffFile,
} from "../../service/rollover-notice";
import {
	createDaemonRolloverNoticeWatcher,
	deliverRolloverNotice,
	type RolloverNoticeDeliveryContext,
	threadAwaitsClient,
} from "../rollover-notice";

const NOW = "2026-12-10T08:00:00.000Z";

function handoff(overrides: Partial<RolloverHandoff> = {}): RolloverHandoff {
	return {
		id: "h-1",
		thread_id: "thread-1",
		user_id: "user-1",
		previous_version: "0.0.299",
		previous_commit: "old1234",
		target_version: "0.0.300",
		target_commit: "new5678",
		started_at: NOW,
		handled_at: null,
		disposition: null,
		disposition_reason: null,
		...overrides,
	};
}

function notice(overrides: Partial<RolloverHandoff> = {}): RolloverNotice {
	return {
		handoff: handoff(overrides),
		outcome: { version: "0.0.300", ok: true, error: null, finished_at: "2026-12-10T08:05:00.000Z" },
		commit: "new5678",
		text: "Daemon rollover finished: ok.",
	};
}

describe("deliverRolloverNotice (#577)", () => {
	let db: Database;
	let emitted: Array<{ event: string; payload: unknown }>;
	let ctx: RolloverNoticeDeliveryContext;
	let runningAux: string[];

	function insertThread(
		id: string,
		opts: { userId?: string; deleted?: number; agentId?: string } = {},
	) {
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, created_at, last_message_at, modified_at, deleted, agent_id) VALUES (?, ?, 'web', 'host', 0, 't', NULL, ?, ?, ?, ?, ?)",
			[id, opts.userId ?? "user-1", NOW, NOW, NOW, opts.deleted ?? 0, opts.agentId ?? null],
		);
	}

	function queued(threadId: string): Array<Record<string, unknown>> {
		const rows = db
			.query("SELECT payload FROM durable_work WHERE payload LIKE ?")
			.all(`%${threadId}%`) as Array<{ payload: string | null }>;
		return rows.map((r) => JSON.parse(r.payload ?? "{}") as Record<string, unknown>);
	}

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		emitted = [];
		runningAux = [];
		ctx = {
			db,
			eventBus: {
				emit: (event: string, payload: unknown) => emitted.push({ event, payload }),
			} as unknown as TypedEventEmitter,
			siteId: "site-local",
			runningAuxThreadIds: () => runningAux,
		};
	});

	afterEach(() => db.close());

	it("wakes the recorded thread with a stable notification id and the outcome fields", () => {
		insertThread("thread-1");
		expect(deliverRolloverNotice(ctx, notice())).toEqual({ delivered: true });
		expect(emitted).toEqual([{ event: "notify:enqueued", payload: { thread_id: "thread-1" } }]);
		const serialized = JSON.stringify(queued("thread-1"));
		expect(serialized).toContain("daemon-rollover:h-1");
		expect(serialized).toContain("Daemon rollover finished: ok.");
		expect(serialized).toContain("new5678");
		expect(serialized).toContain("2026-12-10T08:05:00.000Z");
	});

	it("drops the notice for a missing or deleted thread without enqueueing", () => {
		expect(deliverRolloverNotice(ctx, notice())).toMatchObject({
			delivered: false,
			reason: expect.stringContaining("not found or deleted"),
		});
		insertThread("thread-1", { deleted: 1 });
		expect(deliverRolloverNotice(ctx, notice())).toMatchObject({ delivered: false });
		expect(emitted).toEqual([]);
	});

	it("drops the notice when the thread now belongs to another user", () => {
		insertThread("thread-1", { userId: "someone-else" });
		expect(deliverRolloverNotice(ctx, notice())).toMatchObject({
			delivered: false,
			reason: expect.stringContaining("another user"),
		});
		// An unknown recorded owner skips the check.
		expect(deliverRolloverNotice(ctx, notice({ user_id: null }))).toEqual({ delivered: true });
	});

	it("drops the notice for an aux thread with no loop running here", () => {
		insertThread("thread-1", { agentId: "agent-1" });
		expect(deliverRolloverNotice(ctx, notice())).toMatchObject({
			delivered: false,
			reason: expect.stringContaining("no loop running"),
		});
		runningAux = ["thread-1"];
		expect(deliverRolloverNotice(ctx, notice())).toEqual({ delivered: true });
	});

	it("createDaemonRolloverNoticeWatcher polls files on disk and delivers once", async () => {
		insertThread("thread-1");
		const dir = mkdtempSync(join(tmpdir(), "bound-rollover-watcher-"));
		const logs: Array<{ level: string; message: string }> = [];
		try {
			writeHandoffFile(daemonRolloverHandoffPath(dir), handoff());
			writeFileSync(
				daemonRolloverOutcomePath(dir),
				`${JSON.stringify({
					version: "0.0.300",
					ok: true,
					error: null,
					finished_at: "2026-12-10T08:05:00.000Z",
				})}\n`,
			);
			const watcher = createDaemonRolloverNoticeWatcher({
				...ctx,
				dataDir: dir,
				commit: () => "new5678",
				log: (level, message) => logs.push({ level, message }),
			});
			watcher.start();
			watcher.stop();
			expect(emitted).toEqual([{ event: "notify:enqueued", payload: { thread_id: "thread-1" } }]);
			const updated = readHandoffFile(daemonRolloverHandoffPath(dir));
			expect(updated?.disposition).toBe("delivered");
			expect(logs.some((l) => l.level === "info")).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("createDaemonRolloverNoticeWatcher schedules a poll when outcome is pending and cleans up on stop", () => {
		insertThread("thread-1");
		const dir = mkdtempSync(join(tmpdir(), "bound-rollover-watcher-pending-"));
		try {
			writeHandoffFile(daemonRolloverHandoffPath(dir), handoff());
			const watcher = createDaemonRolloverNoticeWatcher({
				...ctx,
				dataDir: dir,
				commit: () => "new5678",
				log: () => {},
			});
			watcher.start();
			watcher.stop();
			expect(emitted).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("threadAwaitsClient (#606)", () => {
	it("is true only for a live boundless thread with no client session", () => {
		const db = new Database(":memory:");
		applySchema(db);
		const insert = (id: string, iface: string) =>
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, created_at, last_message_at, modified_at, deleted) VALUES (?, 'u', ?, 'host', 0, 't', NULL, ?, ?, ?, 0)",
				[id, iface, NOW, NOW, NOW],
			);
		insert("b", "boundless");
		insert("w", "web");
		expect(threadAwaitsClient(db, "b")).toBe(true);
		expect(threadAwaitsClient(db, "w")).toBe(false);
		expect(threadAwaitsClient(db, "missing")).toBe(false);
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, deleted, modified_at) VALUES ('s', 'c', 'b', 'site', ?, 0, ?)",
			[NOW, NOW],
		);
		expect(threadAwaitsClient(db, "b")).toBe(false);
		db.close();
	});
});

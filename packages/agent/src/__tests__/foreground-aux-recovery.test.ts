import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { recoverForegroundAuxErrands } from "../foreground-aux-recovery";

const SITE = "site-a";
const AT = "2026-01-02T00:00:00.000Z";

function thread(db: Database, id: string, agentId: string | null) {
	db.run(
		`INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted, agent_id, parent_thread_id)
		 VALUES (?, 'u', 'web', 'h', 0, 't', ?, ?, ?, 0, ?, NULL)`,
		[id, AT, AT, AT, agentId],
	);
}

function message(
	db: Database,
	id: string,
	threadId: string,
	role: string,
	opts: { metadata?: unknown; toolName?: string; deleted?: number; at?: string } = {},
) {
	const at = opts.at ?? AT;
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted, metadata)
		 VALUES (?, ?, ?, 'x', ?, ?, ?, ?, ?, ?)`,
		[
			id,
			threadId,
			role,
			opts.toolName ?? null,
			at,
			at,
			SITE,
			opts.deleted ?? 0,
			opts.metadata === undefined ? null : JSON.stringify(opts.metadata),
		],
	);
}

function seed(db: Database, parent: string, report?: string) {
	thread(db, "aux", "agent");
	message(db, "seed", "aux", "user", {
		metadata: {
			foreground_parent: { thread_id: parent, call_id: "call-1", agent_name: "worker" },
			...(report !== undefined && { foreground_report: { content: report, is_error: false } }),
		},
	});
}

const seedMeta = (db: Database) =>
	JSON.parse(
		(db.query("SELECT metadata FROM messages WHERE id = 'seed'").get() as { metadata: string })
			.metadata,
	) as Record<string, unknown>;
const queued = (db: Database) =>
	(db.query("SELECT COUNT(*) AS c FROM durable_work").get() as { c: number }).c;

describe("recoverForegroundAuxErrands (#1082)", () => {
	let db: Database;
	const run = () =>
		recoverForegroundAuxErrands({ db, siteId: SITE, eventBus: new TypedEventEmitter() });

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		thread(db, "parent", null);
	});
	afterEach(() => db.close());

	it("settles, without running, an errand whose parent stored a result without aux_thread", () => {
		seed(db, "parent");
		message(db, "r", "parent", "tool_result", {
			toolName: "call-1",
			at: "2026-01-02T00:00:01.000Z",
		});
		expect(run()).toEqual({ rerun: 0, delivered: 0, dropped: 0, settled: 1 });
		expect(seedMeta(db).foreground_settled).toBe(true);
		expect(queued(db)).toBe(0);
		// Settled seeds are not listed again.
		expect(run()).toEqual({ rerun: 0, delivered: 0, dropped: 0, settled: 0 });
	});

	it("settles a finished errand whose parent call was purged, delivering nothing", () => {
		seed(db, "parent", "report-A");
		message(db, "r", "parent", "tool_result", {
			toolName: "call-1",
			deleted: 1,
			at: "2026-01-02T00:00:01.000Z",
		});
		expect(run().settled).toBe(1);
		expect(queued(db)).toBe(0);
	});

	it("queues nothing when the parent is itself an aux thread", () => {
		thread(db, "outer-aux", "agent");
		seed(db, "outer-aux");
		expect(run()).toEqual({ rerun: 0, delivered: 0, dropped: 1, settled: 0 });
		expect(seedMeta(db).foreground_settled).toBe(true);
		expect(seedMeta(db).background_parent).toBeUndefined();
		expect(queued(db)).toBe(0);
	});

	it("reruns an unfinished errand of a main parent once", () => {
		seed(db, "parent");
		expect(run().rerun).toBe(1);
		expect(seedMeta(db).background_parent).toEqual({
			thread_id: "parent",
			call_id: "call-1",
			agent_name: "worker",
		});
		const before = queued(db);
		expect(before).toBeGreaterThan(0);
		expect(run().rerun).toBe(0);
		expect(queued(db)).toBe(before);
	});

	describe("external wakes of a settled seed (#1085 S5f)", () => {
		const wake = (id: string, state: string) =>
			db.run(
				`INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at)
				 VALUES (?, 'aux', 'aux', 'seed', ?, 1, 'route', ?, ?)`,
				[id, state, AT, AT],
			);
		const taken = (id: string) =>
			(
				db.query("SELECT outcome_taken_at FROM external_wake_sends WHERE wake_id = ?").get(id) as {
					outcome_taken_at: string | null;
				}
			).outcome_taken_at;

		it("settled branch: a settled wake is retired, a running one is left alone", () => {
			seed(db, "parent");
			message(db, "r", "parent", "tool_result", {
				toolName: "call-1",
				at: "2026-01-02T00:00:01.000Z",
			});
			wake("w-done", "stopped");
			wake("w-live", "accepted");
			expect(run().settled).toBe(1);
			expect(taken("w-done")).not.toBeNull();
			expect(taken("w-live")).toBeNull();
		});

		it("dropped branch: a settled wake is retired, a running one is left alone", () => {
			thread(db, "outer-aux", "agent");
			seed(db, "outer-aux");
			wake("w-done", "result_received");
			wake("w-live", "sending");
			expect(run().dropped).toBe(1);
			expect(taken("w-done")).not.toBeNull();
			expect(taken("w-live")).toBeNull();
		});

		it("a failed settle write retires nothing: the mark and the retire share one transaction", () => {
			seed(db, "parent");
			message(db, "r", "parent", "tool_result", {
				toolName: "call-1",
				at: "2026-01-02T00:00:01.000Z",
			});
			wake("w-done", "stopped");
			db.run(
				"CREATE TRIGGER fail_settle BEFORE UPDATE ON messages WHEN NEW.id = 'seed' BEGIN SELECT RAISE(ABORT, 'disk'); END",
			);
			const errors: string[] = [];
			recoverForegroundAuxErrands({
				db,
				siteId: SITE,
				eventBus: new TypedEventEmitter(),
				onError: (id) => errors.push(id),
			});
			expect(errors).toEqual(["seed"]);
			expect(taken("w-done")).toBeNull();
		});
	});
});

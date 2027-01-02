/**
 * #1085 R-ET174, R-ET175, R-ET176, R-ET201, R-ET207: a task run's wake is sent only after the
 * task record names it (the mark) and the hub's stored copy carries that mark and the lease.
 */
import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertDurableWork, insertRow } from "@bound/core";
import { HLC_ZERO } from "@bound/shared";
import { assembleContext, frozenClock } from "../context-assembly";
import { runExternalTurn, type TaskMarkInput } from "../external-turn-runner";
import type { ExternalWakeBuildInput } from "../external-wake-builder";
import { createTaskMarkConfirm, type TaskMark, taskCopyCarriesMark } from "../task-mark-confirm";

const SITE = "start-host";
const ROUTE = "route-host";
const HUB = "hub-host";
const THREAD = "thread-m";
const USER = "user-m";
const TASK = "task-m";
const LEASE = "lease-m";
const NOW = Date.now();
const GATE = { hubSiteId: null, minVersion: "0.0.391" };
const logger = { warn: () => {} };

let dbs: Database[] = [];
afterEach(() => {
	for (const db of dbs) db.close();
	dbs = [];
});

function seed(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	dbs.push(db);
	const at = new Date(NOW - 86_400_000).toISOString();
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'P', NULL, ?, ?, 0)",
		[USER, at, at],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 'P', ?, ?, ?, 0)",
		[THREAD, USER, at, at, at],
	);
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m1', ?, 'user', 'hello', ?, ?, 'local', 0)",
		[THREAD, at, at],
	);
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
		[ROUTE, ROUTE, new Date().toISOString()],
	);
	insertRow(
		db,
		"tasks",
		{
			id: TASK,
			type: "deferred",
			status: "running",
			trigger_spec: "in:1m",
			created_at: at,
			modified_at: at,
			deleted: 0,
			claimed_by: SITE,
			lease_id: LEASE,
		} as never,
		SITE,
	);
	return db;
}

const assemble = (db: Database) => (): ExternalWakeBuildInput => ({
	assembled: assembleContext({
		db,
		threadId: THREAD,
		userId: USER,
		currentModel: "opus",
		hostName: "h",
		siteId: SITE,
		clock: frozenClock(NOW),
		withParts: true,
	}),
	threadId: THREAD,
	model: "gemini-4-neon",
	routeId: `${ROUTE}:antigravity:gemini-4-neon`,
	routeHostSiteId: ROUTE,
	thinkingLevel: "high",
	triggers: [{ message_id: "m1" }],
	triggerCount: 1,
	ownerUserId: USER,
	agent: { kind: "main" },
	tools: [{ name: "memory" }],
	fileReadScope: "all",
	nowMs: NOW,
	confirmedWatermark: HLC_ZERO,
	taskId: TASK,
});

const wakes = (db: Database) =>
	db
		.query<{ wake_id: string; state: string; payload: string }, []>(
			`SELECT s.wake_id, s.state, w.payload FROM external_wake_sends s
			 JOIN durable_work w ON w.id = s.wake_id ORDER BY s.rowid`,
		)
		.all();

const markOf = (db: Database) =>
	(
		db.query("SELECT external_wake FROM tasks WHERE id = ?").get(TASK) as {
			external_wake: string | null;
		}
	).external_wake;

let seq = 0;
/** The route host: accepts each queued wake and answers with the next scripted answer. */
function script(db: Database, answers: Array<"stale" | "result" | "refused">): () => void {
	const done = new Set<string>();
	let stopped = false;
	void (async () => {
		while (!stopped) {
			for (const w of wakes(db)) {
				if (done.has(w.wake_id) || w.state !== "queued") continue;
				done.add(w.wake_id);
				const a = answers.shift();
				if (!a) continue;
				db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [w.wake_id]);
				const id = `answer-${++seq}`;
				insertDurableWork(db, {
					id,
					target_site_id: SITE,
					kind: a === "result" ? "result" : "error",
					payload: JSON.stringify(
						a === "result"
							? { wake_id: w.wake_id, turn_id: "t", status: "ok", final_message_id: "m1" }
							: a === "refused"
								? { error: "x", retriable: false, code: "external_wake_refused" }
								: { error: "x", retriable: false, code: "external_wake_refused", reason: "stale" },
					),
					idempotency_key: `response:${id}`,
					ref_id: w.wake_id,
					source_site: ROUTE,
				});
			}
			await new Promise((r) => setTimeout(r, 2));
		}
	})();
	return () => {
		stopped = true;
	};
}

const run = (db: Database, taskMark: TaskMarkInput) =>
	runExternalTurn({
		db,
		siteId: SITE,
		logger,
		kind: "task",
		ownerId: "task-owner",
		assemble: assemble(db),
		gate: GATE,
		requestStop: async () => false,
		pollMs: 5,
		messageWaitMs: 50,
		stopWaitMs: 50,
		taskMark,
	});

describe("task wake: mark before each send (R-ET174, R-ET175)", () => {
	it("writes the mark, waits for its confirmation, then sends a wake carrying the task ID", async () => {
		const db = seed();
		const confirmed: Array<{ mark: TaskMark; stored: string | null; queued: number }> = [];
		const stop = script(db, ["result"]);
		const r = await run(db, {
			taskId: TASK,
			leaseId: LEASE,
			confirm: async (mark) => {
				confirmed.push({ mark, stored: markOf(db), queued: wakes(db).length });
				return true;
			},
		});
		stop();
		expect(r.kind).toBe("result");
		const [sent] = wakes(db);
		expect(confirmed).toEqual([
			{
				mark: { taskId: TASK, wakeId: sent.wake_id, leaseId: LEASE },
				stored: JSON.stringify({ wakeId: sent.wake_id, routeSiteId: ROUTE }),
				queued: 0,
			},
		]);
		expect(JSON.parse(sent.payload).task_id).toBe(TASK);
	});

	it("marks again before the rebuilt send after a stale answer", async () => {
		const db = seed();
		const marks: string[] = [];
		const stop = script(db, ["stale", "result"]);
		const r = await run(db, {
			taskId: TASK,
			leaseId: LEASE,
			confirm: async (mark) => {
				marks.push(mark.wakeId);
				return true;
			},
		});
		stop();
		expect(r.kind).toBe("result");
		expect(marks).toEqual(wakes(db).map((w) => w.wake_id));
		expect(marks.length).toBe(2);
		expect(JSON.parse(markOf(db) ?? "{}").wakeId).toBe(marks[1]);
	});

	it("a redirected attempt writes its own mark before it sends", async () => {
		const db = seed();
		const seen: Array<{ wakeId: string; stored: string | null; queued: number }> = [];
		const taskMark: TaskMarkInput = {
			taskId: TASK,
			leaseId: LEASE,
			confirm: async (mark) => {
				seen.push({ wakeId: mark.wakeId, stored: markOf(db), queued: wakes(db).length });
				return true;
			},
		};
		const stop = script(db, ["refused", "result"]);
		const first = await run(db, taskMark);
		expect(first.kind).toBe("redirect");
		const second = await runExternalTurn({
			db,
			siteId: SITE,
			logger,
			kind: "task",
			ownerId: "task-owner",
			assemble: assemble(db),
			gate: GATE,
			requestStop: async () => false,
			pollMs: 5,
			messageWaitMs: 50,
			stopWaitMs: 50,
			taskMark,
			redirected: true,
			redirectedFrom: first.take,
		});
		stop();
		expect(second.kind).toBe("result");
		const sent = wakes(db).map((w) => w.wake_id);
		expect(sent).toHaveLength(2);
		expect(seen[1]).toEqual({
			wakeId: sent[1],
			stored: JSON.stringify({ wakeId: sent[1], routeSiteId: ROUTE }),
			queued: 1,
		});
		expect(seen[1]?.wakeId).not.toBe(seen[0]?.wakeId);
	});
});

describe("task wake: give up when the mark is not carried (R-ET207)", () => {
	it("sends nothing and gives the run up when the hub's copy lacks the mark", async () => {
		const db = seed();
		const r = await run(db, { taskId: TASK, leaseId: LEASE, confirm: async () => false });
		expect(r).toMatchObject({ kind: "released", take: null, markUnconfirmed: true });
		expect(wakes(db)).toEqual([]);
	});

	it("writes no mark, asks nothing and sends nothing once the lease is lost", async () => {
		const db = seed();
		db.run("UPDATE tasks SET lease_id = 'other' WHERE id = ?", [TASK]);
		let asked = false;
		const r = await run(db, {
			taskId: TASK,
			leaseId: LEASE,
			confirm: async () => {
				asked = true;
				return true;
			},
		});
		expect(r.kind).toBe("released");
		expect(asked).toBe(false);
		expect(markOf(db)).toBeNull();
		expect(wakes(db)).toEqual([]);
	});
});

describe("createTaskMarkConfirm (R-ET175, R-ET201)", () => {
	const mark = (db: Database): TaskMark => {
		db.run("UPDATE tasks SET external_wake = ? WHERE id = ?", [
			JSON.stringify({ wakeId: "w1", routeSiteId: ROUTE }),
			TASK,
		]);
		return { taskId: TASK, wakeId: "w1", leaseId: LEASE };
	};
	const ackHub = (db: Database, hlc: string) =>
		db.run(
			"INSERT OR REPLACE INTO sync_state (peer_site_id, last_received, last_sent, last_confirmed) VALUES (?, ?, ?, ?)",
			[HUB, HLC_ZERO, hlc, hlc],
		);
	const lastHlc = (db: Database) =>
		(db.query("SELECT MAX(hlc) AS h FROM change_log").get() as { h: string }).h;
	const keyedOn = (db: Database) =>
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('sync.keyed_task_merge', 'on', ?, 0)",
			[new Date().toISOString()],
		);
	/** The task row as stored here: what a hub that applied the mark would send back. */
	const stored = (db: Database) =>
		({ ...(db.query("SELECT * FROM tasks WHERE id = ?").get(TASK) as object) }) as Record<
			string,
			unknown
		>;

	it("the hub, or the only host, reads its own committed copy", async () => {
		const db = seed();
		const confirm = createTaskMarkConfirm({ db, siteId: SITE, hubSiteId: null });
		expect(await confirm({ taskId: TASK, wakeId: "w1", leaseId: LEASE })).toBe(false);
		expect(await confirm(mark(db))).toBe(true);
		expect(await confirm({ taskId: TASK, wakeId: "w1", leaseId: "other" })).toBe(false);
	});

	it("a spoke waits for the hub's ack, then reads the hub's copy back", async () => {
		const db = seed();
		keyedOn(db);
		const m = mark(db);
		const hlc = lastHlc(db);
		const pulls: string[] = [];
		const confirm = createTaskMarkConfirm({
			db,
			siteId: SITE,
			hubSiteId: HUB,
			pollMs: 2,
			pullTaskRow: async (id) => {
				pulls.push(id);
				return { failed: 0, hubRow: stored(db) };
			},
		});
		const pending = confirm(m);
		await new Promise((r) => setTimeout(r, 20));
		expect(pulls).toEqual([]);
		ackHub(db, hlc);
		expect(await pending).toBe(true);
		expect(pulls).toEqual([TASK]);
	});

	it("a spoke gives up when the hub's copy holds another host's lease", async () => {
		const db = seed();
		keyedOn(db);
		const m = mark(db);
		ackHub(db, lastHlc(db));
		const confirm = createTaskMarkConfirm({
			db,
			siteId: SITE,
			hubSiteId: HUB,
			// The hub's newer run group (another claim) replaces the local one on apply.
			pullTaskRow: async () => {
				db.run("UPDATE tasks SET lease_id = 'peer', claimed_by = 'peer', external_wake = NULL");
				return { failed: 0, hubRow: stored(db) };
			},
		});
		expect(await confirm(m)).toBe(false);
	});

	// M1: keyed merge keeps the local mark when the hub's copy is older, so only the hub's
	// copy as sent can confirm it.
	it("a spoke gives up when the hub sent an older copy without the mark", async () => {
		const db = seed();
		keyedOn(db);
		const before = stored(db);
		const m = mark(db);
		ackHub(db, lastHlc(db));
		const confirm = createTaskMarkConfirm({
			db,
			siteId: SITE,
			hubSiteId: HUB,
			pullTaskRow: async () => ({ failed: 0, hubRow: before }),
		});
		expect(await confirm(m)).toBe(false);
		// The local copy still carries the mark: only the hub's row decided.
		expect(taskCopyCarriesMark(stored(db), m)).toBe(true);
		const none = createTaskMarkConfirm({
			db,
			siteId: SITE,
			hubSiteId: HUB,
			pullTaskRow: async () => ({ failed: 0, hubRow: null }),
		});
		expect(await none(m)).toBe(false);
	});

	it("a spoke gives up when the pull failed to apply a row", async () => {
		const db = seed();
		keyedOn(db);
		const m = mark(db);
		ackHub(db, lastHlc(db));
		const confirm = createTaskMarkConfirm({
			db,
			siteId: SITE,
			hubSiteId: HUB,
			pullTaskRow: async () => ({ failed: 1, hubRow: stored(db) }),
		});
		expect(await confirm(m)).toBe(false);
	});

	it("a spoke confirms nothing while keyed task merging is off", async () => {
		const db = seed();
		const m = mark(db);
		ackHub(db, lastHlc(db));
		let pulled = false;
		const confirm = createTaskMarkConfirm({
			db,
			siteId: SITE,
			hubSiteId: HUB,
			pullTaskRow: async () => {
				pulled = true;
				return { failed: 0, hubRow: stored(db) };
			},
		});
		expect(await confirm(m)).toBe(false);
		expect(pulled).toBe(false);
	});

	it("a release ends the wait for the hub's ack at once", async () => {
		const db = seed();
		keyedOn(db);
		const m = mark(db);
		const confirm = createTaskMarkConfirm({
			db,
			siteId: SITE,
			hubSiteId: HUB,
			timeoutMs: 30_000,
			pollMs: 10_000,
			pullTaskRow: async () => ({ failed: 0, hubRow: stored(db) }),
		});
		const release = new AbortController();
		const started = Date.now();
		const pending = confirm(m, release.signal);
		await new Promise((r) => setTimeout(r, 10));
		release.abort();
		expect(await pending).toBe(false);
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	it("a spoke with no pull, a failed pull, or no ack in time confirms nothing", async () => {
		const db = seed();
		keyedOn(db);
		const m = mark(db);
		expect(await createTaskMarkConfirm({ db, siteId: SITE, hubSiteId: HUB })(m)).toBe(false);
		const late = createTaskMarkConfirm({
			db,
			siteId: SITE,
			hubSiteId: HUB,
			timeoutMs: 20,
			pollMs: 2,
			pullTaskRow: async () => ({ failed: 0, hubRow: stored(db) }),
		});
		expect(await late(m)).toBe(false);
		ackHub(db, lastHlc(db));
		const failing = createTaskMarkConfirm({
			db,
			siteId: SITE,
			hubSiteId: HUB,
			pullTaskRow: async () => {
				throw new Error("offline");
			},
		});
		expect(await failing(m)).toBe(false);
	});

	it("taskCopyCarriesMark needs the wake, the lease, running and not deleted", () => {
		const m = { taskId: TASK, wakeId: "w1", leaseId: LEASE };
		const ok = {
			status: "running",
			lease_id: LEASE,
			deleted: 0,
			external_wake: JSON.stringify({ wakeId: "w1", routeSiteId: ROUTE }),
		};
		expect(taskCopyCarriesMark(ok, m)).toBe(true);
		expect(taskCopyCarriesMark({ ...ok, status: "pending" }, m)).toBe(false);
		expect(taskCopyCarriesMark({ ...ok, deleted: 1 }, m)).toBe(false);
		expect(taskCopyCarriesMark({ ...ok, external_wake: "not json" }, m)).toBe(false);
		expect(taskCopyCarriesMark({ ...ok, external_wake: null }, m)).toBe(false);
		expect(taskCopyCarriesMark(null, m)).toBe(false);
	});
});

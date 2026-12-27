import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applySchema,
	createDatabase,
	findTaskById,
	insertMessageRow,
	insertRow,
	updateRow,
} from "@bound/core";
import { type ChangeLogEntry, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { replayEvents } from "../../../sync/src/reducers";
import { formatNotification } from "../notification-injection";
import {
	cancelRateLimitParkTasks,
	createAgentRunMarker,
	findResumeEnding,
	scheduleRateLimitResume,
} from "../rate-limit-park";
import {
	RESUME_SETTLE_MS,
	RESUME_WAIT_NOTICE_MS,
	Scheduler,
	type SchedulerConfig,
} from "../scheduler";
import { computeFiringKey, selectFiringHost, shouldDispatchHere } from "../task-resolution";
import type { AgentLoopConfig } from "../types";
import { waitFor } from "./helpers";

const OWNER = "45a75db9-0000-4000-8000-000000000001";
const THREAD = "thread-parked";
const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

interface Host {
	site: string;
	db: Database;
	runs: string[];
}

// #974: host A parks a turn, host B gets the task but not the thread row.
describe("a usage-limit resume on a host without its thread", () => {
	let dir: string;
	let a: Host;
	let b: Host;

	function open(site: string): Host {
		const db = createDatabase(join(dir, `${site}.db`));
		applySchema(db);
		const now = new Date().toISOString();
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [site]);
		db.run(
			"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, 'o', ?, ?, 0)",
			[OWNER, now, now],
		);
		return { site, db, runs: [] };
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "resume-sync-"));
		a = open("site-a");
		b = open("site-b");
	});

	afterEach(async () => {
		a.db.close();
		b.db.close();
		await cleanupTmpDir(dir);
	});

	/**
	 * Run the host's scheduler until a task due after the resume has completed.
	 * Returns its poll interval for a user who has been away for years.
	 */
	async function runPast(
		host: Host,
		clock?: () => number,
		options: { config?: SchedulerConfig; until?: (reads: number) => boolean } = {},
	): Promise<number> {
		let reads = 0;
		const monotonicNow = () => {
			reads++;
			return clock ? clock() : performance.now();
		};
		const last = randomUUID();
		const now = new Date().toISOString();
		insertRow(
			host.db,
			"tasks",
			{
				id: last,
				type: "deferred",
				status: "pending",
				trigger_spec: JSON.stringify({ type: "deferred", at: now }),
				payload: "x",
				created_at: now,
				created_by: "system",
				owner_user_id: OWNER,
				next_run_at: now,
				requires: JSON.stringify({ host: host.site }),
				run_count: 0,
				modified_at: now,
				deleted: 0,
			} as never,
			host.site,
		);
		const scheduler = new Scheduler(
			{
				db: host.db,
				config: {
					allowlist: { default_web_user: "o", users: { o: { display_name: "O" } } },
					modelBackends: { backends: [], default: "" },
				},
				optionalConfig: { mcp_servers: [] },
				eventBus: new TypedEventEmitter(),
				logger,
				siteId: host.site,
				hostName: host.site,
			} as never,
			(loop: AgentLoopConfig) =>
				({
					run: async () => {
						if (loop.threadId === THREAD) host.runs.push(loop.threadId);
						// Writes in one millisecond tie, and sync would drop the later one.
						await Bun.sleep(5);
						return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
					},
				}) as never,
			{ basePollIntervalMs: 20, monotonicNow, ...options.config },
		);
		const { stop } = scheduler.start(20);
		try {
			// Several ticks, so that a clock jump has been seen and acted on.
			const until = options.until ?? (() => reads > 6);
			await waitFor(() => until(reads) && findTaskById(host.db, last)?.status === "completed", {
				message: "later task did not complete",
				timeoutMs: 10_000,
			});
			Object.assign(scheduler, { lastUserInteractionAt: new Date(0) });
			return scheduler.getEffectivePollInterval();
		} finally {
			stop();
		}
	}

	const sync = (from: Host, to: Host, tables?: string[]) =>
		replayEvents(
			to.db,
			(
				from.db
					.query("SELECT * FROM change_log WHERE site_id = ? ORDER BY hlc")
					.all(from.site) as ChangeLogEntry[]
			).filter((entry) => !tables || tables.includes(entry.table_name)),
		);

	/** Host B's own changes to the task, which would sync. */
	const writesByB = (taskId: string) =>
		b.db.query("SELECT 1 FROM change_log WHERE row_id = ? AND site_id = ?").all(taskId, b.site);

	/** Written raw, so it stays off the change log and does not reach the other host. */
	function addThread(host: Host, agentId: string | null = null): void {
		const now = new Date().toISOString();
		host.db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted, agent_id) VALUES (?, ?, 'web', 'a', 0, ?, ?, ?, 0, ?)",
			[THREAD, OWNER, now, now, now, agentId],
		);
	}

	/** Park on A and, unless told not to, sync the task alone to B. */
	function parkOnA(toB = true): string {
		addThread(a);
		const { taskId } = scheduleRateLimitResume(a.db, a.site, {
			threadId: THREAD,
			model: "m",
			modelHint: null,
			routeId: null,
			resetsAt: Date.now() - 60_000,
			attempt: 1,
		});
		if (!toB) return taskId;
		sync(a, b);
		expect(findTaskById(b.db, taskId)?.status).toBe("pending");
		return taskId;
	}

	for (const ending of ["completed", "cancelled"] as const) {
		it(`does not undo a resume that was ${ending} while the hosts were apart`, async () => {
			const taskId = parkOnA();
			// A write in the same millisecond as the park would tie with it.
			await Bun.sleep(5);
			if (ending === "completed") await runPast(a);
			else cancelRateLimitParkTasks(a.db, a.site, THREAD);
			expect(findTaskById(a.db, taskId)?.status).toBe(ending);
			const runsBefore = a.runs.length;
			// B still has the pending copy.
			await runPast(b);

			sync(b, a);
			sync(a, b);
			// If an instant came back, let it be due.
			a.db.run("UPDATE tasks SET next_run_at = ? WHERE id = ? AND next_run_at IS NOT NULL", [
				new Date(Date.now() - 1000).toISOString(),
				taskId,
			]);
			await runPast(a);
			expect({
				a: findTaskById(a.db, taskId)?.status,
				b: findTaskById(b.db, taskId)?.status,
				extraRuns: a.runs.length - runsBefore,
				runsOnB: b.runs.length,
			}).toEqual({ a: ending, b: ending, extraRuns: 0, runsOnB: 0 });
			expect(writesByB(taskId)).toEqual([]);
			expect(b.db.query("SELECT id FROM threads WHERE id = ?").all(THREAD)).toEqual([]);
		}, 30_000);
	}

	const advisories = () => b.db.query("SELECT title FROM advisories").all();

	/** A clock that jumps by `ms` once, at its third reading. */
	function jump(ms: number): () => number {
		let reads = 0;
		return () => (++reads > 2 ? ms : 0);
	}

	it("gives one notice after a day, across restarts, and leaves the task alone", async () => {
		const taskId = parkOnA();
		const before = findTaskById(b.db, taskId);
		await runPast(b, jump(RESUME_WAIT_NOTICE_MS - 60_000));
		expect(advisories()).toEqual([]);
		// A new scheduler continues the stored wait.
		await runPast(b, jump(60_000));
		expect(advisories()).toHaveLength(1);
		b.db.run("UPDATE advisories SET deleted = 1");
		await runPast(b, jump(RESUME_WAIT_NOTICE_MS));
		expect(advisories()).toHaveLength(1);
		expect(findTaskById(b.db, taskId)).toEqual(before);
		expect(b.db.query("SELECT id FROM messages WHERE thread_id = ?").all(THREAD)).toEqual([]);
	}, 30_000);

	it("does not count a wall-clock step as waiting", async () => {
		const taskId = parkOnA();
		b.db.run("UPDATE tasks SET next_run_at = '2001-01-01T00:00:00.000Z' WHERE id = ?", [taskId]);
		await runPast(b);
		expect(advisories()).toEqual([]);
		expect(writesByB(taskId)).toEqual([]);
	}, 30_000);

	it("resumes once when the thread row arrives, after later changes had time to sync", async () => {
		const taskId = parkOnA();
		await runPast(b);
		addThread(b);
		await runPast(b);
		expect(b.runs).toEqual([]);
		expect(writesByB(taskId)).toEqual([]);
		await runPast(b, jump(RESUME_SETTLE_MS));
		await runPast(b);
		expect(b.runs).toEqual([THREAD]);
		expect(b.db.query("SELECT key FROM local_flags").all()).toEqual([]);
	}, 30_000);

	it("refuses the resume when the row that arrives is an aux's", async () => {
		const taskId = parkOnA();
		await runPast(b);
		addThread(b, "worker");
		await runPast(b, jump(RESUME_SETTLE_MS));
		await runPast(b);
		expect(b.runs).toEqual([]);
		expect(findTaskById(b.db, taskId)).toMatchObject({ status: "failed", run_count: 0 });
	}, 30_000);

	it("does not reset a resume that another host holds", async () => {
		const taskId = parkOnA();
		for (const status of ["claimed", "running", "failed"]) {
			b.db.run(
				"UPDATE tasks SET status = ?, claimed_by = 'site-a', claimed_at = '2001-01-01', heartbeat_at = '2001-01-01' WHERE id = ?",
				[status, taskId],
			);
			await runPast(b);
			expect(findTaskById(b.db, taskId)?.status).toBe(status as never);
		}
		expect(writesByB(taskId)).toEqual([]);
	}, 30_000);

	const STALE = ["claimed", "running", "failed"] as const;
	const LONG_AGO = "2001-01-01T00:00:00.000Z";

	/** Mark `sites` live on `host`, as of `at`. */
	function seen(host: Host, sites: string[], at = Date.now()): void {
		const iso = new Date(at).toISOString();
		for (const site of sites)
			host.db.run(
				"INSERT OR REPLACE INTO hosts (site_id, host_name, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
				[site, site, iso, iso],
			);
	}

	/** A held the resume when B last heard of it. A failed copy has retries left. */
	async function staleOnB(status: (typeof STALE)[number]): Promise<string> {
		const taskId = parkOnA();
		await Bun.sleep(5);
		const held = {
			status,
			claimed_by: a.site,
			claimed_at: LONG_AGO,
			lease_id: "lease-a",
			heartbeat_at: LONG_AGO,
		};
		updateRow(a.db, "tasks", taskId, held, a.site);
		sync(a, b);
		expect(findTaskById(b.db, taskId)?.status).toBe(status);
		await Bun.sleep(5);
		return taskId;
	}

	for (const status of STALE) {
		for (const ending of ["completed", "cancelled"] as const) {
			it(`does not reset a stale ${status} copy when the thread arrives before the resume's end (${ending})`, async () => {
				for (const host of [a, b]) seen(host, [a.site, b.site]);
				const taskId = await staleOnB(status);
				updateRow(a.db, "tasks", taskId, { status: ending, claimed_by: null }, a.site);
				await Bun.sleep(5);
				await runPast(b);
				addThread(b);
				await runPast(b);

				sync(b, a);
				sync(a, b);
				a.db.run("UPDATE tasks SET next_run_at = ? WHERE id = ?", [LONG_AGO, taskId]);
				await runPast(a);
				await runPast(b, jump(RESUME_SETTLE_MS));
				expect({
					a: findTaskById(a.db, taskId)?.status,
					b: findTaskById(b.db, taskId)?.status,
					runs: [...a.runs, ...b.runs],
					writesByB: writesByB(taskId).length,
				}).toEqual({ a: ending, b: ending, runs: [], writesByB: 0 });
			}, 30_000);
		}

		it(`takes over a stale ${status} copy once the settle time has passed`, async () => {
			const taskId = await staleOnB(status);
			await runPast(b);
			addThread(b);
			await runPast(b);
			expect(writesByB(taskId)).toEqual([]);
			await runPast(b, jump(RESUME_SETTLE_MS));
			// Skip the retry backoff.
			b.db.run("UPDATE tasks SET next_run_at = ? WHERE id = ? AND status = 'pending'", [
				LONG_AGO,
				taskId,
			]);
			await runPast(b);
			expect(b.runs).toEqual([THREAD]);
			expect(findTaskById(b.db, taskId)?.status).toBe("completed");
		}, 30_000);
	}

	type Row = {
		role: string;
		content?: string;
		task?: string;
		at?: string;
		metadata?: Record<string, unknown>;
	};

	/** Write a thread row on `host` through the change log. */
	async function say(host: Host, row: Row): Promise<void> {
		const { role, content = "x", task, at } = row;
		const metadata = task ? { source: "scheduler", task_id: task } : row.metadata;
		await Bun.sleep(5);
		const now = at ?? new Date().toISOString();
		insertMessageRow(
			host.db,
			{
				id: randomUUID(),
				thread_id: THREAD,
				role,
				content,
				created_at: now,
				modified_at: now,
				host_origin: host.site,
				deleted: 0,
				metadata: metadata ? JSON.stringify(metadata) : null,
			} as never,
			host.site,
		);
		await Bun.sleep(5);
	}

	/** The row that the parked turn leaves on its thread. Builds up to v0.0.356 store no task ID. */
	async function sayParked(host: Host, taskId: string, old = false): Promise<void> {
		const { at } = JSON.parse(findTaskById(host.db, taskId)?.trigger_spec ?? "{}");
		await say(host, {
			role: "developer",
			content: `[Usage limit] It resumes at ${at}.`,
			metadata: old ? undefined : { resume_task_id: taskId },
		});
	}

	/** Pass the settle time on B, and then any retry backoff. */
	async function settleOnB(taskId: string): Promise<void> {
		await runPast(b);
		await runPast(b, jump(RESUME_SETTLE_MS));
		b.db.run("UPDATE tasks SET next_run_at = ? WHERE id = ? AND status = 'pending'", [
			LONG_AGO,
			taskId,
		]);
		await runPast(b);
	}

	// #982: what the thread shows, and how the resume must end because of it.
	const ENDINGS: Array<{ name: string; rows: (task: string) => Row[]; status: string }> = [
		{
			name: "it ran",
			rows: (task) => [
				{ role: "developer", task },
				{ role: "tool_call", content: "[]" },
				{ role: "assistant", content: "done" },
			],
			status: "completed",
		},
		{
			name: "it ran and parked again",
			rows: (task) => [
				{ role: "developer", task },
				{ role: "developer", content: "[Usage limit] m hit its usage limit on route r." },
			],
			status: "completed",
		},
		{
			name: "the user cancelled the thread",
			rows: () => [{ role: "developer", content: "Agent cancelled by user on host site-a" }],
			status: "cancelled",
		},
		{
			name: "the user sent a message",
			rows: () => [{ role: "user", content: "never mind" }],
			status: "cancelled",
		},
		{
			name: "another task ran",
			rows: () => [
				{ role: "developer", task: "other" },
				{ role: "assistant", content: "other" },
			],
			status: "cancelled",
		},
		{
			name: "a notification started a turn",
			rows: () => [
				{ role: "developer", content: "[notification] New advisory: x" },
				{ role: "tool_call", content: "[]" },
			],
			status: "cancelled",
		},
	];
	for (const status of ["pending", ...STALE] as const) {
		for (const ending of ENDINGS) {
			it(`does not run a stale ${status} copy when a snapshot shows ${ending.name} and brings the task last`, async () => {
				const taskId = status === "pending" ? parkOnA() : await staleOnB(status);
				await sayParked(a, taskId);
				for (const row of ending.rows(taskId)) await say(a, row);
				updateRow(
					a.db,
					"tasks",
					taskId,
					{ status: ending.status, result: "kept", claimed_by: null },
					a.site,
				);
				await runPast(b);
				// Snapshot order: threads, messages, and much later tasks.
				addThread(b);
				sync(a, b, ["messages"]);
				await settleOnB(taskId);
				expect(b.runs).toEqual([]);
				expect(writesByB(taskId)).toEqual([]);

				sync(a, b, ["tasks"]);
				sync(b, a, ["tasks"]);
				await runPast(a);
				await runPast(b);
				expect({ runs: [...a.runs, ...b.runs], a: findTaskById(a.db, taskId) }).toMatchObject({
					runs: [],
					a: { status: ending.status, result: "kept" },
				});
			}, 30_000);
		}
	}

	// Scheduled runs do not take the thread's lock, so an interactive turn that
	// began before the park can still be writing after it.
	const UNRELATED: Array<{ name: string; rows: Row[] }> = [
		{
			name: "an older turn's tool calls",
			rows: [
				{ role: "tool_call", content: "[]" },
				{ role: "tool_result", content: "ok" },
				{ role: "tool_call", content: "[]" },
			],
		},
		{
			name: "an older turn's tool call and reply",
			rows: [
				{ role: "tool_call", content: "[]" },
				{ role: "tool_result", content: "ok" },
				{ role: "assistant", content: "older turn done" },
			],
		},
		{
			name: "a developer row",
			rows: [{ role: "developer", content: "[Turn cancelled] elsewhere" }],
		},
		{ name: "a tool_result row", rows: [{ role: "tool_result", content: "late result" }] },
		{ name: "an alert row", rows: [{ role: "alert", content: "Error: elsewhere" }] },
	];
	for (const { name, rows } of UNRELATED) {
		for (const old of [false, true]) {
			const format = old ? "a park message without a task ID" : "the park message";
			it(`still resumes once when only ${name} came after ${format}, on a host that waited`, async () => {
				const taskId = parkOnA();
				await sayParked(a, taskId, old);
				for (const row of rows) await say(a, row);
				await runPast(b);
				addThread(b);
				sync(a, b, ["messages"]);
				await settleOnB(taskId);
				await runPast(b);
				expect(b.runs).toEqual([THREAD]);
			}, 30_000);

			it(`still resumes once when only ${name} came after ${format}, on a host that had the thread`, async () => {
				const taskId = parkOnA();
				await sayParked(a, taskId, old);
				for (const row of rows) await say(a, row);
				await runPast(a);
				await runPast(a);
				expect(a.runs).toEqual([THREAD]);
				expect(findTaskById(a.db, taskId)?.status).toBe("completed");
			}, 30_000);
		}
	}

	for (const old of [false, true]) {
		it(`resumes the second of two parks with one reset time and a fast clock (first message ${old ? "without" : "with"} a task ID)`, async () => {
			const second = parkOnA();
			const { at } = JSON.parse(findTaskById(a.db, second)?.trigger_spec ?? "{}");
			await say(a, {
				role: "developer",
				content: `[Usage limit] It resumes at ${at}.`,
				metadata: old ? undefined : { resume_task_id: "first" },
				at: new Date(Date.now() + 600_000).toISOString(),
			});
			await say(a, { role: "user", content: "go on" });
			await sayParked(a, second);
			await runPast(a);
			expect(a.runs).toEqual([THREAD]);
		}, 30_000);
	}

	it("takes every kind of notification as the start of a turn, but not another resume's wakeup", async () => {
		const taskId = parkOnA();
		await sayParked(a, taskId);
		const task = findTaskById(a.db, taskId);
		if (!task) throw new Error("no task");
		const endingAfter = async (row: Row) => {
			const newest = a.db.query("SELECT max(rowid) AS n FROM messages").get() as { n: number };
			await say(a, row);
			expect(findResumeEnding(a.db, task)).toBeNull();
			await say(a, { role: "assistant" });
			const ending = findResumeEnding(a.db, task);
			a.db.run("DELETE FROM messages WHERE rowid > ?", [newest.n]);
			return ending;
		};
		for (const type of [
			"task_complete",
			"advisory_created",
			"proactive",
			"introspect",
			"background_result",
			"mcp_auth_resolution",
			"cache_warm_poke",
			"other",
		]) {
			const content = formatNotification({ type, sender: "main", source_thread: "t" });
			expect({ type, ending: await endingAfter({ role: "developer", content }) }).toEqual({
				type,
				ending: "cancelled",
			});
		}
		const { taskId: other } = scheduleRateLimitResume(a.db, a.site, {
			threadId: "elsewhere",
			model: "m",
			modelHint: null,
			routeId: null,
			resetsAt: Date.now(),
			attempt: 1,
		});
		expect(await endingAfter({ role: "developer", task: other })).toBeNull();
	}, 30_000);

	it("still finds the end after a park message without a task ID", async () => {
		const taskId = parkOnA();
		await sayParked(a, taskId, true);
		await say(a, { role: "user", content: "never mind" });
		await runPast(a);
		expect(a.runs).toEqual([]);
		expect(findTaskById(a.db, taskId)?.status).toBe("cancelled");
	}, 30_000);

	it("reads the thread of a held, ended resume once, not on every tick", async () => {
		const taskId = parkOnA();
		await sayParked(a, taskId);
		await say(a, { role: "user", content: "never mind" });
		await runPast(b);
		addThread(b);
		sync(a, b, ["messages"]);
		const spies = [spyOn(b.db, "query"), spyOn(b.db, "prepare")];
		try {
			await runPast(b, jump(RESUME_SETTLE_MS));
			const reads = spies.flatMap((spy) => spy.mock.calls.map(([text]) => String(text)));
			expect(reads.filter((text) => text.includes("'$.task_id'"))).toHaveLength(1);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		expect(b.runs).toEqual([]);
	}, 30_000);

	it("still retries a resume that was cut off after a tool call", async () => {
		const taskId = await staleOnB("running");
		await sayParked(a, taskId);
		await say(a, { role: "developer", task: taskId });
		await say(a, { role: "tool_call", content: "[]" });
		await runPast(b);
		addThread(b);
		sync(a, b, ["messages"]);
		await settleOnB(taskId);
		expect(b.runs).toEqual([THREAD]);
	}, 30_000);

	it("still resumes when the parked message came from a host with a fast clock", async () => {
		const taskId = parkOnA();
		await say(a, {
			role: "user",
			content: "do it",
			at: new Date(Date.now() + 600_000).toISOString(),
		});
		await sayParked(a, taskId);
		await runPast(a);
		expect(a.runs).toEqual([THREAD]);
	}, 30_000);

	for (const status of ["pending", ...STALE] as const) {
		for (const ending of ENDINGS) {
			it(`closes an old ${status} copy on a host that always had the thread (${ending.name})`, async () => {
				const taskId = parkOnA();
				await sayParked(a, taskId);
				for (const row of ending.rows(taskId)) await say(a, row);
				if (status !== "pending")
					a.db.run(
						"UPDATE tasks SET status = ?, claimed_by = 'site-b', claimed_at = ?, heartbeat_at = ? WHERE id = ?",
						[status, LONG_AGO, LONG_AGO, taskId],
					);
				await runPast(a);
				// Skip the retry backoff.
				a.db.run("UPDATE tasks SET next_run_at = ? WHERE id = ? AND status = 'pending'", [
					LONG_AGO,
					taskId,
				]);
				await runPast(a);
				expect(a.runs).toEqual([]);
				expect(findTaskById(a.db, taskId)?.status).toBe(ending.status as never);
			}, 30_000);
		}
	}

	it("leaves held resumes out of the due query and the base poll rate", async () => {
		const task = findTaskById(b.db, parkOnA());
		const columns = Object.keys(task ?? {}).filter((name) => name !== "id");
		for (let i = 0; i < 100; i++)
			b.db.run(
				`INSERT INTO tasks (id, ${columns}) SELECT 'held-${i}', ${columns} FROM tasks WHERE id = ?`,
				[task?.id ?? ""],
			);
		const interval = await runPast(b);
		expect(b.runs).toEqual([]);
		expect(interval).toBe(200);
	}, 60_000);

	// #983: the wakeup used to be written before the model was checked.
	it("takes no wakeup from a task whose model was refused, so an older turn's reply proves nothing", async () => {
		const taskId = parkOnA();
		a.db.run("UPDATE tasks SET next_run_at = '2999-01-01T00:00:00.000Z' WHERE id = ?", [taskId]);
		await sayParked(a, taskId);
		const now = new Date().toISOString();
		insertRow(
			a.db,
			"tasks",
			{
				id: "refused",
				type: "deferred",
				status: "pending",
				trigger_spec: JSON.stringify({ type: "deferred", at: now }),
				payload: "x",
				created_at: now,
				created_by: "system",
				owner_user_id: OWNER,
				thread_id: THREAD,
				next_run_at: LONG_AGO,
				model_hint: "gone",
				run_count: 0,
				modified_at: now,
				deleted: 0,
			} as never,
			a.site,
		);
		const modelValidator = () => ({ ok: false as const, error: "gone", permanent: true });
		await runPast(a, undefined, { config: { modelValidator } });
		expect(findTaskById(a.db, "refused")?.status).toBe("failed");
		// Written by an older build, so nothing names its run.
		await say(a, { role: "assistant", content: "older turn done" });
		const task = findTaskById(a.db, taskId);
		if (!task) throw new Error("no task");
		expect(findResumeEnding(a.db, task)).toBeNull();
	}, 30_000);

	it("checks a remembered ending again when the missing task row it relied on arrives", async () => {
		const taskId = parkOnA();
		const { taskId: other } = scheduleRateLimitResume(a.db, a.site, {
			threadId: "elsewhere",
			model: "m",
			modelHint: null,
			routeId: null,
			resetsAt: Date.now() + 3_600_000,
			attempt: 1,
		});
		await sayParked(a, taskId);
		await say(a, { role: "developer", task: other });
		await say(a, { role: "assistant", content: "another resume's reply" });
		await runPast(b);
		addThread(b);
		sync(a, b, ["messages"]);
		let ticks = 0;
		let runsBeforeRow = -1;
		await runPast(
			b,
			() => {
				ticks++;
				if (ticks === 10) {
					runsBeforeRow = b.runs.length;
					sync(a, b, ["tasks"]);
				}
				return ticks > 2 ? RESUME_SETTLE_MS : 0;
			},
			{ until: (reads) => findTaskById(b.db, taskId)?.status === "completed" || reads > 150 },
		);
		expect({ runsBeforeRow, runs: b.runs }).toEqual({ runsBeforeRow: 0, runs: [THREAD] });
	}, 30_000);

	// #989: a snapshot brings the park message before the task row. A turn that
	// starts on B in between cannot cancel a row it does not have.
	describe("a new turn on a host without the resume's task row", () => {
		const reply = (marker: unknown) => ({
			role: "assistant",
			content: "new turn",
			metadata: { agent_run: marker },
		});

		/** Sync B's messages to A and let every host run what is due. */
		async function finish(taskId: string) {
			sync(b, a, ["messages"]);
			await runPast(a);
			sync(a, b, ["messages", "tasks"]);
			await runPast(b);
			return { runs: [...a.runs, ...b.runs], status: findTaskById(a.db, taskId)?.status };
		}

		it("replaces the resume when it had the park message", async () => {
			const taskId = parkOnA(false);
			addThread(b);
			await sayParked(a, taskId);
			sync(a, b, ["messages"]);
			expect(findTaskById(b.db, taskId)).toBeNull();
			await say(b, { role: "developer", content: "[notification] New advisory: x" });
			await say(b, reply(createAgentRunMarker(b.db, THREAD, undefined)));
			expect(await finish(taskId)).toEqual({ runs: [], status: "cancelled" });
		}, 30_000);

		it("leaves the resume due when it began before the park message arrived", async () => {
			const taskId = parkOnA(false);
			addThread(b);
			const marker = createAgentRunMarker(b.db, THREAD, undefined);
			await sayParked(a, taskId);
			sync(a, b, ["messages"]);
			await say(b, reply(marker));
			expect(await finish(taskId)).toEqual({ runs: [THREAD], status: "completed" });
		}, 30_000);

		it("leaves the resume to be retried when its wakeup shows that it had begun", async () => {
			const taskId = parkOnA(false);
			addThread(b);
			await sayParked(a, taskId);
			await say(a, { role: "developer", task: taskId });
			sync(a, b, ["messages"]);
			await say(b, reply(createAgentRunMarker(b.db, THREAD, undefined)));
			expect(await finish(taskId)).toEqual({ runs: [THREAD], status: "completed" });
		}, 30_000);

		it("does not replace the resume when the new run is itself a resume", async () => {
			const taskId = parkOnA(false);
			await sayParked(a, taskId);
			sync(a, b, ["messages"]);
			const { taskId: other } = scheduleRateLimitResume(b.db, b.site, {
				threadId: THREAD,
				model: "m",
				modelHint: null,
				routeId: null,
				resetsAt: Date.now(),
				attempt: 1,
			});
			expect(createAgentRunMarker(b.db, THREAD, other).ended_resumes).toBeUndefined();
			expect(createAgentRunMarker(b.db, THREAD, undefined).ended_resumes).toHaveProperty(taskId);
		});
	});

	it("stops waiting for a resume that was soft-deleted", async () => {
		const taskId = parkOnA();
		await runPast(b);
		expect(b.db.query("SELECT key FROM local_flags").all()).toHaveLength(1);
		b.db.run("UPDATE tasks SET deleted = 1 WHERE id = ?", [taskId]);
		await runPast(b);
		expect(b.db.query("SELECT key FROM local_flags").all()).toEqual([]);
	}, 30_000);

	it("gives each held resume on a thread its own notice", async () => {
		parkOnA();
		await runPast(b, jump(RESUME_WAIT_NOTICE_MS));
		await runPast(b, jump(RESUME_WAIT_NOTICE_MS));
		expect(advisories()).toHaveLength(1);
		a.db.run("DELETE FROM threads");
		await Bun.sleep(5);
		parkOnA();
		await runPast(b);
		await runPast(b, jump(RESUME_WAIT_NOTICE_MS));
		expect(advisories()).toHaveLength(2);
	}, 30_000);

	const realNow = Date.now;
	afterEach(() => {
		Date.now = realNow;
	});

	it("reaches the host with the thread within one round, and runs once", async () => {
		const taskId = parkOnA();
		for (const turn of [0, 1]) {
			Date.now = () => realNow() + turn * 5 * 60_000;
			for (const host of [a, b]) seen(host, [a.site, b.site]);
			await runPast(b);
			await runPast(a);
		}
		expect({ a: a.runs, b: b.runs }).toEqual({ a: [THREAD], b: [] });
		expect(writesByB(taskId)).toEqual([]);
	}, 30_000);

	/** The parked task under other ids, so that the hash order varies. */
	function firings(count: number) {
		const task = findTaskById(b.db, parkOnA());
		if (!task) throw new Error("no task");
		return Array.from({ length: count }, (_, i) => ({ ...task, id: `resume-${i}` }));
	}

	const SITES = ["site-a", "site-b", "site-c"];

	it("is picked by exactly one host while some hosts run a build with the old hash order", () => {
		seen(b, SITES);
		for (const task of firings(30)) {
			// Builds up to v0.0.356 always take the first host in the hash order.
			const old = selectFiringHost(
				computeFiringKey(task.id, task.next_run_at) ?? "",
				SITES.map((site) => ({ siteId: site, hostName: site })),
			);
			for (let mix = 0; mix < 2 ** SITES.length; mix++) {
				const picked = SITES.filter((site, i) =>
					mix & (1 << i) ? shouldDispatchHere(b.db, task, site, site) : site === old,
				);
				expect({ task: task.id, mix, picked }).toEqual({ task: task.id, mix, picked: [old ?? ""] });
			}
		}
	});

	it("is offered to each live host in turn, the parking host included", () => {
		for (const task of firings(10)) {
			const turns = [1, 6, 11].map((minutes) => {
				const at = Date.parse(task.next_run_at ?? "") + minutes * 60_000;
				Date.now = () => at;
				seen(b, SITES, at);
				return SITES.filter((site) => shouldDispatchHere(b.db, task, site, site));
			});
			expect(turns.map((turn) => turn.length)).toEqual([1, 1, 1]);
			expect(turns.flat().sort()).toEqual(SITES);
		}
	});
});

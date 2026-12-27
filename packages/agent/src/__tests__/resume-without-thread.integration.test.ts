import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, createDatabase, findTaskById, insertRow, updateRow } from "@bound/core";
import { type ChangeLogEntry, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { replayEvents } from "../../../sync/src/reducers";
import { cancelRateLimitParkTasks, scheduleRateLimitResume } from "../rate-limit-park";
import { RESUME_SETTLE_MS, RESUME_WAIT_NOTICE_MS, Scheduler } from "../scheduler";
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

	/** Run the host's scheduler until a task due after the resume has completed. */
	async function runPast(host: Host, clock?: () => number): Promise<void> {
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
			{ basePollIntervalMs: 20, monotonicNow },
		);
		const { stop } = scheduler.start(20);
		try {
			// Several ticks, so that a clock jump has been seen and acted on.
			await waitFor(() => reads > 6 && findTaskById(host.db, last)?.status === "completed", {
				message: "later task did not complete",
				timeoutMs: 10_000,
			});
		} finally {
			stop();
		}
	}

	const sync = (from: Host, to: Host) =>
		replayEvents(
			to.db,
			from.db
				.query("SELECT * FROM change_log WHERE site_id = ? ORDER BY hlc")
				.all(from.site) as ChangeLogEntry[],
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

	/** Park on A and sync the task alone to B. */
	function parkOnA(): string {
		addThread(a);
		const { taskId } = scheduleRateLimitResume(a.db, a.site, {
			threadId: THREAD,
			model: "m",
			modelHint: null,
			routeId: null,
			resetsAt: Date.now() - 60_000,
			attempt: 1,
		});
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

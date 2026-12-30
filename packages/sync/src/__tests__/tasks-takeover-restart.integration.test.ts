// #954: a peer's takeover must reach a restarted host before the startup hold
// lets an overdue task fire there a second time. Two real hosts over WS.
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { createChangeLogEntry } from "@bound/core";
import type { ChangelogPushPayload } from "../ws-frames.js";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

const TASK = "task-954";
const STALE = "2026-12-01T00:00:00.000Z";
const TAKEN = "2026-12-01T00:10:00.000Z";

function taskRow(claimedBy: string | null, modifiedAt: string) {
	return {
		id: TASK,
		type: "deferred",
		status: claimedBy ? "running" : "pending",
		trigger_spec: "manual",
		payload: "errand",
		thread_id: null,
		claimed_by: claimedBy,
		claimed_at: claimedBy ? modifiedAt : null,
		lease_id: claimedBy ? "peer-lease" : null,
		next_run_at: STALE,
		run_count: 0,
		inject_mode: "status",
		created_at: STALE,
		created_by: "system",
		modified_at: modifiedAt,
		deleted: 0,
	};
}

/** A raw write, so the shared test bus pushes nothing live. */
function putTask(db: Database, row: ReturnType<typeof taskRow>): void {
	const cols = Object.keys(row);
	db.run(
		`INSERT OR REPLACE INTO tasks (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
		Object.values(row) as never,
	);
}

function claimedBy(db: Database): string | null {
	return (
		(
			db.query("SELECT claimed_by FROM tasks WHERE id = ?").get(TASK) as {
				claimed_by: string | null;
			}
		)?.claimed_by ?? null
	);
}

interface SpokeInternals {
	tasksCaughtUp: boolean;
	lastBackfillAt: number;
	backfillRunning: boolean;
}

let cluster: WsTestCluster | undefined;
let release: Array<() => void> = [];

afterEach(async () => {
	for (const fn of release.splice(0)) fn();
	await cluster?.cleanup();
	cluster = undefined;
});

async function start(): Promise<WsTestCluster> {
	cluster = await createWsTestCluster({
		spokeCount: 1,
		basePort: 0,
		testRunId: `takeover-${randomBytes(4).toString("hex")}`,
	});
	const transport = cluster.spokes[0].wsTransport;
	await waitFor({
		description: "the spoke's first backfill to settle",
		observe: () => (transport as unknown as SpokeInternals).backfillRunning,
		isReady: (running) => !running && transport.hasCaughtUpTasks(),
		timeoutMs: 10_000,
	});
	return cluster;
}

describe("a peer's takeover reaches a restarted host (#954)", () => {
	it("restarted spoke: applies the hub's takeover before a long first backfill ends", async () => {
		const { hub, spokes } = await start();
		const spoke = spokes[0];
		// The spoke went down holding the task as due; a peer took it over meanwhile.
		putTask(spoke.db, taskRow(null, STALE));
		putTask(hub.db, taskRow("peer", TAKEN));

		// The full first backfill after days offline is long: the hub withholds it.
		const original = hub.wsTransport.handleConsistencyRequest.bind(hub.wsTransport);
		let heldFull = 0;
		hub.wsTransport.handleConsistencyRequest = (peer, payload) => {
			if (payload.tables.length > 1) {
				heldFull++;
				release.push(() => original(peer, payload));
				return;
			}
			original(peer, payload);
		};

		// A new process: nothing caught up, no cooldown, a first connect.
		const internals = spoke.wsTransport as unknown as SpokeInternals;
		internals.tasksCaughtUp = false;
		internals.lastBackfillAt = 0;
		(spoke.wsClient as unknown as { hasOpenedOnce: boolean }).hasOpenedOnce = false;
		spoke.wsClient.forceReconnect("#954 restart");

		// The scheduler's hold ends on this signal; the takeover must be here by then.
		await waitFor({
			description: "tasks caught up while the full backfill is still held",
			observe: () => spoke.wsTransport.hasCaughtUpTasks(),
			isReady: (done) => done,
			timeoutMs: 10_000,
		});
		expect(claimedBy(spoke.db)).toBe("peer");
		// The full exchange follows the tasks-only pass and is still held.
		await waitFor({
			description: "the full backfill request to reach the hub",
			observe: () => heldFull,
			isReady: (n) => n > 0,
			timeoutMs: 10_000,
		});
	});

	it("restarted hub: a reconnecting spoke's takeover arrives behind its whole backlog", async () => {
		const { hub, spokes } = await start();
		const spoke = spokes[0];
		putTask(hub.db, taskRow(null, STALE));
		const pushes: ChangelogPushPayload[] = [];
		const original = hub.wsTransport.handleChangelogPush.bind(hub.wsTransport);
		hub.wsTransport.handleChangelogPush = (peer, payload) => {
			pushes.push(payload);
			original(peer, payload);
		};

		// While the hub was down the spoke wrote a backlog, then took the task over.
		spoke.db.exec("BEGIN IMMEDIATE");
		for (let i = 0; i < 450; i++) {
			const row = {
				id: `f${i}`,
				path: `backlog/${i}.txt`,
				content: "x".repeat(200),
				is_binary: 0,
				size_bytes: 200,
				created_at: STALE,
				modified_at: STALE,
				deleted: 0,
				created_by: "spoke",
				host_origin: "spoke",
			};
			spoke.db.run(
				"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				Object.values(row) as never,
			);
			createChangeLogEntry(spoke.db, "files", row.id, spoke.siteId, row);
		}
		const takeover = taskRow(spoke.siteId, TAKEN);
		putTask(spoke.db, takeover);
		createChangeLogEntry(spoke.db, "tasks", TASK, spoke.siteId, takeover);
		spoke.db.exec("COMMIT");

		spoke.wsClient.forceReconnect("#954 hub restart");
		await waitFor({
			description: "the takeover replayed to the hub",
			observe: () => claimedBy(hub.db),
			isReady: (by) => by === spoke.siteId,
			timeoutMs: 10_000,
		});

		// Replay is in HLC order, so the takeover waits for every earlier entry.
		// A backlog that takes the spoke longer than the hub's 60 s hold to send
		// delivers it after the hub has already fired the task (documented limit).
		const withTask = pushes.findIndex((p) => p.entries.some((e) => e.table_name === "tasks"));
		const filesBefore = pushes
			.slice(0, withTask + 1)
			.flatMap((p) => p.entries)
			.filter((e) => e.table_name === "files").length;
		expect(pushes.length).toBeGreaterThan(1);
		expect(withTask).toBe(pushes.length - 1);
		expect(filesBefore).toBe(450);
	});
});

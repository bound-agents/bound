import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema, createDatabase, insertRow } from "@bound/core";
import type { Task } from "@bound/shared";
import { HLC_ZERO, SYSTEM_TASK_OWNER } from "@bound/shared";
import {
	computeFiringKey,
	hasUnreplicatedLocalTaskChange,
	selectFiringHost,
	shouldDispatchHere,
} from "../task-resolution";

/**
 * #592: HRW candidacy reads inbound freshness only. Under an asymmetric stall
 * (remote heartbeats still arriving, local outbound drain wedged) the remote
 * winner never received this host's task row, so the local host must not step
 * aside and strand the firing in `pending`.
 */
describe("shouldDispatchHere under an asymmetric outbound sync stall (#592)", () => {
	let db: Database;
	const localSite = "local-site";
	const nextRunAt = "2026-12-11T12:00:00.000Z";
	let remoteSite: string;

	function registerHost(siteId: string, hostName: string): void {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
			[siteId, hostName, now, now],
		);
	}

	function setPeerConfirmed(peerSiteId: string, lastConfirmed: string): void {
		db.run(
			`INSERT INTO sync_state (peer_site_id, last_received, last_sent, last_confirmed, last_sync_at, sync_errors)
			 VALUES (?, ?, ?, ?, ?, 0)
			 ON CONFLICT(peer_site_id) DO UPDATE SET last_confirmed = excluded.last_confirmed`,
			[peerSiteId, HLC_ZERO, HLC_ZERO, lastConfirmed, new Date().toISOString()],
		);
	}

	function createLocalTask(id: string): Task {
		const now = new Date().toISOString();
		const row = {
			id,
			type: "deferred",
			status: "pending",
			trigger_spec: JSON.stringify({ type: "deferred", at: nextRunAt }),
			payload: null,
			created_at: now,
			created_by: "test",
			thread_id: null,
			origin_thread_id: null,
			owner_user_id: SYSTEM_TASK_OWNER,
			claimed_by: null,
			claimed_at: null,
			lease_id: null,
			next_run_at: nextRunAt,
			last_run_at: null,
			run_count: 0,
			max_runs: null,
			requires: null,
			model_hint: null,
			no_history: 0,
			inject_mode: "status",
			depends_on: null,
			require_success: 0,
			alert_threshold: 5,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			allow_fallback: 0,
			system_prompt_addition: null,
			heartbeat_at: null,
			result: null,
			error: null,
			modified_at: now,
			deleted: 0,
		};
		insertRow(db, "tasks", row, localSite);
		return row as unknown as Task;
	}

	function latestTaskHlc(taskId: string): string {
		const row = db
			.query("SELECT max(hlc) AS hlc FROM change_log WHERE table_name = 'tasks' AND row_id = ?")
			.get(taskId) as { hlc: string };
		return row.hlc;
	}

	/** Pick a remote site id that wins the rendezvous for this firing. */
	function remoteWinnerFor(taskId: string): string {
		const key = computeFiringKey(taskId, nextRunAt) as string;
		for (let i = 0; i < 1000; i++) {
			const candidate = `remote-${i}`;
			const winner = selectFiringHost(key, [
				{ siteId: localSite, hostName: "local" },
				{ siteId: candidate, hostName: "remote" },
			]);
			if (winner === candidate) return candidate;
		}
		throw new Error("no remote winner found");
	}

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
	});

	afterEach(() => {
		db.close();
	});

	function setup(): Task {
		const taskId = randomUUID();
		remoteSite = remoteWinnerFor(taskId);
		registerHost(localSite, "local");
		registerHost(remoteSite, "remote"); // fresh inbound heartbeat
		return createLocalTask(taskId);
	}

	it("dispatches locally when the remote winner never acked the local task write", () => {
		const task = setup();
		// Outbound drain stalled: the peer has confirmed nothing from us.
		setPeerConfirmed(remoteSite, HLC_ZERO);

		expect(shouldDispatchHere(db, task, "local", localSite, undefined, 0)).toBe(true);
	});

	it("dispatches locally on a spoke whose hub has not confirmed the write", () => {
		const task = setup();
		// Spoke view: the only direct peer is the hub, not the remote winner.
		setPeerConfirmed("hub-site", HLC_ZERO);

		expect(shouldDispatchHere(db, task, "local", localSite, undefined, 0)).toBe(true);
	});

	it("still defers to the remote winner while the unacked write is inside the grace window", () => {
		const task = setup();
		setPeerConfirmed(remoteSite, HLC_ZERO);

		expect(shouldDispatchHere(db, task, "local", localSite)).toBe(false);
	});

	it("defers to the remote winner once the peer has confirmed the task write", () => {
		const task = setup();
		setPeerConfirmed(remoteSite, latestTaskHlc(task.id));

		expect(shouldDispatchHere(db, task, "local", localSite, undefined, 0)).toBe(false);
	});

	it("defers to the remote winner when the task row was authored by a peer", () => {
		const taskId = randomUUID();
		remoteSite = remoteWinnerFor(taskId);
		registerHost(localSite, "local");
		registerHost(remoteSite, "remote");
		// Row arrived from the peer: its change_log entry carries the peer's site id.
		const task = createLocalTask(taskId);
		db.run("UPDATE change_log SET site_id = ? WHERE row_id = ?", [remoteSite, taskId]);
		setPeerConfirmed(remoteSite, HLC_ZERO);

		expect(shouldDispatchHere(db, task, "local", localSite, undefined, 0)).toBe(false);
	});

	it("treats a cluster with no sync peers as replicated", () => {
		const task = setup();
		expect(hasUnreplicatedLocalTaskChange(db, task.id, localSite, remoteSite, 0)).toBe(false);
	});

	it("measures the grace window from the local write's change_log timestamp", () => {
		const task = setup();
		setPeerConfirmed(remoteSite, HLC_ZERO);
		const writtenAt = Date.now();
		const grace = 60_000;

		expect(
			hasUnreplicatedLocalTaskChange(db, task.id, localSite, remoteSite, grace, writtenAt + 1_000),
		).toBe(false);
		expect(
			hasUnreplicatedLocalTaskChange(
				db,
				task.id,
				localSite,
				remoteSite,
				grace,
				writtenAt + grace + 5_000,
			),
		).toBe(true);
	});
});

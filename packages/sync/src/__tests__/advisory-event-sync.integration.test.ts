import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { insertDurableWork, insertRow, updateRow } from "@bound/core";
import type { EventMap } from "@bound/shared";
import { clearColumnCache } from "../reducers.js";
import { type WsTestCluster, createWsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

/**
 * #343: an advisory transition made on host A (the hub) reaches host B (a
 * spoke) as one `advisory:changed` event after sync, and a replayed change does
 * not emit again. The spoke's delivery listener (`registerAdvisoryEventDelivery`
 * in @bound/agent, covered by agent/src/__tests__/advisory-events.test.ts) turns
 * that event into the waiting task's intake row and wakeup; it is simulated
 * here with core primitives because @bound/sync sits below @bound/agent.
 */
describe("advisory transition events across hosts", () => {
	let cluster: WsTestCluster;

	beforeEach(async () => {
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: randomBytes(6).toString("hex"),
		});
		// The harness schema predates the #93/#192 advisory provenance columns.
		for (const db of [cluster.hub.db, cluster.spokes[0].db]) {
			db.run("ALTER TABLE advisories ADD COLUMN thread_id TEXT");
			db.run("ALTER TABLE advisories ADD COLUMN resolved_by TEXT");
			db.run("ALTER TABLE advisories ADD COLUMN resolution_note TEXT");
		}
		clearColumnCache();
	});

	afterEach(async () => {
		clearColumnCache();
		await cluster.cleanup();
	});

	it("approve on the hub wakes the spoke's waiting task once; a replay does not re-wake", async () => {
		const hub = cluster.hub;
		const spoke = cluster.spokes[0];
		const wakeups: EventMap["connector:event"][] = [];
		cluster.hub.eventBus.on("connector:event", (e) => wakeups.push(e));
		// The hub writes without emitting locally, so every advisory:changed seen
		// here comes from the spoke transport's onApplied branch. Minimal stand-in
		// for the agent delivery listener: one idempotent intake row per
		// (task, transition, status, stamp), connector:event only on a new row.
		const changes: EventMap["advisory:changed"][] = [];
		spoke.eventBus.on("advisory:changed", (event) => {
			changes.push(event);
			if (event.transition !== "status") return;
			const key = `advisory:${event.status}:${event.id}`;
			const task = spoke.db
				.query("SELECT id, thread_id FROM tasks WHERE trigger_spec = ? AND deleted = 0")
				.get(key) as { id: string; thread_id: string } | null;
			if (!task) return;
			const inserted = insertDurableWork(spoke.db, {
				id: randomUUID(),
				target_site_id: spoke.siteId,
				kind: "advisory_event",
				payload: JSON.stringify(event),
				idempotency_key: `advisory_event:${task.id}:${key}:${event.transition}:${event.status}:${event.stamp}`,
				ref_id: task.thread_id,
			});
			if (inserted) {
				spoke.eventBus.emit("connector:event", {
					trigger_key: key,
					task_id: task.id,
					handle_id: "",
					batch_size: 1,
				});
			}
		});

		const advisoryId = randomUUID();
		const proposedAt = new Date().toISOString();
		insertRow(
			hub.db,
			"advisories",
			{
				id: advisoryId,
				type: "general",
				status: "proposed",
				title: "deploy prod",
				detail: "stage and ship",
				action: "deploy",
				impact: "prod",
				evidence: "plan",
				proposed_at: proposedAt,
				defer_until: null,
				resolved_at: null,
				modified_at: proposedAt,
				created_by: hub.siteId,
				thread_id: null,
				resolved_by: null,
				resolution_note: null,
				deleted: 0,
			},
			hub.siteId,
		);
		hub.wsTransport.drainChangelog(spoke.siteId);
		await waitFor({
			description: "advisory replicated to spoke",
			observe: () => spoke.db.query("SELECT id FROM advisories WHERE id = ?").get(advisoryId),
			isReady: (row) => row !== null,
			timeoutMs: 5_000,
		});

		// The waiting task lives on the spoke only (a local fixture row).
		const taskId = randomUUID();
		const threadId = randomUUID();
		const now = new Date().toISOString();
		spoke.db.run(
			`INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, inject_mode, created_at, created_by, modified_at, deleted)
			 VALUES (?, 'event', 'pending', ?, NULL, ?, 'results', ?, ?, ?, 0)`,
			[taskId, `advisory:approved:${advisoryId}`, threadId, now, spoke.siteId, now],
		);

		// Leave the LWW millisecond timestamp room to advance strictly.
		await new Promise((r) => setTimeout(r, 5));
		const resolvedAt = new Date().toISOString();
		updateRow(
			hub.db,
			"advisories",
			advisoryId,
			{
				status: "approved",
				resolved_at: resolvedAt,
				resolved_by: "operator-1",
				resolution_note: "ship it",
			},
			hub.siteId,
		);
		hub.wsTransport.drainChangelog(spoke.siteId);

		const rows = await waitFor({
			description: "advisory_event intake on spoke",
			observe: () =>
				spoke.db
					.query("SELECT ref_id, payload FROM durable_work WHERE kind = 'advisory_event'")
					.all() as Array<{ ref_id: string; payload: string }>,
			isReady: (r) => r.length > 0,
			timeoutMs: 5_000,
		});
		expect(rows).toHaveLength(1);
		expect(rows[0].ref_id).toBe(threadId);
		expect(JSON.parse(rows[0].payload)).toMatchObject({
			status: "approved",
			resolution_note: "ship it",
		});
		expect(wakeups).toEqual([
			{
				trigger_key: `advisory:approved:${advisoryId}`,
				task_id: taskId,
				handle_id: "",
				batch_size: 1,
			},
		]);
		expect(
			hub.db.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'advisory_event'").get(),
		).toEqual({ n: 0 });

		// Replay the hub's advisory change-log entries at the spoke.
		const entries = (
			hub.db
				.query(
					"SELECT hlc, table_name, row_id, site_id, timestamp, row_data FROM change_log WHERE table_name = 'advisories' AND row_id = ? ORDER BY hlc",
				)
				.all(advisoryId) as Array<{
				hlc: string;
				table_name: string;
				row_id: string;
				site_id: string;
				timestamp: string;
				row_data: string;
			}>
		).map((e) => ({ ...e, row_data: JSON.parse(e.row_data) as Record<string, unknown> }));
		expect(entries.length).toBeGreaterThan(0);
		spoke.wsTransport.handleChangelogPush(hub.siteId, { entries });

		await new Promise((r) => setTimeout(r, 50));
		expect(
			spoke.db.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'advisory_event'").get(),
		).toEqual({ n: 1 });
		expect(wakeups).toHaveLength(1);
		expect(changes.map((c) => [c.transition, c.status])).toEqual([
			["created", "proposed"],
			["status", "approved"],
		]);
	});
});

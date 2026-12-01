import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { insertRow, updateRow } from "@bound/core";
import type { EventMap } from "@bound/shared";
import { clearColumnCache } from "../reducers.js";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

/**
 * #351: a task row that changes status on one host reaches the other as a
 * `task:status` event when the sync transport applies it, so the connector
 * leader can end a typing indicator for an event turn that ran elsewhere.
 */
describe("task status events across hosts", () => {
	let cluster: WsTestCluster;

	beforeEach(async () => {
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: randomBytes(6).toString("hex"),
		});
		clearColumnCache();
	});

	afterEach(async () => {
		clearColumnCache();
		await cluster.cleanup();
	});

	it("emits task:status on the receiving host for each applied tasks row", async () => {
		const hub = cluster.hub;
		const spoke = cluster.spokes[0];
		const seen: EventMap["task:status"][] = [];
		spoke.eventBus.on("task:status", (event) => seen.push(event));

		const taskId = randomUUID();
		const threadId = randomUUID();
		const now = new Date().toISOString();
		insertRow(
			hub.db,
			"tasks",
			{
				id: taskId,
				type: "event",
				status: "running",
				trigger_spec: `connector:event:${taskId}`,
				thread_id: threadId,
				inject_mode: "results",
				created_by: hub.siteId,
				created_at: now,
				modified_at: now,
				deleted: 0,
			},
			hub.siteId,
		);
		hub.wsTransport.drainChangelog(spoke.siteId);
		await waitFor({
			description: "running task:status on spoke",
			observe: () => seen.length,
			isReady: (n) => n >= 1,
			timeoutMs: 5_000,
		});

		// Leave the LWW millisecond timestamp room to advance strictly.
		await new Promise((r) => setTimeout(r, 5));
		updateRow(hub.db, "tasks", taskId, { status: "pending" }, hub.siteId);
		hub.wsTransport.drainChangelog(spoke.siteId);
		await waitFor({
			description: "pending task:status on spoke",
			observe: () => seen.length,
			isReady: (n) => n >= 2,
			timeoutMs: 5_000,
		});

		expect(seen).toEqual([
			{ task_id: taskId, status: "running", thread_id: threadId },
			{ task_id: taskId, status: "pending", thread_id: threadId },
		]);
	});
});

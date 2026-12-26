import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { createWsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

// #942: the scheduler holds recovered tasks until this reports true.
it("reports tasks caught up only after a backfill with the hub covers them", async () => {
	const cluster = await createWsTestCluster({
		spokeCount: 1,
		basePort: 0,
		testRunId: `tasks-catch-up-${randomBytes(4).toString("hex")}`,
	});
	try {
		const transport = cluster.spokes[0].wsTransport;
		await waitFor({
			description: "the spoke's first backfill to cover tasks",
			observe: () => transport.hasCaughtUpTasks(),
			isReady: (done) => done,
			timeoutMs: 5_000,
		});
		// A later disconnect does not undo it: this process already saw the takeovers.
		transport.removePeer(cluster.hub.siteId);
		expect(transport.hasCaughtUpTasks()).toBe(true);
		// A hub never pulls from its spokes, so it has only the bounded wait.
		expect(cluster.hub.wsTransport.hasCaughtUpTasks()).toBe(false);
	} finally {
		await cluster.cleanup();
	}
});

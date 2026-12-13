import { afterEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";

/**
 * #678: createWsTestCluster must hand back a cluster whose hub and spokes have
 * already registered each other as peers, so a test's first exchange cannot
 * race the handshake and fail with "Not connected to hub".
 */
describe("createWsTestCluster readiness (#678)", () => {
	let cluster: WsTestCluster | undefined;

	afterEach(async () => {
		await cluster?.cleanup();
		cluster = undefined;
	});

	it("resolves only after every spoke and the hub register each other", async () => {
		cluster = await createWsTestCluster({
			spokeCount: 3,
			basePort: 0,
			testRunId: `ready-${randomBytes(4).toString("hex")}`,
		});
		const hub = cluster.hub;
		for (const spoke of cluster.spokes) {
			expect(spoke.wsTransport.hasPeer(hub.siteId)).toBe(true);
			expect(hub.wsTransport.hasPeer(spoke.siteId)).toBe(true);
		}
	});
});

import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { createAgentTools } from "@bound/agent";
import {
	type AppContext,
	applySchema,
	getClusterGuestLayer,
	publishClusterGuestLayer,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { initSandbox } from "../commands/start/sandbox";

it("keeps guest-layer removal out of agent tools and the bms_bash guest", async () => {
	using db = new Database(":memory:");
	applySchema(db);
	publishClusterGuestLayer(
		db,
		"alpine",
		{
			v: 1,
			generation: 1,
			manifest: "a".repeat(64),
			origin: "test-site",
			files: 1,
			bytes: 3,
			arch: "aarch64",
			image: "test",
		},
		"test-site",
	);
	const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
	const eventBus = new TypedEventEmitter();
	const tools = createAgentTools({
		db,
		siteId: "test-site",
		eventBus,
		logger,
		threadId: "test-thread",
		mcpClients: new Map(),
	});
	for (const tool of tools) {
		const definition = JSON.stringify(tool.toolDefinition);
		expect(definition).not.toMatch(/guest.layer|clearClusterGuestLayer/);
	}
	const appContext = {
		db,
		logger,
		eventBus,
		hostName: "test-host",
		siteId: "test-site",
		config: {},
		optionalConfig: {
			sync: { ok: true, value: {} },
			sandbox: { ok: true, value: { distro: "builtin", offline_fallback: true } },
		},
	} as unknown as AppContext;
	const { sandbox } = await initSandbox(appContext, new Map(), [], new Set());
	if (!sandbox) throw new Error("initSandbox returned no sandbox");
	try {
		const control = await sandbox.executor.exec("echo guest-boundary-control");
		expect(control.exitCode).toBe(0);
		expect(control.stdout).toContain("guest-boundary-control");
		expect(sandbox.executor.commandNames).not.toContain("boundctl");
		expect(sandbox.executor.commandNames).not.toContain("guest-layer");
		for (const command of [
			"boundctl guest-layer remove alpine --yes",
			"guest-layer remove alpine --yes",
		]) {
			const result = await sandbox.executor.exec(command);
			expect(result.exitCode).not.toBe(0);
		}
		expect(getClusterGuestLayer(db, "alpine").status).toBe("ok");
		expect((db.query("SELECT COUNT(*) AS n FROM change_log").get() as { n: number }).n).toBe(1);
	} finally {
		await sandbox.dispose();
	}
}, 120_000);

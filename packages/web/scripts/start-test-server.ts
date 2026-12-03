#!/usr/bin/env bun
/**
 * Start test web server for E2E tests.
 * Creates minimal config files in a temp directory and starts the server
 * with an in-memory database.
 *
 * Set BOUND_TEST_SEED_PERF=1 to seed the perf fixture (#257-A: 2000 threads,
 * 5000 memories, 2500 edges); override counts with BOUND_TEST_SEED_THREADS /
 * BOUND_TEST_SEED_MEMORIES / BOUND_TEST_SEED_EDGES.
 *
 * Must be located within a workspace package directory so Bun can resolve
 * @bound/* workspace packages correctly.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppContext } from "@bound/core";
import { BOUND_NAMESPACE, deterministicUUID, TypedEventEmitter } from "@bound/shared";
import { createWebServer } from "../src/index";
import { seedPerfDb } from "./seed-perf-db";

function envCount(name: string): number | undefined {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return undefined;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
	return n;
}

// Create minimal config files in a temp directory
const configDir = join(tmpdir(), `bound-test-${Date.now()}`);
mkdirSync(configDir, { recursive: true });

writeFileSync(
	join(configDir, "allowlist.json"),
	JSON.stringify({
		default_web_user: "test-user",
		users: {
			"test-user": { display_name: "Test User" },
		},
	}),
);

writeFileSync(
	join(configDir, "model_backends.json"),
	JSON.stringify({
		backends: [
			{
				id: "test-model",
				provider: "openai-compatible",
				model: "test",
				base_url: "http://localhost:11434/v1",
				api_key: "test",
				context_window: 4096,
			},
		],
		default: "test-model",
	}),
);

async function main() {
	try {
		const ctx = await createAppContext(configDir, ":memory:");
		if (process.env.BOUND_TEST_SEED_PERF === "1") {
			const seeded = seedPerfDb(ctx.db, {
				threadCount: envCount("BOUND_TEST_SEED_THREADS"),
				memoryCount: envCount("BOUND_TEST_SEED_MEMORIES"),
				edgeCount: envCount("BOUND_TEST_SEED_EDGES"),
				siteId: ctx.siteId,
			});
			console.log(`Seeded perf fixture: ${JSON.stringify(seeded)}`);
		}
		const eventBus = new TypedEventEmitter();
		const webServer = await createWebServer(ctx.db, eventBus, {
			port: Number(process.env.E2E_PORT ?? 3000),
			host: "127.0.0.1",
			operatorUserId: deterministicUUID(BOUND_NAMESPACE, "test-user"),
		});
		await webServer.start();
		console.log(`Test server started at ${webServer.address()}`);

		process.on("SIGTERM", async () => {
			await webServer.stop();
			process.exit(0);
		});
		process.on("SIGINT", async () => {
			await webServer.stop();
			process.exit(0);
		});
	} catch (error) {
		console.error("Failed to start test server:", error);
		process.exit(1);
	}
}

main();

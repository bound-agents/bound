/**
 * #843: a subscription attached from a non-operator's thread is owned by that
 * user end to end. The firing passes the scheduler's ownership check (the task
 * is not parked), and `query` in the delivery thread sees only that user's rows.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase, findLiveThreadById } from "@bound/core";
import { createConnectorTool, type PlatformMcpRegistry } from "@bound/platforms";
import { BOUND_NAMESPACE, deterministicUUID, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { Scheduler } from "../scheduler";
import { callerActingIdentities } from "../task-ownership";
import { createQueryTool } from "../tools/query";
import { QueryWorkerPool } from "../tools/query-pool";
import type { AgentLoopConfig, AgentLoopResult, ToolContext } from "../types";
import { waitFor } from "./helpers";

const SITE = "site-delivery";
const OPERATOR = deterministicUUID(BOUND_NAMESPACE, "test");
const ALICE = "user-alice";
const BOB = "user-bob";

const registry = {
	getClient: () => undefined,
	stopSubscription: () => {},
} as unknown as PlatformMcpRegistry;
const remotePlatformRequest = async () => ({
	events: [{ name: "message.received", delivery: ["push"] }],
});

describe("connector delivery for a non-operator subscription (#843)", () => {
	let tmpDir: string;
	let db: Database;
	let pool: QueryWorkerPool;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `connector-delivery-${randomBytes(4).toString("hex")}-`));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [SITE]);
		const now = new Date().toISOString();
		for (const id of [OPERATOR, ALICE, BOB]) {
			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
				[id, id, now, now],
			);
		}
		for (const [id, user] of [
			["t-alice", ALICE],
			["t-bob", BOB],
		]) {
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', ?, ?, ?, ?, 0)",
				[id, user, SITE, now, now, now],
			);
		}
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted) VALUES ('m-bob', 't-bob', 'user', 'BOB-SECRET', ?, 'h', 0)",
			[now],
		);
		pool = new QueryWorkerPool({ size: 1, budgetMs: 30_000 });
	});

	afterAll(async () => {
		pool.close();
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	function attachFrom(threadId: string): Promise<string> {
		return createConnectorTool({
			registry,
			db,
			siteId: SITE,
			remotePlatformRequest,
			cancelTask: () => {},
			caller: {
				resolveActing: () => {
					const thread = findLiveThreadById(db, threadId);
					if (!thread?.user_id) return null;
					return {
						userId: thread.user_id,
						identities: callerActingIdentities(db, {
							threadUserId: thread.user_id,
							operatorUserId: OPERATOR,
						}),
					};
				},
			},
		}).execute?.({
			action: "attach",
			server_name: "discord",
			event_name: "message.received",
			event_args: { channel_id: "shared" },
		}) as Promise<string>;
	}

	it("runs the firing as the subscriber and scopes query in the delivery thread", async () => {
		const aliceOut = await attachFrom("t-alice");
		const bobOut = await attachFrom("t-bob");
		expect(aliceOut).toStartWith("Attached:");
		expect(bobOut).toStartWith("Attached:");
		const [, handleId, taskId, threadId] =
			/handle (\S+), task (\S+), thread (\S+) /.exec(aliceOut) ?? [];
		const bobHandle = /handle (\S+),/.exec(bobOut)?.[1];
		expect(handleId).toBeDefined();
		expect(bobHandle).not.toBe(handleId);

		const configs: AgentLoopConfig[] = [];
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: new TypedEventEmitter(),
			hostName: "test-host",
			siteId: SITE,
			config: { allowlist: { default_web_user: "test", users: { test: { display_name: "T" } } } },
			optionalConfig: {},
		} as unknown as AppContext;
		const scheduler = new Scheduler(
			ctx,
			(config: AgentLoopConfig) => ({
				run: async (): Promise<AgentLoopResult> => {
					configs.push(config);
					return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
				},
			}),
			{ leaseVerifySettleMs: 0 },
		);
		scheduler.onEvent(`connector:event:${handleId}`, null);
		const { stop } = scheduler.start(10);
		try {
			await waitFor(() => configs.length > 0, {
				timeoutMs: 5000,
				message: "connector event task never ran",
			});
		} finally {
			stop();
		}

		const task = db.query("SELECT status, error FROM tasks WHERE id = ?").get(taskId) as {
			status: string;
			error: string | null;
		};
		expect(task.error ?? "").not.toContain("parked");
		expect(task.status).not.toBe("failed");
		expect(configs[0]?.threadId).toBe(threadId);
		expect(configs[0]?.taskId).toBe(taskId);

		const run = async (sql: string): Promise<string> => {
			const toolCtx = {
				db,
				siteId: SITE,
				eventBus: ctx.eventBus,
				logger: ctx.logger,
				threadId,
				taskId,
				operatorUserId: OPERATOR,
			} as unknown as ToolContext;
			const out = await createQueryTool(toolCtx, { pool }).execute?.({ sql });
			return typeof out === "string" ? out : String((out as { content?: unknown }).content);
		};
		expect(await run("SELECT id FROM connector_handles")).toBe(`id\n${handleId}\n`);
		expect(await run("SELECT id FROM tasks")).toBe(`id\n${taskId}\n`);
		expect(await run("SELECT DISTINCT user_id FROM threads")).toBe(`user_id\n${ALICE}\n`);
		expect(await run("SELECT content FROM messages")).not.toContain("BOB-SECRET");
	});
});

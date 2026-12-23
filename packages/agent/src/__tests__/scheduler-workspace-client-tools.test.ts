/**
 * #697: a task scheduled with `workspace` binds its firing thread to that
 * workspace session, and its scheduler-fired loop must receive the session's
 * client tools (boundless_*), connection, and session prompts — the same
 * resolution the interactive message path performs. Tasks with no workspace
 * binding keep their tool surface unchanged.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	setTaskWorkspaceBinding,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { Scheduler, type SchedulerClientToolResolution } from "../scheduler";
import type { AgentLoopConfig, AgentLoopResult } from "../types";
import { ownFixtureTasksAsSystem, waitFor } from "./helpers";

const BOUNDLESS_TOOLS: NonNullable<AgentLoopConfig["clientTools"]> = new Map([
	[
		"boundless_read",
		{
			type: "function" as const,
			function: { name: "boundless_read", description: "read", parameters: {} },
		},
	],
	[
		"boundless_pwsh",
		{
			type: "function" as const,
			function: { name: "boundless_pwsh", description: "shell", parameters: {} },
		},
	],
]);

describe("Scheduler: workspace-bound tasks receive session client tools (#697)", () => {
	let tmpDir: string;
	let db: Database;
	let siteId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), `sched-ws-tools-${randomBytes(4).toString("hex")}-`));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		ownFixtureTasksAsSystem(db);
		applyMetricsSchema(db);
	});

	beforeEach(() => {
		siteId = randomUUID();
		db.run("DELETE FROM host_meta");
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	});

	afterEach(() => {
		for (const table of [
			"tasks",
			"turns",
			"durable_work",
			"messages",
			"threads",
			"cluster_config",
		]) {
			db.run(`DELETE FROM ${table}`);
		}
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	function makeCtx(): AppContext {
		return {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: new TypedEventEmitter(),
			hostName: "test-host",
			siteId,
			config: {
				allowlist: { default_web_user: "test", users: { test: { display_name: "Test" } } },
				modelBackends: { backends: [], default: "mock" },
			},
			optionalConfig: {},
		} as unknown as AppContext;
	}

	function insertTask(id: string, threadId: string, systemPromptAddition: string | null): void {
		const now = new Date().toISOString();
		const due = new Date(Date.now() - 60_000).toISOString();
		db.run(
			`INSERT INTO tasks (
				id, type, status, trigger_spec, payload, thread_id, next_run_at,
				run_count, no_history, inject_mode, require_success, alert_threshold,
				consecutive_failures, event_depth, no_quiescence, created_at, created_by,
				modified_at, deleted, system_prompt_addition
			) VALUES (?, 'deferred', 'pending', '{"type":"deferred"}', 'work the backlog', ?, ?,
				0, 0, 'results', 0, 5, 0, 0, 0, ?, 'system', ?, 0, ?)`,
			[id, threadId, due, now, now, systemPromptAddition],
		);
	}

	async function runOne(
		resolver: ((threadId: string) => SchedulerClientToolResolution) | undefined,
		calls: string[] = [],
	): Promise<AgentLoopConfig> {
		const configs: AgentLoopConfig[] = [];
		const factory = (config: AgentLoopConfig) =>
			({
				run: async (): Promise<AgentLoopResult> => {
					configs.push(config);
					return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
				},
			}) as never;
		const scheduler = new Scheduler(makeCtx(), factory, {
			clientToolResolver: resolver
				? (threadId) => {
						calls.push(threadId);
						return resolver(threadId);
					}
				: undefined,
		});
		const { stop } = scheduler.start(10);
		try {
			await waitFor(() => configs.length === 1, {
				timeoutMs: 5000,
				message: "task did not run",
			});
		} finally {
			stop();
		}
		return configs[0] as AgentLoopConfig;
	}

	it("hands a workspace-bound task the session's client tools on its first firing", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertTask(taskId, threadId, "Task errand instructions.");
		setTaskWorkspaceBinding(db, taskId, "bound@MSI", siteId);

		const calls: string[] = [];
		const config = await runOne(
			() => ({
				clientTools: BOUNDLESS_TOOLS,
				connectionId: "conn-1",
				systemPromptAddition: "You are connected to a boundless terminal client.",
				frozenSessionPrompt: "<git-context/>",
			}),
			calls,
		);

		expect(calls).toEqual([threadId]);
		expect([...(config.clientTools?.keys() ?? [])]).toEqual(["boundless_read", "boundless_pwsh"]);
		expect(config.connectionId).toBe("conn-1");
		expect(config.frozenSessionPrompt).toBe("<git-context/>");
		// The task's own errand instructions survive; the session addition joins them.
		expect(config.systemPromptAddition).toContain("Task errand instructions.");
		expect(config.systemPromptAddition).toContain(
			"You are connected to a boundless terminal client.",
		);
	});

	it("keeps remote-session tools with no local connection so calls relay to the session host", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertTask(taskId, threadId, null);
		setTaskWorkspaceBinding(db, taskId, "bound@MSI", siteId);

		const config = await runOne(() => ({
			clientTools: BOUNDLESS_TOOLS,
			connectionId: undefined,
			systemPromptAddition: undefined,
			frozenSessionPrompt: undefined,
		}));

		expect(config.clientTools?.size).toBe(2);
		expect(config.connectionId).toBeUndefined();
		expect(config.systemPromptAddition).toBeUndefined();
		expect(config.frozenSessionPrompt).toBeUndefined();
	});

	it("hands a task without a workspace binding its owner's satellite tools (#805)", async () => {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertTask(taskId, threadId, "Task errand instructions.");

		const calls: string[] = [];
		const config = await runOne(
			() => ({
				clientTools: BOUNDLESS_TOOLS,
				connectionId: undefined,
				systemPromptAddition: undefined,
				frozenSessionPrompt: undefined,
			}),
			calls,
		);

		expect(calls).toEqual([threadId]);
		expect([...(config.clientTools?.keys() ?? [])]).toEqual(["boundless_read", "boundless_pwsh"]);
		expect(config.connectionId).toBeUndefined();
		expect(config.frozenSessionPrompt).toBeUndefined();
		expect(config.systemPromptAddition).toBe("Task errand instructions.");
	});

	// #749: a workspace-bound firing that no live satellite serves fails fast,
	// naming the workspace, before any wakeup row is written or model turn runs.
	async function fireUnserved(
		resolver: ((threadId: string) => SchedulerClientToolResolution) | undefined,
	): Promise<{ loopsCreated: number; taskId: string }> {
		const taskId = randomUUID();
		const threadId = randomUUID();
		insertTask(taskId, threadId, null);
		setTaskWorkspaceBinding(db, taskId, "bound@MSI", siteId);
		let loopsCreated = 0;
		const factory = () => {
			loopsCreated++;
			return {
				run: async (): Promise<AgentLoopResult> => ({
					messagesCreated: 1,
					toolCallsMade: 0,
					filesChanged: 0,
				}),
			} as never;
		};
		const scheduler = new Scheduler(makeCtx(), factory, {
			clientToolResolver: resolver,
			retryBackoffMs: 60_000,
		});
		const { stop } = scheduler.start(10);
		try {
			await waitFor(
				() => {
					const row = db.query("SELECT error FROM tasks WHERE id = ?").get(taskId) as {
						error: string | null;
					} | null;
					return Boolean(row?.error);
				},
				{ timeoutMs: 5000, message: "task did not fail" },
			);
		} finally {
			stop();
		}
		return { loopsCreated, taskId };
	}

	for (const [label, resolver] of [
		[
			"the resolver finds no session tools",
			(): SchedulerClientToolResolution => ({
				clientTools: undefined,
				connectionId: undefined,
				systemPromptAddition: undefined,
				frozenSessionPrompt: undefined,
			}),
		],
		["no client-tool resolver is wired", undefined],
	] as const) {
		it(`fails a workspace-bound firing fast when ${label} (#749)`, async () => {
			const { loopsCreated, taskId } = await fireUnserved(resolver);
			expect(loopsCreated).toBe(0);
			const row = db
				.query("SELECT error, consecutive_failures FROM tasks WHERE id = ?")
				.get(taskId) as { error: string; consecutive_failures: number };
			expect(row.error).toContain("bound@MSI");
			expect(row.error).toContain("no live satellite serves workspace");
			expect(row.consecutive_failures).toBe(1);
			const wakeups = db
				.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'developer'")
				.get() as { n: number };
			expect(wakeups.n).toBe(0);
		});
	}
});

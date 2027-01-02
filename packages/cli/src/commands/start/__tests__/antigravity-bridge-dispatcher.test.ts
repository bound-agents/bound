/**
 * #1085: the dispatcher an Antigravity turn's bridge calls run through, built by the
 * real agent factory from the wake (R-ET76, R-ET116, R-ET128, R-ET176).
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgyBridgeTurn, AgyTurnDispatcher } from "@bound/agent";
import {
	type AppContext,
	applyMetricsSchema,
	applySchema,
	findFileByPathActive,
} from "@bound/core";
import { ModelRouter, type ToolDefinition } from "@bound/llm";
import { type ClusterFsResult, createClusterFs, hydrateWorkspace } from "@bound/sandbox";
import { BOUND_NAMESPACE, deterministicUUID, TypedEventEmitter } from "@bound/shared";
import { createAgentLoopFactory } from "../agent-factory";

const NOW = "2026-01-01T00:00:00.000Z";
const OPERATOR = deterministicUUID(BOUND_NAMESPACE, "operator");
const ALICE_FILE = "/home/user/uploads/report.ts";
const SECRET = "export function needle() {}";

let db: Database;
let cluster: ClusterFsResult;
let ctx: AppContext;

beforeEach(async () => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	for (const [id, user] of [
		["t-operator", OPERATOR],
		["t-bob", "bob"],
	]) {
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'site', ?, ?, ?, 0)",
			[id, user, NOW, NOW, NOW],
		);
	}
	db.run(
		"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by) VALUES (?, ?, ?, 0, ?, ?, ?, 0, 'alice')",
		[ALICE_FILE, ALICE_FILE, SECRET, SECRET.length, NOW, NOW],
	);
	cluster = createClusterFs({ hostName: "h", syncEnabled: false, db, siteId: "site" });
	await hydrateWorkspace(cluster.fs, db);
	ctx = {
		db,
		siteId: "site",
		hostName: "h",
		config: { allowlist: { default_web_user: "operator", users: {} } },
		optionalConfig: {},
		eventBus: new TypedEventEmitter(),
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	} as unknown as AppContext;
});

afterEach(() => db.close());

const tool = (name: string): ToolDefinition => ({
	type: "function",
	function: { name, description: name, parameters: { type: "object", properties: {} } },
});

function dispatcherFor(over: Partial<AgyBridgeTurn> = {}): AgyTurnDispatcher {
	const factory = createAgentLoopFactory(ctx, new ModelRouter(new Map(), ""), undefined, cluster);
	return factory.createBridgeDispatcher({
		threadId: "t-operator",
		modelId: "m",
		ownerUserId: OPERATOR,
		agent: { kind: "main" },
		tools: ["memory", "bms_read", "bms_write", "aux", "boundless_read"].map(tool),
		fileReadScope: "all",
		taskId: null,
		...over,
	});
}

let n = 0;
async function call(
	d: AgyTurnDispatcher,
	name: string,
	input: Record<string, unknown>,
): Promise<string> {
	n++;
	const r = await d.runInline({ id: `c${n}`, name, input }, { modelId: "m", scope: `s${n}` });
	return r.content;
}

const memoryRow = (key: string) =>
	db
		.query<{ source: string | null; agent_id: string | null }, [string]>(
			"SELECT source, agent_id FROM semantic_memory WHERE key = ? AND deleted = 0",
		)
		.get(key);

describe("createBridgeDispatcher (#1085)", () => {
	it("registers only the wake's tools (R-ET116)", async () => {
		const d = dispatcherFor({ tools: [tool("memory")] });
		expect(await call(d, "bms_read", { path: ALICE_FILE })).toContain('unknown tool "bms_read"');
		expect(await call(d, "bms_bash", { command: "echo hi" })).toContain('unknown tool "bms_bash"');
		expect(await call(d, "schedule", {})).toContain("unknown tool");
		expect(await call(d, "memory", { action: "search", key: "x" })).not.toContain("unknown tool");
	});

	it("an aux wake writes memory in its agent's namespace", async () => {
		await call(dispatcherFor({ agent: { kind: "aux", id: "agent-7" } }), "memory", {
			action: "store",
			key: "aux-key",
			value: "v",
		});
		expect(memoryRow("aux-key")?.agent_id).toBe("agent-7");
		await call(dispatcherFor(), "memory", { action: "store", key: "main-key", value: "v" });
		expect(memoryRow("main-key")?.agent_id).toBeNull();
	});

	it("a task run's task id reaches the tools (R-ET176)", async () => {
		await call(dispatcherFor({ taskId: "task-3" }), "memory", {
			action: "store",
			key: "task-key",
			value: "v",
		});
		expect(memoryRow("task-key")?.source).toBe("task-3");
		await call(dispatcherFor(), "memory", { action: "store", key: "thread-key", value: "v" });
		expect(memoryRow("thread-key")?.source).toBe("t-operator");
	});

	it("reads with the wake's scope, not one this host resolves (R-ET76)", async () => {
		// This host resolves the operator thread to "all"; the wake narrowed it to bob.
		const narrow = dispatcherFor({ fileReadScope: ["bob"] });
		expect(await call(narrow, "bms_read", { path: ALICE_FILE })).toContain("not found");
		const all = dispatcherFor({ fileReadScope: "all" });
		expect(await call(all, "bms_read", { path: ALICE_FILE })).toContain("needle");
		// And the other way: a user's thread whose wake reads for everyone.
		const wide = dispatcherFor({ threadId: "t-bob", ownerUserId: "bob", fileReadScope: "all" });
		expect(await call(wide, "bms_read", { path: ALICE_FILE })).toContain("needle");
	});

	it("runs a foreground aux errand instead of leaving it for manual execution (R-ET128)", async () => {
		const d = dispatcherFor();
		await call(d, "aux", { action: "define", name: "helper", persona: "You help." });
		const out = await call(d, "aux", { action: "invoke", name: "helper", instructions: "go" });
		expect(out).not.toContain("manual execution");
	});

	it("routes a wake's client tool to the thread's session, not unknown tool", async () => {
		const out = await call(dispatcherFor(), "boundless_read", { path: "x" });
		expect(out).not.toContain("unknown tool");
		// Only client-tool routing checks a satellite target.
		expect(out).toContain('boundless_read: missing required "target"');
		const routed = await call(dispatcherFor(), "boundless_read", { path: "x", target: "a@b" });
		expect(routed).not.toContain("unknown tool");
	});

	it("saves the bridge's workspace edits at close (FS_PERSIST)", async () => {
		const d = dispatcherFor();
		await d.open?.();
		expect(
			await call(d, "bms_write", { path: "/home/user/new.txt", content: "hello" }),
		).not.toMatch(/^Error/);
		expect(findFileByPathActive(db, "/home/user/new.txt")).toBeFalsy();
		await d.close?.();
		expect(findFileByPathActive(db, "/home/user/new.txt")?.content).toBe("hello");
	});

	it("aborts its foreground aux errands at close, before saving the workspace (R-ET133)", async () => {
		const factory = createAgentLoopFactory(ctx, new ModelRouter(new Map(), ""), undefined, cluster);
		let auxSignal: AbortSignal | undefined;
		const realRunner = factory.createAuxLoopRunner;
		factory.createAuxLoopRunner = (parent) => {
			auxSignal = parent.abortSignal;
			return realRunner(parent);
		};
		const d = factory.createBridgeDispatcher({
			threadId: "t-operator",
			modelId: "m",
			ownerUserId: OPERATOR,
			agent: { kind: "main" },
			tools: ["bms_write", "aux"].map(tool),
			fileReadScope: "all",
			taskId: null,
		});
		await d.open?.();
		await call(d, "bms_write", { path: "/home/user/late.txt", content: "x" });
		expect(auxSignal).toBeDefined();
		expect(auxSignal?.aborted).toBe(false);
		let persistedAtAbort: unknown = "not aborted";
		auxSignal?.addEventListener("abort", () => {
			persistedAtAbort = findFileByPathActive(db, "/home/user/late.txt") ?? null;
		});
		await d.close?.();
		expect(auxSignal?.aborted).toBe(true);
		expect(persistedAtAbort).toBeNull();
		expect(findFileByPathActive(db, "/home/user/late.txt")?.content).toBe("x");
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, enqueueClientToolCall, insertRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import type { ServerWebSocket } from "bun";
import { createWebSocketHandler } from "../websocket";

const LOCAL = "site-local";

class MockWebSocket {
	readyState = 1;
	messages: Array<Record<string, unknown>> = [];
	send(message: string) {
		this.messages.push(JSON.parse(message));
	}
	frames(type: string) {
		return this.messages.filter((m) => m.type === type);
	}
}

const tool = (name: string) => ({
	type: "function" as const,
	function: {
		name,
		description: name,
		parameters: {
			type: "object",
			required: ["target"],
			properties: { target: { type: "string" } },
		},
	},
});

let db: Database;
let eventBus: TypedEventEmitter;
let handler: ReturnType<typeof createWebSocketHandler>;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	insertRow(
		db,
		"hosts",
		{
			site_id: LOCAL,
			host_name: "laptop",
			online_at: now,
			modified_at: now,
			work_spool_capable: 1,
			deleted: 0,
		},
		LOCAL,
	);
	eventBus = new TypedEventEmitter();
	handler = createWebSocketHandler({ eventBus, db, siteId: LOCAL, defaultUserId: "u" });
});

afterEach(() => {
	handler.cleanup();
	db.close();
});

function attach(
	name: string,
	tools: string[],
	threadId = "t1",
): { ws: MockWebSocket; sws: ServerWebSocket<unknown> } {
	const ws = new MockWebSocket();
	const sws = ws as unknown as ServerWebSocket<unknown>;
	handler.open(sws);
	handler.message(sws, JSON.stringify({ type: "thread:subscribe", thread_id: threadId }));
	handler.message(
		sws,
		JSON.stringify({
			type: "session:configure",
			tools: tools.map(tool),
			satellite: { name, cwd: `/src/${name}`, os: "darwin", shell: "posix" },
		}),
	);
	return { ws, sws };
}

function toolPrefix(threadId = "t1"): string {
	return JSON.stringify([...handler.registry.getClientToolsForThread(threadId).values()]);
}

describe("multiple satellites on one thread (#547)", () => {
	it("keeps every tool-bearing session registered with its own satellite ref", () => {
		attach("alpha", ["boundless_read", "boundless_shell"]);
		const beta = attach("beta", ["boundless_read", "boundless_shell"]);
		expect(beta.ws.frames("session:evicted")).toHaveLength(0);
		const rows = db
			.query(
				"SELECT satellite_ref, satellite_meta FROM client_sessions WHERE thread_id = 't1' AND deleted = 0 ORDER BY satellite_ref",
			)
			.all() as Array<{ satellite_ref: string; satellite_meta: string }>;
		expect(rows.map((r) => r.satellite_ref)).toEqual(["alpha@laptop", "beta@laptop"]);
		expect(JSON.parse(rows[0]?.satellite_meta ?? "{}")).toEqual({
			cwd: "/src/alpha",
			os: "darwin",
			shell: "posix",
		});
	});

	it("evicts only an older session that claims the same ref", () => {
		const first = attach("alpha", ["boundless_read"]);
		attach("beta", ["boundless_read"]);
		attach("alpha", ["boundless_read"]);
		expect(first.ws.frames("session:evicted")).toMatchObject([{ thread_id: "t1" }]);
		const live = db
			.query("SELECT satellite_ref FROM client_sessions WHERE thread_id = 't1' AND deleted = 0")
			.all() as Array<{ satellite_ref: string }>;
		expect(live.map((r) => r.satellite_ref).sort()).toEqual(["alpha@laptop", "beta@laptop"]);
	});

	it("routes target-qualified calls to the named satellite only and leaves unknown targets pending", () => {
		const alpha = attach("alpha", ["boundless_read"]);
		const beta = attach("beta", ["boundless_read"]);
		const call = (callId: string, target: string) =>
			eventBus.emit("client_tool_call:created", {
				threadId: "t1",
				callId,
				entryId: `e-${callId}`,
				toolName: "boundless_read",
				arguments: { target, file_path: "x" },
			});
		call("to-beta", "beta@laptop");
		call("to-alpha", "alpha@laptop");
		call("to-ghost", "ghost@laptop");
		expect(alpha.ws.frames("tool:call").map((f) => f.call_id)).toEqual(["to-alpha"]);
		expect(beta.ws.frames("tool:call").map((f) => f.call_id)).toEqual(["to-beta"]);
		expect(
			handler.registry.getConnectionForTool("t1", "boundless_read", undefined, "ghost@laptop"),
		).toBeUndefined();
	});

	it("keeps the merged tool prefix byte-stable across connect order and disconnects", () => {
		const a1 = attach("alpha", ["boundless_read", "boundless_bash"]);
		const b1 = attach("beta", ["boundless_bash", "boundless_read"]);
		const both = toolPrefix();
		handler.close(a1.sws);
		const betaOnly = toolPrefix();
		handler.close(b1.sws);

		const b2 = attach("beta", ["boundless_bash", "boundless_read"]);
		expect(toolPrefix()).toBe(betaOnly);
		attach("alpha", ["boundless_read", "boundless_bash"]);
		expect(toolPrefix()).toBe(both);
		handler.close(b2.sws);
		expect(toolPrefix()).toBe(both);
		expect(both).toBe(betaOnly);
		expect([...handler.registry.getClientToolsForThread("t1").keys()]).toEqual([
			"boundless_bash",
			"boundless_read",
		]);
	});

	it("stamps target_host with the answering satellite's ref on the persisted result", async () => {
		const beta = attach("beta", ["boundless_read"]);
		const args = { target: "beta@laptop" };
		const entryId = enqueueClientToolCall(
			db,
			"t1",
			{ call_id: "c1", tool_name: "boundless_read", arguments: args },
			"any",
		);
		eventBus.emit("client_tool_call:created", {
			threadId: "t1",
			callId: "c1",
			entryId,
			toolName: "boundless_read",
			arguments: args,
		});
		expect(beta.ws.frames("tool:call")).toHaveLength(1);
		handler.message(
			beta.sws,
			JSON.stringify({ type: "tool:result", call_id: "c1", thread_id: "t1", content: "ok" }),
		);
		await Bun.sleep(20);
		const row = db
			.query("SELECT metadata FROM messages WHERE role = 'tool_result' AND tool_name = 'c1'")
			.get() as { metadata: string } | null;
		expect(JSON.parse(row?.metadata ?? "{}")).toEqual({
			target_host: "beta@laptop",
			call_row: entryId,
		});
	});

	// #806 follow-up: a local client that predates #806 registers only
	// boundless_pwsh and is bound to another thread. A targeted boundless_shell
	// reaches it under that name and persists exactly one result.
	it("delivers boundless_shell to a legacy-only local satellite under its registered name", async () => {
		const legacy = attach("win", ["boundless_pwsh"], "t-other");
		const args = { target: "win@laptop", command: "Get-Location" };
		expect(
			handler.registry.getConnectionForTool("t1", "boundless_shell", undefined, "win@laptop"),
		).toBeDefined();
		const entryId = enqueueClientToolCall(
			db,
			"t1",
			{ call_id: "c-legacy", tool_name: "boundless_shell", arguments: args },
			"any",
		);
		eventBus.emit("client_tool_call:created", {
			threadId: "t1",
			callId: "c-legacy",
			entryId,
			toolName: "boundless_shell",
			arguments: args,
		});
		const frames = legacy.ws.frames("tool:call");
		expect(frames).toHaveLength(1);
		expect(frames[0]).toMatchObject({ tool_name: "boundless_pwsh", arguments: args });
		handler.message(
			legacy.sws,
			JSON.stringify({
				type: "tool:result",
				call_id: "c-legacy",
				thread_id: "t1",
				content: "C:\\src",
			}),
		);
		await Bun.sleep(20);
		const rows = db
			.query(
				"SELECT content FROM messages WHERE role = 'tool_result' AND tool_name = 'c-legacy' AND deleted = 0",
			)
			.all() as Array<{ content: string }>;
		expect(rows).toHaveLength(1);
		expect(rows[0]?.content).toContain("C:\\\\src");
	});

	// #637 live shape: the target leg of a cross-daemon copy is relayed to the
	// daemon holding the target satellite, whose session is bound to a different
	// thread than the caller's. The relay consumer looks it up by ref; a
	// boundless_copy leg names its satellite in source/target, not in `target`
	// alone, so the lookup must not depend on rebuilding call args from the ref.
	it("resolves a relayed boundless_copy leg to a satellite bound to another thread", async () => {
		const msi = attach("bound", ["boundless_copy"], "t-other");
		const connectionId = handler.registry.getConnectionForTool(
			"t1",
			"boundless_copy",
			undefined,
			"bound@laptop",
		);
		expect(connectionId).toBeDefined();
		const args = {
			source: "bms",
			source_path: "transfer:00000000-0000-4000-8000-000000000000",
			target: "bound@laptop",
			target_path: ".copy-637/bun.lock",
		};
		const entryId = enqueueClientToolCall(
			db,
			"t1",
			{ call_id: "c-copy", tool_name: "boundless_copy", arguments: args },
			connectionId ?? "",
		);
		eventBus.emit("client_tool_call:created", {
			threadId: "t1",
			callId: "c-copy",
			entryId,
			toolName: "boundless_copy",
			arguments: args,
		});
		expect(msi.ws.frames("tool:call")).toMatchObject([{ call_id: "c-copy", arguments: args }]);
		expect(
			handler.registry.getConnectionForTool("t1", "boundless_copy", undefined, "ghost@laptop"),
		).toBeUndefined();
		expect(
			handler.registry.getConnectionForTool("t1", "boundless_read", undefined, "bound@laptop"),
		).toBeUndefined();
	});
});

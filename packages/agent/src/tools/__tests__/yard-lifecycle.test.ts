import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter, type YardExecutionEvent } from "@bound/shared";
import type { RegisteredTool, ToolContext } from "../../types.js";
import { createYardTool } from "../yard.js";

describe("yard lifecycle events", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	let registry: Map<string, RegisteredTool>;
	let ctx: ToolContext;
	let events: YardExecutionEvent[];

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.exec("INSERT INTO host_meta (key, value) VALUES ('site_id', 'site')");
		eventBus = new TypedEventEmitter();
		registry = new Map();
		events = [];
		eventBus.on("yard:execution", (event) => events.push(event));
		ctx = {
			db,
			siteId: "site",
			threadId: "thread-1",
			eventBus,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			getToolRegistry: () => registry,
		};
	});

	async function invoke(program: string, input?: unknown): Promise<string> {
		const tool = createYardTool(ctx);
		registry.set("yard", tool);
		if (!tool.execute) throw new Error("yard has no execute");
		return tool.execute({ program, input }) as Promise<string>;
	}

	it("emits a root start and completion with bounded input/result previews", async () => {
		await invoke("function* main(input) { return { answer: input.n + 1 }; }", { n: 41 });
		expect(events).toHaveLength(2);
		const [start, done] = events;
		expect(start?.phase).toBe("started");
		expect(start?.node.kind).toBe("run");
		expect(start?.parent_id).toBeNull();
		expect(start?.input_preview).toBe('{"n":41}');
		// The program source rides the root start event so the boundless card
		// (which replaces the request/result rows) can render it highlighted.
		expect(start?.program_preview).toContain("function* main(input)");
		expect(done?.phase).toBe("completed");
		expect(done?.node_id).toBe(start?.node_id);
		expect(done?.result_preview).toContain('"answer":42');
		expect(done?.seq).toBeGreaterThan(start?.seq ?? 0);
	});

	it("emits tool leaves without exposing arguments", async () => {
		registry.set("plain", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "plain", description: "x", parameters: {} },
			},
			execute: async () => "ok",
		});
		await invoke('function* main() { return yield tool("plain", { secret: "nope" }); }');
		const effect = events.find((event) => event.node.kind === "tool" && event.phase === "started");
		expect(effect?.node).toEqual({ kind: "tool", name: "plain" });
		const rootStart = events.find(
			(event) => event.node.kind === "run" && event.phase === "started",
		);
		expect(effect?.run_id).toBe(rootStart?.node_id);
		expect(JSON.stringify(effect)).not.toContain("secret");
		expect(JSON.stringify(effect)).not.toContain("nope");
	});

	it("projects aux identity into the tool node name", async () => {
		registry.set("aux", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "aux", description: "x", parameters: {} },
			},
			execute: async () => "done",
		});
		await invoke('function* main() { return yield aux("skeptic", "review"); }');
		const effect = events.find((event) => event.node.kind === "tool" && event.phase === "started");
		expect(effect?.node).toEqual({ kind: "tool", name: "aux:skeptic" });
	});

	it("persists aux child threads as aux_threads metadata, leaving content unchanged (#418)", async () => {
		let n = 0;
		registry.set("aux", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "aux", description: "x", parameters: {} },
			},
			execute: async () => {
				n += 1;
				return { content: `done ${n}`, metadata: { aux_thread: `child-${n}` } };
			},
		});
		const tool = createYardTool(ctx);
		registry.set("yard", tool);
		const raw = (await tool.execute?.({
			program:
				'function* main() { const a = yield aux("skeptic", "one"); const b = yield aux("skeptic", "two"); return [a, b]; }',
		})) as { content: string; metadata: { aux_threads: Array<Record<string, unknown>> } };
		expect(typeof raw).toBe("object");
		const body = JSON.parse(raw.content) as { result: unknown; trace_id: string; usage: unknown };
		expect(body.result).toEqual(["done 1", "done 2"]);
		expect(typeof body.trace_id).toBe("string");
		expect(body.usage).toBeDefined();
		const threads = raw.metadata.aux_threads;
		expect(threads.map((t) => t.thread_id)).toEqual(["child-1", "child-2"]);
		expect(threads.every((t) => t.agent_name === "skeptic" && t.phase === "completed")).toBe(true);
		for (const t of threads) {
			expect(Date.parse(String(t.started_at))).toBeLessThanOrEqual(
				Date.parse(String(t.finished_at)),
			);
		}
		const terminal = events.filter(
			(event) => event.node.kind === "tool" && event.phase === "completed",
		);
		expect(terminal.map((event) => event.aux_thread_id)).toEqual(["child-1", "child-2"]);
	});

	it("returns bare JSON content when no aux thread ran", async () => {
		const out = await invoke("function* main() { return 1; }");
		expect(typeof out).toBe("string");
	});

	it("marks a failed effect but completed root when the guest catches it", async () => {
		registry.set("boom", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "boom", description: "x", parameters: {} },
			},
			execute: async () => {
				throw new Error("boom");
			},
		});
		await invoke(`function* main() {
			try { yield tool("boom", {}); } catch (e) {}
			return "recovered";
		}`);
		expect(events.some((event) => event.node.kind === "tool" && event.phase === "failed")).toBe(
			true,
		);
		expect(events.some((event) => event.node.kind === "run" && event.phase === "completed")).toBe(
			true,
		);
	});

	it("lifecycle listener failures never fail the Yard run", async () => {
		eventBus.on("yard:execution", () => {
			throw new Error("listener failed");
		});
		const raw = await invoke("function* main() { return 42; }");
		expect(JSON.parse(raw).result).toBe(42);
	});
});

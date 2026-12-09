import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter, type YardExecutionEvent } from "@bound/shared";
import {
	readYardExecutionSnapshot,
	YARD_EXECUTION_METADATA_KEY,
	YARD_SNAPSHOT_MAX_BYTES,
} from "@bound/shared/yard-execution-snapshot";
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
		return tool
			.execute({ program, input })
			.then((r) => (typeof r === "string" ? r : (r as { content: string }).content));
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

	it("wraps all()/sequence() in container lifecycle events that parent their leaves (#476)", async () => {
		registry.set("plain", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "plain", description: "x", parameters: {} },
			},
			execute: async () => "ok",
		});
		await invoke(
			'function* main() { yield all([1, 2].map(() => tool("plain", {}))); return yield sequence([tool("plain", {})]); }',
		);
		const allStart = events.find((e) => e.node.kind === "all");
		const seqStart = events.find((e) => e.node.kind === "sequence");
		expect(allStart?.phase).toBe("started");
		expect(seqStart?.phase).toBe("started");
		const leaves = events.filter(
			(e) => e.node.kind === "tool" && e.node.name === "plain" && e.phase === "started",
		);
		expect(leaves.map((e) => e.parent_id)).toEqual([
			allStart?.node_id,
			allStart?.node_id,
			seqStart?.node_id,
		]);
		const allDone = events.find((e) => e.node_id === allStart?.node_id && e.phase === "completed");
		expect(allDone?.seq).toBeGreaterThan(Math.max(...leaves.slice(0, 2).map((e) => e.seq)));
	});

	it("surfaces the aux child thread on a started update before the aux finishes (#479)", async () => {
		const { notifyAuxThreadCreated } = await import("../aux-thread-hook.js");
		let seenWhileRunning: YardExecutionEvent | undefined;
		registry.set("aux", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "aux", description: "x", parameters: {} },
			},
			execute: async () => {
				notifyAuxThreadCreated("child-early");
				// A second announcement from a nested dispatch is ignored.
				notifyAuxThreadCreated("child-other");
				seenWhileRunning = events.find((e) => e.aux_thread_id === "child-early");
				return { content: "done", metadata: { aux_thread: "child-early" } };
			},
		});
		await invoke('function* main() { return yield aux("scout", "survey"); }');
		expect(seenWhileRunning?.phase).toBe("started");
		expect(seenWhileRunning?.node).toEqual({ kind: "tool", name: "aux:scout" });
		const effect = events.filter((e) => e.node_id === seenWhileRunning?.node_id);
		expect(effect.map((e) => [e.phase, e.aux_thread_id])).toEqual([
			["started", undefined],
			["started", "child-early"],
			["completed", "child-early"],
		]);
		expect(events.some((e) => e.aux_thread_id === "child-other")).toBe(false);
	});

	it("omits aux_threads metadata when no aux thread ran, but still persists the execution snapshot (#539)", async () => {
		const tool = createYardTool(ctx);
		registry.set("yard", tool);
		const raw = (await tool.execute?.({ program: "function* main() { return 1; }" })) as {
			content: string;
			metadata: Record<string, unknown>;
		};
		expect(JSON.parse(raw.content).result).toBe(1);
		expect(raw.metadata.aux_threads).toBeUndefined();
		expect(readYardExecutionSnapshot(raw.metadata)?.phase).toBe("completed");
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
	describe("persisted execution snapshot (#539)", () => {
		async function invokeRaw(program: string): Promise<{
			content: string;
			metadata: Record<string, unknown>;
		}> {
			const tool = createYardTool(ctx);
			registry.set("yard", tool);
			return (await tool.execute?.({ program }, "call-539")) as {
				content: string;
				metadata: Record<string, unknown>;
			};
		}

		beforeEach(() => {
			registry.set("plain", {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name: "plain", description: "x", parameters: {} },
				},
				execute: async () => "ok",
			});
			registry.set("boom", {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name: "boom", description: "x", parameters: {} },
				},
				execute: async () => {
					throw new Error("kaboom");
				},
			});
			registry.set("aux", {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name: "aux", description: "x", parameters: {} },
				},
				execute: async () => ({ content: "reviewed", metadata: { aux_thread: "child-539" } }),
			});
		});

		it("round-trips dynamic all(), nested yard(), failed steps, and aux_thread_id; content untouched", async () => {
			const raw = await invokeRaw(`function* main(input) {
				const n = 3;
				const fan = yield all(Array.from({ length: n }, () => tool("plain", {})));
				try { yield tool("boom", {}); } catch (e) {}
				const nested = yield tool("yard", { program: "function* main() { return yield tool('plain', {}); }" });
				const review = yield aux("reviewer", "check");
				return { fan, nested: typeof nested, review };
			}`);
			// LLM-visible content stays the bare { result, trace_id, usage } JSON.
			const body = JSON.parse(raw.content) as { result: unknown; trace_id: string; usage: unknown };
			expect(Object.keys(body).sort()).toEqual(["result", "trace_id", "usage"]);
			expect(raw.metadata.aux_threads).toBeDefined();

			const snap = readYardExecutionSnapshot(JSON.parse(JSON.stringify(raw.metadata)));
			expect(snap).not.toBeNull();
			if (!snap) return;
			expect(snap.phase).toBe("completed");
			expect(snap.trace_id).toBe(body.trace_id);
			expect(snap.tool_call_id).toBe("call-539");
			expect(snap.truncated).toBeUndefined();

			// Every lifecycle node the tree emitted is persisted, in terminal state.
			const emittedIds = new Set(events.map((e) => e.node_id));
			expect(new Set(snap.nodes.map((n) => n.id))).toEqual(emittedIds);
			for (const node of snap.nodes) {
				const last = events.filter((e) => e.node_id === node.id).at(-1);
				expect(node.phase).toBe(last?.phase as typeof node.phase);
				expect(node.seq).toBe(last?.seq as number);
			}

			const root = snap.nodes.find((n) => n.id === snap.run_id);
			expect(root).toMatchObject({
				parent_id: null,
				node: { kind: "run", depth: 0 },
				phase: "completed",
			});
			expect(snap.started_at).toBe(root?.started_at);
			expect(snap.finished_at).toBe(root?.finished_at);

			const all = snap.nodes.find((n) => n.node.kind === "all");
			const fanLeaves = snap.nodes.filter((n) => n.parent_id === all?.id);
			expect(fanLeaves).toHaveLength(3);
			expect(fanLeaves.every((n) => n.phase === "completed" && n.result_preview === "ok")).toBe(
				true,
			);

			const failed = snap.nodes.find((n) => n.node.kind === "tool" && n.node.name === "boom");
			expect(failed).toMatchObject({ phase: "failed", summary: "kaboom" });

			const nestedRun = snap.nodes.find((n) => n.node.kind === "run" && n.node.depth === 1);
			expect(nestedRun).toBeDefined();
			const nestedDispatch = snap.nodes.find((n) => n.id === nestedRun?.parent_id);
			expect(nestedDispatch?.node).toEqual({ kind: "tool", name: "yard" });
			const nestedLeaf = snap.nodes.find((n) => n.parent_id === nestedRun?.id);
			expect(nestedLeaf).toMatchObject({
				run_id: nestedRun?.id,
				node: { kind: "tool", name: "plain" },
			});

			const aux = snap.nodes.find((n) => n.node.kind === "tool" && n.node.name === "aux:reviewer");
			expect(aux).toMatchObject({ phase: "completed", aux_thread_id: "child-539" });

			// Parents always precede children (connected prefix order).
			const seen = new Set<string>();
			for (const node of snap.nodes) {
				if (node.parent_id !== null) expect(seen.has(node.parent_id)).toBe(true);
				seen.add(node.id);
			}
		});

		it("persists the snapshot on a failed root run", async () => {
			const raw = await invokeRaw(`function* main() {
				yield tool("plain", {});
				yield tool("boom", {});
				return 1;
			}`);
			expect(raw.content).toMatch(/^Error:/);
			const snap = readYardExecutionSnapshot(raw.metadata);
			expect(snap?.phase).toBe("failed");
			const root = snap?.nodes.find((n) => n.id === snap.run_id);
			expect(root?.phase).toBe("failed");
			expect(snap?.summary).toContain("kaboom");
			expect(snap?.nodes.find((n) => n.node.kind === "tool" && n.node.name === "boom")?.phase).toBe(
				"failed",
			);
		});

		it("bounds large scatter-gather runs under the default byte budget", async () => {
			registry.set("big", {
				kind: "builtin",
				toolDefinition: {
					type: "function",
					function: { name: "big", description: "x", parameters: {} },
				},
				execute: async () => "y".repeat(20_000),
			});
			const raw = await invokeRaw(`function* main() {
				yield all(Array.from({ length: 200 }, () => tool("big", {})));
				return "done";
			}`);
			const encoded = JSON.stringify(raw.metadata[YARD_EXECUTION_METADATA_KEY]);
			expect(new TextEncoder().encode(encoded).length).toBeLessThanOrEqual(YARD_SNAPSHOT_MAX_BYTES);
			const snap = readYardExecutionSnapshot(raw.metadata);
			expect(snap?.truncated?.preview_chars).toBeDefined();
			expect(snap?.nodes[0]?.id).toBe(snap?.run_id);
			expect(JSON.parse(raw.content).result).toBe("done");
		});

		it("does not attach metadata to nested runs", async () => {
			let nestedRaw: unknown;
			const inner = createYardTool(ctx);
			registry.set("yard", {
				...inner,
				execute: async (input: Record<string, unknown>, callId?: string) => {
					const out = await inner.execute?.(input, callId);
					if (callId !== "call-539") nestedRaw = out;
					return out as string;
				},
			});
			const tool = registry.get("yard");
			await tool?.execute?.(
				{
					program:
						"function* main() { return yield tool('yard', { program: 'function* main() { return 2; }' }); }",
				},
				"call-539",
			);
			expect(typeof nestedRaw).toBe("string");
		});
	});
});

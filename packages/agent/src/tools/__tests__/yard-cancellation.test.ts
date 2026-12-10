import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { readYardExecutionSnapshot } from "@bound/shared/yard-execution-snapshot";
import type { RegisteredTool, ToolContext } from "../../types.js";
import { currentAuxDispatchSignal } from "../aux-thread-hook.js";
import { createYardTool } from "../yard.js";

/**
 * #558: the Yard tree's cancellation reaches aux loops it spawns (deadline and
 * parent-turn abort), and the persisted `yard_execution` snapshot records why
 * the tree was cancelled. #559: Yard lifecycle events feed the dispatching
 * loop's inactivity watchdog.
 */
describe("yard cancellation (#558) and progress (#559)", () => {
	let db: Database;
	let ctx: ToolContext;
	let registry: Map<string, RegisteredTool>;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		registry = new Map();
		ctx = {
			db,
			siteId: "test-site",
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			getToolRegistry: () => registry,
		};
	});

	/** An aux-shaped builtin that blocks until the dispatch signal it sees aborts. */
	function registerBlockingAux(seen: { signal?: AbortSignal; onStart?: () => void }): void {
		registry.set("aux_like", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "aux_like", description: "x", parameters: {} },
			},
			execute: async () => {
				const signal = currentAuxDispatchSignal();
				seen.signal = signal;
				seen.onStart?.();
				await new Promise<void>((resolve) => {
					if (!signal || signal.aborted) return resolve();
					signal.addEventListener("abort", () => resolve(), { once: true });
				});
				return "Error: auxiliary agent 'impl' was aborted";
			},
		});
	}

	async function run(input: Record<string, unknown>) {
		const tool = createYardTool(ctx);
		registry.set("yard", tool);
		if (!tool.execute) throw new Error("yard tool has no execute");
		const raw = await tool.execute(input, "call-1");
		return raw as { content: string; metadata: Record<string, unknown> };
	}

	it("cancels a running aux child at the root deadline and records it", async () => {
		const seen: { signal?: AbortSignal } = {};
		registerBlockingAux(seen);
		const raw = await run({
			program: `function* main() { return yield tool("aux_like", {}); }`,
			budget: { timeout_seconds: 0.2, concurrency: 1 },
		});
		expect(raw.content).toContain("yard root deadline (timeout_seconds: 0.2) exceeded");
		// The child observed the tree signal, and it fired with the deadline reason.
		expect(seen.signal?.aborted).toBe(true);
		expect((seen.signal?.reason as Error).message).toBe(
			"yard root deadline (timeout_seconds: 0.2) exceeded",
		);
		const snapshot = readYardExecutionSnapshot(raw.metadata);
		expect(snapshot?.phase).toBe("failed");
		expect(snapshot?.cancellation?.source).toBe("deadline");
		expect(snapshot?.cancellation?.reason).toBe(
			"yard root deadline (timeout_seconds: 0.2) exceeded",
		);
		expect(typeof snapshot?.cancellation?.at).toBe("string");
	});

	it("cancels the tree and its aux child when the parent turn aborts", async () => {
		const parent = new AbortController();
		ctx.abortSignal = parent.signal;
		const seen: { signal?: AbortSignal; onStart?: () => void } = {
			onStart: () => parent.abort(new Error("operator cancelled")),
		};
		registerBlockingAux(seen);
		const raw = await run({
			program: `function* main() { return yield tool("aux_like", {}); }`,
			budget: { timeout_seconds: 600, concurrency: 1 },
		});
		expect(raw.content).toMatch(/^Error:/);
		expect(raw.content).toContain("yard cancelled by parent turn: operator cancelled");
		expect(seen.signal?.aborted).toBe(true);
		const snapshot = readYardExecutionSnapshot(raw.metadata);
		expect(snapshot?.cancellation?.source).toBe("parent");
		expect(snapshot?.cancellation?.reason).toBe(
			"yard cancelled by parent turn: operator cancelled",
		);
	});

	it("records no cancellation for a run that finishes on its own", async () => {
		registry.set("quick", {
			kind: "builtin",
			toolDefinition: {
				type: "function",
				function: { name: "quick", description: "x", parameters: {} },
			},
			execute: async () => "ok",
		});
		let activity = 0;
		ctx.onActivity = () => {
			activity++;
		};
		const raw = await run({ program: `function* main() { return yield tool("quick", {}); }` });
		expect(JSON.parse(raw.content).result).toBe("ok");
		expect(readYardExecutionSnapshot(raw.metadata)?.cancellation).toBeUndefined();
		// run started, effect started, effect completed, run completed.
		expect(activity).toBeGreaterThanOrEqual(4);
	});
});

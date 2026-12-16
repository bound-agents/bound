import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { McpServer } from "@modelcontextprotocol/server";
import {
	type LocalToolRefreshReason,
	PlatformMcpRegistry,
	type PlatformServerEntry,
	setPlatformTelemetry,
} from "../mcp-registry.js";

const silentLogger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
} as unknown as Logger;

interface RecordedSpan {
	name: string;
	attributes: Record<string, string | number | boolean>;
}

function recordTelemetry(): RecordedSpan[] {
	const spans: RecordedSpan[] = [];
	setPlatformTelemetry({
		withSpan: (name, attributes, operation) => {
			const record: RecordedSpan = { name, attributes: { ...attributes } };
			spans.push(record);
			return operation({
				setAttribute: (key, value) => {
					record.attributes[key] = value;
				},
				addEvent: () => {},
				recordException: () => {},
				setStatus: () => {},
				end: () => {},
			});
		},
	});
	return spans;
}

function makeRegistry(): PlatformMcpRegistry {
	const db = new Database(":memory:");
	applySchema(db);
	return new PlatformMcpRegistry({
		db,
		siteId: "site-local-discovery",
		eventBus: { on: () => {}, emit: () => {}, off: () => {} } as unknown as TypedEventEmitter,
		logger: silentLogger,
	});
}

function toolServer(...names: string[]): McpServer {
	const server = new McpServer({ name: "discovery", version: "1" });
	for (const name of names) {
		server.registerTool(name, { description: name }, async () => ({
			content: [{ type: "text", text: name }],
		}));
	}
	return server;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/** Gate every `tools/list` on the entry behind a manual release, counting calls. */
function gateListTools(entry: PlatformServerEntry) {
	const original = entry.client.listTools.bind(entry.client);
	const gates: Array<ReturnType<typeof deferred>> = [];
	const state = { calls: 0, failNext: false };
	entry.client.listTools = (async (...args: Parameters<typeof original>) => {
		state.calls++;
		const gate = deferred();
		gates.push(gate);
		await gate.promise;
		if (state.failNext) {
			state.failNext = false;
			throw new Error("tools/list exploded");
		}
		return original(...args);
	}) as typeof entry.client.listTools;
	const releaseAll = async () => {
		// Release gates as they appear until no pass is waiting.
		for (let i = 0; i < 50; i++) {
			const pending = gates.splice(0);
			for (const gate of pending) gate.resolve();
			await new Promise((r) => setTimeout(r, 5));
			if (gates.length === 0) return;
		}
	};
	return { state, gates, releaseAll };
}

/** Delay every `tools/list` on the entry by `ms`, counting calls (a fake slow server). */
function delayListTools(entry: PlatformServerEntry, ms: number) {
	const original = entry.client.listTools.bind(entry.client);
	const state = { calls: 0 };
	entry.client.listTools = (async (...args: Parameters<typeof original>) => {
		state.calls++;
		await new Promise((r) => setTimeout(r, ms));
		return original(...args);
	}) as typeof entry.client.listTools;
	return state;
}

function percentile(values: number[], p: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

const tick = () => new Promise((r) => setTimeout(r, 5));

type RefreshFn = (entry: PlatformServerEntry, reason: LocalToolRefreshReason) => Promise<void>;
function refresh(registry: PlatformMcpRegistry): RefreshFn {
	const fn = (registry as unknown as { refreshServerTools: RefreshFn }).refreshServerTools;
	return fn.bind(registry);
}

describe("PlatformMcpRegistry local tool discovery (#574)", () => {
	afterEach(() => setPlatformTelemetry());

	it("serves triggers that arrive before tools/list is sent from that one pass", async () => {
		const registry = makeRegistry();
		try {
			const entry = await registry.registerServer("burst", toolServer("alpha"));
			const spans = recordTelemetry();
			const gate = gateListTools(entry);
			const run = refresh(registry);

			const first = run(entry, "list_changed");
			const joiners = [1, 2, 3, 4].map(() => run(entry, "list_changed"));
			for (const joiner of joiners) expect(joiner).toBe(first);
			await gate.releaseAll();
			await Promise.all([first, ...joiners]);

			expect(gate.state.calls).toBe(1);
			const discovery = spans.filter((s) => s.name === "platform.mcp.tool-discovery");
			expect(discovery).toHaveLength(1);
			expect(discovery[0]?.attributes["discovery.reason"]).toBe("list_changed");
			expect(discovery[0]?.attributes["server.category"]).toBe("local");
			expect(discovery[0]?.attributes["discovery.pass"]).toBe(0);
			expect(discovery[0]?.attributes["discovery.coalesced"]).toBe(4);
			expect(discovery[0]?.attributes["discovery.outcome"]).toBe("success");

			// The flight is gone once settled: the next trigger starts fresh.
			const next = run(entry, "list_changed");
			expect(next).not.toBe(first);
			await gate.releaseAll();
			await next;
			expect(gate.state.calls).toBe(2);
		} finally {
			await registry.shutdown();
		}
	});

	it("sends late triggers to one trailing pass without delaying early joiners", async () => {
		const registry = makeRegistry();
		try {
			const entry = await registry.registerServer("late", toolServer("alpha"));
			const spans = recordTelemetry();
			const gate = gateListTools(entry);
			const run = refresh(registry);

			const early = [run(entry, "list_changed"), run(entry, "list_changed")];
			await tick();
			expect(gate.state.calls).toBe(1);

			// tools/list is on the wire: these triggers need a pass sent after them.
			const late = [1, 2, 3].map(() => run(entry, "list_changed"));
			for (const p of late) expect(p).toBe(late[0] as Promise<void>);
			expect(late[0]).not.toBe(early[0]);

			let earlyDone = false;
			let lateDone = false;
			void Promise.all(early).then(() => {
				earlyDone = true;
			});
			void Promise.all(late).then(() => {
				lateDone = true;
			});

			for (const g of gate.gates.splice(0)) g.resolve();
			await tick();
			expect(earlyDone).toBe(true);
			expect(lateDone).toBe(false);
			expect(gate.state.calls).toBe(2);

			await gate.releaseAll();
			await Promise.all(late);
			expect(gate.state.calls).toBe(2);
			const discovery = spans.filter((s) => s.name === "platform.mcp.tool-discovery");
			expect(discovery.map((s) => s.attributes["discovery.pass"])).toEqual([0, 1]);
			expect(discovery.map((s) => s.attributes["discovery.coalesced"])).toEqual([1, 2]);
		} finally {
			await registry.shutdown();
		}
	});

	it("cuts discovery rounds without raising per-trigger latency under concurrent bursts", async () => {
		const DELAY_MS = 100;
		const N = 10;
		const BURSTS = 3;
		const registry = makeRegistry();
		try {
			const entry = await registry.registerServer("bench", toolServer("alpha"));
			const server = delayListTools(entry, DELAY_MS);
			const run = refresh(registry);
			const latencies: number[] = [];
			for (let burst = 0; burst < BURSTS; burst++) {
				await Promise.all(
					Array.from({ length: N }, async () => {
						const startedAt = performance.now();
						await run(entry, "list_changed");
						latencies.push(performance.now() - startedAt);
					}),
				);
			}

			// One tools/list per burst instead of one per trigger (N * BURSTS).
			expect(server.calls).toBe(BURSTS);
			// Every trigger is answered by the single pass it joined: about one
			// server delay, not two sequential passes.
			expect(percentile(latencies, 50)).toBeLessThan(DELAY_MS * 1.5);
			expect(percentile(latencies, 95)).toBeLessThan(DELAY_MS * 1.5);
		} finally {
			await registry.shutdown();
		}
	});

	it("runs the trailing pass after a failed pass and publishes its result", async () => {
		const registry = makeRegistry();
		try {
			const server = toolServer("alpha");
			const entry = await registry.registerServer("flaky-trailing", server);
			const gate = gateListTools(entry);
			const run = refresh(registry);

			gate.state.failNext = true;
			const failing = run(entry, "list_changed");
			await tick();
			server.registerTool("beta", { description: "beta" }, async () => ({
				content: [{ type: "text", text: "beta" }],
			}));
			const trailing = run(entry, "list_changed");
			await gate.releaseAll();
			await expect(failing).resolves.toBeUndefined();
			await trailing;
			expect(gate.state.calls).toBe(2);
			expect([...registry.getToolsForServer("flaky-trailing").keys()].sort()).toEqual([
				"alpha",
				"beta",
			]);
		} finally {
			await registry.shutdown();
		}
	});

	it("skips a superseded generation's trailing pass and its late triggers", async () => {
		const registry = makeRegistry();
		try {
			const oldEntry = await registry.registerServer("regen", toolServer("old_tool"));
			const gate = gateListTools(oldEntry);
			const run = refresh(registry);
			const inFlight = run(oldEntry, "list_changed");
			await tick();
			const trailing = run(oldEntry, "list_changed");
			expect(gate.state.calls).toBe(1);

			await registry.unregisterServer("regen");
			const newEntry = await registry.registerServer("regen", toolServer("new_tool"));
			const newGate = gateListTools(newEntry);

			for (const g of gate.gates.splice(0)) g.resolve();
			await Promise.all([inFlight.catch(() => {}), trailing]);
			// The old generation's trailing pass never issued tools/list.
			expect(gate.state.calls).toBe(1);

			// A trigger from the superseded connection starts nothing.
			await run(oldEntry, "list_changed");
			expect(gate.state.calls).toBe(1);

			// The new generation still refreshes on its own flight.
			const fresh = run(newEntry, "list_changed");
			await newGate.releaseAll();
			await fresh;
			expect(newGate.state.calls).toBe(1);
			expect([...registry.getToolsForServer("regen").keys()]).toEqual(["new_tool"]);
		} finally {
			await registry.shutdown();
		}
	});

	it("records the refresh reason for registration", async () => {
		const spans = recordTelemetry();
		const registry = makeRegistry();
		try {
			await registry.registerServer("reasoned", toolServer("alpha"));
			const discovery = spans.filter((s) => s.name === "platform.mcp.tool-discovery");
			expect(discovery).toHaveLength(1);
			expect(discovery[0]?.attributes["discovery.reason"]).toBe("register");
			expect(discovery[0]?.attributes["discovery.tool_count"]).toBe(1);
		} finally {
			await registry.shutdown();
		}
	});

	it("drops a failed refresh so the next trigger retries and publishes", async () => {
		const registry = makeRegistry();
		try {
			const server = toolServer("alpha");
			const entry = await registry.registerServer("flaky", server);
			const spans = recordTelemetry();
			const gate = gateListTools(entry);
			const run = refresh(registry);

			gate.state.failNext = true;
			const failing = run(entry, "list_changed");
			await gate.releaseAll();
			await expect(failing).resolves.toBeUndefined();
			// The previous catalog survives a failed refresh.
			expect([...registry.getToolsForServer("flaky").keys()]).toEqual(["alpha"]);
			expect(spans.at(-1)?.attributes["discovery.outcome"]).toBe("error");

			server.registerTool("beta", { description: "beta" }, async () => ({
				content: [{ type: "text", text: "beta" }],
			}));
			const retry = run(entry, "list_changed");
			expect(retry).not.toBe(failing);
			await gate.releaseAll();
			await retry;
			expect([...registry.getToolsForServer("flaky").keys()].sort()).toEqual(["alpha", "beta"]);
		} finally {
			await registry.shutdown();
		}
	});

	it("never publishes a superseded generation's tools/list after a reconnect", async () => {
		const registry = makeRegistry();
		try {
			const oldEntry = await registry.registerServer("reconnect", toolServer("old_tool"));
			const spans = recordTelemetry();
			const gate = gateListTools(oldEntry);
			const stale = refresh(registry)(oldEntry, "list_changed");
			// Let the old generation's tools/list start, then reconnect.
			await new Promise((r) => setTimeout(r, 5));
			expect(gate.state.calls).toBe(1);

			await registry.unregisterServer("reconnect");
			const newEntry = await registry.registerServer("reconnect", toolServer("new_tool"));
			expect(newEntry.toolGeneration).toBeGreaterThan(oldEntry.toolGeneration ?? 0);
			expect([...registry.getToolsForServer("reconnect").keys()]).toEqual(["new_tool"]);

			// The old pass completes late; its result must not clobber the new catalog.
			gate.state.failNext = false;
			for (const g of gate.gates.splice(0)) g.resolve();
			await stale.catch(() => {});
			expect([...registry.getToolsForServer("reconnect").keys()]).toEqual(["new_tool"]);
			const staleSpan = spans.find(
				(s) => s.attributes["discovery.generation"] === oldEntry.toolGeneration,
			);
			expect(["stale", "error"]).toContain(staleSpan?.attributes["discovery.outcome"]);
		} finally {
			await registry.shutdown();
		}
	});
});

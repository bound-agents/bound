/**
 * #411: relayed MCP `tool_call` caches each server's filtered dispatch
 * registry instead of re-listing tools on every call, and emits a phase
 * breakdown under `relay.request.receive`.
 */
import Database from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { type Logger, TypedEventEmitter } from "@bound/shared";
import type { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer, type Tool } from "@modelcontextprotocol/server";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
	InMemorySpanExporter,
	type ReadableSpan,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { MCPClient } from "../mcp-client";
import { RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

const SITE = "target-site";
const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const PHASE_SPANS = [
	"relay.tool_call.mcp.list_tools",
	"relay.tool_call.registry",
	"relay.tool_call.mcp.call_tool",
	"relay.tool_call.response.persist",
] as const;

function tool(name: string): Tool {
	return { name, inputSchema: { type: "object", properties: { q: { type: "string" } } } } as Tool;
}

/** Hand-rolled client double with a mutable tool list and call counters. */
class FakeMcpClient {
	tools: Tool[];
	listCalls = 0;
	calls: string[] = [];
	generation = 1;
	private readonly toolListeners = new Set<() => void>();

	constructor(
		tools: string[],
		private readonly config: { allow_tools?: string[]; confirm?: string[] } = {},
	) {
		this.tools = tools.map(tool);
	}
	getConfig() {
		return { name: "srv", transport: "stdio" as const, ...this.config };
	}
	getConnectionGeneration() {
		return this.generation;
	}
	onToolsListChanged(listener: () => void) {
		this.toolListeners.add(listener);
		return () => this.toolListeners.delete(listener);
	}
	emitToolsListChanged() {
		for (const l of this.toolListeners) l();
	}
	async listTools() {
		this.listCalls++;
		return this.tools;
	}
	async callTool(name: string) {
		this.calls.push(name);
		return { content: `ran ${name}`, isError: false };
	}
}

describe("relayed tool_call registry cache and phase spans (#411)", () => {
	let exporter: InMemorySpanExporter;
	let provider: TracerProvider;
	let db: Database;
	let processor: RelayProcessor | null = null;
	let handle: { stop: () => void } | null = null;
	let seq = 0;

	beforeAll(() => {
		exporter = new InMemorySpanExporter();
		provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
		context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
		trace.setGlobalTracerProvider(provider);
	});

	beforeEach(() => {
		exporter.reset();
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
	});

	afterEach(() => {
		handle?.stop();
		handle = null;
		processor = null;
		db.close();
	});

	afterAll(async () => {
		await provider.shutdown();
		trace.disable();
		context.disable();
	});

	function startProcessor(client: unknown): RelayProcessor {
		processor = new RelayProcessor(
			db,
			SITE,
			new Map([["srv", client as MCPClient]]),
			null,
			logger,
			new TypedEventEmitter(),
		);
		handle = processor.start(5);
		return processor;
	}

	/** Enqueue one self-loopback tool_call and wait for its response row. */
	async function relay(
		args: Record<string, unknown>,
	): Promise<{ id: string; kind: string; payload: Record<string, unknown> }> {
		const id = `req-${++seq}`;
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, source_site, received_at)
			 VALUES (?, ?, 'tool_call', ?, ?, 'pending', 0, ?, ?, ?, ?)`,
			[
				id,
				SITE,
				JSON.stringify({ tool: "srv", args, timeout_ms: 5000 }),
				id,
				now,
				new Date(Date.now() + 60_000).toISOString(),
				SITE,
				now,
			],
		);
		const find = () =>
			db
				.query<{ kind: string; payload: string }, [string]>(
					"SELECT kind, payload FROM durable_work WHERE idempotency_key = ?",
				)
				.get(`response:${id}`);
		await waitFor(() => find() !== null, { message: `response for ${id}` });
		// The persist span closes right after the row lands; let the receive span end too.
		await waitFor(() => receiveSpanFor(id) !== undefined, { message: `receive span ${id}` });
		const row = find();
		if (!row) throw new Error("unreachable");
		return { id, kind: row.kind, payload: JSON.parse(row.payload) };
	}

	function receiveSpanFor(id: string): ReadableSpan | undefined {
		return exporter
			.getFinishedSpans()
			.find((s) => s.name === "relay.request.receive" && s.attributes["relay.request.id"] === id);
	}

	function childrenOf(parent: ReadableSpan): ReadableSpan[] {
		const parentId = parent.spanContext().spanId;
		return exporter.getFinishedSpans().filter((s) => s.parentSpanContext?.spanId === parentId);
	}

	function phaseSpan(id: string, name: string): ReadableSpan | undefined {
		const receive = receiveSpanFor(id);
		return receive ? childrenOf(receive).find((s) => s.name === name) : undefined;
	}

	it("emits all four phase spans as children of relay.request.receive, without args or content", async () => {
		const client = new FakeMcpClient(["alpha"]);
		startProcessor(client);
		const res = await relay({ subcommand: "alpha", q: "secret-argument-value" });
		expect(res.kind).toBe("result");
		expect(res.payload.stdout).toBe("ran alpha");

		const receive = receiveSpanFor(res.id);
		expect(receive).toBeDefined();
		const childNames = childrenOf(receive as ReadableSpan).map((s) => s.name);
		for (const name of PHASE_SPANS) expect(childNames).toContain(name);

		const list = phaseSpan(res.id, "relay.tool_call.mcp.list_tools");
		expect(list?.attributes["mcp.server"]).toBe("srv");
		expect(list?.attributes["mcp.tool_count"]).toBe(1);
		expect(list?.attributes["mcp.cache_hit"]).toBe(false);

		const registry = phaseSpan(res.id, "relay.tool_call.registry");
		expect(registry?.attributes["mcp.registry.outcome"]).toBe("admitted");

		const call = phaseSpan(res.id, "relay.tool_call.mcp.call_tool");
		expect(call?.attributes["mcp.server"]).toBe("srv");
		expect(call?.attributes["mcp.subcommand"]).toBe("alpha");
		expect(call?.attributes["mcp.outcome"]).toBe("ok");
		expect(call?.attributes["mcp.result_bytes"]).toBe(Buffer.byteLength("ran alpha"));

		const persist = phaseSpan(res.id, "relay.tool_call.response.persist");
		expect(persist?.attributes["relay.response.kind"]).toBe("result");

		// Phase spans never carry the call's arguments or the result content.
		for (const name of PHASE_SPANS) {
			const span = phaseSpan(res.id, name);
			const serialized = JSON.stringify(span?.attributes);
			expect(serialized).not.toContain("secret-argument-value");
			expect(serialized).not.toContain("ran alpha");
		}
	});

	it("serves steady-state relayed calls from the cache without re-listing tools", async () => {
		const client = new FakeMcpClient(["alpha", "beta"]);
		startProcessor(client);
		const first = await relay({ subcommand: "alpha" });
		const second = await relay({ subcommand: "beta" });
		const third = await relay({ subcommand: "alpha" });

		expect([first.kind, second.kind, third.kind]).toEqual(["result", "result", "result"]);
		expect(client.listCalls).toBe(1);
		expect(client.calls).toEqual(["alpha", "beta", "alpha"]);
		expect(phaseSpan(first.id, "relay.tool_call.mcp.list_tools")?.attributes["mcp.cache_hit"]).toBe(
			false,
		);
		expect(phaseSpan(third.id, "relay.tool_call.mcp.list_tools")?.attributes["mcp.cache_hit"]).toBe(
			true,
		);
	});

	it("drops the cached registry on tools/list_changed so a newly added tool resolves", async () => {
		const client = new FakeMcpClient(["alpha"]);
		startProcessor(client);
		await relay({ subcommand: "alpha" });
		expect(client.listCalls).toBe(1);

		client.tools = [tool("alpha"), tool("gamma")];
		client.emitToolsListChanged();
		const res = await relay({ subcommand: "gamma" });

		expect(res.kind).toBe("result");
		expect(res.payload.stdout).toBe("ran gamma");
		// Exactly one re-list, taken as an ordinary miss (not the subcommand-miss refresh).
		expect(client.listCalls).toBe(2);
		const list = phaseSpan(res.id, "relay.tool_call.mcp.list_tools");
		expect(list?.attributes["mcp.cache_hit"]).toBe(false);
		expect(list?.attributes["mcp.refreshed_on_miss"]).toBeUndefined();
		expect(list?.attributes["mcp.tool_count"]).toBe(2);
	});

	it("refreshes once on a subcommand miss when the server added a tool silently", async () => {
		const client = new FakeMcpClient(["alpha"]);
		startProcessor(client);
		await relay({ subcommand: "alpha" });

		client.tools = [tool("alpha"), tool("delta")]; // no tools/list_changed
		const res = await relay({ subcommand: "delta" });

		expect(res.kind).toBe("result");
		expect(res.payload.stdout).toBe("ran delta");
		expect(client.listCalls).toBe(2);
		const list = phaseSpan(res.id, "relay.tool_call.mcp.list_tools");
		expect(list?.attributes["mcp.refreshed_on_miss"]).toBe(true);
		expect(list?.attributes["mcp.cache_hit"]).toBe(false);

		// The refreshed registry is cached again.
		await relay({ subcommand: "delta" });
		expect(client.listCalls).toBe(2);
	});

	it("invalidates the cache when the client reconnects in place", async () => {
		const client = new FakeMcpClient(["alpha"]);
		startProcessor(client);
		await relay({ subcommand: "alpha" });
		client.generation++;
		const res = await relay({ subcommand: "alpha" });
		expect(client.listCalls).toBe(2);
		expect(phaseSpan(res.id, "relay.tool_call.mcp.list_tools")?.attributes["mcp.cache_hit"]).toBe(
			false,
		);
	});

	it("still rejects an unadvertised subcommand after one refresh, never calling it", async () => {
		const client = new FakeMcpClient(["alpha"]);
		startProcessor(client);
		await relay({ subcommand: "alpha" });
		const res = await relay({ subcommand: "nope" });

		expect(res.kind).toBe("error");
		expect(String(res.payload.error)).toContain("Unknown subcommand: nope");
		expect(client.calls).toEqual(["alpha"]);
		expect(client.listCalls).toBe(2);
		const registry = phaseSpan(res.id, "relay.tool_call.registry");
		expect(registry?.attributes["mcp.registry.outcome"]).toBe("unknown_subcommand");
		expect(phaseSpan(res.id, "relay.tool_call.mcp.call_tool")).toBeUndefined();
		expect(
			phaseSpan(res.id, "relay.tool_call.response.persist")?.attributes["relay.response.kind"],
		).toBe("error");
	});

	it("rejects a tool filtered out by allow_tools even though the server lists it", async () => {
		const client = new FakeMcpClient(["alpha", "hidden"], { allow_tools: ["alpha"] });
		startProcessor(client);
		const res = await relay({ subcommand: "hidden" });
		expect(res.kind).toBe("error");
		expect(String(res.payload.error)).toContain("Unknown subcommand: hidden");
		expect(client.calls).toEqual([]);
	});

	it("refuses a confirm-gated subcommand without approval, from cache and after gate changes", async () => {
		const client = new FakeMcpClient(["alpha", "danger"]);
		const proc = startProcessor(client);
		proc.setMcpConfirmationGates(new Map([["srv", ["danger"]]]));

		const refused = await relay({ subcommand: "danger" });
		expect(refused.kind).toBe("error");
		expect(String(refused.payload.error)).toContain(
			'listed in "confirm", but approval is not available',
		);
		expect(
			phaseSpan(refused.id, "relay.tool_call.registry")?.attributes["mcp.registry.outcome"],
		).toBe("confirmation_required");

		// Cached path still refuses.
		const again = await relay({ subcommand: "danger" });
		expect(again.kind).toBe("error");
		expect(client.listCalls).toBe(1);
		expect(client.calls).toEqual([]);

		// Gates set after a registry was cached are honored (cache dropped).
		await relay({ subcommand: "alpha" });
		proc.setMcpConfirmationGates(new Map([["srv", ["alpha"]]]));
		const gatedLater = await relay({ subcommand: "alpha" });
		expect(gatedLater.kind).toBe("error");
		expect(String(gatedLater.payload.error)).toContain(
			'listed in "confirm", but approval is not available',
		);
		expect(client.calls).toEqual(["alpha"]);
	});

	it("records tool errors on call_tool without failing the relay", async () => {
		const client = new FakeMcpClient(["alpha"]);
		client.callTool = async () => ({ content: "bad input", isError: true });
		startProcessor(client);
		const res = await relay({ subcommand: "alpha" });
		expect(res.kind).toBe("result");
		expect(res.payload.exit_code).toBe(1);
		const call = phaseSpan(res.id, "relay.tool_call.mcp.call_tool");
		expect(call?.attributes["mcp.outcome"]).toBe("tool_error");
	});

	it("records a thrown callTool as outcome=exception and relays an error", async () => {
		const client = new FakeMcpClient(["alpha"]);
		client.callTool = async () => {
			throw new Error("transport closed");
		};
		startProcessor(client);
		const res = await relay({ subcommand: "alpha" });
		expect(res.kind).toBe("error");
		const call = phaseSpan(res.id, "relay.tool_call.mcp.call_tool");
		expect(call?.attributes["mcp.outcome"]).toBe("exception");
		expect(call?.status.code).toBe(2); // SpanStatusCode.ERROR
	});

	it("refuses an operator-disabled tool (#513) and admits it again once re-enabled", async () => {
		const { setMcpToolEnabled } = await import("@bound/core");
		const client = new FakeMcpClient(["alpha"]);
		startProcessor(client);
		setMcpToolEnabled(db, "srv", "alpha", false, SITE);
		const refused = await relay({ subcommand: "alpha" });
		expect(refused.kind).toBe("error");
		expect(String(refused.payload.error)).toContain("disabled by the operator");
		expect(
			phaseSpan(refused.id, "relay.tool_call.registry")?.attributes["mcp.registry.outcome"],
		).toBe("disabled");
		expect(client.calls).toEqual([]);

		setMcpToolEnabled(db, "srv", "alpha", true, SITE);
		const admitted = await relay({ subcommand: "alpha" });
		expect(admitted.kind).toBe("result");
		expect(client.calls).toEqual(["alpha"]);
	});

	it("omits an operator-disabled tool (#513) from relayed help stdout", async () => {
		const { setMcpToolEnabled } = await import("@bound/core");
		const client = new FakeMcpClient(["alpha", "beta"]);
		startProcessor(client);
		setMcpToolEnabled(db, "srv", "beta", false, SITE);
		const help = await relay({ subcommand: "help" });
		expect(help.kind).toBe("result");
		const stdout = String(help.payload.stdout);
		expect(stdout).toContain("alpha");
		expect(stdout).not.toContain("beta");
		expect(client.calls).toEqual([]);

		setMcpToolEnabled(db, "srv", "beta", true, SITE);
		const restored = await relay({ subcommand: "help" });
		expect(String(restored.payload.stdout)).toContain("beta");
	});
});

describe("MCPClient tools/list_changed wiring (#411)", () => {
	it("fans a real server's notifications/tools/list_changed out to listeners", async () => {
		const server = new McpServer({ name: "srv", version: "1.0.0" });
		server.registerTool("alpha", { description: "a" }, async () => ({
			content: [{ type: "text", text: "a" }],
		}));
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);

		const mcp = new MCPClient({ name: "srv", transport: "stdio", command: "unused" });
		// Attach the client's own SDK Client (with its notification handlers) to
		// the in-memory transport instead of spawning a stdio server.
		await (mcp as unknown as { client: Client }).client.connect(clientTransport);

		let fired = 0;
		const unsubscribe = mcp.onToolsListChanged(() => {
			fired++;
		});
		server.registerTool("beta", { description: "b" }, async () => ({
			content: [{ type: "text", text: "b" }],
		}));
		await waitFor(() => fired === 1, { message: "tools/list_changed listener" });

		unsubscribe();
		server.registerTool("gamma", { description: "c" }, async () => ({
			content: [{ type: "text", text: "c" }],
		}));
		await Bun.sleep(20);
		expect(fired).toBe(1);
		await server.close();
	});
});

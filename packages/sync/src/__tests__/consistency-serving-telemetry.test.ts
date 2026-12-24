import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { setSyncTelemetry, startConsistencyServing } from "../telemetry.js";
import { decodeFrame, WsMessageType } from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";
import { waitFor } from "./wait-helpers.js";

const key = new Uint8Array(32).fill(9);

function createDb(withSchema = false): Database {
	const db = new Database(":memory:");
	if (withSchema) applySchema(db);
	else
		db.run(`CREATE TABLE semantic_memory (
		id TEXT PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL, source TEXT,
		created_at TEXT NOT NULL, modified_at TEXT NOT NULL, last_accessed_at TEXT,
		tier TEXT DEFAULT 'default', deleted INTEGER DEFAULT 0
	)`);
	return db;
}

function configureExporter(): { exporter: InMemorySpanExporter; provider: TracerProvider } {
	const exporter = new InMemorySpanExporter();
	const provider = new TracerProvider({
		spanProcessors: [new SimpleSpanProcessor({ exporter: exporter })],
	});
	context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
	trace.setGlobalTracerProvider(provider);
	setSyncTelemetry({
		handshakes: { add() {} },
		drains: { add() {} },
		drainedEntries: { add() {} },
		drainDuration: { record() {} },
		activeConnections: { add() {} },
		startSpan: (name, attributes, parentContext) =>
			trace.getTracer("bound.sync").startSpan(name, { attributes }, parentContext),
	});
	return { exporter, provider };
}

afterEach(() => {
	setSyncTelemetry();
	trace.disable();
	context.disable();
});

describe("consistency serving telemetry", () => {
	it("carries the spoke consistency parent through hub serving completion", async () => {
		const { exporter, provider } = configureExporter();
		const hubDb = createDb(true);
		hubDb.run(
			"INSERT INTO semantic_memory (id, key, value, created_at, modified_at) VALUES ('m1', 'k', 'v', 'now', 'now')",
		);
		const spokeDb = createDb();
		const hub = new WsTransport({
			db: hubDb,
			siteId: "hub",
			eventBus: new TypedEventEmitter(),
			isHub: true,
		});
		const spoke = new WsTransport({
			db: spokeDb,
			siteId: "spoke",
			eventBus: new TypedEventEmitter(),
		});
		try {
			let forwardedTraceData: string | undefined;
			hub.addPeer(
				"spoke",
				(frame) => {
					const decoded = decodeFrame(frame, key);
					if (decoded.ok && decoded.value.type === WsMessageType.CONSISTENCY_RESPONSE) {
						forwardedTraceData = decoded.value.payload.trace_data;
						spoke.handleConsistencyResponse(decoded.value.payload);
					}
					return true;
				},
				key,
			);
			spoke.addPeer(
				"hub",
				(frame) => {
					const decoded = decodeFrame(frame, key);
					if (decoded.ok && decoded.value.type === WsMessageType.CONSISTENCY_REQUEST)
						setTimeout(() => hub.handleConsistencyRequest("spoke", decoded.value.payload), 0);
					return true;
				},
				key,
			);

			const parent = trace.getTracer("test").startSpan("sync.consistency");
			await context.with(trace.setSpan(context.active(), parent), () =>
				spoke.requestConsistency(["semantic_memory"]),
			);
			parent.end();
			const serving = exporter
				.getFinishedSpans()
				.find((span) => span.name === "sync.consistency.serve");
			// The hub's request-scoped collector is distinct from the global/spoke exporter.
			expect(serving).toBeUndefined();
			const hubScoped = JSON.parse(forwardedTraceData ?? "[]") as Array<{
				attributes: Record<string, unknown>;
			}>;
			expect(hubScoped).toHaveLength(1);
			expect(hubScoped[0]?.attributes).toMatchObject({
				"consistency.serve.page_count": 1,
				"consistency.serve.frame_count": 1,
				"consistency.serve.terminal": "all_done",
				// #248: the digest comparison runs first and takes the cold miss; the
				// mismatched table's row page then reads the warmed cache.
				"consistency.serve.digest_mismatch_count": 1,
				"consistency.serve.digest_cache_miss_count": 1,
				"consistency.serve.cache_miss_count": 0,
				"consistency.serve.cache_hit_count": 1,
			});
			await context.with(
				trace.setSpan(context.active(), trace.getTracer("test").startSpan("sync.consistency.warm")),
				() => spoke.requestConsistency(["semantic_memory"]),
			);
			const warm = JSON.parse(forwardedTraceData ?? "[]") as Array<{
				attributes: Record<string, unknown>;
			}>;
			expect(warm[0]?.attributes).toMatchObject({
				"consistency.serve.digest_cache_hit_count": 1,
				"consistency.serve.digest_cache_miss_count": 0,
				"consistency.serve.cache_hit_count": 1,
				"consistency.serve.cache_miss_count": 0,
			});
		} finally {
			spoke.stop();
			hub.stop();
			spokeDb.close();
			hubDb.close();
			provider.shutdown();
		}
	});

	it("keeps the serving span open across backpressure until drain resumes", async () => {
		const { exporter, provider } = configureExporter();
		const hubDb = createDb();
		for (let i = 0; i < 10_001; i++)
			hubDb.run(
				"INSERT INTO semantic_memory (id, key, value, created_at, modified_at) VALUES (?, ?, 'v', 'now', 'now')",
				[`m${i}`, `k${i}`],
			);
		const hub = new WsTransport({
			db: hubDb,
			siteId: "hub",
			eventBus: new TypedEventEmitter(),
			isHub: true,
		});
		let sends = 0;
		let refused = false;
		let forwardedTraceData: string | undefined;
		try {
			hub.addPeer(
				"spoke",
				(frame) => {
					if (++sends === 2) {
						refused = true;
						return false;
					}
					const decoded = decodeFrame(frame, key);
					if (decoded.ok && decoded.value.type === WsMessageType.CONSISTENCY_RESPONSE)
						forwardedTraceData = decoded.value.payload.trace_data;
					return true;
				},
				key,
			);
			hub.handleConsistencyRequest("spoke", {
				tables: ["semantic_memory"],
				trace_context: { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" },
			});
			await waitFor({
				description: "consistency page refused",
				observe: () => refused,
				isReady: Boolean,
				timeoutMs: 1000,
			});
			hub.continueConsistencyStream("spoke");
			await waitFor({
				description: "terminal consistency trace",
				observe: () => forwardedTraceData,
				isReady: Boolean,
				timeoutMs: 1000,
			});
			const serving = exporter
				.getFinishedSpans()
				.find((span) => span.name === "sync.consistency.serve");
			// Continuation telemetry belongs to the independent hub-scoped collector.
			expect(serving).toBeUndefined();
			const hubScoped = JSON.parse(forwardedTraceData ?? "[]") as Array<{
				attributes: Record<string, number>;
			}>;
			expect(hubScoped).toHaveLength(1);
			expect(hubScoped[0]?.attributes["consistency.serve.page_count"]).toBeGreaterThanOrEqual(2);
			expect(
				hubScoped[0]?.attributes["consistency.serve.drain_resume_count"],
			).toBeGreaterThanOrEqual(1);
			expect(
				hubScoped[0]?.attributes["consistency.serve.backpressure_duration_ms"],
			).toBeGreaterThanOrEqual(0);
		} finally {
			hub.stop();
			hubDb.close();
			provider.shutdown();
		}
	});

	it("fails exactly once when a resumed stream throws in its continuation", async () => {
		const { exporter, provider } = configureExporter();
		const hubDb = createDb();
		hubDb.run(
			"INSERT INTO semantic_memory (id, key, value, created_at, modified_at) VALUES ('m1', 'k', 'v', 'now', 'now')",
		);
		const hub = new WsTransport({
			db: hubDb,
			siteId: "hub",
			eventBus: new TypedEventEmitter(),
			isHub: true,
		});
		try {
			let refuse = true;
			hub.addPeer("spoke", () => !refuse, key);
			hub.handleConsistencyRequest("spoke", { tables: ["semantic_memory", "tasks"] });
			refuse = false;
			hub.continueConsistencyStream("spoke");
			await new Promise((resolve) => setTimeout(resolve, 10));

			const serving = exporter
				.getFinishedSpans()
				.filter((span) => span.name === "sync.consistency.serve");
			expect(serving).toHaveLength(1);
			expect(serving[0]?.status.code).toBe(2);
			expect(serving[0]?.attributes["consistency.serve.terminal"]).toBe("error");
			expect(
				serving[0]?.events.filter((event) => event.name === "sync.consistency.serve.error"),
			).toHaveLength(1);
		} finally {
			hub.stop();
			hubDb.close();
			provider.shutdown();
		}
	});

	it("caps repetitive serving events while retaining aggregate totals", () => {
		const { exporter, provider } = configureExporter();
		try {
			const serving = startConsistencyServing();
			serving.requestReceived();
			for (let index = 0; index < 20; index++) {
				serving.page({
					countMs: 500,
					selectMs: 501,
					hashMs: 303,
					encodeMs: 1_002,
					sendMs: 1_003,
					rows: 2,
					cacheHitCount: 1,
					cacheMissCount: 2,
					tableIndex: 0,
				});
				serving.backpressured();
				serving.resumed(10);
			}
			serving.complete("all_done");

			const span = exporter
				.getFinishedSpans()
				.find((finished) => finished.name === "sync.consistency.serve");
			const eventCount = (name: string) =>
				span?.events.filter((event) => event.name === name).length;
			expect(eventCount("sync.consistency.serve.slow_query")).toBeLessThanOrEqual(3);
			expect(eventCount("sync.consistency.serve.slow_encode")).toBeLessThanOrEqual(3);
			expect(eventCount("sync.consistency.serve.slow_send")).toBeLessThanOrEqual(3);
			expect(eventCount("sync.consistency.serve.send_backpressure")).toBeLessThanOrEqual(3);
			expect(eventCount("sync.consistency.serve.drain_resume")).toBeLessThanOrEqual(3);
			expect(span?.attributes).toMatchObject({
				"consistency.serve.page_count": 20,
				"consistency.serve.row_count": 40,
				"consistency.serve.query_duration_ms": 26_080,
				"consistency.serve.count_duration_ms": 10_000,
				"consistency.serve.select_duration_ms": 10_020,
				"consistency.serve.hash_duration_ms": 6_060,
				"consistency.serve.encode_duration_ms": 20_040,
				"consistency.serve.send_duration_ms": 20_060,
				"consistency.serve.backpressure_duration_ms": 200,
				"consistency.serve.drain_resume_count": 20,
				"consistency.serve.cache_hit_count": 20,
				"consistency.serve.cache_miss_count": 40,
				"consistency.serve.terminal": "all_done",
			});
			const attributes = span?.attributes;
			expect(attributes?.["consistency.serve.query_duration_ms"]).toBe(
				Number(attributes?.["consistency.serve.count_duration_ms"]) +
					Number(attributes?.["consistency.serve.select_duration_ms"]) +
					Number(attributes?.["consistency.serve.hash_duration_ms"]),
			);
		} finally {
			provider.shutdown();
		}
	});
});

describe("terminal errors", () => {
	it("ends the serving span with an error when a requested table cannot be served", () => {
		const { exporter, provider } = configureExporter();
		const hubDb = createDb();
		const hub = new WsTransport({
			db: hubDb,
			siteId: "hub",
			eventBus: new TypedEventEmitter(),
			isHub: true,
		});
		try {
			hub.addPeer("spoke", () => true, key);
			expect(() => hub.handleConsistencyRequest("spoke", { tables: ["tasks"] })).toThrow();
			const serving = exporter
				.getFinishedSpans()
				.find((span) => span.name === "sync.consistency.serve");
			expect(serving?.status.code).toBe(2);
			expect(serving?.events.some((event) => event.name === "sync.consistency.serve.error")).toBe(
				true,
			);
		} finally {
			hub.stop();
			hubDb.close();
			provider.shutdown();
		}
	});
});
